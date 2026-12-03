// Requested returns reserve units until rejection, and completed returns consume them.
export const allocatedReturnItemsSql = `return_items ri JOIN returns r ON r.id=ri.return_id
  AND r.status IN ('REQUESTED','COMPLETED')`;

// Both order projections use i for the order item.
export const returnableQuantitySql = `GREATEST(0, i.quantity - COALESCE((
  SELECT sum(ri.quantity)::int FROM ${allocatedReturnItemsSql} WHERE ri.order_item_id=i.id
),0))`;
