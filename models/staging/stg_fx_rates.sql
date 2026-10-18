-- description: Currency to EUR conversion rates.

-- One rate per currency, not a time series, which is a simplification stated
-- here rather than hidden: a real warehouse keeps a dated rate table and joins
-- on the order date, because restating last quarter at today's rate changes
-- reported revenue.
select
  upper(trim(currency))               as currency,
  cast(trim(rate_to_eur) as real)      as rate_to_eur,
  date(trim(effective_from))          as effective_from
from source('finance', 'fx_rates')
