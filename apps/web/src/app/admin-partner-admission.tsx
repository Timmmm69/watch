"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { PartnerAdmissionAdminPage, PartnerAdmissionSettings } from "@watch/contracts";
import { PartnerGuideCard } from "./partner-guide";

const endpoint = "/api/v1/admin/partner-admission";
const modes = { OPEN: "Свободное вступление", APPLICATION: "Заявка с одобрением", INVITE: "Личное приглашение" };
const inviteStatuses = { ACTIVE: "Действует", REVOKED: "Отозвано", USED: "Принято", EXPIRED: "Истекло" };
const field = "app-input block w-full";
const button = "app-button min-h-11 disabled:opacity-40";

export function AdminPartnerAdmission({ csrfToken }: { csrfToken: string }) {
  const [data, setData] = useState<PartnerAdmissionAdminPage>();
  const [draft, setDraft] = useState<PartnerAdmissionSettings>();
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [status, setStatus] = useState("");
  const [telegramUserId, setTelegramUserId] = useState(""), [invite, setInvite] = useState("");
  const [conflict, setConflict] = useState(false);
  const inFlight = useRef(false);

  const request = useCallback(async <T,>(path = "", method = "GET", body?: object): Promise<T> => {
    const response = await fetch(endpoint + path, { method, cache: "no-store", credentials: "same-origin",
      ...(method === "GET" ? {} : { headers: { "x-csrf-token": csrfToken,
        ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }) });
    const result = await response.json();
    if (!response.ok) {
      if (result.error?.code === "EDIT_CONFLICT") {
        setConflict(true);
        throw new Error("Настройки уже изменены в другом окне. Обновите данные перед сохранением.");
      }
      if (response.status === 401 || response.status === 403) throw new Error("Откройте настройки заново из Telegram под аккаунтом владельца.");
      throw new Error("Не удалось выполнить действие. Проверьте данные и повторите попытку.");
    }
    return result as T;
  }, [csrfToken]);

  const run = useCallback(async (work: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true); setError(""); setStatus("");
    try { await work(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Не удалось подключиться."); }
    finally { setBusy(false); inFlight.current = false; }
  }, []);

  const refresh = useCallback(() => run(async () => {
    const result = await request<PartnerAdmissionAdminPage>();
    setData(result); setDraft(result.settings); setConflict(false);
  }), [request, run]);
  useEffect(() => { void refresh(); }, [refresh]);

  function save(event: FormEvent) {
    event.preventDefault();
    if (!draft) return;
    void run(async () => {
      const result = await request<PartnerAdmissionAdminPage>("", "PUT", draft);
      setData(result); setDraft(result.settings);
      setStatus("Настройки подключения сохранены.");
    });
  }

  function createInvite(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      const result = await request<{ url: string }>("/invites", "POST", { telegramUserId });
      setInvite(result.url); setTelegramUserId("");
      setStatus("Приглашение создано.");
      setData(await request<PartnerAdmissionAdminPage>());
    });
  }

  function changeAccess(path: string, success: string, body?: object) {
    void run(async () => {
      setData(await request<PartnerAdmissionAdminPage>(path, "POST", body));
      setStatus(success);
    });
  }

  const dirty = JSON.stringify(draft) !== JSON.stringify(data?.settings);
  return <section className="app-panel space-y-5" aria-labelledby="partner-admission-title">
    <h2 id="partner-admission-title" className="text-xl font-bold">Подключение продавцов</h2>
    {error && <p role="alert" className="text-warning">{error}</p>}
    {status && <p role="status">{status}</p>}
    {!data && busy && <p role="status">Загружаем настройки подключения…</p>}
    {(!data || conflict) && <button className={button} disabled={busy} onClick={() => void refresh()}>Обновить данные подключения</button>}
    {data && draft && <>
      <form className="space-y-4" onSubmit={save}>
        <label className="block">Как продавцы вступают
          <select className={field} value={draft.mode} disabled={busy || conflict}
            onChange={event => setDraft({ ...draft, mode: event.target.value as PartnerAdmissionSettings["mode"] })}>
            {Object.entries(modes).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <p className="text-sm text-muted">{draft.mode === "OPEN" ? "Продавец принимает условия и сразу получает кабинет."
          : draft.mode === "APPLICATION" ? "Одобрите заявку, чтобы продавец смог принять условия и открыть кабинет."
          : "Ссылка действует семь дней и используется один раз. Новое приглашение заменяет предыдущее для этого аккаунта."}</p>
        <label className="block">Контакт для продавцов
          <input className={field} placeholder="@имя_в_Telegram" maxLength={240} value={draft.sellerContact} disabled={busy || conflict}
            onChange={event => setDraft({ ...draft, sellerContact: event.target.value })} />
        </label>
        <p className="text-sm text-muted">Покупатели видят контакт магазина. Этот контакт показывается при подключении и в кабинете продавца.</p>
        <label className="block">Пояснения к памятке
          <textarea className={field} rows={4} maxLength={4000} value={draft.notes} disabled={busy || conflict}
            onChange={event => setDraft({ ...draft, notes: event.target.value })} />
        </label>
        <p className="text-sm text-muted">Памятка включает действующие способы продажи, исполнение и правила вознаграждения. Перед новыми продажами продавцы подтверждают актуальную версию.</p>
        <button className={`${button} app-button-primary`} disabled={busy || conflict || (!dirty && data.settings.version > 0)}>Сохранить подключение</button>
      </form>
      {data.guide && <details>
        <summary className="min-h-11 cursor-pointer font-semibold">Памятка продавца</summary>
        <PartnerGuideCard guide={data.guide} />
      </details>}
      {(data.settings.mode === "APPLICATION" || data.applications.length > 0) && <section className="space-y-3">
        <h3 className="text-lg font-bold">Заявки продавцов</h3>
        {data.applications.length === 0 && <p>Новых заявок нет.</p>}
        {data.applications.map(application => <article className="space-y-2 border-b border-hairline pb-3" key={application.id}>
          <p className="break-words"><strong>{application.name}</strong> · Telegram ID {application.telegramUserId}</p>
          <p className="text-sm text-muted">{new Date(application.submittedAt).toLocaleString("ru-BY")}</p>
          {application.message && <p className="whitespace-pre-wrap break-words">{application.message}</p>}
          <div className="flex flex-wrap gap-2">
            <button className={button} disabled={busy} onClick={() => changeAccess(`/applications/${application.id}`, "Заявка одобрена.", { decision: "APPROVED" })}>Одобрить</button>
            <button className={button} disabled={busy} onClick={() => changeAccess(`/applications/${application.id}`, "Заявка отклонена.", { decision: "DECLINED" })}>Отклонить</button>
          </div>
        </article>)}
      </section>}
      {(data.settings.mode === "INVITE" || data.invites.length > 0) && <section className="space-y-3">
        <h3 className="text-lg font-bold">Личные приглашения</h3>
        {data.enabled && data.settings.mode === "INVITE" && data.settings.version > 0 && <form className="space-y-3" onSubmit={createInvite}>
          <label className="block">Telegram ID продавца
            <input className={field} required inputMode="numeric" pattern="[1-9][0-9]{0,15}" value={telegramUserId}
              onChange={event => setTelegramUserId(event.target.value)} />
          </label>
          <button className={button} disabled={busy}>Создать приглашение</button>
        </form>}
        {invite && <div className="space-y-2">
          <label className="block">Ссылка для продавца<input className={field} readOnly value={invite} onFocus={event => event.target.select()} /></label>
          <button className={button} onClick={() => void navigator.clipboard.writeText(invite).then(
            () => setStatus("Ссылка скопирована."), () => setStatus("Скопируйте ссылку из поля вручную."))}>Скопировать приглашение</button>
        </div>}
        {data.invites.length === 0 && <p>Приглашений пока нет.</p>}
        {data.invites.map(entry => <div key={entry.id} className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline py-2">
          <p>Telegram ID {entry.telegramUserId} · {inviteStatuses[entry.status]}<br />
            <span className="text-sm text-muted">До {new Date(entry.expiresAt).toLocaleString("ru-BY")}</span></p>
          {entry.status === "ACTIVE" && <button className={button} disabled={busy} onClick={() => {
            setInvite("");
            changeAccess(`/invites/${entry.id}/revoke`, "Приглашение отозвано.");
          }}>Отозвать приглашение</button>}
        </div>)}
      </section>}
    </>}
  </section>;
}
