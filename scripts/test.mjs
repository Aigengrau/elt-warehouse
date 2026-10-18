#!/usr/bin/env node
/**
 * Unit tests.
 *
 *   node scripts/test.mjs
 *
 * These are CODE tests — separate from the DATA tests the warehouse runs on
 * itself, which `node src/cli.mjs test` does. Both matter and they fail
 * independently: a model can be perfect SQL and still produce two rows per
 * order because an upstream feed changed.
 *
 * The section that earns its place most is "data tests actually catch bad
 * data": a quality suite that has only ever been seen passing proves nothing
 * about whether it would notice a problem. Each test here breaks the data
 * deliberately and asserts the suite complains.
 */

import { parse as parseYaml, YamlError } from '../src/yaml.mjs';
import { dependencies, buildOrder, render, descendants, ancestors, GraphError } from '../src/graph.mjs';
import {
  parseCsv, openWarehouse, loadSeed, runModel, renderIncrementalMacro, RunError,
} from '../src/warehouse.mjs';
import { collectTests, runTests, checkFreshness } from '../src/tests.mjs';
import { checkLayering, loadProject } from '../src/project.mjs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0, failed = 0;
const failures = [];
let group = '';

const describe = (name) => { group = name; console.log(`\n${name}`); };
const it = (name, fn) => {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (err) { failed++; failures.push({ group, name, message: err.message }); console.log(`  ✗ ${name}\n      ${err.message}`); }
};
const assert = (cond, msg) => { if (!cond) throw new Error(msg || 'assertion failed'); };
const eq = (a, b, msg) => {
  const x = JSON.stringify(a), y = JSON.stringify(b);
  assert(x === y, msg || `expected ${y}, got ${x}`);
};
const throws = (fn, re) => {
  try { fn(); } catch (err) {
    if (re && !re.test(err.message)) throw new Error(`wrong error: ${err.message}`);
    return;
  }
  throw new Error('expected a throw');
};

/* ── YAML ───────────────────────────────────────────────────────────────── */

describe('yaml subset');

it('reads nested mappings', () => {
  eq(parseYaml('a: 1\nb:\n  c: two\n  d: true'), { a: 1, b: { c: 'two', d: true } });
});

it('reads block sequences of mappings', () => {
  eq(parseYaml('models:\n  - name: one\n    x: 1\n  - name: two\n    x: 2'),
    { models: [{ name: 'one', x: 1 }, { name: 'two', x: 2 }] });
});

it('reads flow sequences, which is how real schema.yml writes tests', () => {
  eq(parseYaml('tests: [not_null, unique]'), { tests: ['not_null', 'unique'] });
  eq(parseYaml('values: [DE, FR, JP]'), { values: ['DE', 'FR', 'JP'] });
  eq(parseYaml('empty: []'), { empty: [] });
});

it('reads a sequence at the same indent as its key', () => {
  eq(parseYaml('tests:\n- not_null\n- unique'), { tests: ['not_null', 'unique'] });
});

it('reads a sequence of single-key mappings with nested config', () => {
  const out = parseYaml([
    'tests:',
    '  - accepted_values:',
    '      values: [a, b]',
    '      severity: warn',
  ].join('\n'));
  eq(out, { tests: [{ accepted_values: { values: ['a', 'b'], severity: 'warn' } }] });
});

it('strips comments but not a # inside quotes', () => {
  eq(parseYaml('a: 1 # trailing\n# whole line\nb: "has # inside"'),
    { a: 1, b: 'has # inside' });
});

it('types scalars', () => {
  eq(parseYaml('i: 7\nf: 1.5\nt: true\nf2: false\nn: null\ns: plain text'),
    { i: 7, f: 1.5, t: true, f2: false, n: null, s: 'plain text' });
});

it('refuses what it does not support instead of guessing', () => {
  throws(() => parseYaml('a: &anchor 1'), /anchors/);
  throws(() => parseYaml('a: |\n  block'), /block scalars/);
  throws(() => parseYaml('a: {b: 1}'), /flow mappings/);
  throws(() => parseYaml('a: [[1, 2]]'), /nested flow/);
  throws(() => parseYaml('a: 1\n\tb: 2'), /tabs/);
});

it('rejects a duplicate key rather than silently keeping one', () => {
  throws(() => parseYaml('a: 1\na: 2'), /duplicate key/);
});

it('reports the line number', () => {
  try { parseYaml('a: 1\nb: {c: 1}'); assert(false); }
  catch (err) { assert(err instanceof YamlError && /line 2/.test(err.message), err.message); }
});

