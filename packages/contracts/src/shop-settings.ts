import { z } from "zod";

export const shopSettingsInputSchema = z.object({
  version: z.number().int().min(0).max(2147483646),
  shopName: z.string().trim().min(1).max(120),
  catalogLabel: z.string().trim().min(1).max(80),
  currency: z.enum(["BYN", "RUB"]),
  timezone: z.string().trim().min(1).max(80).refine((timezone) => {
    try { new Intl.DateTimeFormat("ru", { timeZone: timezone }); return true; }
    catch { return false; }
  }, "Укажите часовой пояс IANA"),
  fulfillment: z.enum(["DELIVERY", "PICKUP", "BOTH"]),
  partnersEnabled: z.boolean(),
}).strict();

export type ShopSettingsInput = z.infer<typeof shopSettingsInputSchema>;
export type ShopSettings = Omit<ShopSettingsInput, "currency"> & {
  currency: string;
  effectiveAt: string | null;
};
export type ShopPresentation = Omit<ShopSettings, "version" | "effectiveAt">;

export const shopPreviewInputSchema = z.object({
  settings: shopSettingsInputSchema,
  unitPriceMinor: z.number().int().min(1).max(2000000000),
  quantity: z.number().int().min(1).max(100),
  fulfillment: z.enum(["DELIVERY", "PICKUP"]),
}).strict().refine(({ quantity, unitPriceMinor, settings, fulfillment }) =>
  quantity * unitPriceMinor <= 2000000000 && (settings.fulfillment === "BOTH" || settings.fulfillment === fulfillment));
