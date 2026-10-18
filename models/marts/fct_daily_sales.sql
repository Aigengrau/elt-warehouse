-- materialized: table
-- description: Revenue and margin per day per currency. One row per day+currency.

-- Grouped BY CURRENCY, deliberately, even though an EUR column exists. Two
-- things that must both be available: the figure in the currency the deal was
-- actually done in, and a comparable total. Collapsing to EUR only looks
-- tidier and loses the first.
select
  ordered_on                               as sales_date,
  currency,
  count(distinct order_id)                 as orders,
  count(*)                                 as lines,
  sum(quantity)                            as units,
  round(sum(line_revenue), 2)              as revenue,
  round(sum(line_revenue_eur), 2)          as revenue_eur,
  round(sum(line_margin_eur), 2)           as margin_eur
from ref('int_order_lines_priced')
where order_status in ('confirmed', 'shipped')
group by ordered_on, currency
