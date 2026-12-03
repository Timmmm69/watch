import { z } from "zod";

export const productFulfillmentInputSchema = z.discriminatedUnion("stockOwner", [
  z.object({ version: z.number().int().nonnegative(), stockOwner: z.literal("SHOP"),
    settlement: z.object({
      paymentRecipient: z.enum(["SHOP", "PARTNER"]),
      shopShareUnitMinor: z.number().int().min(0).max(2_000_000_000),
    }).strict().optional(),
  }).strict(),
  z.object({
    version: z.number().int().nonnegative(),
    stockOwner: z.literal("PARTNER"),
    partnerId: z.uuid().transform(value => value.toLowerCase()),
    fulfiller: z.enum(["SHOP", "PARTNER"]),
    paymentRecipient: z.enum(["SHOP", "PARTNER"]),
    shopShareUnitMinor: z.number().int().min(0).max(2_147_483_647)
  }).strict()
]);

export type ProductFulfillmentInput = z.infer<typeof productFulfillmentInputSchema>;

export type OrderRoleSnapshot = {
  introducedByPartnerId: string | null;
  stockOwnerPartnerId: string | null;
  fulfillerPartnerId: string | null;
  paymentRecipientPartnerId: string | null;
  returnReceiverPartnerId: string | null;
};
