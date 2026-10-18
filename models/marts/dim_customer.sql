-- materialized: table
-- description: One row per customer, with lifetime totals in EUR.

-- Cancelled and draft orders are excluded from the totals but the customer
-- still appears: a customer whose only order was cancelled is a real customer
-- with zero revenue, not a missing row. Reporting them as absent is how
-- churn analysis goes wrong.
with sold as (
  select
    customer_code,
    count(distinct order_id)      as orders,
    sum(line_revenue_eur)         as revenue_eur,
    sum(line_margin_eur)          as margin_eur,
    min(ordered_on)               as first_order_on,
    max(ordered_on)               as last_order_on
  from ref('int_order_lines_priced')
  where order_status in ('confirmed', 'shipped')
  group by customer_code
)
select
  c.customer_code,
  c.customer_name,
  c.country_code,
  c.signed_up_on,
  coalesce(s.orders, 0)                      as orders,
  round(coalesce(s.revenue_eur, 0), 2)       as revenue_eur,
  round(coalesce(s.margin_eur, 0), 2)        as margin_eur,
  case
    when coalesce(s.revenue_eur, 0) = 0 then 0
    else round(coalesce(s.margin_eur, 0) / s.revenue_eur, 4)
  end                                        as margin_rate,
  s.first_order_on,
  s.last_order_on
from ref('stg_customers') c
left join sold s on s.customer_code = c.customer_code
