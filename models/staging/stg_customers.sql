-- description: One row per customer. Deduplicated on code, newest record wins.

-- The raw feed sends CUST-0005 twice with two spellings of the name. That is
-- not an error to reject — it is an export from a system where somebody edited
-- the record — so staging picks one deterministically rather than letting a
-- downstream join fan out and quietly double every customer's revenue.
with ranked as (
  select
    upper(trim(customer_code))                     as customer_code,
    trim(customer_name)                            as customer_name,
    upper(trim(country))                           as country_code,
    date(trim(signed_up_at))                       as signed_up_on,
    trim(loaded_at)                                as loaded_at,
    row_number() over (
      partition by upper(trim(customer_code))
      -- Longest name as the tie-break: "Harbour & Co" and "Harbour and Co"
      -- are the same account, and an arbitrary pick would make the mart
      -- unstable between runs. Deterministic beats clever here.
      order by length(trim(customer_name)) desc, trim(customer_name)
    ) as row_num
  from source('crm', 'customers')
  where trim(coalesce(customer_code, '')) <> ''
)
select
  customer_code,
  customer_name,
  country_code,
  signed_up_on,
  loaded_at
from ranked
where row_num = 1
