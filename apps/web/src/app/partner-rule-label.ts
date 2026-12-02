import type { PartnerRule } from "@watch/contracts";

export function partnerRuleLabel(rule: PartnerRule, currency: string) {
  switch (rule.kind) {
    case "FIXED": return new Intl.NumberFormat("ru-BY", { style: "currency", currency }).format(rule.amountMinor / 100) + " за штуку";
    case "PERCENT": return new Intl.NumberFormat("ru-BY", { maximumFractionDigits: 2 }).format(rule.basisPoints / 100) + "% от стоимости товара";
    case "PARTNER_PRICE": return "Партнёр задаёт цену продажи";
  }
}
