"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { PartnerEarnings } from "./earnings-client";
import { orderStatuses } from "./order-status";
import { ShopContact } from "./shop-contact";
import { partnerInviteLaunchSchema, salesChannels, type PartnerAdmissionPage, type ShopPresentation, type StoreAccess } from "@watch/contracts";
import { PartnerGuideCard, PartnerGuideHistory } from "./partner-guide";

type Terms = { id: string; version: string; sha256: string; contentMarkdown: string; effectiveAt: string };
type Partner = { id: string; status: "ACTIVE" | "BLOCKED" };
export type PartnerAuth = { user: { firstName: string; telegramUserId?: string }; partner?: Partner | null;
  partnerTermsReacceptRequired?: boolean; csrfToken: string; isAdmin?: boolean; launchTarget?: string; nativeCommerce?: boolean;
  supportContact?: string; sellerContact?: string; shop?: ShopPresentation;
  partnerAdmissionEnabled?: boolean; partnerGuideReacceptRequired?: boolean };

export function partnerReacceptUrl() {
  return `/partner/onboarding?returnTo=${encodeURIComponent(window.location.pathname + window.location.search)}`;
}

type OnboardingProps = { auth: PartnerAuth; onAccepted: (auth: PartnerAuth) => void; inline?: boolean | undefined };

export function PartnerOnboarding(props: OnboardingProps) {
  return props.auth.partnerAdmissionEnabled ? <AdmissionFlow {...props} /> : <PartnerTermsConfirmation {...props} />;
}

