#!/usr/bin/env node
/**
 * The CLI.
 *
 *   node src/cli.mjs build                 seed, build every model, run tests
 *   node src/cli.mjs build --select fct_daily_sales+     that model and downstream
 *   node src/cli.mjs build --full-refresh  rebuild incremental models from scratch
 *   node src/cli.mjs test                  tests only, against the existing warehouse
 *   node src/cli.mjs lineage dim_customer  what it depends on
 *   node src/cli.mjs docs                  the model catalogue
 *   node src/cli.mjs freshness             how old each source is
 *
 * `--select` takes dbt's graph operators, because they are the thing that
 * makes a warehouse workable at size: `name` alone, `name+` for it and
 * everything downstream, `+name` for it and everything upstream.
 */

import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { loadProject, checkLayering } from './project.mjs';
import { buildOrder, render, descendants, ancestors, lineage } from './graph.mjs';
import {
  openWarehouse, loadSeed, runModel, renderIncrementalMacro, relationFor,
  tableExists, RAW_PREFIX,
} from './warehouse.mjs';
import { collectTests, runTests, checkFreshness } from './tests.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_DB = join(ROOT, 'warehouse.db');

const C = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  ok: (s) => `\x1b[32m${s}\x1b[0m`,
  warn: (s) => `\x1b[33m${s}\x1b[0m`,
  bad: (s) => `\x1b[31m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
};

function parseArgs(argv) {
  const out = { command: argv[0] ?? 'build', select: null, fullRefresh: false, db: DEFAULT_DB, args: [] };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--select' || a === '-s') out.select = argv[++i];
    else if (a === '--full-refresh') out.fullRefresh = true;
    else if (a === '--db') out.db = argv[++i];
    else if (a === '--memory') out.db = ':memory:';
    else out.args.push(a);
  }
  return out;
}

/** Resolves a --select expression into the set of models to build. */
function selectModels(models, expression) {
  if (!expression) return models;

  const chosen = new Set();
  for (const part of expression.split(/[,\s]+/).filter(Boolean)) {
    const downstream = part.endsWith('+');
    const upstream = part.startsWith('+');
    const name = part.replace(/^\+/, '').replace(/\+$/, '');

    if (!models.some((m) => m.name === name)) {
      throw new Error(`--select names "${name}", which is not a model.`);
    }
    chosen.add(name);
    if (downstream) for (const d of descendants(models, name)) chosen.add(d);
    if (upstream) for (const a of ancestors(models, name)) chosen.add(a);
  }

  // Keep topological order; a selection is a filter, never a reordering.
  return models.filter((m) => chosen.has(m.name));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const project = await loadProject(ROOT);

  const layering = checkLayering(project.models);
  if (layering.length) {
    console.error(C.bad('\nLayering violations:'));
    for (const problem of layering) console.error(`  ✗ ${problem}`);
    console.error(C.dim('\nstaging reads sources · intermediate reads staging · marts read models.\n'));
    process.exit(1);
  }

  const { order, layers } = buildOrder(project.models);

  switch (opts.command) {
    case 'build': return build(project, order, layers, opts);
    case 'test': return testOnly(project, opts);
    case 'lineage': return showLineage(project, opts);
    case 'docs': return docs(project, order, layers);
    case 'freshness': return freshness(project, opts);
    default:
      console.error(`Unknown command "${opts.command}". Try: build, test, lineage, docs, freshness`);
      process.exit(2);
  }
}

/* ── build ──────────────────────────────────────────────────────────────── */

function build(project, order, layers, opts) {
  const db = openWarehouse(opts.db);
  const started = Date.now();

  console.log(C.bold(`\nelt-warehouse → ${opts.db === ':memory:' ? 'in memory' : opts.db}`));

  console.log(C.bold('\nseeds'));
  for (const seed of project.seeds) {
    const { table, rowCount } = loadSeed(db, seed);
    console.log(`  ${C.ok('✓')} ${table.padEnd(26)} ${String(rowCount).padStart(5)} rows`);
  }

  const selected = selectModels(order, opts.select);
  if (opts.select) {
    console.log(C.dim(`\nselected ${selected.length} of ${order.length} models (${opts.select})`));
  }

  console.log(C.bold('\nmodels'));
  const selectedNames = new Set(selected.map((m) => m.name));
  let layerIndex = 0;

  for (const layer of layers) {
    const inLayer = layer.filter((n) => selectedNames.has(n));
    if (!inLayer.length) continue;
    layerIndex++;
    // Everything in a layer has its dependencies built, so these could run
    // concurrently. SQLite has a single writer, so this engine runs them in
    // sequence — but the layering is where parallelism would attach.
    console.log(C.dim(`  layer ${layerIndex}${inLayer.length > 1 ? ` · ${inLayer.length} models, no interdependency` : ''}`));

    for (const name of inLayer) {
      const model = selected.find((m) => m.name === name);
      try {
        const result = runOne(db, model, opts);
        console.log(
          `    ${C.ok('✓')} ${model.name.padEnd(28)} ${result.kind.padEnd(12)} ` +
          `${String(result.rowCount).padStart(5)} rows  ${C.dim(`${result.ms}ms  ${result.note}`)}`,
        );
      } catch (err) {
        console.error(`    ${C.bad('✗')} ${model.name}\n      ${err.message}`);
        process.exit(1);
      }
    }
  }

  const summary = runAllTests(db, project, selectedNames, opts.select);
  const elapsed = Date.now() - started;

  console.log(
    `\n${summary.ok ? C.ok('build passed') : C.bad('build FAILED')}` +
    ` · ${selected.length} models · ${summary.passed}/${summary.total} tests` +
    `${summary.warnings ? ` · ${C.warn(`${summary.warnings} warning(s)`)}` : ''}` +
    ` · ${elapsed}ms\n`,
  );

  db.close();
  process.exit(summary.ok ? 0 : 1);
}

function runOne(db, model, opts) {
  const relation = relationFor(model);
  const alreadyThere = Boolean(tableExists(db, relation));
  const isIncremental = model.isIncremental && alreadyThere && !opts.fullRefresh;

  const sql = renderIncrementalMacro(
    render(model.sql, {
      resolveRef: (name) => `"${name}"`,
      resolveSource: (_schema, table) => `"${RAW_PREFIX}${table}"`,
    }),
    { isIncremental },
  );

  return runModel(db, model, stripConfigComments(sql), { fullRefresh: opts.fullRefresh });
}

/** The leading `-- key: value` block is config, not SQL. */
const stripConfigComments = (sql) =>
  sql.replace(/^\s*(--\s*(materialized|unique_key|description)\s*:.*\n)+/i, '').trim();

/* ── test ───────────────────────────────────────────────────────────────── */

function runAllTests(db, project, selectedNames, hasSelection) {
  const relevant = project.models.filter((m) => !hasSelection || selectedNames.has(m.name));
  const tests = collectTests(relevant);

  console.log(C.bold('\ntests'));
  if (!tests.length) {
    console.log(C.dim('  (none defined)'));
    return { ok: true, total: 0, passed: 0, warnings: 0 };
  }

  const summary = runTests(db, tests);

  for (const r of summary.results) {
    if (r.passed) {
      console.log(`  ${C.ok('✓')} ${r.describe}`);
      continue;
    }
    const mark = r.severity === 'warn' ? C.warn('!') : C.bad('✗');
    const count = r.error ? 'could not run' : `${r.failingRows} failing row(s)`;
    console.log(`  ${mark} ${r.describe}  ${C.dim(count)}`);
    if (r.error) console.log(`      ${C.dim(r.error)}`);
    for (const row of r.sample) console.log(`      ${C.dim(JSON.stringify(row))}`);
  }

  return summary;
}

function testOnly(project, opts) {
  const db = openWarehouse(opts.db);
  const selected = selectModels(project.models, opts.select);
  const summary = runAllTests(db, project, new Set(selected.map((m) => m.name)), opts.select);
  console.log(`\n${summary.ok ? C.ok('tests passed') : C.bad('tests FAILED')} · ${summary.passed}/${summary.total}\n`);
  db.close();
  process.exit(summary.ok ? 0 : 1);
}

/* ── lineage / docs / freshness ─────────────────────────────────────────── */

function showLineage(project, opts) {
  const name = opts.args[0];
  if (!name) {
    console.error('Usage: lineage <model>');
    process.exit(2);
  }
  console.log(C.bold(`\nupstream of ${name}\n`));
  console.log(lineage(project.models, name));
  const down = descendants(project.models, name);
  console.log(C.bold('downstream'));
  console.log(down.length ? down.map((d) => `  → ${d}`).join('\n') : C.dim('  (nothing)'));
  console.log(`\n${C.dim('Change this model and the downstream list is what you have to re-test.')}\n`);
}

function docs(project, order, layers) {
  console.log(C.bold('\nmodel catalogue\n'));
  for (const layer of ['staging', 'intermediate', 'marts']) {
    const models = order.filter((m) => m.layer === layer);
    if (!models.length) continue;
    console.log(C.bold(`  ${layer}`));
    for (const m of models) {
      const tests = (m.modelTests?.length ?? 0) +
        (m.columns ?? []).reduce((n, c) => n + (c.tests?.length ?? 0), 0);
      console.log(`    ${m.name.padEnd(28)} ${C.dim(`${m.materialized.padEnd(12)} ${tests} test(s)`)}`);
      if (m.description) console.log(`      ${C.dim(m.description)}`);
      const deps = [...m.sources, ...m.refs];
      if (deps.length) console.log(`      ${C.dim(`← ${deps.join(', ')}`)}`);
    }
    console.log();
  }
  console.log(C.dim(`build order: ${layers.map((l) => l.join(' + ')).join('  →  ')}\n`));
}

function freshness(project, opts) {
  const db = openWarehouse(opts.db);
  const { checks, ok } = checkFreshness(db, project.seeds);

  console.log(C.bold('\nsource freshness\n'));
  if (!checks.length) console.log(C.dim('  no sources declare a freshness policy'));
  for (const c of checks) {
    const mark = c.status === 'ok' ? C.ok('✓') : c.status === 'warn' ? C.warn('!') : C.bad('✗');
    console.log(`  ${mark} ${c.source.padEnd(24)} ${c.message}`);
  }
  console.log(`\n${C.dim('A valid table that stopped updating passes every other test in the suite.')}\n`);

  db.close();
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error(`\n${C.bad('error')} ${err.message}\n`);
  process.exit(1);
});