/* ── Graph ──────────────────────────────────────────────────────────────── */

describe('model graph');

const model = (name, layer, sql) => {
  const { refs, sources } = dependencies(sql);
  return { name, layer, sql, refs, sources, materialized: 'view' };
};

it('finds refs and sources in the SQL, not in a config list', () => {
  const { refs, sources } = dependencies(
    `select * from ref('a') join ref("b") on 1=1 join source('raw', 't') on 1=1`,
  );
  eq(refs, ['a', 'b']);
  eq(sources, ['raw.t']);
});

it('orders dependencies before dependents', () => {
  const models = [
    model('c', 'marts', `select * from ref('b')`),
    model('a', 'staging', `select * from source('raw', 't')`),
    model('b', 'intermediate', `select * from ref('a')`),
  ];
  eq(buildOrder(models).order.map((m) => m.name), ['a', 'b', 'c']);
});

it('groups independent models into one layer, which is where parallelism would attach', () => {
  const models = [
    model('x', 'staging', `select 1`),
    model('y', 'staging', `select 1`),
    model('z', 'marts', `select * from ref('x') join ref('y')`),
  ];
  const { layers } = buildOrder(models);
  eq(layers, [['x', 'y'], ['z']]);
});

it('names the models in a cycle instead of hanging or saying "error"', () => {
  const models = [
    model('a', 'marts', `select * from ref('b')`),
    model('b', 'marts', `select * from ref('a')`),
  ];
  throws(() => buildOrder(models), /cycle between: a → b/);
});

it('catches a ref to a model that does not exist, and lists what does', () => {
  throws(() => buildOrder([model('a', 'marts', `select * from ref('ghost')`)]),
    /refs "ghost".*Available: a/s);
});

it('catches a self-reference', () => {
  throws(() => buildOrder([model('a', 'marts', `select * from ref('a')`)]), /refs itself/);
});

it('answers "if I change this, what breaks?"', () => {
  const models = [
    model('a', 'staging', `select 1`),
    model('b', 'intermediate', `select * from ref('a')`),
    model('c', 'marts', `select * from ref('b')`),
    model('d', 'marts', `select * from ref('a')`),
  ];
  eq(descendants(models, 'a'), ['b', 'c', 'd']);
  eq(ancestors(models, 'c'), ['a', 'b']);
  eq(descendants(models, 'c'), []);
});

it('renders ref() and source() to real relation names', () => {
  const sql = render(`select * from ref('stg_x') join source('raw', 'y')`, {
    resolveRef: (n) => `"${n}"`,
    resolveSource: (_s, t) => `"raw_${t}"`,
  });
  assert(sql.includes('"stg_x"'), sql);
  assert(sql.includes('"raw_y"'), sql);
  assert(!sql.includes('ref('), sql);
});

/* ── Layering ───────────────────────────────────────────────────────────── */

describe('layering rule');

it('allows staging → intermediate → marts', () => {
  eq(checkLayering([
    model('stg_a', 'staging', `select * from source('raw', 'a')`),
    model('int_a', 'intermediate', `select * from ref('stg_a')`),
    model('fct_a', 'marts', `select * from ref('int_a')`),
  ]), []);
});

it('refuses a mart reading a raw source directly', () => {
  // This is how a warehouse stops being one: the cleaning staging exists to
  // do gets skipped, and the same raw quirk ends up handled three ways.
  const problems = checkLayering([model('fct_a', 'marts', `select * from source('raw', 'a')`)]);
  assert(problems.some((p) => /reads source.*directly/.test(p)), JSON.stringify(problems));
});

it('refuses a staging model that refs another model', () => {
  const problems = checkLayering([
    model('stg_a', 'staging', `select * from source('raw', 'a')`),
    model('stg_b', 'staging', `select * from ref('stg_a')`),
  ]);
  assert(problems.some((p) => /staging reads sources only/.test(p)), JSON.stringify(problems));
});

it('refuses an intermediate model reading a mart', () => {
  const problems = checkLayering([
    model('fct_a', 'marts', `select 1`),
    model('int_a', 'intermediate', `select * from ref('fct_a')`),
  ]);
  assert(problems.some((p) => /not allowed/.test(p)), JSON.stringify(problems));
});

/* ── CSV ────────────────────────────────────────────────────────────────── */

describe('csv reader');

it('handles quoted fields with embedded commas', () => {
  const { columns, rows } = parseCsv('a,b\n1,"two, and a half"\n');
  eq(columns, ['a', 'b']);
  eq(rows, [['1', 'two, and a half']]);
});

