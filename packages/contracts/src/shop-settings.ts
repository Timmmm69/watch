import { z } from "zod";
import { storeModelSchema, type StoreAccess } from "./store-model.js";

export const pickupPointSchema = z.object({
  id: z.string().uuid().transform((id) => id.toLowerCase()),
  name: z.string().trim().min(1).max(120),
  address: z.string().trim().min(5).max(500),
  hours: z.string().trim().min(1).max(250),
}).strict();
export const shopPickupPointSchema = pickupPointSchema.extend({ enabled: z.boolean() });
const pickupPointsSchema = z.array(shopPickupPointSchema).max(10)
  .refine((points) => new Set(points.map((point) => point.id)).size === points.length, "Повторяющаяся точка выдачи");
export type PickupPoint = z.infer<typeof pickupPointSchema>;
export type ShopPickupPoint = z.infer<typeof shopPickupPointSchema>;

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
  pickupPoints: pickupPointsSchema.optional(),
  partnersEnabled: z.boolean(),
  storeModel: storeModelSchema.optional(),
}).strict();

export type ShopSettingsInput = z.infer<typeof shopSettingsInputSchema>;
export type ShopSettings = Omit<ShopSettingsInput, "currency"> & {
  currency: string;
  effectiveAt: string | null;
};
export type ShopPresentation = Omit<ShopSettings, "version" | "effectiveAt" | "pickupPoints" | "storeModel"> & {
  pickupPoints?: PickupPoint[] | undefined;
  storeModel?: StoreAccess;
};

export const shopPreviewInputSchema = z.object({
  settings: shopSettingsInputSchema,
  unitPriceMinor: z.number().int().min(1).max(2000000000),
  quantity: z.number().int().min(1).max(100),
  fulfillment: z.enum(["DELIVERY", "PICKUP"]),
}).strict().refine(({ quantity, unitPriceMinor, settings, fulfillment }) =>
  quantity * unitPriceMinor <= 2000000000 && (settings.fulfillment === "BOTH" || settings.fulfillment === fulfillment));
