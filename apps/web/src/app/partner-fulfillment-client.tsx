"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { AdminReturnInspection } from "@watch/contracts";

type Stock = { variantId: string; sku: string; title: string; onHand: number; reserved: number; available: number };
type ReturnLine = { id: string; orderItemId: string; title: string; quantity: number; inspectedQuantity: number };
type FulfillmentReturn = { id: string; status: string; items: ReturnLine[] };
type Contact = { recipientName: string | null; phone: string | null; address: string | null; comment: string | null };
type Order = {
  id: string; publicNumber: string; status: string; totalMinor: number; currency: string;
  pickupPoint?: { name: string; address: string; hours: string };
  items: { id: string; title: string; quantity: number; returnableQuantity?: number }[]; allowedActions: string[];
  contact?: Contact; returns: FulfillmentReturn[]; canReceiveReturn: boolean; overduePickup?: boolean;
};
type Overview = { stock: Stock[]; orders: Order[] };

const inspectionStorageKey = "watch:partner-return-inspections";
const actionLabels: Record<string, string> = {
  CONFIRMED: "Подтвердить", FULFILLING: "Начать сборку", READY_FOR_PICKUP: "Готов к выдаче",
  SHIPPED: "Отправить", DELIVERED: "Выдан", DELIVERY_FAILED: "Не доставлен", CANCELLED: "Отменить"
};
const returnLabels: Record<string, string> = { REQUESTED: "Ожидает приёмки", COMPLETED: "Завершён", REJECTED: "Отклонён" };
const money = (value: number, currency: string) => new Intl.NumberFormat("ru-BY", { style: "currency", currency }).format(value / 100);

function errorText(response: Response, body: { error?: { code?: string } }) {
  if (response.status === 401) return "Откройте приложение заново через Telegram.";
  if (response.status === 403) return "Действие недоступно для этого задания.";
  if (body.error?.code === "NOT_FOUND") return "Задание не найдено или уже передано другому исполнителю.";
  if (body.error?.code === "INVALID_ORDER_TRANSITION") return "Статус уже изменён. Обновите задания.";
  if (body.error?.code === "RETURN_NOT_ALLOWED") return "Действие недоступно для этого возврата. Обновите задания.";
  if (body.error?.code === "RETURN_QUANTITY_EXCEEDED") return "Количество превышает доступное к возврату.";
  return "Не удалось сохранить действие. Обновите задания и повторите попытку.";
}

class FulfillmentRequestError extends Error {
  readonly inspectionRejected: boolean;

  constructor(response: Response, body: { error?: { code?: string } }) {
    const invalidInput = response.status === 400 && body.error?.code === "VALIDATION_ERROR";
    super(invalidInput ? "Проверьте поля формы." : errorText(response, body));
    this.inspectionRejected = invalidInput || (response.status === 409 && body.error?.code === "RETURN_QUANTITY_EXCEEDED");
  }
}

