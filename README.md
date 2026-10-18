# elt-warehouse

A small analytics warehouse that builds itself, tests itself, and tells you
what breaks if you change a model.

```
$ node src/cli.mjs build

seeds
  ✓ raw_orders                      10 rows
  ✓ raw_order_lines                 19 rows
  …
models
  layer 1 · 5 models, no interdependency
    ✓ stg_customers              view             5 rows   2ms  created
    ✓ stg_orders                 view            10 rows   2ms  created
  layer 2
    ✓ int_order_lines_priced     view            18 rows   2ms  created
  layer 3 · 3 models, no interdependency
    ✓ dim_customer               table            5 rows  11ms  rebuilt
    ✓ fct_order_lines            incremental     18 rows   4ms  merged 7 row(s), 7 updated

tests
  ✓ stg_customers.customer_code is unique
  ✓ stg_order_lines.product_sku → stg_products.product_sku
  … 68 of them

build passed · 9 models · 68/68 tests · 102ms
```

No install, no account, no credentials:

```bash
node src/cli.mjs build      # seed, build, test
node scripts/test.mjs       # 57 unit tests
```

It runs on SQLite through Node's built-in `node:sqlite`, so a clean clone works
immediately. That is not what you would run in production — but the modelling,
the layering, the incremental logic and the tests are identical against
BigQuery, Snowflake or Postgres, and those are the parts worth looking at.

---

## It is a dbt-shaped project with the engine written out

The models, the `ref()` calls, the `schema.yml` tests and the `{% if
is_incremental() %}` blocks are the real dbt idiom — a data engineer reads them
without being told what they are. The engine underneath is ~700 lines of this
repository rather than a dependency.

I did it that way for two reasons. It runs from a clean clone with nothing
installed, which matters for something people are meant to *look* at. And a
dbt project that somebody configured shows that they can configure dbt; a DAG
resolver, a keyed incremental merge and a test compiler show what the tool is
doing and why those are the hard parts.

## Dependencies live in the query, not in a config file

```sql
select … from ref('stg_order_lines') l
join ref('stg_products') p on p.product_sku = l.product_sku
```

The dependency and the *use* of the dependency are the same piece of text, so
they cannot disagree. A separate `depends_on:` list is a second source of truth
that goes stale the first time somebody edits a query without updating it.

From that the engine derives the build order, the parallel-safe layers, and
the lineage:

```
$ node src/cli.mjs lineage fct_daily_sales

fct_daily_sales  [table]
  └─ int_order_lines_priced  [view]
    └─ stg_order_lines  [view]
      └─ erp.order_lines  [source]
    └─ stg_products  [view]
      └─ erp.products  [source]
```

`--select` takes dbt's graph operators, because they are what makes a
warehouse workable at size: `name` alone, `name+` for it and everything
downstream, `+name` for it and everything upstream.

```bash
node src/cli.mjs build --select stg_orders+     # 5 of 9 models, 40 of 68 tests
```

A cycle is reported with the models in it (`cycle between: a → b`), and a `ref`
to a model that does not exist lists the ones that do. "Something went wrong"
is not a useful thing for a build tool to say.

## The layering rule is enforced, not suggested

`staging → intermediate → marts`, and dependencies only point backwards.
`checkLayering()` fails the build on a violation.

This is the one rule that keeps a warehouse navigable, and the specific failure
it prevents is a mart reading a raw table: the cleaning that staging exists to
do gets skipped, and the same raw quirk ends up handled three different ways in
three different marts. By the time anyone notices, the three give three
different numbers.

## The raw data is deliberately dirty

Staging has real work to do, because the seeds contain what real feeds contain:

| In the raw data | What staging does |
|---|---|
| `CONFIRMED`, `confirmed`, `Shipped`, `" shipped "` | folds case and trims, so `accepted_values` means something |
| `CUST-0001` and `cust-0001` | uppercases the key before anything joins on it |
| `CUST-0005` twice, with two spellings of the name | deduplicates deterministically — longest name wins, so the mart is stable between runs |
| an order line with no SKU | dropped, and the drop is counted rather than silent |
| the same SKU twice on order 1004 at two agreed prices | **kept** — both lines are correct, and collapsing them loses real revenue |
| EUR, USD and GBP | converted to EUR *and* reported in the original currency |

Every column lands from CSV as `TEXT`, deliberately. A loader that guesses
types decides a leading-zero product code is the number `123`. Casting is
staging's job, where it is visible in SQL and can be tested.

## 68 data tests, and they are the deliverable

A unit test asks "is the code right". A data test asks "is the data right".
Both can fail independently — a model can be perfect SQL and still produce two
rows per order because an upstream feed started sending duplicates on Tuesday,
and nothing in a code suite will ever notice.

Every test compiles to a query returning the **offending rows**, not a boolean.
A test that returns a boolean tells you something is wrong; a test that returns
the rows tells you what to fix.

