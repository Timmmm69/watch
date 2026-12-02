import type { Pool } from "pg";

export type Queryable = Pick<Pool, "query">;

export type CategoryStatus = "ACTIVE" | "ARCHIVED";
export type ProductStatus = "DRAFT" | "ACTIVE" | "ARCHIVED";
export type VariantStatus = "DRAFT" | "ACTIVE" | "ARCHIVED";

export interface ProductAssetChecks {
  countActiveStorefrontImages: (client: Queryable, productId: string) => Promise<number>;
}

export const noProductAssetChecks: ProductAssetChecks = {
  async countActiveStorefrontImages() {
    return 0;
  }
};

export const databaseAssetChecks: ProductAssetChecks = {
  async countActiveStorefrontImages(client, productId) {
    const result = await client.query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM product_assets WHERE product_id = $1 AND type = 'IMAGE' AND purpose = 'STOREFRONT' AND status = 'ACTIVE'",
      [productId]
    );
    return result.rows[0]?.count ?? 0;
  }
};

export const ACTIVE_CATEGORY_REQUIRED = "ACTIVE_CATEGORY_REQUIRED";
export const ACTIVE_VARIANT_REQUIRED = "ACTIVE_VARIANT_REQUIRED";
export const ACTIVE_STOREFRONT_IMAGE_REQUIRED = "ACTIVE_STOREFRONT_IMAGE_REQUIRED";

export interface ActiveProductInvariant {
  productId: string;
  unmet: string[];
}

export class ActiveProductInvariantError extends Error {
  constructor(public readonly invariant: ActiveProductInvariant) {
    super(`ACTIVE Product invariant is not satisfied for product ${invariant.productId}`);
    this.name = "ActiveProductInvariantError";
  }
}

export async function evaluateActiveProductInvariant(
  client: Queryable,
  productId: string,
  checks: ProductAssetChecks = noProductAssetChecks,
  requiresPartnerPrice = true
): Promise<ActiveProductInvariant> {
  const status = await client.query<{ status: ProductStatus }>(
    "SELECT status FROM products WHERE id = $1",
    [productId]
  );
  const product = status.rows[0];
  if (!product || product.status !== "ACTIVE") return { productId, unmet: [] };

  const unmet: string[] = [];
  const categories = await client.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count
       FROM product_categories pc
       JOIN categories c ON c.id = pc.category_id
      WHERE pc.product_id = $1 AND c.status = 'ACTIVE'`,
    [productId]
  );
  if ((categories.rows[0]?.count ?? 0) < 1) unmet.push(ACTIVE_CATEGORY_REQUIRED);

  const variants = await client.query<{ count: number }>(
    "SELECT COUNT(*)::int AS count FROM product_variants WHERE product_id = $1 AND status = 'ACTIVE'",
    [productId]
  );
  if ((variants.rows[0]?.count ?? 0) < 1) unmet.push(ACTIVE_VARIANT_REQUIRED);

  const images = await checks.countActiveStorefrontImages(client, productId);
  if (images < 1) unmet.push(ACTIVE_STOREFRONT_IMAGE_REQUIRED);

  const native = await client.query(`SELECT 1 FROM product_variants v JOIN inventory_items i ON i.variant_id=v.id
    JOIN products p ON p.id=v.product_id WHERE v.product_id=$1 AND v.status='ACTIVE'
    AND i.native_initialization_id IS NOT NULL AND (CASE WHEN $2::boolean
      THEN v.dropship_price_minor IS NULL ELSE v.price_minor<=0 END
      OR length(trim(p.description))=0 OR NOT EXISTS (SELECT 1 FROM product_assets a WHERE a.product_id=p.id
        AND (a.variant_id IS NULL OR a.variant_id=v.id) AND a.type='IMAGE' AND a.purpose='STOREFRONT' AND a.status='ACTIVE'))`,[productId, requiresPartnerPrice]);
  if (native.rowCount) unmet.push("NATIVE_CARD_INCOMPLETE");

  return { productId, unmet };
}

export async function assertActiveProductInvariant(
  client: Queryable,
  productId: string,
  checks: ProductAssetChecks = noProductAssetChecks,
  requiresPartnerPrice = true
): Promise<void> {
  const invariant = await evaluateActiveProductInvariant(client, productId, checks, requiresPartnerPrice);
  if (invariant.unmet.length > 0) throw new ActiveProductInvariantError(invariant);
}
