import { z } from "zod";

const party = z.enum(["SHOP", "PARTNER"]);
const share = z.number().int().min(0).max(2_000_000_000);

export const storeModelSchema = z.object({
  audience: z.enum(["PARTNERS", "EVERYONE", "BUYERS"]),
  partnerOrders: z.boolean(),
  referralOrders: z.boolean(),
  directOrders: z.boolean(),
  closedReferral: z.boolean(),
  scheme: z.discriminatedUnion("stockOwner", [
    z.object({ stockOwner: z.literal("SHOP"), paymentRecipient: party, shopShareUnitMinor: share }).strict(),
    z.object({ stockOwner: z.literal("PARTNER"), paymentRecipient: party, shopShareUnitMinor: share,
      partnerId: z.uuid().transform(id => id.toLowerCase()) }).strict(),
  ]).nullable(),
}).strict();

export type StoreModel = z.infer<typeof storeModelSchema>;
export type StoreScheme = NonNullable<StoreModel["scheme"]>;
export type StoreAccess = Pick<StoreModel, "audience" | "partnerOrders" | "referralOrders" | "directOrders" | "closedReferral">;

export function storeModelIssue(model: StoreModel, currency: string, fulfillment: string) {
  const { audience, directOrders, partnerOrders, referralOrders, closedReferral, scheme } = model;
  if (audience === "PARTNERS" && directOrders) return "В закрытом каталоге прямая розница недоступна. Измените аудиторию или выключите прямые заказы.";
  if (closedReferral !== (audience === "PARTNERS" && referralOrders)) return "В закрытом каталоге включите покупку по ссылке или выключите этот способ продажи.";
  if (audience === "BUYERS") {
    if (!directOrders || partnerOrders || referralOrders || scheme) return "Для магазина только для покупателей оставьте прямую розницу.";
    return null;
  }
  if (!partnerOrders && !referralOrders) return "Выберите хотя бы один способ продажи для дропшипперов.";
  if (!scheme) return "Укажите, кто хранит товар и принимает оплату.";
  if (currency !== "BYN") return "Партнёрские продажи доступны в BYN. Для RUB выберите магазин только для покупателей.";
  if (partnerOrders && fulfillment === "PICKUP") return "Заказы, которые оформляет продавец, требуют доставки. Включите доставку или выберите покупку по ссылке.";
  return null;
}

export function salesChannels(access: StoreAccess | null | undefined, partnersEnabled = true) {
  return {
    DIRECT: access?.directOrders ?? true,
    PARTNER: partnersEnabled && (access?.partnerOrders ?? true),
    REFERRAL: partnersEnabled && (access?.referralOrders ?? true),
  };
}

// Both the preview and the order's settlement use observed cash, bounded by
// retained sales. Refunds reduce retained sales independently of transfers.
export function settlementAmount(customerMinor: number, shopMinor: number, cashMinor: number, partnerCollected: boolean) {
  const paid = Math.min(customerMinor, Math.max(0, cashMinor));
  const shopPart = Math.min(paid, shopMinor);
  return partnerCollected ? shopPart : paid - shopPart;
}

export function previewStoreSettlement(scheme: StoreScheme) {
  const shopMinor = scheme.shopShareUnitMinor;
  const customerMinor = Math.max(10_000, shopMinor);
  const partnerCollected = scheme.paymentRecipient === "PARTNER";
  const transferMinor = settlementAmount(customerMinor, shopMinor, customerMinor, partnerCollected);
  return {
    customerMinor, shopMinor, partnerProfitMinor: customerMinor - shopMinor,
    transferMinor, debtor: scheme.paymentRecipient, creditor: partnerCollected ? "SHOP" : "PARTNER",
    refundMinor: customerMinor, dueBeforeTransferMinor: settlementAmount(0, 0, customerMinor, partnerCollected),
    reverseAfterTransferMinor: transferMinor,
  } as const;
}
