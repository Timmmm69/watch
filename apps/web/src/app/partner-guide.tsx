import type { PartnerGuide, PartnerGuideAcceptance } from "@watch/contracts";

function formattedMoney(minor: number, currency: string) {
  return new Intl.NumberFormat("ru-BY", { style: "currency", currency }).format(minor / 100);
}

export function PartnerGuideCard({ guide }: { guide: PartnerGuide }) {
  const { rule, holdDays, minimumPayoutMinor } = guide.rules;
  const reward = rule?.kind === "PERCENT" ? `${rule.basisPoints / 100}% от цены товара после скидок, без доставки.`
    : rule?.kind === "FIXED" ? `${formattedMoney(rule.amountMinor, guide.currency)} за единицу.`
    : "Вознаграждение по ссылке определяется условиями товара.";
  return <div className="space-y-3 break-words">
    <p className="text-sm text-muted">Версия {guide.version.slice(0, 12)}</p>
    <ul className="list-disc space-y-2 pl-5">
      {guide.sellerOrders && <li>Вы можете оформить заказ за покупателя. Цена и расчёт с поставщиком указаны при оформлении.</li>}
      {guide.referralOrders && <li>Покупатель может оформить заказ по вашей ссылке. {reward} У отдельного товара могут быть свои условия.</li>}
      {guide.stockOwner && <li>{guide.stockOwner === "SHOP" ? "Товар хранит, передаёт и принимает обратно поставщик."
        : "Товар хранит, передаёт и принимает обратно назначенный продавец."}</li>}
      {guide.paymentRecipient && <li>{guide.paymentRecipient === "SHOP" ? "Поставщик принимает оплату и рассчитывается с продавцом."
        : "Продавец принимает оплату и перечисляет согласованную долю поставщику."}</li>}
      {guide.referralOrders && <li>Удержание начислений — {holdDays} дн. Минимум для выплаты — {formattedMoney(minimumPayoutMinor, guide.currency)}.</li>}
    </ul>
    {guide.notes && <p className="whitespace-pre-wrap">{guide.notes}</p>}
  </div>;
}

export function PartnerGuideHistory({ history }: { history: PartnerGuideAcceptance[] }) {
  return <section className="space-y-2" aria-label="История принятых памяток">
    <h2 className="text-lg font-bold">История принятых памяток</h2>
    {history.length === 0 && <p className="text-sm text-muted">Принятых памяток пока нет.</p>}
    {history.map(({ guide, acceptedAt }) => <details key={guide.version} className="border-b border-hairline py-2">
      <summary className="min-h-11 cursor-pointer py-2">
        Версия {guide.version.slice(0, 12)} · {new Date(acceptedAt).toLocaleString("ru-BY")}
      </summary>
      <PartnerGuideCard guide={guide} />
    </details>)}
  </section>;
}
