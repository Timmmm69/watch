"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

type Due = { debtorPartnerId: string | null; creditorPartnerId: string | null; amountMinor: number };
type Settlement = { currency: string; due: Due | null; entries: (Due & {
  id: string; kind: "OBLIGATION" | "TRANSFER"; reference: string | null; sourceKind: string | null;
})[] };

export function OrderPartnerSettlement({ orderId, request, partnerName, refreshKey }: {
  orderId: string; request: (url: string, payload?: object) => Promise<unknown>; partnerName: string; refreshKey: number;
}) {
  const endpoint = `/api/v1/admin/orders/${encodeURIComponent(orderId)}/partner-settlement`;
  const [result, setResult] = useState<Settlement | null>(null);
  const [reference, setReference] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const attempt = useRef<{ signature: string; operationKey: string; occurredAt: string } | null>(null);
  const busy = useRef(false);

  const load = useCallback(async () => setResult(await request(endpoint) as Settlement), [endpoint, request]);
  useEffect(() => {
    void load().catch(() => setError("Не удалось загрузить расчёт с партнёром."));
  }, [load, refreshKey]);

  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!result?.due || !confirmed || busy.current) return;
    busy.current = true; setPending(true); setError(""); setSaved(false);
    const payload = { ...result.due, reference: reference.trim(), confirmed: true };
    const signature = JSON.stringify(payload);
    if (attempt.current?.signature !== signature)
      attempt.current = { signature, operationKey: crypto.randomUUID(), occurredAt: new Date().toISOString() };
    try {
      setResult(await request(endpoint, { ...payload, operationKey: attempt.current.operationKey,
        occurredAt: attempt.current.occurredAt }) as Settlement);
      setReference(""); setConfirmed(false); setSaved(true); attempt.current = null;
    } catch (cause) {
      const code = (cause as { code?: string }).code;
      if (code === "NO_SETTLEMENT_DUE") {
        setError("Сумма к расчёту изменилась. Проверьте текущий долг.");
        await load().catch(() => setResult(null));
      } else setError(code === "IDEMPOTENCY_CONFLICT" ? "Этот идентификатор уже использован. Сверьте журнал переводов."
        : "Не удалось сохранить перевод. Проверьте идентификатор и повторите.");
    } finally { busy.current = false; setPending(false); }
  }

  const money = (minor: number) => new Intl.NumberFormat("ru-BY", { style: "currency", currency: result?.currency ?? "BYN" }).format(minor / 100);
  const direction = (item: Due) => `${item.debtorPartnerId ? partnerName : "Магазин"} → ${item.creditorPartnerId ? partnerName : "Магазин"}`;
  return <section className="app-panel space-y-3" aria-label="Расчёт за товар партнёра">
    <h2 className="text-xl font-semibold">Расчёт за товар партнёра</h2>
    {error && <p role="alert" className="text-danger">{error}</p>}
    {saved && <p role="status">Перевод подтверждён и записан.</p>}
    <button type="button" className="min-h-11 underline" disabled={pending}
      onClick={() => void load().catch(() => setError("Не удалось обновить расчёт."))}>Обновить расчёт</button>
    {result && <>
      <p>{result.due ? <>К расчёту {money(result.due.amountMinor)} · {direction(result.due)}</> : "Долга по заказу нет."}</p>
      {result.entries.length > 0 && <ul className="space-y-2" aria-label="Журнал расчётов">
        {result.entries.map(entry => <li key={entry.id} className="break-words">
          {entry.kind === "TRANSFER" ? "Подтверждённый перевод" : entry.sourceKind === "RETURN" || entry.sourceKind === "CANCEL" ? "Корректировка обязательства" : "Обязательство"} · {money(entry.amountMinor)} · {direction(entry)}
          {entry.reference && <span className="block text-sm text-muted">{entry.reference}</span>}
        </li>)}
      </ul>}
      {result.due && <form className="space-y-3" onSubmit={confirm}>
        <fieldset className="space-y-3" disabled={pending}>
          <label className="block">Идентификатор сверки перевода
            <input className="app-input mt-1 min-h-11 w-full" value={reference} maxLength={200} required
              onChange={event => setReference(event.target.value)} />
          </label>
          <label className="flex min-h-11 items-center gap-2">
            <input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />
            Подтверждаю, что сверил внешний перевод
          </label>
          <button className="app-button app-button-primary min-h-11" disabled={!confirmed || pending}>Записать подтверждённый перевод</button>
        </fieldset>
      </form>}
    </>}
  </section>;
}
