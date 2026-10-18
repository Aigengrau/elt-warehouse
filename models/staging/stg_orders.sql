-- description: One row per order, with status and currency normalised.

select
  cast(trim(order_id) as integer)      as order_id,
  upper(trim(customer_code))           as customer_code,
  -- The source sends CONFIRMED, confirmed, Shipped and " shipped ". Folding
  -- case and trimming here means no downstream model ever has to guess, and
  -- the accepted_values test on this column actually means something.
  lower(trim(order_status))            as order_status,
  upper(trim(currency))                as currency,
  date(trim(ordered_at))               as ordered_on,
  trim(loaded_at)                      as loaded_at
from source('erp', 'orders')
where trim(coalesce(order_id, '')) <> ''
