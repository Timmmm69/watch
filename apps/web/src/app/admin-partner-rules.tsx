"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { minorToRubles, partnerProductRuleInputSchema, partnerRulePreviewInputSchema, partnerShopRulesInputSchema,
  previewPartnerReward, rublesToMinor, type PartnerProductRule, type PartnerRule, type PartnerShopRules } from "@watch/contracts";
import { buttonClass, Field, inputClass } from "./admin-catalog-common";
import { partnerRuleLabel } from "./partner-rule-label";

const path = "/api/v1/admin/partner-rules";
const money = (minor: number, currency: string) =>
  new Intl.NumberFormat("ru-BY", { style: "currency", currency }).format(minor / 100);
type Mode = PartnerRule["kind"] | "INHERIT";

export function AdminPartnerRules({ csrfToken, timezone, productId }: {
  csrfToken: string; timezone: string; productId?: string;
}) {
  const endpoint = productId ? `/api/v1/admin/products/${productId}/partner-rule` : path;
  const [shop, setShop] = useState<PartnerShopRules>();
  const [version, setVersion] = useState(0);
  const [effectiveAt, setEffectiveAt] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>("INHERIT");
  const [fixed, setFixed] = useState("");
  const [rate, setRate] = useState("");
  const [holdDays, setHoldDays] = useState("");
  const [minimum, setMinimum] = useState("");
  const [price, setPrice] = useState("150");
  const [discount, setDiscount] = useState("0");
  const [quantity, setQuantity] = useState("2");
  const [partnerPrice, setPartnerPrice] = useState("165");
  const [pending, setPending] = useState(false);
  const [conflicted, setConflicted] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const apply = useCallback((data: PartnerShopRules | PartnerProductRule) => {
    const settings = "shop" in data ? data.shop : data;
    setShop(settings);
    setVersion(data.version);
    setEffectiveAt(data.effectiveAt);
    setMode(data.rule?.kind ?? "INHERIT");
    setFixed(data.rule?.kind === "FIXED" ? minorToRubles(data.rule.amountMinor) : "");
    setRate(data.rule?.kind === "PERCENT" ? minorToRubles(data.rule.basisPoints) : "");
    setHoldDays(String(settings.holdDays));
    setMinimum(minorToRubles(settings.minimumPayoutMinor));
    setConflicted(false);
  }, []);

  const load = useCallback(async () => {
    setPending(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(endpoint, { cache: "no-store" });
      if (!response.ok) throw new Error("Не удалось открыть условия партнёрских продаж.");
      apply(await response.json());
    } catch (failure) { setError((failure as Error).message); }
    finally { setPending(false); }
  }, [apply, endpoint]);
  useEffect(() => { void load(); }, [load]);

  function draftRule(): PartnerRule | null {
    switch (mode) {
      case "FIXED": return { kind: mode, amountMinor: rublesToMinor(fixed) };
      case "PERCENT": return { kind: mode, basisPoints: rublesToMinor(rate) };
      case "PARTNER_PRICE": return { kind: mode };
      case "INHERIT": return null;
    }
  }

  const currency = shop?.currency ?? "BYN";
  let previewRule: PartnerRule | undefined;
  let calculation: ReturnType<typeof previewPartnerReward> | undefined;
  try {
    previewRule = draftRule() ?? (productId ? shop?.rule ?? undefined : undefined);
    if (previewRule) {
      const input = partnerRulePreviewInputSchema.safeParse({
        rule: previewRule, unitPriceMinor: rublesToMinor(price), quantity: Number(quantity),
        discountUnitMinor: previewRule.kind === "PERCENT" ? rublesToMinor(discount) : 0,
        ...(previewRule.kind === "PARTNER_PRICE" ? { partnerSalePriceMinor: rublesToMinor(partnerPrice) } : {}),
      });
      if (input.success) calculation = previewPartnerReward(input.data);
    }
  } catch { /* An incomplete input has no preview until it contains a valid amount. */ }
  const previewMode = previewRule?.kind ?? (mode !== "INHERIT" ? mode : undefined);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || conflicted) return;
    setPending(true);
    setError("");
    setNotice("");
    try {
      let input;
      try {
        const rule = draftRule();
        input = productId ? partnerProductRuleInputSchema.parse({ version, rule })
          : partnerShopRulesInputSchema.parse({ version, rule,
            holdDays: holdDays === "" ? NaN : Number(holdDays), minimumPayoutMinor: rublesToMinor(minimum) });
      } catch {
        throw new Error("Проверьте ставку, срок удержания и минимум выплаты. Процент может быть от 0 до 100.");
      }
      const response = await fetch(endpoint, { method: "PUT", cache: "no-store",
        headers: { "content-type": "application/json", "x-csrf-token": csrfToken }, body: JSON.stringify(input) });
      const result = await response.json();
      if (response.status === 409 && result.error?.code === "EDIT_CONFLICT") {
        setConflicted(true);
        throw new Error("Условия уже сохранены в другом окне. Сверьте введённые значения перед загрузкой новой версии.");
      }
      if (result.error?.code === "SETTLEMENT_EXCEEDS_PRICE")
        throw new Error("Вознаграждение вместе с расчётом поставщика превышает цену товара. Уменьшите ставку или задайте исключение для товара.");
      if (!response.ok) throw new Error("Не удалось сохранить условия партнёрских продаж.");
      apply(result);
      setNotice("Изменения сохранены. Они действуют для новых заказов.");
    } catch (failure) { setError((failure as Error).message); }
    finally { setPending(false); }
  }

  return <section className="app-panel min-w-0 space-y-3" aria-label={productId ? "Партнёрское правило товара" : "Правила партнёрских продаж"}>
    <h2 className="text-xl font-bold">{productId ? "Партнёрское правило товара" : "Правила партнёрских продаж"}</h2>
    {error && <p role="alert" className="text-danger">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {(!shop || conflicted) && <button type="button" className={buttonClass} disabled={pending} onClick={() => void load()}>
      {pending ? "Загрузка…" : "Загрузить действующие условия"}
    </button>}
    {shop && <form className="space-y-3" onSubmit={save} onChange={() => setNotice("")}>
      <p className="text-sm text-muted">{productId
        ? `Исключение на товаре действует первым. Правило магазина: ${shop.rule ? partnerRuleLabel(shop.rule, currency) : "сумма из карточки варианта"}.`
        : "Общее правило действует для заказов с комиссией. Индивидуальную комиссию и схему взаиморасчёта можно проверить в карточке товара."}</p>
      {effectiveAt && <p className="text-sm text-muted">Версия {version}. Для заказов с {new Date(effectiveAt).toLocaleString("ru-BY", { timeZone: timezone })}.</p>}
      <fieldset disabled={pending} className="min-w-0 space-y-3">
        <Field label={productId ? "Правило товара" : "Общее правило магазина"}>
          <select className={inputClass} value={mode} onChange={event => setMode(event.target.value as Mode)}>
            <option value="INHERIT">{productId ? "Использовать правило магазина" : "Сумма из карточки варианта"}</option>
            <option value="FIXED">Сумма за штуку</option>
            <option value="PERCENT">Процент от стоимости товара</option>
            <option value="PARTNER_PRICE">Партнёр задаёт цену продажи</option>
          </select>
        </Field>
        {mode === "FIXED" && <Field label={`Вознаграждение за штуку, ${currency}`}>
          <input className={inputClass} inputMode="decimal" required value={fixed} onChange={event => setFixed(event.target.value)} />
        </Field>}
        {mode === "PERCENT" && <Field label="Вознаграждение, %">
          <input className={inputClass} inputMode="decimal" required value={rate} onChange={event => setRate(event.target.value)} />
        </Field>}
        {!productId && <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Срок удержания, дней после доставки">
            <input className={inputClass} type="number" min={0} max={3650} required value={holdDays} onChange={event => setHoldDays(event.target.value)} />
          </Field>
          <Field label={`Минимум новой выплаты, ${currency}`}>
            <input className={inputClass} inputMode="decimal" required value={minimum} onChange={event => setMinimum(event.target.value)} />
          </Field>
        </div>}
        {previewMode && <section className="min-w-0 space-y-3 border-t border-hairline pt-3" aria-label="Пример вознаграждения">
          <h3 className="font-semibold">Пример вознаграждения</h3>
          <p className="text-sm text-muted">{previewMode === "PERCENT"
            ? "База — цена товара за штуку после скидки. Доставка в расчёт не входит. Половина копейки округляется вверх за каждую штуку."
            : previewMode === "FIXED" ? "Заданная сумма начисляется за каждую штуку, купленную по ссылке партнёра."
              : "В заказе, который оформляет партнёр, его заработок — разница между ценой покупателя и ценой магазина для партнёра. Покупка по ссылке идёт по розничной цене с комиссией 0."}</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={previewMode === "PARTNER_PRICE" ? `Цена магазина для партнёра, ${currency}` : `Цена товара в примере, ${currency}`}>
              <input className={inputClass} inputMode="decimal" value={price} onChange={event => setPrice(event.target.value)} />
            </Field>
            <Field label="Количество в примере">
              <input className={inputClass} inputMode="numeric" value={quantity} onChange={event => setQuantity(event.target.value)} />
            </Field>
            {previewMode === "PERCENT" && <Field label={`Скидка за штуку в примере, ${currency}`}>
              <input className={inputClass} inputMode="decimal" value={discount} onChange={event => setDiscount(event.target.value)} />
            </Field>}
            {previewMode === "PARTNER_PRICE" && <Field label={`Цена покупателя в примере, ${currency}`}>
              <input className={inputClass} inputMode="decimal" value={partnerPrice} onChange={event => setPartnerPrice(event.target.value)} />
            </Field>}
          </div>
          <p aria-live="polite">{calculation
            ? <>{previewMode === "PERCENT" && <>База {money(calculation.baseMinor, currency)}. </>}
              {quantity} × {money(calculation.unitRewardMinor, currency)} = <strong>{money(calculation.rewardMinor, currency)}</strong></>
            : "Заполните ставку и значения примера для расчёта."}</p>
        </section>}
        <button type="submit" className={buttonClass} disabled={pending || conflicted}>
          {productId ? "Сохранить правило товара" : "Сохранить условия партнёров"}
        </button>
      </fieldset>
    </form>}
  </section>;
}
