import { z } from "zod";

const money = z.number().int().min(0).max(2_000_000_000);
const version = z.number().int().min(0).max(2_147_483_646);
export const partnerRuleSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("FIXED"), amountMinor: money }).strict(),
  z.object({ kind: z.literal("PERCENT"), basisPoints: z.number().int().min(0).max(10_000) }).strict(),
  z.object({ kind: z.literal("PARTNER_PRICE") }).strict(),
]);
export type PartnerRule = z.infer<typeof partnerRuleSchema>;

export const partnerShopRulesInputSchema = z.object({
  version, rule: partnerRuleSchema.nullable(),
  holdDays: z.number().int().min(0).max(3650),
  minimumPayoutMinor: z.number().int().min(1).max(2_147_483_647),
}).strict();
export const partnerProductRuleInputSchema = z.object({ version, rule: partnerRuleSchema.nullable() }).strict();
export const partnerRulePreviewInputSchema = z.object({
  rule: partnerRuleSchema, unitPriceMinor: money, discountUnitMinor: money.default(0),
  deliveryMinor: money.default(0), quantity: z.number().int().min(1).max(99),
  partnerSalePriceMinor: money.optional(),
}).strict().refine(({ unitPriceMinor, discountUnitMinor, partnerSalePriceMinor }) =>
  discountUnitMinor <= unitPriceMinor && (partnerSalePriceMinor === undefined || partnerSalePriceMinor >= unitPriceMinor));

export type PartnerShopRulesInput = z.infer<typeof partnerShopRulesInputSchema>;
export type PartnerProductRuleInput = z.infer<typeof partnerProductRuleInputSchema>;
export type PartnerRulePreviewInput = z.infer<typeof partnerRulePreviewInputSchema>;
export type PartnerShopRules = PartnerShopRulesInput & { currency: string; effectiveAt: string | null };
export type PartnerProductRule = PartnerProductRuleInput & { effectiveAt: string | null; shop: PartnerShopRules };

export const partnerRuleSnapshotSchema = z.object({
  source: z.enum(["SHOP", "PRODUCT"]), version: z.number().int().positive(),
  effectiveAt: z.string().datetime(), rule: partnerRuleSchema, unitBaseMinor: money,
});
export type PartnerRuleSnapshot = z.infer<typeof partnerRuleSnapshotSchema>;

// The charged unit amount is already net of any item discount. Round each unit
// so every returned unit can reverse exactly the amount reserved for it.
export function referralRewardUnit(rule: PartnerRule, discountedUnitMinor: number): number {
  switch (rule.kind) {
    case "FIXED": return rule.amountMinor;
    case "PERCENT": return Math.floor((discountedUnitMinor * rule.basisPoints + 5_000) / 10_000);
    case "PARTNER_PRICE": return 0;
  }
}

export function previewPartnerReward(input: PartnerRulePreviewInput) {
  const unitBaseMinor = input.unitPriceMinor - input.discountUnitMinor;
  const unitRewardMinor = input.rule.kind === "PARTNER_PRICE"
    ? (input.partnerSalePriceMinor ?? input.unitPriceMinor) - input.unitPriceMinor
    : referralRewardUnit(input.rule, unitBaseMinor);
  return { unitBaseMinor, baseMinor: unitBaseMinor * input.quantity, unitRewardMinor,
    rewardMinor: unitRewardMinor * input.quantity, deliveryMinor: input.deliveryMinor,
    rounding: "HALF_UP_PER_UNIT" as const };
}