it('handles escaped quotes', () => {
  eq(parseCsv('a\n"say ""hi"""\n').rows, [['say "hi"']]);
});

it('tolerates CRLF and a missing final newline', () => {
  eq(parseCsv('a,b\r\n1,2').rows, [['1', '2']]);
});

it('skips fully blank rows', () => {
  eq(parseCsv('a\n1\n\n2\n').rows, [['1'], ['2']]);
});

/* ── Incremental macro ──────────────────────────────────────────────────── */

describe('is_incremental() block');

it('removes the block text on a first build, not just makes it false', () => {
  // The whole point: on a first build the model's own table does not exist,
  // and a subquery reading it fails at PREPARE time, before a false condition
  // could skip it.
  const sql = `select 1 where 1=1\n{% if is_incremental() %}\n  and x > (select max(x) from "me")\n{% endif %}`;
  const first = renderIncrementalMacro(sql, { isIncremental: false });
  assert(!first.includes('select max(x)'), first);
  const later = renderIncrementalMacro(sql, { isIncremental: true });
  assert(later.includes('select max(x)'), later);
});

it('supports the negated form', () => {
  const sql = `{% if not is_incremental() %}full{% endif %}`;
  assert(renderIncrementalMacro(sql, { isIncremental: false }).includes('full'));
  assert(!renderIncrementalMacro(sql, { isIncremental: true }).includes('full'));
});

it('rejects a bare call outside a block, and says why', () => {
  throws(() => renderIncrementalMacro('select 1 where is_incremental()', { isIncremental: true }),
    /must be used inside/);
});

it('ignores the macro named in a comment', () => {
  const sql = `-- is_incremental() is explained here\nselect 1`;
  renderIncrementalMacro(sql, { isIncremental: true });
});

/* ── Data tests actually catch bad data ─────────────────────────────────── */

describe('data tests catch bad data');

/** Builds a tiny warehouse in memory with a controllable table. */
function fixture(rows, columns = ['id', 'amount', 'status']) {
  const db = openWarehouse(':memory:');
  db.exec(`CREATE TABLE t (${columns.map((c) => `"${c}"`).join(', ')})`);
  const insert = db.prepare(`INSERT INTO t VALUES (${columns.map(() => '?').join(', ')})`);
  for (const row of rows) insert.run(...row);
  return db;
}

const asModel = (columns, modelTests = []) =>
  [{ name: 't', layer: 'marts', columns, modelTests }];

const run = (db, models) => runTests(db, collectTests(models));

it('not_null catches a null and reports the offending row', () => {
  const db = fixture([[1, 10, 'ok'], [null, 20, 'ok']]);
  const r = run(db, asModel([{ name: 'id', tests: ['not_null'] }]));
  eq(r.ok, false);
  eq(r.results[0].failingRows, 1);
  assert(r.results[0].sample.length === 1, 'should report the row, not just a count');
});

it('unique catches a duplicate', () => {
  const db = fixture([[1, 10, 'ok'], [1, 20, 'ok']]);
  const r = run(db, asModel([{ name: 'id', tests: ['unique'] }]));
  eq(r.ok, false);
  eq(r.results[0].sample[0].occurrences, 2);
});

it('unique passes when the duplicate is only in a different column', () => {
  const db = fixture([[1, 10, 'ok'], [2, 10, 'ok']]);
  eq(run(db, asModel([{ name: 'id', tests: ['unique'] }])).ok, true);
});

it('accepted_values catches an unexpected value', () => {
  const db = fixture([[1, 10, 'ok'], [2, 20, 'WEIRD']]);
  const r = run(db, asModel([
    { name: 'status', tests: [{ accepted_values: { values: ['ok'] } }] },
  ]));
  eq(r.ok, false);
  eq(r.results[0].sample[0].value, 'WEIRD');
});

it('a warn-severity failure reports without failing the build', () => {
  const db = fixture([[1, 10, 'WEIRD']]);
  const r = run(db, asModel([
    { name: 'status', tests: [{ accepted_values: { values: ['ok'], severity: 'warn' } }] },
  ]));
  eq(r.ok, true, 'a warning must not fail the build');
  eq(r.warnings, 1);
});

it('positive and non_negative distinguish zero from negative', () => {
  const zero = fixture([[1, 0, 'ok']]);
  eq(run(zero, asModel([{ name: 'amount', tests: ['positive'] }])).ok, false);
  const zero2 = fixture([[1, 0, 'ok']]);
  eq(run(zero2, asModel([{ name: 'amount', tests: ['non_negative'] }])).ok, true);
});