function AdmissionFlow({ auth, onAccepted, inline }: OnboardingProps) {
  const [page, setPage] = useState<PartnerAdmissionPage>();
  const [message, setMessage] = useState(""), [error, setError] = useState(""), [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const start = partnerInviteLaunchSchema.safeParse(window.location.hash.slice(1));
  const inviteToken = start.success ? start.data.slice(2) : undefined;
  const request = useCallback(async (path: string, body: object) => {
    const response = await fetch(`/api/v1/partner/onboarding/${path}`, { method: "POST", cache: "no-store", credentials: "same-origin",
      headers: { "content-type": "application/json", "x-csrf-token": auth.csrfToken }, body: JSON.stringify(body) });
    if (!response.ok) throw new Error(response.status === 401
      ? "Срок входа истёк. Откройте приложение заново через Telegram."
      : "Не удалось обновить подключение. Повторите попытку.");
    return response.json();
  }, [auth.csrfToken]);
  const load = useCallback(async () => {
    setLoading(true); setError("");
    try { setPage(await request("preview", { inviteToken }) as PartnerAdmissionPage); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Не удалось загрузить подключение."); }
    finally { setLoading(false); }
  }, [request, inviteToken]);
  useEffect(() => { void load(); }, [load]);

  async function apply(event: FormEvent) {
    event.preventDefault();
    if (sending || !page) return;
    setSending(true); setError("");
    try {
      const result = await request("applications", { message }) as { application: PartnerAdmissionPage["application"] };
      setPage({ ...page, application: result.application }); setMessage("");
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Не удалось отправить заявку."); }
    finally { setSending(false); }
  }

  const needsApplication = !auth.partner && page?.enabled && page.mode === "APPLICATION" && page.application !== "APPROVED";
  const needsInvite = !auth.partner && page?.enabled && page.mode === "INVITE" && !page.invitationValid;
  const canConfirm = page?.enabled && !loading && !needsApplication && !needsInvite && auth.partner?.status !== "BLOCKED";
  const Heading = inline ? "h2" : "h1";
  return <div className="space-y-4">
    {canConfirm ? <PartnerTermsConfirmation auth={auth} onAccepted={onAccepted} inline={inline}
      admission={page} inviteToken={inviteToken} onRefresh={load} />
      : <section className="app-panel my-6 space-y-4" aria-label="Подключение продавца">
        <Heading>{auth.partner ? "Условия продавца" : "Продавать с нами"}</Heading>
        {loading && <p role="status">Загружаем подключение…</p>}
        {error && <p role="alert" className="text-warning">{error}</p>}
        {page?.enabled === false && <p>Магазин приостановил подключение продавцов.</p>}
        {!loading && needsApplication && (page.application === "PENDING" ? <p role="status">Заявка отправлена. Когда владелец её одобрит, обновите статус и примите условия.</p>
          : <form className="space-y-3" onSubmit={apply}>
            {page.application === "DECLINED" && <p role="status">Владелец отклонил заявку. Вы можете отправить новую.</p>}
            <label className="block">Комментарий к заявке
              <textarea className="app-input block w-full" rows={3} maxLength={500} value={message} disabled={sending}
                onChange={event => setMessage(event.target.value)} />
            </label>
            <button className="app-button app-button-primary" disabled={sending}>{sending ? "Отправляем…" : "Отправить заявку"}</button>
          </form>)}
        {!loading && needsInvite && <>
          <p role="status">{inviteToken ? "Приглашение недоступно для этого аккаунта. Запросите новую ссылку у владельца."
            : "Владелец подключает продавцов по личной ссылке. Запросите приглашение и откройте его в Telegram."}</p>
          {auth.user.telegramUserId && <p>Ваш Telegram ID для приглашения <strong className="select-all">{auth.user.telegramUserId}</strong></p>}
        </>}
        {!loading && auth.partner?.status === "BLOCKED" && <p>Доступ продавца ограничен. Обратитесь в поддержку.</p>}
        {(error || page?.application === "PENDING") && <button type="button" className="app-button" disabled={loading || sending}
          onClick={() => void load()}>Обновить статус</button>}
        {page && <ShopContact contact={page.sellerContact} label="Поддержка продавцов" seller />}
        <Link className="block min-h-11 underline" href={auth.partner ? "/partner" : "/shop"}>Вернуться</Link>
      </section>}
    {!!page?.history.length && <div className="app-panel"><PartnerGuideHistory history={page.history} /></div>}
  </div>;
}

function PartnerTermsConfirmation({ auth, onAccepted, inline, admission, inviteToken, onRefresh }: OnboardingProps & {
  admission?: PartnerAdmissionPage;
  inviteToken?: string | undefined;
  onRefresh?: () => Promise<void>;
}) {
  const router = useRouter();
  const [document, setDocument] = useState<Terms | null>(null), [accepted, setAccepted] = useState(false);
  const [error, setError] = useState(""), [pending, setPending] = useState(false);
  const busy = useRef(false), token = useRef(auth.csrfToken);
  const reaccept = !!auth.partner;
  const acceptedCurrent = reaccept && !auth.partnerTermsReacceptRequired && !auth.partnerGuideReacceptRequired;
  const Heading = inline ? "h2" : "h1";
  const loadTerms = useCallback(async () => {
    setDocument(null); setAccepted(false);
    try {
      const response = await fetch("/api/v1/legal/PARTNER_TERMS/current", { credentials: "same-origin", cache: "no-store" });
      if (!response.ok) throw new Error();
      setDocument(await response.json() as Terms);
    } catch { setError("Не удалось загрузить условия. Повторите попытку."); }
  }, []);
  useEffect(() => { void loadTerms(); }, [loadTerms]);
  useEffect(() => {
    const back = () => router.replace(auth.partner ? "/partner" : "/shop");
    const button = window.Telegram?.WebApp?.BackButton;
    button?.show(); button?.onClick(back);
    return () => { button?.offClick(back); button?.hide(); };
  }, [router, auth.partner]);
  const submit = async () => {
    if (!accepted || !document || busy.current) return;
    busy.current = true; setPending(true); setError("");
    try {
      const send = () => fetch("/api/v1/partner/onboarding", { method: "POST", credentials: "same-origin", cache: "no-store",
        headers: { "content-type": "application/json", "x-csrf-token": token.current },
        body: JSON.stringify({ documentId: document.id, documentVersion: document.version, accept: true,
          guideVersion: admission?.guide?.version, inviteToken }) });
      let response = await send();
      if (response.status === 401 || response.status === 403) {
        const body = await response.clone().json().catch(() => ({}));
        if (response.status === 401 || body.error?.code === "CSRF_INVALID") {
          const session = await fetch("/api/v1/auth/session", { credentials: "same-origin", cache: "no-store" });
          if (session.ok) { token.current = (await session.json() as PartnerAuth).csrfToken; response = await send(); }
        }
      }
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        if (["PARTNER_GUIDE_CHANGED", "PARTNER_INVITE_REQUIRED", "APPLICATION_APPROVAL_REQUIRED", "PARTNER_ACCESS_CLOSED"].includes(body.error?.code)) {
          setAccepted(false);
          setError("Доступ или памятка изменились. Обновите статус и проверьте текущие условия.");
          return;
        }
        if (body.error?.code === "TERMS_VERSION_CHANGED") {
          await loadTerms(); setError("Условия изменились. Прочитайте новую версию и подтвердите согласие снова."); return;
        }
        throw new Error(body.error?.code === "USER_BLOCKED" ? "Ваш аккаунт заблокирован. Обратитесь в поддержку." : body.error?.code === "PARTNER_BLOCKED" ? "Партнёрский аккаунт заблокирован. Обратитесь в поддержку." : response.status === 401 ? "Срок входа истёк. Откройте приложение заново через Telegram." : "Не удалось принять условия. Повторите попытку.");
      }
      // Re-read server authority, including reacceptance and CSRF, after the committed acceptance.
      const session = await fetch("/api/v1/auth/session", { credentials: "same-origin", cache: "no-store" });
      if (!session.ok) throw new Error("Не удалось обновить профиль. Повторное принятие безопасно.");
      const updated = await session.json() as PartnerAuth;
      if (!updated.partner || updated.partnerTermsReacceptRequired || updated.partnerGuideReacceptRequired) {
        await loadTerms(); setError("Условия обновились. Подтвердите текущую версию."); return;
      }
      onAccepted(updated);
    } catch (cause) { setError(cause instanceof TypeError ? "Ответ не получен. Повторите принятие — новый партнёр повторно не создаётся." : cause instanceof Error ? cause.message : "Не удалось принять условия. Повторите попытку."); }
    finally { busy.current = false; setPending(false); }
  };
  return <section className="app-panel my-6 space-y-4" aria-label="Условия партнёрской программы">
    <Heading>{acceptedCurrent ? "Условия продавца" : reaccept ? "Принять новые условия" : "Продавать с нами"}</Heading>
    {admission?.guide ? <section className="space-y-3" aria-label="Памятка продавца">
      <h2 className="text-lg font-bold">Памятка продавца</h2><PartnerGuideCard guide={admission.guide} />
    </section> : auth.shop?.storeModel ? <p>Доступные способы продажи будут в кабинете. Условия оплаты и возврата смотрите при оформлении заказа.</p>
      : <p>Есть два независимых способа продажи: оформляйте заказ клиенту по согласованной цене или делитесь своей ссылкой на магазин и товар. По ссылке покупатель видит обычную цену магазина, а вам начисляется установленная комиссия. Магазин получает оплату по заказу; выплаты партнёрам выполняются отдельно после доставки, проверки оплаты и учёта возвратов.</p>}
    {error && <p role="alert" className="text-warning">{error}</p>}
    {error && onRefresh && <button className="app-button" onClick={() => void onRefresh()}>Обновить статус</button>}
    {!document ? <><p role="status">Загрузка условий…</p><button className="min-h-11 underline" disabled={pending} onClick={() => { setError(""); void loadTerms(); }}>Повторить загрузку</button></> : <>
      <p>Версия: {document.version} · Действует с {new Date(document.effectiveAt).toLocaleDateString("ru-BY")}</p>
      <details><summary className="min-h-11 cursor-pointer">Сведения о документе</summary><p className="break-all text-sm text-muted">SHA-256: {document.sha256}</p></details>
      <article aria-label="Условия партнёрской программы" className="whitespace-pre-wrap break-words rounded bg-canvas p-4">{document.contentMarkdown}</article>
      {admission && acceptedCurrent ? <p role="status">Текущие условия приняты.</p> : <>
      <label className="flex min-h-11 items-center gap-3"><input type="checkbox" checked={accepted} disabled={pending}
        onChange={(event) => setAccepted(event.target.checked)} />{admission?.guide
          ? "Я прочитал и принимаю памятку продавца и текущие условия партнёрской программы"
          : "Я прочитал и принимаю текущие условия партнёрской программы"}</label>
      <button className="app-button app-button-primary min-h-11 px-4 disabled:opacity-40" disabled={!accepted || pending} onClick={() => void submit()}>
        {pending ? "Сохраняем…" : reaccept ? "Принять новые условия" : "Принять условия и начать"}</button>
      </>}
    </>}
    {admission && <ShopContact contact={admission.sellerContact || auth.sellerContact} label="Поддержка продавцов" seller />}
    <Link className="block min-h-11 underline" href={auth.partner ? "/partner" : "/shop"}>Вернуться</Link>
  </section>;
}

export function PartnerDashboard({ auth, onAccepted, partnersEnabled = true, access }: {
  auth: PartnerAuth; onAccepted: (auth: PartnerAuth) => void; partnersEnabled?: boolean; access?: StoreAccess | undefined;
}) {
  const router = useRouter();
  const [link, setLink] = useState(""), [error, setError] = useState(""), [pending, setPending] = useState(false);
  const [orders, setOrders] = useState<{ publicNumber: string; status: string; totalMinor: number; currency: string }[] | null>(null);
  const [ordersError, setOrdersError] = useState(false), [retry, setRetry] = useState(0);
  const blocked = auth.partner?.status === "BLOCKED";
  const reacceptRequired = auth.partnerTermsReacceptRequired || auth.partnerGuideReacceptRequired;
  const channels = salesChannels(access, partnersEnabled);
  useEffect(() => {
    if (!auth.partner) return;
    const controller = new AbortController(); setOrdersError(false);
    void fetch("/api/v1/partner/orders?page=1&limit=3", { credentials: "same-origin", cache: "no-store", signal: controller.signal })
      .then(async (response) => { if (!response.ok) throw new Error(); return response.json() as Promise<{ items: NonNullable<typeof orders> }>; })
      .then((result) => { if (!controller.signal.aborted) setOrders(result.items); })
      .catch(() => { if (!controller.signal.aborted) setOrdersError(true); });
    return () => controller.abort();
  }, [auth.partner?.id, retry]);
  const getLink = async () => {
    if (pending || blocked || !channels.REFERRAL || reacceptRequired) return;
    setPending(true); setError("");
    try {
      const response = await fetch("/api/v1/partner/referral-links", { method: "POST", credentials: "same-origin", cache: "no-store",
        headers: { "content-type": "application/json", "x-csrf-token": auth.csrfToken }, body: JSON.stringify({ productId: null }) });
      const body = await response.json();
      if (body.error?.code === "TERMS_REACCEPT_REQUIRED") { router.push(partnerReacceptUrl()); return; }
      if (!response.ok) throw new Error(body.error?.code === "PARTNER_BLOCKED" ? "Партнёр заблокирован. Доступен только просмотр истории." : "Не удалось получить ссылку. Повторите попытку.");
      setLink(body.url);
    } catch (cause) { setError((cause as Error).message); }
    finally { setPending(false); }
  };
  return <main className="app-shell min-h-dvh bg-canvas text-ink"><div className="mx-auto max-w-4xl space-y-5">
    <h1>Партнёрский кабинет</h1>
    {!auth.partner ? <PartnerOnboarding auth={auth} onAccepted={onAccepted} inline /> : <>
      {blocked && <p role="status" className="rounded bg-warning-soft text-warning p-4">Новые заказы и заявки на выплату недоступны. Историю заказов и начислений можно посмотреть. Чтобы уточнить причину ограничения, напишите в поддержку.</p>}
      {partnersEnabled && !blocked && reacceptRequired && <><p role="alert">{auth.partnerTermsReacceptRequired
        ? "Для новых продаж и выплат примите текущие условия." : "Для новых продаж подтвердите памятку продавца."}</p>
        <PartnerOnboarding auth={auth} onAccepted={onAccepted} inline /></>}
      <nav aria-label="Партнёрский кабинет" className="flex flex-wrap gap-5">
         <Link href="/shop">Выбрать часы</Link><Link href="/partner/orders">Заказы</Link><Link href="/partner/fulfillment">Исполнение</Link><Link href="/partner/earnings">Доходы</Link><Link href="/partner/payouts">Выплаты</Link>
      </nav>
      <ShopContact contact={auth.sellerContact ?? auth.supportContact} label="Поддержка партнёров" seller />
      {auth.partnerAdmissionEnabled && (!reacceptRequired || !partnersEnabled || blocked) && <Link className="underline" href="/partner/onboarding">Условия и история принятия</Link>}
      {!blocked && !reacceptRequired && (channels.PARTNER || channels.REFERRAL) && <section className="app-panel space-y-3">
        <h2 className="text-lg font-bold">{channels.PARTNER && channels.REFERRAL ? "Два способа продажи" : "Продажа клиентам"}</h2>
        {!access && <p>Оформите заказ клиенту сами: вы укажете согласованную цену и получателя. Или поделитесь реферальной ссылкой: покупатель оформит заказ по розничной цене магазина, а комиссия будет учтена отдельно.</p>}
        {channels.PARTNER && <Link className="app-button app-button-primary" href="/shop?mode=partner">Оформить заказ клиенту</Link>}
        {channels.REFERRAL && <Link className="ml-4 inline-flex min-h-11 items-center underline" href="/shop?mode=partner">Открыть ссылки и материалы</Link>}
      </section>}
      <PartnerEarnings compact blocked={blocked} />
      {channels.REFERRAL && <section aria-label="Партнёрская ссылка" className="app-panel"><h2 className="text-lg font-bold">Ваша ссылка на магазин</h2>
        <button className="app-button app-button-primary mt-3 min-h-11 px-4 disabled:opacity-40" disabled={pending || blocked || !!reacceptRequired} onClick={() => void getLink()}>Получить ссылку</button>
        {link && <><p className="mt-3 break-all">{link}</p><button className="min-h-11 underline" onClick={() => { void navigator.clipboard.writeText(link).catch(() => setError("Не удалось скопировать. Скопируйте показанную ссылку вручную.")); }}>Скопировать ссылку</button></>}
        {error && <p role="alert">{error}</p>}
      </section>}
      <section id="orders" className="app-panel"><h2 className="text-lg font-bold">Последние заказы</h2>
        {ordersError ? <><p role="alert">Не удалось загрузить заказы.</p><button className="min-h-11 underline" onClick={() => setRetry((n) => n + 1)}>Повторить</button></>
           : orders === null ? <p role="status">Загрузка заказов…</p> : !orders.length ? <p>Заказов пока нет</p> : <ul>{orders.map((order) => <li className="mt-3" key={order.publicNumber}><Link className="inline-flex min-h-11 items-center underline" href={`/partner/orders/${encodeURIComponent(order.publicNumber)}`}>{order.publicNumber}</Link> · {orderStatuses[order.status] ?? order.status} · {new Intl.NumberFormat("ru-BY", { style: "currency", currency: order.currency }).format(order.totalMinor / 100)}</li>)}</ul>}
      </section>
    </>}
    <Link className="inline-flex min-h-11 items-center underline" href="/shop">Выбрать часы</Link>
  </div></main>;
}
