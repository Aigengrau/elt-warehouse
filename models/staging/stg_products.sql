-- description: One row per SKU, with list price and unit cost as numbers.

select
  upper(trim(product_sku))            as product_sku,
  trim(product_name)                  as product_name,
  trim(category)                      as category,
  cast(trim(list_price) as real)       as list_price,
  cast(trim(unit_cost) as real)        as unit_cost,
  trim(loaded_at)                     as loaded_at
from source('erp', 'products')
where trim(coalesce(product_sku, '')) <> ''
