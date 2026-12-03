import { previewStoreSettlement, storeModelIssue, storeModelSchema, type ShopSettings,
  type StoreModel, type StoreScheme } from "@watch/contracts";
import { useEffect, useState } from "react";
import { buttonClass, Field, inputClass } from "./admin-catalog-common";

const shopScheme: StoreScheme = { stockOwner: "SHOP", paymentRecipient: "SHOP", shopShareUnitMinor: 8000 };
const money = (minor: number) => (minor / 100).toLocaleString("ru", { maximumFractionDigits: 2 }) + " BYN";
const party = (value: "SHOP" | "PARTNER") => value === "SHOP" ? "Поставщик" : "Продавец";
const toParty = (value: "SHOP" | "PARTNER") => value === "SHOP" ? "поставщику" : "продавцу";

export function modelFormIssue(settings: ShopSettings) {
  const model = settings.storeModel;
  if (!model) return null;
  if (model.scheme?.stockOwner === "PARTNER" && !model.scheme.partnerId) return "Выберите действующего партнёра.";
  if (!storeModelSchema.safeParse(model).success) return "Проверьте долю поставщика. Укажите сумму в BYN с точностью до копейки.";
  return storeModelIssue(model, settings.currency, settings.fulfillment);
}

export function AdminStoreModel({ settings, onChange }: {
  settings: ShopSettings; onChange: (changes: Partial<ShopSettings>) => void;
}) {
  const model = settings.storeModel;
  const scheme = model?.scheme;
  const [partners, setPartners] = useState<{ id: string; name: string }[]>([]);
  const [partnerError, setPartnerError] = useState(false);
  const [shareText, setShareText] = useState<string>();
  const partnerOwnsStock = scheme?.stockOwner === "PARTNER";
  useEffect(() => {
    if (!partnerOwnsStock) return;
    let active = true;
    fetch("/api/v1/admin/shop-settings/model-partners", { cache: "no-store" })
      .then(async response => {
        if (!response.ok) throw new Error("Partners unavailable");
        const rows = await response.json();
        if (active) { setPartners(rows); setPartnerError(false); }
      }).catch(() => { if (active) setPartnerError(true); });
    return () => { active = false; };
  }, [partnerOwnsStock]);

  const changeModel = (next: StoreModel) => onChange({ storeModel: next, partnersEnabled: next.audience !== "BUYERS" });
  if (!model) return <section className="space-y-2 border-t border-hairline pt-4">
    <h2 className="text-xl font-bold">Модель магазина</h2>
    <p>Выберите, кто входит в магазин, как создаёт заказ и кто за него отвечает.</p>
    <button type="button" className={buttonClass} onClick={() => changeModel(settings.partnersEnabled
      ? { audience: "EVERYONE", directOrders: true, partnerOrders: settings.fulfillment !== "PICKUP",
        referralOrders: true, closedReferral: false, scheme: shopScheme }
      : { audience: "BUYERS", directOrders: true, partnerOrders: false, referralOrders: false, closedReferral: false, scheme: null })}>
      Настроить модель магазина
    </button>
  </section>;

  const issue = modelFormIssue(settings);
  const preview = scheme && !issue ? previewStoreSettlement(scheme) : null;
  const channels = model.partnerOrders && model.referralOrders ? "BOTH" : model.partnerOrders ? "PARTNER" : "REFERRAL";
  function changeAudience(audience: StoreModel["audience"]) {
    if (audience === "BUYERS") {
      setShareText(undefined);
      changeModel({ audience, directOrders: true, partnerOrders: false, referralOrders: false, closedReferral: false, scheme: null });
    } else {
      changeModel({ ...model!, audience, scheme: scheme ?? shopScheme,
        partnerOrders: model!.audience === "BUYERS" ? settings.fulfillment !== "PICKUP" : model!.partnerOrders,
        referralOrders: model!.audience === "BUYERS" || model!.referralOrders,
        directOrders: audience !== "PARTNERS" && model!.directOrders,
        closedReferral: audience === "PARTNERS" && model!.closedReferral });
    }
  }

  return <section aria-labelledby="store-model-title" className="space-y-4 border-t border-hairline pt-4">
    <h2 id="store-model-title" className="text-xl font-bold">Модель магазина</h2>
    <fieldset className="space-y-3">
      <legend className="mb-2 font-semibold">Кто входит в магазин?</legend>
      <Field label="Аудитория">
        <select className={inputClass} value={model.audience} onChange={event => changeAudience(event.target.value as StoreModel["audience"])}>
          <option value="PARTNERS">Только дропшипперы</option>
          <option value="EVERYONE">Покупатели и дропшипперы</option>
          <option value="BUYERS">Только покупатели</option>
        </select>
      </Field>
      {model.audience === "PARTNERS" && <p className="text-sm text-muted">Действующие дропшипперы входят в кабинет. За доступом продавца нужно обратиться к владельцу.</p>}
    </fieldset>
    <fieldset className="space-y-3">
      <legend className="mb-2 font-semibold">Как создаётся заказ?</legend>
      {model.audience !== "BUYERS" && <Field label="Способы продажи">
        <select className={inputClass} value={channels} onChange={event => changeModel({ ...model,
          partnerOrders: event.target.value !== "REFERRAL", referralOrders: event.target.value !== "PARTNER",
          closedReferral: event.target.value !== "PARTNER" && model.closedReferral })}>
          <option value="PARTNER">Продавец оформляет заказ клиента</option>
          <option value="REFERRAL">Покупатель заказывает по ссылке</option>
          <option value="BOTH">Оба способа</option>
        </select>
      </Field>}
      <label className="flex min-h-11 items-center gap-3">
        <input type="checkbox" checked={model.directOrders} disabled={model.audience !== "EVERYONE"}
          onChange={event => changeModel({ ...model, directOrders: event.target.checked })} />
        Принимать прямые розничные заказы
      </label>
      {model.audience === "PARTNERS" && model.referralOrders && <label className="flex min-h-11 items-center gap-3">
        <input type="checkbox" checked={model.closedReferral}
          onChange={event => changeModel({ ...model, closedReferral: event.target.checked })} />
        Разрешить покупку в закрытом каталоге по действительной партнёрской ссылке
      </label>}
    </fieldset>
    <fieldset className="space-y-3">
      <legend className="mb-2 font-semibold">Кто хранит, отправляет и принимает оплату?</legend>
      {scheme ? <>
        <Field label="Товар и отправка">
          <select className={inputClass} value={scheme.stockOwner === "PARTNER" ? "PARTNER" : scheme.paymentRecipient === "PARTNER" ? "SELLER" : "SHOP"}
            onChange={event => {
              const value = event.target.value;
              changeModel({ ...model, scheme: value === "PARTNER"
                ? { ...scheme, stockOwner: "PARTNER", partnerId: "" }
                : { stockOwner: "SHOP", paymentRecipient: value === "SELLER" ? "PARTNER" : "SHOP", shopShareUnitMinor: scheme.shopShareUnitMinor } });
            }}>
            <option value="SHOP">Товар мой, оплата мне</option>
            <option value="SELLER">Товар мой, оплата продавцу</option>
            <option value="PARTNER">Товар и отправка у партнёра</option>
          </select>
        </Field>
        {scheme.stockOwner === "PARTNER" && <>
          <Field label="Партнёр, который хранит и отправляет товар">
            <select className={inputClass} value={scheme.partnerId} onChange={event => changeModel({ ...model, scheme: { ...scheme, partnerId: event.target.value } })}>
              <option value="">Выберите партнёра</option>
              {scheme.partnerId && !partners.some(partner => partner.id === scheme.partnerId) &&
                <option value={scheme.partnerId}>Ранее выбранный партнёр</option>}
              {partners.map(partner => <option key={partner.id} value={partner.id}>{partner.name}</option>)}
            </select>
          </Field>
          {partnerError && <p role="alert">Список партнёров недоступен. Откройте настройки заново.</p>}
          <Field label="Кто принимает оплату">
            <select className={inputClass} value={scheme.paymentRecipient}
              onChange={event => changeModel({ ...model, scheme: { ...scheme, paymentRecipient: event.target.value as StoreScheme["paymentRecipient"] } })}>
              <option value="SHOP">Поставщик</option><option value="PARTNER">Партнёр, который отправляет товар</option>
            </select>
          </Field>
        </>}
        <Field label="Доля поставщика за единицу нового товара, BYN">
          <input className={inputClass} inputMode="decimal" value={shareText ?? String(scheme.shopShareUnitMinor / 100)}
            onChange={event => {
              const value = event.target.value;
              setShareText(value);
              const match = /^(\d{1,8})(?:[.,](\d{1,2}))?$/.exec(value.trim());
              const minor = match ? Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0")) : -1;
              changeModel({ ...model, scheme: { ...scheme, shopShareUnitMinor: minor } });
            }} />
        </Field>
        <p>{scheme.stockOwner === "PARTNER" ? "Партнёр хранит и отправляет товар. Возврат товара принимает этот же партнёр."
          : "Поставщик хранит и отправляет товар. Возврат товара принимает поставщик."}</p>
      </> : <p>Поставщик хранит и отправляет товар, принимает оплату и возвраты.</p>}
      <p className="text-sm text-muted">Настройки наследуют новые карточки. Схему конкретного товара можно проверить и изменить в его карточке.</p>
    </fieldset>
    {issue && <p role="alert" className="text-warning">{issue}</p>}
    {!issue && <section className="app-panel space-y-2" aria-label="Как будет работать магазин">
      <h3 className="text-lg font-semibold">Как будет работать магазин</h3>
      {model.partnerOrders && <p>Продавец оформляет заказ и указывает получателя и цену.</p>}
      {model.referralOrders && <p>Покупатель открывает партнёрскую ссылку, выбирает покупку по ней и оформляет заказ сам.</p>}
      {model.directOrders && <p>Покупатель может оформить заказ при прямом входе в каталог.</p>}
      {model.audience === "PARTNERS" && <p>При обычном входе покупатель увидит сообщение о закрытом каталоге.</p>}
      {preview && <>
        <h4 className="font-semibold">Пример заказа на {money(preview.customerMinor)} при доле поставщика {money(preview.shopMinor)}</h4>
        <p>{party(preview.debtor)} получает от покупателя {money(preview.customerMinor)} и перечисляет {money(preview.transferMinor)} {toParty(preview.creditor)}. Заработок продавца — {money(preview.partnerProfitMinor)}.</p>
        <p>Полный возврат до перевода. {party(preview.debtor)} возвращает покупателю {money(preview.refundMinor)}. Долг между сторонами — {money(preview.dueBeforeTransferMinor)}.</p>
        <p>Полный возврат после перевода. {party(preview.debtor)} возвращает покупателю {money(preview.refundMinor)}. {party(preview.creditor)} должен вернуть {money(preview.reverseAfterTransferMinor)} {toParty(preview.debtor)}.</p>
      </>}
    </section>}
  </section>;
}
