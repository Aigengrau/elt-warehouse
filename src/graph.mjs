/**
 * The model DAG.
 *
 * Models declare their dependencies the dbt way — by calling `ref('other')`
 * inside the SQL — rather than in a config file. That is the idea worth
 * copying: the dependency and the use of the dependency are the same piece of
 * text, so they cannot disagree. A separate `depends_on` list is a second
 * source of truth that drifts the first time somebody edits a query without
 * updating it.
 *
 * `source('schema', 'table')` marks a raw input, which gets the same treatment
 * except that nothing builds it.
 */

export const REF = /\bref\(\s*['"]([A-Za-z0-9_]+)['"]\s*\)/g;
export const SOURCE = /\bsource\(\s*['"]([A-Za-z0-9_]+)['"]\s*,\s*['"]([A-Za-z0-9_]+)['"]\s*\)/g;

export class GraphError extends Error {}

/** Extracts the refs and sources a model's SQL depends on. */
export function dependencies(sql) {
  const refs = [...sql.matchAll(REF)].map((m) => m[1]);
  const sources = [...sql.matchAll(SOURCE)].map((m) => `${m[1]}.${m[2]}`);
  return { refs: [...new Set(refs)], sources: [...new Set(sources)] };
}

/**
 * Replaces ref()/source() with real relation names.
 *
 * Done at run time rather than stored, so renaming a model is one file change.
 * Sources resolve to the seeded raw table; refs resolve to the model's own
 * relation.
 */
export function render(sql, { resolveRef, resolveSource }) {
  return sql
    .replace(REF, (_, name) => resolveRef(name))
    .replace(SOURCE, (_, schema, table) => resolveSource(schema, table));
}

/**
 * Topological sort — build order, plus the parallel-safe layering.
 *
 * Kahn's algorithm, by layers: everything in a layer has its dependencies
 * already built, so a layer could be executed concurrently. This engine runs
 * serially (SQLite has one writer), but reporting the layers is what makes the
 * DAG legible, and it is where real concurrency would attach.
 *
 * A cycle is reported with the models involved, not as "something went wrong".
 */
export function buildOrder(models) {
  const byName = new Map(models.map((m) => [m.name, m]));

  for (const model of models) {
    for (const ref of model.refs) {
      if (!byName.has(ref)) {
        throw new GraphError(
          `Model "${model.name}" refs "${ref}", which does not exist. ` +
          `Available: ${[...byName.keys()].sort().join(', ')}`,
        );
      }
      if (ref === model.name) throw new GraphError(`Model "${model.name}" refs itself.`);
    }
  }

  const indegree = new Map(models.map((m) => [m.name, m.refs.length]));
  const dependents = new Map(models.map((m) => [m.name, []]));
  for (const model of models) {
    for (const ref of model.refs) dependents.get(ref).push(model.name);
  }

  const layers = [];
  let frontier = models.filter((m) => indegree.get(m.name) === 0).map((m) => m.name).sort();
  let placed = 0;

  while (frontier.length) {
    layers.push(frontier);
    placed += frontier.length;
    const next = [];
    for (const name of frontier) {
      for (const child of dependents.get(name)) {
        indegree.set(child, indegree.get(child) - 1);
        if (indegree.get(child) === 0) next.push(child);
      }
    }
    frontier = next.sort();
  }

  if (placed !== models.length) {
    const stuck = models.filter((m) => indegree.get(m.name) > 0).map((m) => m.name);
    throw new GraphError(
      `Dependency cycle between: ${stuck.sort().join(' → ')}. ` +
      `Models form a DAG; a cycle means one of these refs should be reversed.`,
    );
  }

  return { layers, order: layers.flat().map((name) => byName.get(name)) };
}

/**
 * Everything downstream of a model, transitively.
 *
 * This is what makes `--select name+` work, and it is the question that
 * actually matters in a warehouse: "if I change this, what breaks?" A lineage
 * graph nobody can query is decoration.
 */
export function descendants(models, name) {
  const dependents = new Map(models.map((m) => [m.name, []]));
  for (const model of models) {
    for (const ref of model.refs) dependents.get(ref)?.push(model.name);
  }
  const seen = new Set();
  const queue = [...(dependents.get(name) ?? [])];
  while (queue.length) {
    const next = queue.shift();
    if (seen.has(next)) continue;
    seen.add(next);
    queue.push(...(dependents.get(next) ?? []));
  }
  return [...seen].sort();
}

/** Everything a model depends on, transitively. */
export function ancestors(models, name) {
  const byName = new Map(models.map((m) => [m.name, m]));
  const seen = new Set();
  const queue = [...(byName.get(name)?.refs ?? [])];
  while (queue.length) {
    const next = queue.shift();
    if (seen.has(next)) continue;
    seen.add(next);
    queue.push(...(byName.get(next)?.refs ?? []));
  }
  return [...seen].sort();
}

/** An ASCII lineage tree, for the CLI and the README. */
export function lineage(models, name, { depth = 0, seen = new Set() } = {}) {
  const byName = new Map(models.map((m) => [m.name, m]));
  const model = byName.get(name);
  if (!model) return `${'  '.repeat(depth)}${name} (missing)\n`;

  const pad = '  '.repeat(depth);
  let out = `${pad}${depth ? '└─ ' : ''}${model.name}  [${model.materialized}]\n`;
  if (seen.has(name)) return `${pad}${depth ? '└─ ' : ''}${model.name} (already shown)\n`;
  seen.add(name);

  for (const source of model.sources) out += `${'  '.repeat(depth + 1)}└─ ${source}  [source]\n`;
  for (const ref of model.refs) out += lineage(models, ref, { depth: depth + 1, seen });
  return out;
}
