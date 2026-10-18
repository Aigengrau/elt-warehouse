/**
 * Data-quality tests.
 *
 * The distinction that matters, and the reason this file exists separately
 * from the runner: a unit test asks "is the code right", a data test asks "is
 * the data right". Both can fail independently. A model can be perfect SQL and
 * still produce two rows per order because an upstream feed started sending
 * duplicates on Tuesday — and nothing in a code test suite will ever notice.
 *
 * Every test compiles to a query that returns the OFFENDING ROWS. A test that
 * returns a boolean tells you something is wrong; a test that returns the rows
 * tells you what to fix. That is also why failures report a sample.
 *
 * Severity: `error` fails the run, `warn` reports and carries on. Without that
 * distinction every test becomes an error, people start passing --no-tests,
 * and the suite stops being run at all.
 */

export const SEVERITIES = ['error', 'warn'];

/* ── Test compilers: each returns SQL selecting the bad rows ────────────── */

const BUILTIN = {
  not_null: ({ relation, column }) => ({
    sql: `SELECT * FROM "${relation}" WHERE "${column}" IS NULL`,
    describe: `${relation}.${column} is never null`,
  }),

  unique: ({ relation, column }) => ({
    sql: `SELECT "${column}" AS value, COUNT(*) AS occurrences
            FROM "${relation}"
           WHERE "${column}" IS NOT NULL
           GROUP BY "${column}"
          HAVING COUNT(*) > 1`,
    describe: `${relation}.${column} is unique`,
  }),

  accepted_values: ({ relation, column, config }) => {
    const values = config?.values ?? [];
    if (!values.length) throw new Error(`accepted_values on ${relation}.${column} lists no values`);
    const list = values.map((v) => `'${String(v).replace(/'/g, "''")}'`).join(', ');
    return {
      sql: `SELECT DISTINCT "${column}" AS value
              FROM "${relation}"
             WHERE "${column}" IS NOT NULL AND "${column}" NOT IN (${list})`,
      describe: `${relation}.${column} in (${values.join(', ')})`,
    };
  },

  /** Referential integrity, enforced as a test rather than a constraint — so
   *  it reports every orphan instead of aborting on the first one. */
  relationships: ({ relation, column, config }) => {
    const to = config?.to;
    const field = config?.field;
    if (!to || !field) {
      throw new Error(`relationships on ${relation}.${column} needs both "to" and "field"`);
    }
    return {
      sql: `SELECT c."${column}" AS orphan_value, COUNT(*) AS rows
              FROM "${relation}" c
              LEFT JOIN "${to}" p ON c."${column}" = p."${field}"
             WHERE c."${column}" IS NOT NULL AND p."${field}" IS NULL
             GROUP BY c."${column}"`,
      describe: `${relation}.${column} → ${to}.${field}`,
    };
  },

  positive: ({ relation, column }) => ({
    sql: `SELECT * FROM "${relation}" WHERE "${column}" IS NOT NULL AND "${column}" <= 0`,
    describe: `${relation}.${column} is positive`,
  }),

  non_negative: ({ relation, column }) => ({
    sql: `SELECT * FROM "${relation}" WHERE "${column}" IS NOT NULL AND "${column}" < 0`,
    describe: `${relation}.${column} is not negative`,
  }),

  /**
   * Rows exist at all.
   *
   * The test people forget, and the one that catches the worst outage: a
   * pipeline whose source silently returned nothing produces an empty mart,
   * every other test passes triumphantly on zero rows, and the dashboard
   * reads zero instead of broken.
   */
  not_empty: ({ relation, config }) => {
    const min = config?.min_rows ?? 1;
    return {
      sql: `SELECT COUNT(*) AS rows FROM "${relation}" HAVING COUNT(*) < ${Number(min)}`,
      describe: `${relation} has at least ${min} row(s)`,
    };
  },

  /** An arbitrary assertion, as SQL that must return no rows. */
  expression: ({ relation, column, config }) => {
    const expr = config?.expression;
    if (!expr) throw new Error(`expression test on ${relation} needs "expression"`);
    return {
      sql: `SELECT * FROM "${relation}" WHERE NOT (${expr})`,
      describe: `${relation}${column ? `.${column}` : ''}: ${expr}`,
    };
  },
};

export const BUILTIN_TESTS = Object.keys(BUILTIN);

/**
 * Normalises the schema.yml test shorthand.
 *
 * A test is either a bare string (`- not_null`) or a single-key mapping with
 * config (`- accepted_values:\n    values: [...]`). Both are the dbt idiom.
 */
