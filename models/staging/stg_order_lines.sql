-- description: One row per order line. Lines with no product are dropped and counted.

-- Line 19 of the feed has an empty SKU. Dropping it is correct — a line that
-- names no product cannot be priced or joined — but dropping data silently is
-- not, so int_order_lines_priced re-counts what arrived versus what survived
-- and a test fails if the gap grows.
select
  cast(trim(order_line_id) as integer)  as order_line_id,
  cast(trim(order_id) as integer)       as order_id,
  upper(trim(product_sku))              as product_sku,
  cast(trim(quantity) as integer)       as quantity,
  cast(trim(unit_price) as real)        as unit_price,
  trim(loaded_at)                       as loaded_at
from source('erp', 'order_lines')
where trim(coalesce(product_sku, '')) <> ''
  and cast(trim(quantity) as integer) > 0
