"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { minorToRubles, productFulfillmentInputSchema, rublesToMinor, type ProductFulfillmentInput } from "@watch/contracts";

type Model = { partners: { id: string; name: string }[]; stockOwnerLocked: boolean; settings: ProductFulfillmentInput;
  modelConfigured?: boolean; modelSource?: "INHERITED" | "OVERRIDE" | "EXISTING" };
const messages: Record<string, string> = {
  EDIT_CONFLICT: "Настройки уже изменились. Загрузите текущие настройки и повторите изменение.",
  STOCK_OWNER_LOCKED: "У товара есть остаток или история заказов. Для другого владельца создайте новый товар.",
  PARTNER_UNAVAILABLE: "Выберите активного партнёра.",
  SHARE_EXCEEDS_PRICE: "Доля магазина должна быть не больше розничной цены каждого варианта.",
  PARTNER_FULFILLMENT_UNAVAILABLE: "Для партнёрского товара включите партнёров в магазине с учётом в BYN.",
  VALIDATION_ERROR: "Проверьте выбранного владельца и долю магазина."
};

export function AdminFulfillmentRoles({ productId, csrfToken }: { productId: string; csrfToken: string }) {
  const endpoint = `/api/v1/admin/products/${encodeURIComponent(productId)}/fulfillment-roles`;
  const [model, setModel] = useState<Model | null>(null);
  const [stockOwner, setStockOwner] = useState<"SHOP" | "PARTNER">("SHOP");
  const [partnerId, setPartnerId] = useState("");
  const [fulfiller, setFulfiller] = useState<"SHOP" | "PARTNER">("PARTNER");
  const [paymentRecipient, setPaymentRecipient] = useState<"SHOP" | "PARTNER">("SHOP");
  const [share, setShare] = useState("");
  const [useSettlement, setUseSettlement] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  function apply(result: Model) {
    setModel(result);
    setStockOwner(result.settings.stockOwner);
    if (result.settings.stockOwner === "PARTNER") {
      setPartnerId(result.settings.partnerId);
      setFulfiller(result.settings.fulfiller);
      setPaymentRecipient(result.settings.paymentRecipient);
      setShare(minorToRubles(result.settings.shopShareUnitMinor));
    } else {
      setUseSettlement(!!result.settings.settlement);
      setPaymentRecipient(result.settings.settlement?.paymentRecipient ?? "SHOP");
      setShare(result.settings.settlement ? minorToRubles(result.settings.settlement.shopShareUnitMinor) : "");
    }
  }
  const load = useCallback(async () => {
    setError("");
    const response = await fetch(endpoint, { cache: "no-store" });
    if (!response.ok) throw new Error("Не удалось загрузить роли исполнения.");
    apply(await response.json() as Model);
  }, [endpoint]);
  useEffect(() => { void load().catch(cause => setError((cause as Error).message)); }, [load]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!model || pending) return;
    setError(""); setStatus("");
    const version = model.settings.version;
    setPending(true);
    try {
      const shopShareUnitMinor = stockOwner === "PARTNER" || useSettlement ? rublesToMinor(share) : undefined;
      const input = productFulfillmentInputSchema.safeParse(stockOwner === "SHOP" ? { stockOwner, version,
        ...(useSettlement ? { settlement: { paymentRecipient, shopShareUnitMinor } } : {}) }
        : { stockOwner, version, partnerId, fulfiller, paymentRecipient, shopShareUnitMinor });
      if (!input.success) { setError(messages.VALIDATION_ERROR!); return; }
      const response = await fetch(endpoint, { method: "PUT", cache: "no-store",
        headers: { "content-type": "application/json", "x-csrf-token": csrfToken }, body: JSON.stringify(input.data) });
      const result = await response.json();
      if (!response.ok) throw new Error(messages[result.error?.code as string] ?? "Не удалось сохранить роли исполнения.");
      apply(result as Model);
      setStatus("Роли сохранены для новых заказов.");
    } catch (cause) { setError((cause as Error).message); }
    finally { setPending(false); }
  }

  return <section className="app-panel space-y-3" aria-label="Роли исполнения">
    <h2 className="text-lg font-semibold">Роли исполнения</h2>
    <p>Выберите владельца товара, исполнителя и получателя оплаты. Настройки действуют для новых заказов.</p>
    {model?.modelConfigured && <p className="text-sm text-muted">{model.modelSource === "INHERITED"
      ? "Схема унаследована при создании карточки." : model.modelSource === "OVERRIDE"
        ? "Исключение для этого товара." : "Карточка создана до настройки модели. Действуют прежние условия."}</p>}
    {!model?.stockOwnerLocked && <p className="text-sm text-muted">Укажите владельца товара до первого поступления на склад.</p>}
    {status && <p role="status">{status}</p>}
    {error && <p role="alert" className="text-danger">{error}</p>}
    {error && <button type="button" className="min-h-11 underline" onClick={() => void load().catch(cause => setError((cause as Error).message))}>Загрузить текущие настройки</button>}
    {!model && !error && <p role="status">Загрузка…</p>}
    {model && <form onSubmit={save} className="space-y-3">
      <fieldset className="space-y-3" disabled={pending}>
        <label className="block">Кому принадлежит товар
          <select className="app-input mt-1 min-h-11 w-full" value={stockOwner} disabled={model.stockOwnerLocked}
            onChange={event => setStockOwner(event.target.value as typeof stockOwner)}>
            <option value="SHOP">Магазину</option><option value="PARTNER">Партнёру</option>
          </select>
        </label>
        {model.stockOwnerLocked && <p className="text-sm text-muted">Владелец закреплён остатками или историей заказов.</p>}
        {stockOwner === "SHOP" && <>
          <p>Магазин хранит товар, отправляет его и принимает возвраты.</p>
          {model.modelConfigured && <label className="flex min-h-11 items-center gap-3">
            <input type="checkbox" checked={useSettlement} onChange={event => setUseSettlement(event.target.checked)} />
            Задать расчёт с продавцом для этого товара
          </label>}
          {useSettlement && <>
            <label className="block">Кто принимает оплату при продаже через партнёра
              <select className="app-input mt-1 min-h-11 w-full" value={paymentRecipient}
                onChange={event => setPaymentRecipient(event.target.value as typeof paymentRecipient)}>
                <option value="SHOP">Магазин</option><option value="PARTNER">Продавец</option>
              </select>
            </label>
            <label className="block">Доля магазина за штуку, BYN
              <input className="app-input mt-1 min-h-11 w-full" value={share} inputMode="decimal" required
                onChange={event => setShare(event.target.value)} />
            </label>
          </>}
        </>}
        {stockOwner === "PARTNER" && <>
          <label className="block">Владелец товара
            <select className="app-input mt-1 min-h-11 w-full" value={partnerId} required disabled={model.stockOwnerLocked}
              onChange={event => setPartnerId(event.target.value)}>
              <option value="">Выберите партнёра</option>
              {model.partners.map(partner => <option value={partner.id} key={partner.id}>{partner.name || partner.id}</option>)}
            </select>
          </label>
          <label className="block">Кто доставляет или выдаёт
            <select className="app-input mt-1 min-h-11 w-full" value={fulfiller}
              onChange={event => setFulfiller(event.target.value as typeof fulfiller)}>
              <option value="PARTNER">Партнёр</option><option value="SHOP">Магазин</option>
            </select>
          </label>
          <p className="text-sm text-muted">{fulfiller === "PARTNER" ? "Партнёр принимает возвраты и выдаёт в выбранной точке магазина." : "Магазин принимает возвраты и получает товар партнёра для передачи покупателю."}</p>
          <label className="block">Кто принимает оплату
            <select className="app-input mt-1 min-h-11 w-full" value={paymentRecipient}
              onChange={event => setPaymentRecipient(event.target.value as typeof paymentRecipient)}>
              <option value="SHOP">Магазин</option><option value="PARTNER">Партнёр</option>
            </select>
          </label>
          <label className="block">Доля магазина за штуку, BYN
            <input className="app-input mt-1 min-h-11 w-full" value={share} inputMode="decimal" required
              onChange={event => setShare(event.target.value)} />
          </label>
          <p className="text-sm text-muted">{paymentRecipient === "SHOP" ? "Магазин перечисляет партнёру разницу между ценой и своей долей." : "Партнёр перечисляет магазину его долю."}</p>
        </>}
        <button className="app-button app-button-primary min-h-11" disabled={pending}>{pending ? "Сохраняем…" : "Сохранить роли"}</button>
      </fieldset>
    </form>}
  </section>;
}
