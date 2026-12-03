"use client";

import Link from "next/link";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { rublesToMinor, shopSettingsInputSchema, type ShopPickupPoint, type ShopSettings, type ShopSettingsInput } from "@watch/contracts";
import { buttonClass, Field, inputClass } from "./admin-catalog-common";
import { AdminPartnerRules } from "./admin-partner-rules";
import { AdminPartnerAdmission } from "./admin-partner-admission";
import { AdminStoreModel, modelFormIssue } from "./admin-store-model";
import { PartnerStart, partnerStartChannels } from "./partner-start";

type Preview = {
  shopName: string; catalogLabel: string; currency: string; fulfillment: "DELIVERY" | "PICKUP";
  unitPriceMinor: number; quantity: number; totalMinor: number;
};
const endpoint = "/api/v1/admin/shop-settings";
const amount = (minor: number, currency: string) => new Intl.NumberFormat("ru", { style: "currency", currency }).format(minor / 100);

export function AdminShopSettings({ csrfToken, canConfigurePartnerRules, canConfigureAdmission }: {
  csrfToken: string; canConfigurePartnerRules?: boolean | undefined; canConfigureAdmission?: boolean | undefined;
}) {
  const [settings, setSettings] = useState<ShopSettings>();
  const [original, setOriginal] = useState<ShopSettings>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [conflicted, setConflicted] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const [unitPrice, setUnitPrice] = useState("");
  const [quantity, setQuantity] = useState("1");
  const [previewFulfillment, setPreviewFulfillment] = useState<Preview["fulfillment"]>("DELIVERY");

  const load = useCallback(async () => {
    setPending(true);
    setError("");
    try {
      const response = await fetch(endpoint, { cache: "no-store" });
      if (!response.ok) throw new Error("Не удалось открыть настройки магазина.");
      const result = await response.json() as ShopSettings;
      setSettings(result);
      setOriginal(result);
      setConflicted(false);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Не удалось открыть настройки магазина.");
    } finally { setPending(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  function edit(fields: Partial<ShopSettings>) {
    setSettings((previous) => previous ? { ...previous, ...fields } : previous);
    setNotice("");
    setPreview(undefined);
  }

  function validated(): ShopSettingsInput {
    if (!settings) throw new Error("Откройте настройки магазина.");
    const issue = modelFormIssue(settings);
    if (issue) throw new Error(issue);
    const { effectiveAt, ...input } = settings;
    const parsed = shopSettingsInputSchema.safeParse(input);
    if (!parsed.success) {
      if (parsed.error.issues.some((issue) => issue.path[0] === "pickupPoints")) {
        throw new Error("Для каждой точки укажите название, адрес и часы выдачи.");
      }
      throw new Error("Проверьте название, ассортимент, валюту и часовой пояс.");
    }
    return parsed.data;
  }

  async function send(isPreview: boolean) {
    if (pending || (conflicted && !isPreview)) return;
    setPending(true);
    setNotice("");
    setError("");
    setPreview(undefined);
    try {
      const input = validated();
      const payload = isPreview ? {
        settings: input, unitPriceMinor: rublesToMinor(unitPrice), quantity: Number(quantity),
        fulfillment: input.fulfillment === "BOTH" ? previewFulfillment : input.fulfillment,
      } : input;
      const response = await fetch(isPreview ? endpoint + "/preview" : endpoint, {
        method: isPreview ? "POST" : "PUT", headers: { "content-type": "application/json", "x-csrf-token": csrfToken },
        body: JSON.stringify(payload), cache: "no-store",
      });
      const result = await response.json();
      if (!response.ok) {
        const failure = result.error;
        if (failure?.code === "EDIT_CONFLICT") {
          setConflicted(true);
          throw new Error("Настройки уже изменены в другом окне. Ваши поля остались здесь. Сверьте их перед обновлением.");
        }
        if (failure?.code === "RUB_PARTNERS_UNAVAILABLE") throw new Error("Для магазина с расчётами в RUB выберите прямую розницу.");
        if (failure?.code === "STORE_MODEL_INVALID") throw new Error(failure.details?.message ?? failure.message);
        if (failure?.code === "CURRENCY_BLOCKED") {
          const { orders, returns, refunds, partnerAccounts, settlements, valuedStock, suggestedEffectiveAt } = failure.details;
          const date = new Date(suggestedEffectiveAt).toLocaleDateString("ru", { timeZone: input.timezone });
          throw new Error(`Смена валюты ждёт сверки. Открытые заказы: ` + orders +
            ", открытые возвраты: " + returns + ", возвраты денег: " + refunds + ", расчёты партнёров: " + partnerAccounts +
            ", открытые переводы: " + (settlements ?? 0) + ", позиции с себестоимостью: " + valuedStock + ". Повторите после закрытия, ориентир " + date + ".");
        }
        throw new Error(isPreview ? "Проверьте пробную цену и количество." : "Не удалось сохранить настройки.");
      }
      if (isPreview) setPreview(result as Preview);
      else {
        const saved = result as ShopSettings;
        setSettings(saved);
        setOriginal(saved);
        setNotice("Изменения действуют с " + new Date(saved.effectiveAt!).toLocaleString("ru", { timeZone: saved.timezone }) + ".");
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Попробуйте ещё раз.");
    } finally { setPending(false); }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void send(false);
  }

  const pickupPoints = settings?.pickupPoints ?? [];
  const modelIssue = settings && modelFormIssue(settings);
  const sellerChannels = settings && partnerStartChannels(settings.storeModel, settings.partnersEnabled, settings.fulfillment);
  const editPoint = (id: string, changes: Partial<ShopPickupPoint>) => {
    edit({ pickupPoints: pickupPoints.map((point) => point.id === id ? { ...point, ...changes } : point) });
  };

  return <main className="app-shell mx-auto min-h-dvh max-w-3xl space-y-4 bg-canvas text-ink">
    <Link href="/admin" className="underline">Управление магазином</Link>
    <h1 className="text-2xl font-bold">Настройки магазина</h1>
    {error && <p role="alert" className="app-panel">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {(!settings || conflicted) && <button className={buttonClass} disabled={pending} onClick={() => void load()}>
      {pending ? "Загружаем…" : "Загрузить актуальные настройки"}
    </button>}
    {settings && <form onSubmit={save} className="app-panel space-y-4">
      <Field label="Название магазина">
        <input className={inputClass} required maxLength={120} value={settings.shopName} onChange={(event) => edit({ shopName: event.target.value })} />
      </Field>
      <Field label="Что продаёте?">
        <input className={inputClass} required maxLength={80} value={settings.catalogLabel} onChange={(event) => edit({ catalogLabel: event.target.value })} />
      </Field>
      <Field label="Как покупатель получит товар?">
        <select className={inputClass} value={settings.fulfillment} onChange={(event) => edit({ fulfillment: event.target.value as ShopSettings["fulfillment"] })}>
          <option value="DELIVERY">Доставка</option><option value="PICKUP">Самовывоз</option>
          <option value="BOTH">Доставка и самовывоз</option>
        </select>
      </Field>
      {settings.fulfillment !== "DELIVERY" && <fieldset className="space-y-3">
        <legend className="font-semibold">Точки самовывоза</legend>
        {!pickupPoints.some((point) => point.enabled) && <p className="text-muted">Для новых заказов самовывоз появится после включения точки.</p>}
        {pickupPoints.map((point, index) => <fieldset key={point.id} className="app-panel space-y-3">
          <legend>Точка {index + 1}</legend>
          <Field label="Название точки">
            <input className={inputClass} required maxLength={120} value={point.name}
              onChange={(event) => editPoint(point.id, { name: event.target.value })} />
          </Field>
          <Field label="Адрес точки">
            <input className={inputClass} required minLength={5} maxLength={500} value={point.address}
              onChange={(event) => editPoint(point.id, { address: event.target.value })} />
          </Field>
          <Field label={`Часы выдачи · ${settings.timezone}`}>
            <input className={inputClass} required maxLength={250} value={point.hours}
              onChange={(event) => editPoint(point.id, { hours: event.target.value })} />
          </Field>
          <label className="flex min-h-11 items-center gap-3">
            <input type="checkbox" checked={point.enabled}
              onChange={(event) => editPoint(point.id, { enabled: event.target.checked })} /> Принимать заказы на эту точку
          </label>
          <button type="button" className={buttonClass}
            onClick={() => edit({ pickupPoints: pickupPoints.filter((entry) => entry.id !== point.id) })}>Убрать точку</button>
        </fieldset>)}
        {pickupPoints.length < 10 && <button type="button" className={buttonClass}
          onClick={() => edit({ pickupPoints: [...pickupPoints, { id: crypto.randomUUID(), name: "", address: "", hours: "", enabled: true }] })}>Добавить точку самовывоза</button>}
      </fieldset>}
      {!settings.storeModel && <label className="flex min-h-11 items-center gap-3">
        <input type="checkbox" checked={settings.partnersEnabled} onChange={(event) => edit({ partnersEnabled: event.target.checked })} />
        Работаю с партнёрами
      </label>}
      <Field label="Валюта магазина">
        <select className={inputClass} value={settings.currency} onChange={(event) => edit({ currency: event.target.value })}>
          {!["BYN", "RUB"].includes(settings.currency) && <option value={settings.currency}>{settings.currency}</option>}
          <option value="BYN">BYN · белорусский рубль</option><option value="RUB">RUB · российский рубль</option>
        </select>
      </Field>
      <Field label="Часовой пояс">
        <input className={inputClass} list="shop-timezones" value={settings.timezone} required onChange={(event) => edit({ timezone: event.target.value })} />
      </Field>
      <datalist id="shop-timezones"><option value="Europe/Minsk" /><option value="Europe/Moscow" />
        <option value="Europe/Kaliningrad" /><option value="Asia/Yekaterinburg" /><option value="UTC" /></datalist>
      {original?.currency !== settings.currency && <p className="text-muted">
        После смены валюты опубликованные карточки станут черновиками, текущие корзины очистятся.
        Назначьте цены в новой валюте перед публикацией.
      </p>}
      <AdminStoreModel key={settings.version} settings={settings} onChange={edit} />
      {sellerChannels && <details className="space-y-3 border-t border-hairline pt-4">
        <summary className="min-h-11 cursor-pointer font-semibold">Предпросмотр первого экрана продавца</summary>
        {modelIssue ? <p>Устраните замечания в модели магазина, чтобы увидеть первый экран продавца.</p>
          : sellerChannels.PARTNER || sellerChannels.REFERRAL ? <>
            <p className="text-sm text-muted">Первое действие после допуска и подтверждения условий. Предпросмотр учитывает черновик модели магазина.</p>
            <PartnerStart channels={sellerChannels} preview />
          </> : <p>Новые партнёрские продажи отключены. Заказы и начисления доступны в истории.</p>}
      </details>}
      <button className={buttonClass} disabled={pending || conflicted || !!modelIssue}>Сохранить настройки</button>
    </form>}
    {canConfigureAdmission && original?.partnersEnabled && <AdminPartnerAdmission csrfToken={csrfToken} />}
    {canConfigurePartnerRules && original?.partnersEnabled && original.currency === "BYN" &&
      <AdminPartnerRules csrfToken={csrfToken} timezone={original.timezone} />}
    {settings && <section className="app-panel space-y-3">
      <h2 className="text-xl font-bold">Предпросмотр и пробный заказ</h2>
      <div className="space-y-1"><strong>{settings.shopName}</strong><p>{settings.catalogLabel}</p></div>
      <Field label={"Пробная цена, " + settings.currency}>
        <input className={inputClass} inputMode="decimal" value={unitPrice} onChange={(event) => { setUnitPrice(event.target.value); setPreview(undefined); }} />
      </Field>
      <Field label="Количество">
        <input className={inputClass} type="number" min={1} max={100} value={quantity} onChange={(event) => { setQuantity(event.target.value); setPreview(undefined); }} />
      </Field>
      {settings.fulfillment === "BOTH" && <Field label="Способ получения пробного заказа">
        <select className={inputClass} value={previewFulfillment} onChange={(event) => {
          setPreviewFulfillment(event.target.value as Preview["fulfillment"]); setPreview(undefined);
        }}><option value="DELIVERY">Доставка</option><option value="PICKUP">Самовывоз</option></select>
      </Field>}
      <button className={buttonClass} disabled={pending} onClick={() => void send(true)}>Рассчитать пробный заказ</button>
      {preview && <div role="status">
        <p>{preview.fulfillment === "PICKUP" ? "Подготовьте товар к выдаче" : "Подготовьте товар к доставке"}.</p>
        <p>{preview.quantity} шт. × {amount(preview.unitPriceMinor, preview.currency)} = {amount(preview.totalMinor, preview.currency)}.</p>
      </div>}
    </section>}
    {settings?.effectiveAt && <Link href="/admin/catalog" className={buttonClass}>Открыть каталог</Link>}
  </main>;
}
