/**
 * Loads the project from disk: seeds, models, and the schema.yml metadata.
 *
 * The layer a model belongs to comes from its directory, not from a config
 * entry. staging/ → intermediate/ → marts/ is a convention worth enforcing
 * structurally, because the one rule that keeps a warehouse navigable is that
 * dependencies only ever point backwards through those layers. `checkLayering`
 * below enforces exactly that, and it is the test I would most want in a real
 * project — it is the difference between a warehouse and a pile of SQL.
 */

import { readdir, readFile } from 'node:fs/promises';
import { join, basename, extname } from 'node:path';
import { parse as parseYaml } from './yaml.mjs';
import { dependencies } from './graph.mjs';

export const LAYERS = ['staging', 'intermediate', 'marts'];

export class ProjectError extends Error {}

/** Default materialisation per layer: cheap views early, stored tables late. */
const DEFAULT_MATERIALIZED = { staging: 'view', intermediate: 'view', marts: 'table' };

async function listFiles(dir, ext) {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((e) => e.isFile() && extname(e.name) === ext)
      .map((e) => join(dir, e.name))
      .sort();
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

export async function loadProject(root) {
  /* ── Seeds: the raw landing zone ─────────────────────────────────────── */
  const seeds = [];
  for (const file of await listFiles(join(root, 'seeds'), '.csv')) {
    const name = basename(file, '.csv');
    seeds.push({ name, file, text: await readFile(file, 'utf8') });
  }

  /* ── Models ──────────────────────────────────────────────────────────── */
  const models = [];
  for (const layer of LAYERS) {
    for (const file of await listFiles(join(root, 'models', layer), '.sql')) {
      const name = basename(file, '.sql');
      const sql = await readFile(file, 'utf8');
      const { refs, sources } = dependencies(sql);

      models.push({
        name, layer, file, sql, refs, sources,
        ...parseConfig(sql, layer, name),
      });
    }
  }

  const names = models.map((m) => m.name);
  const duplicate = names.find((n, i) => names.indexOf(n) !== i);
  if (duplicate) throw new ProjectError(`Two models are both called "${duplicate}".`);

  /* ── schema.yml: tests, descriptions, source freshness ───────────────── */
  const schema = await loadSchema(root);
  attachSchema(models, seeds, schema);

  return { root, seeds, models, schema };
}

/**
 * Per-model config, written as a leading SQL comment.
 *
 *   -- materialized: incremental
 *   -- unique_key: order_id
 *
 * It lives in the file it configures rather than in a central YAML, for the
 * same reason refs live in the query: one place to change, nothing to keep in
 * step.
 */
function parseConfig(sql, layer, name) {
  const header = sql.split(/\n\s*\n/)[0];
  const read = (key) => {
    const match = header.match(new RegExp(`^\\s*--\\s*${key}\\s*:\\s*(.+)$`, 'm'));
    return match ? match[1].trim() : null;
  };

  const materialized = read('materialized') ?? DEFAULT_MATERIALIZED[layer];
  if (!['view', 'table', 'incremental'].includes(materialized)) {
    throw new ProjectError(`Model "${name}": unknown materialized "${materialized}".`);
  }

  const uniqueKey = read('unique_key');
  if (materialized === 'incremental' && !uniqueKey) {
    // An incremental model without a key cannot merge, only append — and
    // appending on a re-run silently doubles the rows.
    throw new ProjectError(
      `Model "${name}" is incremental but declares no unique_key. ` +
      `Without one a re-run duplicates rows instead of updating them.`,
    );
  }

  return {
    materialized,
    uniqueKey,
    description: read('description'),
    isIncremental: materialized === 'incremental',
  };
}

async function loadSchema(root) {
  const merged = { models: [], sources: [], seeds: [] };

  const files = [
    join(root, 'models', 'schema.yml'),
    ...LAYERS.map((l) => join(root, 'models', l, 'schema.yml')),
  ];

  for (const file of files) {
    let text;
    try {
      text = await readFile(file, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      throw err;
    }
    let parsed;
    try {
      parsed = parseYaml(text);
    } catch (err) {
      throw new ProjectError(`${file}: ${err.message}`);
    }
    for (const key of ['models', 'sources', 'seeds']) {
      if (Array.isArray(parsed?.[key])) merged[key].push(...parsed[key]);
    }
  }

  return merged;
}

function attachSchema(models, seeds, schema) {
  const byName = new Map(models.map((m) => [m.name, m]));

  for (const entry of schema.models) {
    const model = byName.get(entry.name);
    if (!model) {
      // A test on a model that no longer exists would otherwise pass forever
      // by never running — the worst failure mode a test can have.
      throw new ProjectError(
        `schema.yml describes model "${entry.name}", which has no .sql file. ` +
        `Its tests would silently never run.`,
      );
    }
    model.description ??= entry.description ?? null;
    model.columns = entry.columns ?? [];
    model.modelTests = entry.tests ?? [];
  }

  for (const model of models) {
    model.columns ??= [];
    model.modelTests ??= [];
  }

  const seedByName = new Map(seeds.map((s) => [s.name, s]));
  for (const source of schema.sources) {
    for (const table of source.tables ?? []) {
      const seed = seedByName.get(table.name);
      if (!seed) {
        throw new ProjectError(
          `schema.yml declares source ${source.name}.${table.name}, but seeds/${table.name}.csv is missing.`,
        );
      }
      seed.sourceSchema = source.name;
      seed.freshness = table.freshness ?? null;
      seed.loadedAtField = table.loaded_at_field ?? null;
      seed.columns = table.columns ?? [];
    }
  }
}

/**
 * Enforces the layering rule.
 *
 * staging reads only sources. intermediate reads staging or intermediate.
 * marts read anything except sources directly. Violations are reported rather
 * than tolerated, because "a mart that reads a raw table" is how a warehouse
 * stops being one: the cleaning that staging exists to do gets skipped, and
 * the same raw quirk ends up handled three different ways in three marts.
 */
export function checkLayering(models) {
  const byName = new Map(models.map((m) => [m.name, m]));
  const allowed = {
    staging: [],
    intermediate: ['staging', 'intermediate'],
    marts: ['staging', 'intermediate', 'marts'],
  };

  const problems = [];
  for (const model of models) {
    if (model.layer === 'staging' && model.refs.length) {
      problems.push(`${model.name} (staging) refs ${model.refs.join(', ')} — staging reads sources only.`);
    }
    if (model.layer !== 'staging' && model.sources.length) {
      problems.push(
        `${model.name} (${model.layer}) reads source ${model.sources.join(', ')} directly — ` +
        `raw tables belong behind a staging model.`,
      );
    }
    for (const ref of model.refs) {
      const upstream = byName.get(ref);
      if (upstream && !allowed[model.layer].includes(upstream.layer)) {
        problems.push(`${model.name} (${model.layer}) refs ${ref} (${upstream.layer}) — not allowed.`);
      }
    }
  }
  return problems;
}
