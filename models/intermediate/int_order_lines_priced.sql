-- description: Order lines joined to product, customer and FX. One row per line.

-- The grain is stated because the grain is the contract: one row per order
-- line, never aggregated. Order 1004 legitimately contains LMP-100 twice at
-- two agreed prices, and anything that collapses those two rows loses real
-- revenue. The unique test on order_line_id downstream is what holds it.
select
  l.order_line_id,
  l.order_id,
  o.customer_code,
  o.order_status,
  o.ordered_on,
  o.currency,
  l.product_sku,
  p.product_name,
  p.category,
  l.quantity,
  l.unit_price,
  p.unit_cost,

  -- Rounded at the line, once. Rounding later means the sum of the rounded
  -- lines disagrees with the rounded sum, and somebody spends an afternoon
  -- finding the cent.
  round(l.quantity * l.unit_price, 2)                     as line_revenue,
  round(l.quantity * p.unit_cost, 2)                      as line_cost,
  round(l.quantity * (l.unit_price - p.unit_cost), 2)     as line_margin,

  f.rate_to_eur,
  round(l.quantity * l.unit_price * f.rate_to_eur, 2)                 as line_revenue_eur,
  round(l.quantity * (l.unit_price - p.unit_cost) * f.rate_to_eur, 2) as line_margin_eur

from ref('stg_order_lines') l
-- inner join to products: a line whose SKU is not in the catalogue cannot be
-- costed, so it must not silently appear with a null margin. The
-- relationships test on stg_order_lines.product_sku is what tells us it
-- happened instead of letting the row vanish.
join ref('stg_products') p on p.product_sku = l.product_sku
join ref('stg_orders') o   on o.order_id = l.order_id
join ref('stg_fx_rates') f on f.currency = o.currency