function normalise(entry) {
  if (typeof entry === 'string') return { name: entry, config: {} };
  if (entry && typeof entry === 'object') {
    const keys = Object.keys(entry);
    if (keys.length !== 1) {
      throw new Error(`A test entry must have exactly one key, found: ${keys.join(', ') || '(none)'}`);
    }
    return { name: keys[0], config: entry[keys[0]] ?? {} };
  }
  throw new Error(`Unrecognised test entry: ${JSON.stringify(entry)}`);
}

/** Expands a project's schema.yml into a flat list of runnable tests. */
export function collectTests(models) {
  const tests = [];

  for (const model of models) {
    const relation = model.name;

    for (const entry of model.modelTests ?? []) {
      const { name, config } = normalise(entry);
      tests.push(make({ name, relation, column: null, config, model }));
    }

    for (const column of model.columns ?? []) {
      for (const entry of column.tests ?? []) {
        const { name, config } = normalise(entry);
        tests.push(make({ name, relation, column: column.name, config, model }));
      }
    }
  }

  return tests;
}

function make({ name, relation, column, config, model }) {
  const compiler = BUILTIN[name];
  if (!compiler) {
    throw new Error(
      `Unknown test "${name}" on ${relation}${column ? `.${column}` : ''}. ` +
      `Available: ${BUILTIN_TESTS.join(', ')}`,
    );
  }

  const severity = config?.severity ?? 'error';
  if (!SEVERITIES.includes(severity)) {
    throw new Error(`Test "${name}" on ${relation}: severity must be one of ${SEVERITIES.join(', ')}`);
  }

  const { sql, describe } = compiler({ relation, column, config });
  return { name, relation, column, model: model.name, layer: model.layer, severity, sql, describe };
}

/** Runs the tests and returns a result per test, plus a summary. */
export function runTests(db, tests, { sampleSize = 3 } = {}) {
  const results = [];

  for (const test of tests) {
    try {
      const rows = db.prepare(test.sql).all();
      results.push({
        ...test,
        passed: rows.length === 0,
        failingRows: rows.length,
        sample: rows.slice(0, sampleSize),
      });
    } catch (err) {
      // A test that cannot run is a failure, not a pass. Treating a broken
      // query as a pass is how a suite quietly stops checking anything.
      results.push({
        ...test, passed: false, failingRows: null, error: err.message, sample: [],
      });
    }
  }

  const errors = results.filter((r) => !r.passed && r.severity === 'error');
  const warnings = results.filter((r) => !r.passed && r.severity === 'warn');

  return {
    results,
    total: results.length,
    passed: results.filter((r) => r.passed).length,
    errors: errors.length,
    warnings: warnings.length,
    ok: errors.length === 0,
  };
}

/**
 * Source freshness.
 *
 * Separate from the tests above because it answers a different question: not
 * "is this data valid" but "is this data recent". A perfectly valid table that
 * stopped updating three days ago passes every other test in this file, and is
 * usually the actual incident.
 */
export function checkFreshness(db, seeds, { now = Date.now() } = {}) {
  const checks = [];

  for (const seed of seeds) {
    if (!seed.freshness || !seed.loadedAtField) continue;

    const table = `raw_${seed.name}`;
    const field = seed.loadedAtField;
    const row = db.prepare(`SELECT MAX("${field}") AS latest FROM "${table}"`).get();
    const latest = row?.latest ? Date.parse(row.latest) : NaN;

    if (Number.isNaN(latest)) {
      checks.push({
        source: `${seed.sourceSchema}.${seed.name}`, status: 'error',
        message: `cannot read a timestamp from ${field}`,
      });
      continue;
    }

    const ageHours = (now - latest) / 36e5;
    const warnAfter = hours(seed.freshness.warn_after);
    const errorAfter = hours(seed.freshness.error_after);

    const status = errorAfter != null && ageHours > errorAfter ? 'error'
      : warnAfter != null && ageHours > warnAfter ? 'warn'
      : 'ok';

    checks.push({
      source: `${seed.sourceSchema}.${seed.name}`, status,
      ageHours: Math.round(ageHours * 10) / 10,
      warnAfter, errorAfter,
      message: status === 'ok'
        ? `${Math.round(ageHours)}h old`
        : `${Math.round(ageHours)}h old, ${status} threshold ${status === 'error' ? errorAfter : warnAfter}h`,
    });
  }

  return {
    checks,
    ok: !checks.some((c) => c.status === 'error'),
    warnings: checks.filter((c) => c.status === 'warn').length,
  };
}

/** "{ count: 12, period: hour }" → 12. Days are allowed too. */
function hours(spec) {
  if (!spec) return null;
  const count = Number(spec.count);
  if (!Number.isFinite(count)) return null;
  return spec.period === 'day' ? count * 24 : count;
}