export function PartnerFulfillmentScreen() {
  const token = useRef("");
  const busy = useRef(false);
  const [data, setData] = useState<Overview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [pending, setPending] = useState("");
  const [returnForm, setReturnForm] = useState<string | null>(null);
  const [returnReason, setReturnReason] = useState("");
  const [returnQuantities, setReturnQuantities] = useState<Record<string, number>>({});
  const [rejectForm, setRejectForm] = useState<string | null>(null);
  const [rejectionReason, setRejectionReason] = useState("");
  const [inspectForm, setInspectForm] = useState<string | null>(null);
  const [inspection, setInspection] = useState<Record<string, { quantity: number; saleableQuantity: number }>>({});
  const [inspectionReason, setInspectionReason] = useState("");
  const [inspectionAttempts, setInspectionAttempts] = useState<Record<string, AdminReturnInspection>>({});
  const createReturnAttempts = useRef(new Map<string, string>());

  const request = useCallback(async (path: string, payload?: object, headers?: Record<string, string>) => {
    const send = () => fetch(path, {
      method: payload ? "POST" : "GET", credentials: "same-origin", cache: "no-store",
      headers: payload ? { "content-type": "application/json", "x-csrf-token": token.current, ...headers } : undefined,
      body: payload ? JSON.stringify(payload) : undefined
    });
    let response = await send();
    if (response.status === 401) {
      const session = await fetch("/api/v1/auth/session", { credentials: "same-origin", cache: "no-store" });
      if (session.ok) { token.current = (await session.json() as { csrfToken: string }).csrfToken; response = await send(); }
    }
    if (!response.ok) throw new FulfillmentRequestError(response, (await response.json().catch(() => null)) ?? {});
    return response.json();
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const session = await fetch("/api/v1/auth/session", { credentials: "same-origin", cache: "no-store" });
      if (!session.ok) throw new Error("Откройте приложение заново через Telegram.");
      token.current = (await session.json() as { csrfToken: string }).csrfToken;
      setData(await request("/api/v1/partner/fulfillment") as Overview);
      setError("");
    } catch (cause) { setData(null); setError((cause as Error).message); }
    finally { setLoading(false); }
  }, [request]);

  useEffect(() => {
    try {
      const saved = sessionStorage.getItem(inspectionStorageKey);
      if (saved) setInspectionAttempts(JSON.parse(saved) as Record<string, AdminReturnInspection>);
    } catch { /* Storage can be unavailable in the embedded browser. */ }
    void refresh();
  }, [refresh]);

  const transition = async (order: Order, target: string) => {
    if (busy.current) return;
    busy.current = true; setPending(`${order.id}:${target}`); setError("");
    try {
      await request(`/api/v1/partner/fulfillment/orders/${encodeURIComponent(order.id)}/transition`, { target });
      await refresh();
    } catch (cause) { setError((cause as Error).message); }
    finally { busy.current = false; setPending(""); }
  };

  const createReturn = async (event: FormEvent<HTMLFormElement>, order: Order) => {
    event.preventDefault();
    if (busy.current) return;
    const items = order.items.map((item) => ({ orderItemId: item.id, quantity: returnQuantities[item.id] ?? 0 })).filter((item) => item.quantity > 0);
    if (!items.length || !returnReason.trim()) {
      setError(!returnReason.trim() ? "Укажите причину возврата." : "Выберите хотя бы один товар для возврата."); return;
    }
    busy.current = true; setPending(`${order.id}:return`); setError("");
    try {
      const payload = { reason: returnReason.trim(), items };
      const fingerprint = JSON.stringify([order.id, payload]);
      let operationKey = createReturnAttempts.current.get(fingerprint);
      if (!operationKey) { operationKey = crypto.randomUUID(); createReturnAttempts.current.set(fingerprint, operationKey); }
      await request(`/api/v1/partner/fulfillment/orders/${encodeURIComponent(order.id)}/returns`, payload, { "Idempotency-Key": operationKey });
      createReturnAttempts.current.delete(fingerprint);
      setReturnForm(null); setReturnReason(""); setReturnQuantities({}); await refresh();
    } catch (cause) {
      setError(cause instanceof FulfillmentRequestError ? cause.message : "Не удалось подтвердить регистрацию возврата. Повторите отправку.");
    }
    finally { busy.current = false; setPending(""); }
  };

  const saveInspection = async (returnId: string, attempt: AdminReturnInspection) => {
    if (busy.current) return;
    busy.current = true; setPending(`${returnId}:inspect`); setError("");
    const attempts = { ...inspectionAttempts, [returnId]: attempt };
    const remember = () => {
      setInspectionAttempts({ ...attempts });
      try { sessionStorage.setItem(inspectionStorageKey, JSON.stringify(attempts)); }
      catch { /* Keep the attempt in memory if storage is unavailable. */ }
    };
    remember();
    try {
      const result = await request(`/api/v1/partner/fulfillment/returns/${encodeURIComponent(returnId)}/inspect`, attempt);
      if (result?.id !== returnId || result.status !== "COMPLETED") throw new Error("Inspection acknowledgement missing");
      delete attempts[returnId];
      remember();
      if (inspectForm === returnId) { setInspectForm(null); setInspection({}); setInspectionReason(""); }
      await refresh();
    } catch (cause) {
      // These errors confirm that no inspection was saved under this key.
      if (cause instanceof FulfillmentRequestError && cause.inspectionRejected) {
        delete attempts[returnId];
        remember();
        setError(cause.message);
      } else {
        setError("Не удалось подтвердить сохранение осмотра. Повторите отправку этой записи.");
      }
    } finally { busy.current = false; setPending(""); }
  };

  const inspectReturn = (event: FormEvent<HTMLFormElement>, item: FulfillmentReturn) => {
    event.preventDefault();
    if (busy.current || inspectionAttempts[item.id]) return;
    const items = item.items.map((line) => ({ returnItemId: line.id, ...(inspection[line.id] ?? { quantity: 0, saleableQuantity: 0 }) }))
      .filter((line) => line.quantity > 0);
    const reason = inspectionReason.trim();
    if (!items.length || !reason) {
      setError(!reason ? "Укажите результат осмотра." : "Укажите фактически принятое количество."); return;
    }
    void saveInspection(item.id, { reason, items, operationKey: crypto.randomUUID() });
  };

  const completeReturn = async (id: string) => {
    if (busy.current) return;
    busy.current = true; setPending(`${id}:complete`); setError("");
    try { await request(`/api/v1/partner/fulfillment/returns/${encodeURIComponent(id)}/complete`, {}); await refresh(); }
    catch (cause) { setError((cause as Error).message); }
    finally { busy.current = false; setPending(""); }
  };

  const rejectReturn = async (event: FormEvent<HTMLFormElement>, id: string) => {
    event.preventDefault();
    if (busy.current) return;
    const reason = rejectionReason.trim();
    if (!reason) { setError("Укажите причину отклонения."); return; }
    busy.current = true; setPending(`${id}:reject`); setError("");
    try {
      await request(`/api/v1/partner/fulfillment/returns/${encodeURIComponent(id)}/reject`, { reason });
      setRejectForm(null); setRejectionReason("");
      await refresh();
    } catch (cause) { setError((cause as Error).message); }
    finally { busy.current = false; setPending(""); }
  };

  return <main className="app-shell min-h-dvh bg-canvas text-ink"><div className="mx-auto max-w-4xl space-y-5">
    <Link className="inline-flex min-h-11 items-center underline" href="/partner">← Партнёрский кабинет</Link>
    <h1>Исполнение заказов</h1>
    <p className="text-muted">Здесь показаны только ваши остатки, задания и данные получателя, необходимые для исполнения.</p>
    {error && <p role="alert" className="rounded bg-danger-soft p-3 text-danger">{error}</p>}
    <button className="app-button min-h-11 px-4" disabled={loading || !!pending} onClick={() => void refresh()}>Обновить</button>
    {loading && <p role="status">Загрузка заданий…</p>}
    {data && <>
      <section aria-label="Мои остатки" className="app-panel"><h2>Мои остатки</h2>
        {!data.stock.length ? <p>Закреплённых остатков пока нет.</p> : <ul className="mt-3 space-y-3">{data.stock.map((item) => <li key={item.variantId} className="rounded bg-surface-muted p-3">
          <p className="font-semibold break-words">{item.title} · {item.sku}</p><p>На складе {item.onHand} · в резерве {item.reserved} · доступно {item.available}</p>
        </li>)}</ul>}
      </section>
      <section aria-label="Мои задания" className="app-panel"><h2>Мои задания</h2>
        {!data.orders.length ? <p>Активных заданий нет.</p> : <ul className="mt-3 space-y-4">{data.orders.map((order) => <li key={order.id} className="rounded bg-surface-muted p-4 space-y-3">
          <div><h3 className="font-semibold break-words">{order.publicNumber}</h3><p>{order.status} · {money(order.totalMinor, order.currency)}</p>{order.overduePickup && <p className="text-danger">Срок выдачи пропущен. Можно отменить заказ с освобождением резерва.</p>}</div>
          {order.pickupPoint && <section aria-label="Точка выдачи"><h4 className="font-medium">{order.pickupPoint.name}</h4><p>{order.pickupPoint.address}</p><p>{order.pickupPoint.hours}</p></section>}
          <section aria-label="Товары"><h4 className="font-medium">Товары</h4><ul>{order.items.map((item) => <li key={item.id}>{item.title} · {item.quantity} шт.</li>)}</ul></section>
          {order.contact && <section aria-label="Данные получателя"><h4 className="font-medium">Данные получателя</h4>
            {order.contact.recipientName && <p>{order.contact.recipientName}</p>}{order.contact.phone && <p>{order.contact.phone}</p>}{order.contact.address && <p>{order.contact.address}</p>}{order.contact.comment && <p>{order.contact.comment}</p>}
          </section>}
          <div className="flex flex-wrap gap-2">{order.allowedActions.map((target) => <button key={target} className="app-button app-button-primary min-h-11 px-4" disabled={!!pending}
            onClick={() => void transition(order, target)}>{pending === `${order.id}:${target}` ? "Сохранение…" : actionLabels[target] ?? target}</button>)}</div>
          {order.canReceiveReturn && (order.items.some(item => (item.returnableQuantity ?? item.quantity) > 0) ? <>
            <button className="min-h-11 underline" disabled={!!pending} onClick={() => { setReturnForm(returnForm === order.id ? null : order.id); setError(""); }}>Принять возврат</button>
            {returnForm === order.id && <form aria-label={`Возврат ${order.publicNumber}`} className="space-y-3 rounded bg-surface p-3" onSubmit={(event) => void createReturn(event, order)}>
              {order.items.map((item) => {
                const available = item.returnableQuantity ?? item.quantity;
                return <label key={item.id} className="block">{item.title} · доступно к возврату {available} шт.
                  <input className="mt-1 block min-h-11 w-full" type="number" min={0} max={available} value={returnQuantities[item.id] ?? 0}
                    onChange={(event) => setReturnQuantities({ ...returnQuantities, [item.id]: Math.max(0, Math.min(available, Number(event.target.value) || 0)) })} /></label>;
              })}
              <label className="block">Причина<textarea className="mt-1 block w-full" required maxLength={1000} value={returnReason} onChange={(event) => setReturnReason(event.target.value)} /></label>
              <button className="app-button app-button-primary min-h-11 px-4" disabled={!!pending}>Зарегистрировать возврат</button>
            </form>}
          </> : <p>В заказе больше нет товаров, доступных для возврата.</p>)}
          {order.returns.map((item) => { const inspected = item.items.reduce((total, line) => total + line.inspectedQuantity, 0); const quantity = item.items.reduce((total, line) => total + line.quantity, 0); const attempt = inspectionAttempts[item.id]; return <section key={item.id} aria-label={`Возврат ${item.id}`} className="rounded bg-surface p-3 space-y-2"><p>Возврат · {returnLabels[item.status] ?? item.status}</p>
            <ul>{item.items.map((line) => <li key={line.id}>{line.title} · {line.quantity} шт.</li>)}</ul>
            {item.status === "COMPLETED" && <p>Осмотрено {inspected} из {quantity} шт.</p>}
            {attempt && <button className="app-button app-button-primary min-h-11 px-4" disabled={loading || !!pending}
              onClick={() => void saveInspection(item.id, attempt)}>{pending === `${item.id}:inspect` ? "Сохранение…" : "Повторить отправку осмотра"}</button>}
            {item.status === "COMPLETED" && inspected < quantity && !attempt && <><button className="min-h-11 underline" disabled={loading || !!pending} onClick={() => {
              if (inspectForm !== item.id) { setInspection({}); setInspectionReason(""); }
              setInspectForm(inspectForm === item.id ? null : item.id); setError("");
            }}>Осмотреть товар</button>
              {inspectForm === item.id && <form aria-label={`Осмотр возврата ${item.id}`} onSubmit={(event) => void inspectReturn(event, item)} className="space-y-3">
                {item.items.map((line) => { const value = inspection[line.id] ?? { quantity: 0, saleableQuantity: 0 }; const remaining = line.quantity - line.inspectedQuantity; return <fieldset key={line.id} className="space-y-1"><legend>{line.title} · осталось осмотреть {remaining} шт.</legend>
                  <label className="block">Принято<input className="mt-1 block min-h-11 w-full" type="number" min={0} max={remaining} value={value.quantity} onChange={(event) => { const quantity = Math.max(0, Math.min(remaining, Number(event.target.value) || 0)); setInspection({ ...inspection, [line.id]: { quantity, saleableQuantity: Math.min(value.saleableQuantity, quantity) } }); }} /></label>
                  <label className="block">Пригодно к продаже<input className="mt-1 block min-h-11 w-full" type="number" min={0} max={value.quantity} value={value.saleableQuantity} onChange={(event) => setInspection({ ...inspection, [line.id]: { ...value, saleableQuantity: Math.max(0, Math.min(value.quantity, Number(event.target.value) || 0)) } })} /></label>
                </fieldset>; })}
                <label className="block">Результат осмотра<textarea className="mt-1 block w-full" required maxLength={1000} value={inspectionReason} onChange={(event) => setInspectionReason(event.target.value)} /></label>
                <button className="app-button app-button-primary min-h-11 px-4" disabled={!!pending}>Сохранить осмотр</button>
              </form>}</>}
            {item.status === "REQUESTED" && (rejectForm === item.id
              ? <form aria-label={`Отклонение возврата ${item.id}`} className="space-y-3" onSubmit={(event) => void rejectReturn(event, item.id)}>
                <label className="block">Причина отклонения
                  <textarea className="mt-1 block w-full" required maxLength={1000} disabled={!!pending}
                    value={rejectionReason} onChange={(event) => setRejectionReason(event.target.value)} />
                </label>
                <div className="flex flex-wrap gap-2">
                  <button className="app-button app-button-primary min-h-11 px-4" disabled={loading || !!pending || !rejectionReason.trim()}>
                    {pending === `${item.id}:reject` ? "Сохранение…" : "Подтвердить отклонение"}
                  </button>
                  <button type="button" className="app-button min-h-11 px-4" disabled={!!pending} onClick={() => { setRejectForm(null); setError(""); }}>Назад</button>
                </div>
              </form>
              : <div className="flex flex-wrap gap-2">
                <button className="app-button min-h-11 px-4" disabled={loading || !!pending} onClick={() => void completeReturn(item.id)}>
                  {pending === `${item.id}:complete` ? "Сохранение…" : "Завершить возврат"}
                </button>
                <button className="app-button min-h-11 px-4" disabled={loading || !!pending} onClick={() => {
                  setRejectForm(item.id); setRejectionReason(""); setError("");
                }}>Отклонить возврат</button>
              </div>)}
          </section>; })}
        </li>)}</ul>}
      </section>
    </>}
  </div></main>;
}
