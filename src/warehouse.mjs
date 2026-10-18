/**
 * The warehouse itself: SQLite via node:sqlite, so the project runs from a
 * clean clone with no install and no cloud account.
 *
 * SQLite is not what you would run in production — the point of the project is
 * the modelling, the layering, the incremental logic and the tests, and all of
 * those are the same against BigQuery, Snowflake or Postgres. The one place
 * the dialect leaks is noted where it happens.
 */

import { DatabaseSync } from 'node:sqlite';

export class RunError extends Error {}

export const RAW_PREFIX = 'raw_';

export function openWarehouse(path = ':memory:') {
  const db = new DatabaseSync(path);
  // Foreign keys off: a warehouse rebuilds relations by truncate-and-load, and
  // enforcing referential integrity between marts would block that. Integrity
  // is asserted by the relationship TESTS instead, which is the right place —
  // they report every offending row rather than aborting the first load.
  db.exec('PRAGMA journal_mode = WAL');
  return db;
}

/* ── Seeds ──────────────────────────────────────────────────────────────── */

/** Minimal RFC-4180 CSV reader: quoted fields, embedded commas, "" escapes. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') { quoted = true; continue; }
    if (ch === ',') { row.push(field); field = ''; continue; }
    if (ch === '\r') continue;
    if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; continue; }
    field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }

  if (!rows.length) return { columns: [], rows: [] };
  const [header, ...body] = rows;
  return {
    columns: header.map((h) => h.trim()),
    rows: body.filter((r) => r.some((c) => c !== '')),
  };
}

/**
 * Loads a CSV into a raw table.
 *
 * Every column lands as TEXT, deliberately. A loader that guesses types is a
 * loader that decides a leading-zero product code is the number 123 and a
 * blank is a zero. Casting is staging's job, where it is visible in SQL and
 * can be tested.
 */