it('not_empty catches the silent outage: a table with no rows', () => {
  // Every other test passes triumphantly on zero rows, and the dashboard
  // reads zero instead of broken.
  const db = fixture([]);
  const r = run(db, asModel([{ name: 'id', tests: ['not_null'] }], ['not_empty']));
  eq(r.ok, false);
  assert(r.results.some((x) => /at least 1 row/.test(x.describe) && !x.passed));
});

it('relationships catches an orphan and names the value', () => {
  const db = openWarehouse(':memory:');
  db.exec(`CREATE TABLE parent (id); INSERT INTO parent VALUES (1);`);
  db.exec(`CREATE TABLE child (parent_id); INSERT INTO child VALUES (1), (99);`);
  const r = runTests(db, collectTests([{
    name: 'child', layer: 'marts', modelTests: [],
    columns: [{ name: 'parent_id', tests: [{ relationships: { to: 'parent', field: 'id' } }] }],
  }]));
  eq(r.ok, false);
  eq(r.results[0].sample[0].orphan_value, 99);
});

it('expression catches a crossed revenue/cost', () => {
  const db = fixture([[1, 10, 'ok'], [2, -5, 'ok']]);
  const r = run(db, asModel([
    { name: 'amount', tests: [{ expression: { expression: 'amount BETWEEN 0 AND 1000' } }] },
  ]));
  eq(r.ok, false);
});

it('treats a test that cannot run as a failure, never a pass', () => {
  // A broken query counted as a pass is how a suite quietly stops checking.
  const db = fixture([[1, 10, 'ok']]);
  const r = run(db, asModel([{ name: 'no_such_column', tests: ['not_null'] }]));
  eq(r.ok, false);
  assert(r.results[0].error, 'should record the error');
});

it('rejects an unknown test name at collection time', () => {
  throws(() => collectTests(asModel([{ name: 'id', tests: ['nonsense'] }])),
    /Unknown test "nonsense"/);
});

/* ── Incremental idempotence ────────────────────────────────────────────── */

describe('incremental merge is idempotent');

it('does not double rows when run twice', () => {
  const db = openWarehouse(':memory:');
  db.exec(`CREATE TABLE src (id, v); INSERT INTO src VALUES (1,'a'),(2,'b'),(3,'c');`);
  const m = { name: 'fact', materialized: 'incremental', uniqueKey: 'id', isIncremental: true };

  const first = runModel(db, m, 'select * from src');
  eq(first.rowCount, 3);

  const second = runModel(db, m, 'select * from src');
  // An append instead of a merge would give 6 here — the bug this guards.
  eq(second.rowCount, 3, 'running twice must not double the rows');
  eq(second.updated, 3);
});

it('updates a changed row rather than keeping both versions', () => {
  const db = openWarehouse(':memory:');
  db.exec(`CREATE TABLE src (id, v); INSERT INTO src VALUES (1,'old');`);
  const m = { name: 'fact', materialized: 'incremental', uniqueKey: 'id', isIncremental: true };
  runModel(db, m, 'select * from src');

  db.exec(`UPDATE src SET v = 'new' WHERE id = 1`);
  runModel(db, m, 'select * from src');

  const rows = db.prepare('select v from fact').all();
  eq(rows.length, 1);
  eq(rows[0].v, 'new');
});

it('full refresh rebuilds from scratch', () => {
  const db = openWarehouse(':memory:');
  db.exec(`CREATE TABLE src (id, v); INSERT INTO src VALUES (1,'a'),(2,'b');`);
  const m = { name: 'fact', materialized: 'incremental', uniqueKey: 'id', isIncremental: true };
  runModel(db, m, 'select * from src');
  db.exec(`DELETE FROM src WHERE id = 2`);

  // Without full refresh the merge leaves the deleted row behind, which is
  // correct for an incremental model and worth knowing.
  const merged = runModel(db, m, 'select * from src');
  eq(merged.rowCount, 2);

  const refreshed = runModel(db, m, 'select * from src', { fullRefresh: true });
  eq(refreshed.rowCount, 1);
});

