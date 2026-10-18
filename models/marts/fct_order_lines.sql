-- materialized: incremental
-- unique_key: order_line_id
-- description: Line-level fact, built incrementally and merged on order_line_id.

-- The incremental pattern. On the first build the {% if %} block is stripped
-- and this scans everything; afterwards the block is included and the scan is
-- limited to recent orders. One file serves both, so the full-refresh query
-- and the incremental query cannot drift apart.
--
-- The block must REMOVE the text rather than evaluate to false. On the first
-- build this model's own table does not exist yet, and a subquery reading it
-- fails when the statement is prepared — long before a false condition would
-- have skipped it. That is why this is a Jinja-style block and not
-- `and is_incremental() and ordered_on >= …`.
--
-- The lookback is seven days, deliberately wider than the run interval.
-- Orders get edited after they are placed, and a window of exactly one day
-- misses every late-arriving correction. That is the classic incremental bug,
-- and the reason the write is a keyed merge rather than an append: a
-- re-processed row replaces itself instead of appearing twice. The `unique`
-- test on order_line_id is what proves it.
select
  order_line_id,
  order_id,
  customer_code,
  product_sku,
  category,
  order_status,
  ordered_on,
  currency,
  quantity,
  unit_price,
  line_revenue,
  line_revenue_eur,
  line_margin_eur
from ref('int_order_lines_priced')
where 1=1
{% if is_incremental() %}
  and ordered_on >= date(
    (select max(ordered_on) from "fct_order_lines"),
    '-7 day'
  )
{% endif %}