export function loadSeed(db, seed) {
  const { columns, rows } = parseCsv(seed.text);
  if (!columns.length) throw new RunError(`Seed "${seed.name}" has no header row.`);

  const table = `${RAW_PREFIX}${seed.name}`;
  const quoted = columns.map((c) => `"${c}" TEXT`).join(', ');

  db.exec(`DROP TABLE IF EXISTS "${table}"`);
  db.exec(`CREATE TABLE "${table}" (${quoted})`);

  const placeholders = columns.map(() => '?').join(', ');
  const insert = db.prepare(`INSERT INTO "${table}" VALUES (${placeholders})`);

  db.exec('BEGIN');
  try {
    for (const row of rows) {
      // A short row is padded and a long one is an error: a row with MORE
      // fields than the header means the CSV is malformed, and silently
      // dropping the extra is how data goes missing without a trace.
      if (row.length > columns.length) {
        throw new RunError(
          `Seed "${seed.name}": a row has ${row.length} fields but the header has ${columns.length}.`,
        );
      }
      insert.run(...columns.map((_, i) => row[i] ?? null));
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return { table, rowCount: rows.length, columns };
}

/* ── Models ─────────────────────────────────────────────────────────────── */

export const relationFor = (model) => model.name;

const exists = (db, name) => {
  const row = db.prepare(
    `SELECT type FROM sqlite_master WHERE name = ? AND type IN ('table','view')`,
  ).get(name);
  return row?.type ?? null;
};

/**
 * Drops a relation whatever kind it currently is.
 *
 * `DROP VIEW IF EXISTS x` does NOT quietly do nothing when x is a table — it
 * errors with "use DROP TABLE to delete table x". The IF EXISTS suppresses
 * "no such view", not the type mismatch. So issuing both drops blindly fails
 * on the second run of any model whose materialisation changed, or any table
 * model at all once it exists.
 *
 * It matters beyond this bug: changing a model from view to table in a real
 * project hits exactly this, and the error message does not mention the model.
 */
function dropRelation(db, name) {
  const kind = exists(db, name);
  if (kind === 'view') db.exec(`DROP VIEW "${name}"`);
  else if (kind === 'table') db.exec(`DROP TABLE "${name}"`);
}

/**
 * Materialises one model.
 *
 * view        — CREATE VIEW. Free to rebuild, always current.
 * table       — DROP and CREATE TABLE AS. Simple and always correct.
 * incremental — merge new rows into the existing table by unique_key.
 *
 * The incremental path is the only interesting one, and the thing it must get
 * right is idempotence: running twice must not double the rows. It is done as
 * delete-then-insert inside a transaction, keyed on unique_key — the same
 * strategy dbt calls `delete+insert`. A bare INSERT would append, and an
 * INSERT OR REPLACE would depend on a unique index the model does not own.
 */
export function runModel(db, model, renderedSql, { fullRefresh = false } = {}) {
  const relation = relationFor(model);
  const started = Date.now();

  if (model.materialized === 'view') {
    dropRelation(db, relation);
    db.exec(`CREATE VIEW "${relation}" AS ${renderedSql}`);
    return finish('view', 'created');
  }

  if (model.materialized === 'table') {
    dropRelation(db, relation);
    db.exec(`CREATE TABLE "${relation}" AS ${renderedSql}`);
    return finish('table', 'rebuilt');
  }

  // Incremental.
  const present = exists(db, relation);
  const first = !present || fullRefresh;

  if (first) {
    dropRelation(db, relation);
    db.exec(`CREATE TABLE "${relation}" AS ${renderedSql}`);
    return finish('incremental', fullRefresh ? 'full refresh' : 'created');
  }

  const key = model.uniqueKey;
  db.exec('BEGIN');
  try {
    db.exec(`CREATE TEMP TABLE "__new" AS ${renderedSql}`);

    const incoming = db.prepare(`SELECT COUNT(*) AS n FROM "__new"`).get().n;
    const updated = db.prepare(
      `SELECT COUNT(*) AS n FROM "${relation}" WHERE "${key}" IN (SELECT "${key}" FROM "__new")`,
    ).get().n;

    db.exec(`DELETE FROM "${relation}" WHERE "${key}" IN (SELECT "${key}" FROM "__new")`);
    db.exec(`INSERT INTO "${relation}" SELECT * FROM "__new"`);
    db.exec(`DROP TABLE "__new"`);
    db.exec('COMMIT');

    return finish('incremental', `merged ${incoming} row(s), ${updated} updated`, { incoming, updated });
  } catch (err) {
    db.exec('ROLLBACK');
    try { db.exec('DROP TABLE IF EXISTS "__new"'); } catch { /* already gone */ }
    throw new RunError(`Model "${model.name}" failed to merge: ${err.message}`);
  }

  function finish(kind, note, extra = {}) {
    const { n: rowCount } = db.prepare(`SELECT COUNT(*) AS n FROM "${relation}"`).get();
    return { relation, kind, note, rowCount, ms: Date.now() - started, ...extra };
  }
}

/**
 * The `is_incremental()` conditional, as dbt spells it.
 *
 *   {% if is_incremental() %}
 *     and ordered_on >= date((select max(ordered_on) from "fct_order_lines"), '-7 day')
 *   {% endif %}
 *
 * It must remove the TEXT, not substitute a truth value — and that is the
 * whole reason this function exists in this shape.
 *
 * The tempting version replaces `is_incremental()` with `1=0` and relies on
 * the database short-circuiting. It does not work: on the first build the
 * model's own table does not exist yet, and the subquery that reads it fails
 * when the statement is PREPARED, long before any row is evaluated. A
 * condition that is false at run time is still parsed at plan time.
 *
 * So the block is stripped outright, exactly as dbt's Jinja does.
 */
export function renderIncrementalMacro(sql, { isIncremental }) {
  const block = /\{%-?\s*if\s+(not\s+)?is_incremental\(\s*\)\s*-?%\}([\s\S]*?)\{%-?\s*endif\s*-?%\}/g;

  const rendered = sql.replace(block, (_match, negated, body) => {
    const wanted = negated ? !isIncremental : isIncremental;
    return wanted ? body : '';
  });

  // A bare call outside a block is a mistake worth naming rather than
  // silently leaving in the SQL for the database to choke on. Comments are
  // excluded from the check — these models explain the macro in prose, and a
  // guard that fires on its own documentation is worse than no guard.
  const withoutComments = rendered.replace(/--[^\n]*/g, '');
  if (/\bis_incremental\(\s*\)/.test(withoutComments)) {
    throw new RunError(
      'is_incremental() must be used inside a {% if is_incremental() %} … {% endif %} block. ' +
      'Used bare, the guarded SQL is still parsed on the first build, when the ' +
      "model's own table does not exist yet.",
    );
  }

  return rendered;
}

export const tableExists = exists;