```
✗ dim_customer.customer_code is unique   2 failing row(s)
    {"value":"CUST-0005","occurrences":2}
```

Built in: `not_null`, `unique`, `accepted_values`, `relationships`, `positive`,
`non_negative`, `not_empty`, `expression`.

Three of those are worth singling out:

- **`not_empty`** is the one people forget, and it catches the worst outage. A
  pipeline whose source silently returned nothing produces an empty mart, every
  other test passes triumphantly on zero rows, and the dashboard reads *zero*
  instead of *broken*.
- **`relationships`** enforces referential integrity as a test rather than a
  constraint, so it reports every orphan instead of aborting on the first one.
- **`unique` on an incremental model's key** is what proves the merge is
  idempotent. An incremental model that appends instead of merging doubles its
  rows on the second run.

Severity is `error` or `warn`. Without that distinction everything becomes an
error, people start passing `--no-tests`, and the suite stops being run at all.
A new country appearing in `country_code` is a warning — the business opening a
market should tell someone to extend a list, not break the pipeline at 3am.

And a test that cannot *run* counts as a failure, never a pass. A broken query
treated as a pass is how a suite quietly stops checking anything.

## Source freshness is a separate question

```
$ node src/cli.mjs freshness
  ✓ erp.orders               2h old
  ! crm.customers           52h old, warn threshold 48h
```

Not "is this data valid" but "is this data recent". A perfectly valid table
that stopped updating three days ago passes every other test in this
repository, and is usually the actual incident.

## The incremental model, and the bug it is shaped around

`fct_order_lines` is incremental and merged on `order_line_id`.

```sql
where 1=1
{% if is_incremental() %}
  and ordered_on >= date((select max(ordered_on) from "fct_order_lines"), '-7 day')
{% endif %}
```

Three decisions in there, each from a real failure mode:

**The block removes the text; it does not evaluate to false.** The obvious
implementation substitutes `is_incremental()` with `1=0` and trusts the
database to short-circuit. It does not work: on the first build the model's own
table does not exist yet, and the subquery reading it fails when the statement
is *prepared*, long before a false condition would have skipped it. A condition
that is false at run time is still parsed at plan time. This cost me a build
failure before the test suite existed to catch it.

**The lookback is seven days, wider than the run interval.** Orders get edited
after they are placed, and a window of exactly one day misses every
late-arriving correction.

**The write is a keyed merge, not an append.** Which is what makes the wider
window safe — a re-processed row replaces itself instead of appearing twice.
`unique` on `order_line_id` is the test that proves it, and running `build`
three times in a row leaves 18 rows every time.

An incremental model declared without a `unique_key` is refused at load time
rather than quietly appending.

## Running it

```bash
node src/cli.mjs build                      # seed, build everything, test
node src/cli.mjs build --select dim_customer+   # that model and downstream
node src/cli.mjs build --full-refresh       # rebuild incrementals from scratch
node src/cli.mjs build --memory             # throw the warehouse away after
node src/cli.mjs test                       # data tests only
node src/cli.mjs lineage int_order_lines_priced
node src/cli.mjs docs                       # the model catalogue
node src/cli.mjs freshness

node scripts/test.mjs                       # 57 unit tests
```

## Layout

```
models/
  staging/        one model per source table; cast, trim, fold, deduplicate
  intermediate/   joins and line-level arithmetic
  marts/          what people query — dims, facts, one incremental
  schema.yml      sources, freshness policies, 68 tests
seeds/            raw CSV, deliberately dirty
src/
  cli.mjs         build / test / lineage / docs / freshness
  project.mjs     loads models + schema.yml; enforces the layering rule
  graph.mjs       ref() parsing → DAG, topological layers, lineage
  warehouse.mjs   node:sqlite; view / table / incremental materialisation
  tests.mjs       test compilers and the freshness check
  yaml.mjs        a deliberately tiny YAML reader (see below)
scripts/test.mjs  57 unit tests
```

### On the YAML reader

`schema.yml` is the dbt idiom and worth keeping, but a YAML dependency would
mean this repository could not run from a clean clone. So there is a ~200-line
reader supporting exactly the subset `schema.yml` needs — nested mappings,
block and flow sequences, quoted scalars, comments.

Everything else **throws**: anchors, aliases, tags, block scalars, flow
mappings, multiple documents. That refusal is the only thing that makes a
hand-written parser defensible — a clear error at parse time beats a silently
wrong config, and a wrong config here means a test that never runs.

## What this is not

Not a dbt replacement. No macros beyond `is_incremental()`, no snapshots, no
seeds-as-models, no exposures, no cross-database dialect handling, no
docs website. Single-threaded, because SQLite has one writer — the layers are
computed and reported, which is where concurrency would attach, but nothing
runs in parallel.

If this were a real project I would point `dbt-duckdb` at `models/` and delete
`src/`. The point of writing the engine was to show what it does.

MIT licensed. All data is invented.