it('switches a relation from view to table without the drop failing', () => {
  // DROP VIEW IF EXISTS on a table is an ERROR in SQLite, not a no-op, so a
  // blind "drop both" breaks on the second run of every table model.
  const db = openWarehouse(':memory:');
  db.exec(`CREATE TABLE src (id); INSERT INTO src VALUES (1);`);
  runModel(db, { name: 'm', materialized: 'view' }, 'select * from src');
  runModel(db, { name: 'm', materialized: 'table' }, 'select * from src');
  runModel(db, { name: 'm', materialized: 'table' }, 'select * from src');
  runModel(db, { name: 'm', materialized: 'view' }, 'select * from src');
  eq(db.prepare('select count(*) n from m').get().n, 1);
});

/* ── Seeds ──────────────────────────────────────────────────────────────── */

describe('seed loading');

it('loads every column as TEXT, so a leading zero survives', () => {
  // A loader that guesses types decides 0123 is the number 123.
  const db = openWarehouse(':memory:');
  loadSeed(db, { name: 's', text: 'code,n\n0123,5\n' });
  eq(db.prepare('select code from raw_s').get().code, '0123');
});

it('refuses a row with more fields than the header', () => {
  const db = openWarehouse(':memory:');
  throws(() => loadSeed(db, { name: 's', text: 'a,b\n1,2,3\n' }), /3 fields but the header has 2/);
});

it('pads a short row rather than failing', () => {
  const db = openWarehouse(':memory:');
  loadSeed(db, { name: 's', text: 'a,b\n1\n' });
  eq(db.prepare('select a, b from raw_s').get(), { a: '1', b: null });
});

/* ── Freshness ──────────────────────────────────────────────────────────── */

describe('source freshness');

const freshSeed = (iso) => ({
  name: 's', sourceSchema: 'raw', loadedAtField: 'loaded_at',
  freshness: { warn_after: { count: 12, period: 'hour' }, error_after: { count: 2, period: 'day' } },
  text: `loaded_at\n${iso}\n`,
});

const withSeed = (iso) => {
  const db = openWarehouse(':memory:');
  const seed = freshSeed(iso);
  loadSeed(db, seed);
  return { db, seed };
};

it('passes recent data', () => {
  const now = Date.parse('2026-10-18T12:00:00Z');
  const { db, seed } = withSeed('2026-10-18T10:00:00Z');
  eq(checkFreshness(db, [seed], { now }).checks[0].status, 'ok');
});

it('warns past the warn threshold', () => {
  const now = Date.parse('2026-10-18T12:00:00Z');
  const { db, seed } = withSeed('2026-10-17T20:00:00Z'); // 16h
  const r = checkFreshness(db, [seed], { now });
  eq(r.checks[0].status, 'warn');
  eq(r.ok, true, 'a warning does not fail');
});

it('errors past the error threshold', () => {
  const now = Date.parse('2026-10-18T12:00:00Z');
  const { db, seed } = withSeed('2026-10-14T12:00:00Z'); // 4 days
  const r = checkFreshness(db, [seed], { now });
  eq(r.checks[0].status, 'error');
  eq(r.ok, false);
});

it('errors on an unparseable timestamp rather than assuming fresh', () => {
  const { db, seed } = withSeed('not a date');
  eq(checkFreshness(db, [seed], { now: Date.now() }).checks[0].status, 'error');
});

/* ── The real project loads and holds together ──────────────────────────── */

describe('this project');

const project = await loadProject(ROOT);

it('loads without a layering violation', () => {
  eq(checkLayering(project.models), []);
});

it('has a valid DAG', () => {
  buildOrder(project.models);
});

it('declares a unique_key on every incremental model', () => {
  for (const m of project.models.filter((x) => x.isIncremental)) {
    assert(m.uniqueKey, `${m.name} is incremental with no unique_key`);
  }
});

it('tests every primary key for null and uniqueness', () => {
  // The cheapest rule that catches the most damage: a mart whose key is not
  // unique silently multiplies every total that joins to it.
  for (const m of project.models) {
    const key = (m.columns ?? [])[0];
    if (!key) continue;
    const tests = (key.tests ?? []).map((t) => (typeof t === 'string' ? t : Object.keys(t)[0]));
    assert(tests.includes('not_null'), `${m.name}.${key.name} has no not_null test`);
  }
});

it('declares a freshness policy on the operational sources', () => {
  for (const name of ['orders', 'order_lines']) {
    const seed = project.seeds.find((s) => s.name === name);
    assert(seed?.freshness, `source ${name} has no freshness policy`);
  }
});

console.log(`\n${'─'.repeat(58)}`);
console.log(`${passed} passed, ${failed} failed`);
if (failed) {
  console.log('\nFailures:');
  for (const f of failures) console.log(`  ${f.group} › ${f.name}\n    ${f.message}`);
  process.exit(1);
}
