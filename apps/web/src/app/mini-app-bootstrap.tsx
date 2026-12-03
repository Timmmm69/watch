"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Storefront } from "./storefront";
import { CartScreen } from "./cart-client";
import { CheckoutScreen } from "./checkout-client";
import { DropshipCheckoutScreen } from "./dropship-checkout-client";
import { AdminOrdersScreen } from "./admin-orders-client";
import { AdminReturnsScreen } from "./admin-returns-client";
import { AdminAnalyticsScreen } from "./admin-analytics-client";
import { OwnerAnalyticsScreen } from "./owner-analytics-client";
import { EarningsScreen } from "./earnings-client";
import { AdminPayoutsScreen, PartnerPayoutsScreen } from "./payouts-client";
import { PartnerDashboard, PartnerOnboarding } from "./partner-client";
import { OrdersScreen } from "./orders-client";
import { AdminInventoryScreen } from "./admin-inventory-client";
import { AdminPartnersScreen } from "./admin-partners-client";
import { AdminCatalogScreen } from "./admin-catalog-client";
import { AdminProductScreen } from "./admin-product-client";
import { AdminShopSettings } from "./admin-shop-settings";
import { partnerInviteLaunchSchema, salesChannels, type ShopPresentation } from "@watch/contracts";

interface AuthResponse {
  nativeCommerce?: boolean;
  supportContact?: string;
  user: { firstName: string; telegramUserId?: string };
  partner?: { id: string; status: "ACTIVE" | "BLOCKED" } | null;
  partnerTermsReacceptRequired?: boolean;
  partnerGuideReacceptRequired?: boolean;
  partnerAdmissionEnabled?: boolean;
  sellerContact?: string;
  csrfToken: string;
  isAdmin?: boolean;
  isOwner?: boolean;
  canConfigurePartnerRules?: boolean;
  shop?: ShopPresentation;
  canBrowseCatalog?: boolean;
  launchTarget?: string;
}

// A retained Telegram start_param must not override later in-app Cart navigation.
let launchNavigationHandled = false;

declare global {
  interface Window {
    Telegram?: { WebApp?: { initData: string; ready: () => void; expand: () => void;
      BackButton?: { show: () => void; hide: () => void; onClick: (handler: () => void) => void; offClick: (handler: () => void) => void } } };
  }
}

export function MiniAppBootstrap({ screen = "shop", orderId, returnId, payoutId, publicNumber, partnerId, productId }: { screen?: "shop" | "partner" | "onboarding" | "cart" | "checkout" | "orders" | "partnerOrders" | "adminCatalog" | "adminProduct" | "adminPartners" | "adminInventory" | "adminOrders" | "adminReturns" | "adminPayouts" | "adminDashboard" | "adminAnalytics" | "adminSettings" | "earnings" | "payouts"; orderId?: string; returnId?: string; payoutId?: string; publicNumber?: string; partnerId?: string; productId?: string }) {
  const router = useRouter();
  const started = useRef(false);
  const [state, setState] = useState<{ auth?: AuthResponse; error?: string }>({});

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const webApp = window.Telegram?.WebApp;
    webApp?.ready();
    webApp?.expand();
    const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    const initData = !launchNavigationHandled && navigation?.type !== "reload" ? webApp?.initData : undefined;
    const endpoint = initData ? "/api/v1/auth/telegram" : "/api/v1/auth/session";
    void fetch(endpoint, {
      method: initData ? "POST" : "GET", credentials: "same-origin",
      headers: initData ? { "content-type": "application/json" } : undefined,
      body: initData ? JSON.stringify({ initData }) : undefined, cache: "no-store"
    }).then(async (response) => {
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.error?.code === "USER_BLOCKED" ? "Доступ к приложению ограничен. Обратитесь в поддержку через Telegram-бота."
          : response.status === 401 ? "Срок входа истёк. Откройте приложение заново через Telegram." : "Не удалось связаться с приложением. Проверьте подключение и повторите вход.");
      }
      return response.json() as Promise<AuthResponse>;
    }).then((result) => {
      // Only explicit signed launch targets override later route navigation.
      const invitation = initData && result.launchTarget?.startsWith("/partner/onboarding#")
        && partnerInviteLaunchSchema.safeParse(result.launchTarget.split("#")[1]).success;
      const explicitTarget = Boolean(invitation || (initData && result.launchTarget?.startsWith("/shop?")));
      const target = explicitTarget ? result.launchTarget! : result.isOwner && !result.shop ? "/admin/settings"
        : result.partner && result.shop?.partnersEnabled !== false ? "/partner" : "/shop";
      if ((!launchNavigationHandled && explicitTarget) || window.location.pathname === "/") {
        launchNavigationHandled = true;
        if ((target.startsWith("/shop") && screen === "shop") || (invitation && screen === "onboarding"))
          window.history.replaceState(null, "", target);
        else { router.replace(target); return; }
      }
      launchNavigationHandled = true;
      setState({ auth: result });
    }).catch((cause: Error) => setState({ error: cause instanceof TypeError ? "Нет соединения. Проверьте подключение и повторите вход." : cause.message }));
  }, []);

  const accepted = (auth: AuthResponse) => {
    setState({ auth });
    if (screen === "onboarding") {
      const requested = new URLSearchParams(window.location.search).get("returnTo");
      const destination = requested && /^\/(?:shop|partner|checkout)(?:[/?#]|$)/.test(requested) && !requested.startsWith("/partner/onboarding") ? requested : "/partner";
      router.replace(destination);
    } else if (!state.auth?.partner) router.replace("/partner");
  };
  const partnersEnabled = state.auth?.shop?.partnersEnabled !== false;
  const access = state.auth?.shop?.storeModel;
  const channels = salesChannels(access, partnersEnabled);
  const closed = access?.audience === "PARTNERS";
  if (state.auth && ((closed && !state.auth.partner && !state.auth.partnerAdmissionEnabled && (screen === "onboarding" || screen === "partner"))
    || (state.auth.canBrowseCatalog === false && screen === "shop"))) {
    return <main className="app-shell min-h-dvh space-y-4 bg-canvas text-ink">
      <h1>Каталог закрыт</h1>
      <p>{access?.closedReferral ? "Для покупки откройте действующую партнёрскую ссылку из Telegram."
        : "Заказ для вас может оформить продавец."}</p>
      <p>За доступом продавца обратитесь к владельцу магазина.</p>
      {partnersEnabled && state.auth.partnerAdmissionEnabled && <a className="app-button" href="/partner/onboarding">Стать продавцом</a>}
      <a className="underline" href="/orders">Мои заказы</a>
    </main>;
  }
  if (state.auth && !partnersEnabled && ((screen === "onboarding" && !(state.auth.partner && state.auth.partnerAdmissionEnabled))
    || (screen === "partner" && !state.auth.partner))) {
    return <main className="app-shell min-h-dvh bg-canvas text-ink"><p>Магазин принимает розничные заказы.</p><a href="/shop">В каталог</a></main>;
  }
  if (state.auth && screen === "partner") return <PartnerDashboard auth={state.auth} onAccepted={accepted} partnersEnabled={partnersEnabled} access={access} />;
  if (state.auth && screen === "onboarding") return <main className="app-shell min-h-dvh bg-canvas text-ink"><div className="mx-auto max-w-3xl"><PartnerOnboarding auth={state.auth} onAccepted={accepted} /></div></main>;
  if (state.auth && screen === "orders") return <OrdersScreen key={publicNumber ?? "list"} publicNumber={publicNumber} />;
  if (state.auth && screen === "partnerOrders") return state.auth.partner
    ? <OrdersScreen key={publicNumber ?? "list"} partner blocked={state.auth.partner.status === "BLOCKED"} publicNumber={publicNumber} />
    : <main className="app-shell min-h-dvh bg-canvas text-ink"><p role="alert">Заказы доступны участникам партнёрской программы.</p><a href="/shop">В каталог</a></main>;
  if (state.auth && screen === "adminPartners") return state.auth.isAdmin
    ? <AdminPartnersScreen key={partnerId ?? "list"} csrfToken={state.auth.csrfToken} partnerId={partnerId} />
    : <main className="app-shell min-h-dvh bg-canvas text-ink"><p role="alert">Этот раздел доступен только администратору.</p><a href="/shop">В каталог</a></main>;
  if (state.auth && screen === "adminInventory") return state.auth.isAdmin
    ? <AdminInventoryScreen csrfToken={state.auth.csrfToken} />
    : <main className="app-shell min-h-dvh bg-canvas text-ink"><p role="alert">Этот раздел доступен только администратору.</p><a href="/shop">В каталог</a></main>;
  if (state.auth && screen === "adminSettings") return state.auth.isOwner
    ? <AdminShopSettings csrfToken={state.auth.csrfToken} canConfigurePartnerRules={state.auth.canConfigurePartnerRules}
      canConfigureAdmission={state.auth.partnerAdmissionEnabled} />
    : <main className="app-shell min-h-dvh bg-canvas text-ink"><p role="alert">Настройки доступны только владельцу магазина.</p><a href="/shop">В каталог</a></main>;
  if (state.auth && (screen === "adminCatalog" || screen === "adminProduct")) return state.auth.isAdmin
    ? screen === "adminProduct" && productId ? <AdminProductScreen key={productId} csrfToken={state.auth.csrfToken} productId={productId} shop={state.auth.shop} canConfigurePartnerRules={state.auth.canConfigurePartnerRules} /> : <AdminCatalogScreen csrfToken={state.auth.csrfToken} shop={state.auth.shop} />
    : <main className="app-shell min-h-dvh bg-canvas text-ink"><p role="alert">Этот раздел доступен только администратору.</p><a href="/shop">В каталог</a></main>;

  if (state.auth && (screen === "adminDashboard" || screen === "adminAnalytics")) return state.auth.isAdmin
    ? state.auth.nativeCommerce ? <OwnerAnalyticsScreen dashboard={screen === "adminDashboard"} canConfigure={state.auth.isOwner} shop={state.auth.shop} /> : <AdminAnalyticsScreen dashboard={screen === "adminDashboard"} />
    : <main className="app-shell min-h-dvh bg-canvas text-ink"><p role="alert">Этот раздел доступен только администратору.</p><a href="/shop">В каталог</a></main>;
  if (state.auth && screen === "earnings") return state.auth.partner
    ? <EarningsScreen blocked={state.auth.partner.status === "BLOCKED"} />
    : <main className="app-shell min-h-dvh bg-canvas text-ink"><p role="alert">Начисления доступны только партнёрам.</p><a href="/shop">В каталог</a></main>;
  if (state.auth && screen === "payouts") return state.auth.partner
    ? <PartnerPayoutsScreen csrfToken={state.auth.csrfToken} blocked={state.auth.partner.status === "BLOCKED"} termsReacceptRequired={state.auth.partnerTermsReacceptRequired ?? false} />
    : <main className="app-shell min-h-dvh bg-canvas text-ink"><p role="alert">Запрашивать выплаты могут только партнёры.</p><a href="/shop">В каталог</a></main>;
  if (state.auth && screen === "adminOrders") return state.auth.isAdmin
    ? <AdminOrdersScreen key={orderId ?? "list"} csrfToken={state.auth.csrfToken} orderId={orderId}
      canConfigurePartnerRules={state.auth.canConfigurePartnerRules} />
    : <main className="app-shell min-h-dvh bg-canvas text-ink"><p role="alert">Заказы в этом разделе доступны только администратору.</p><a href="/shop">В каталог</a></main>;
  if (state.auth && screen === "adminReturns") return state.auth.isAdmin
    ? <AdminReturnsScreen key={returnId ?? "list"} csrfToken={state.auth.csrfToken} returnId={returnId} />
    : <main className="app-shell min-h-dvh bg-canvas text-ink"><p role="alert">Возвраты в этом разделе доступны только администратору.</p><a href="/shop">В каталог</a></main>;
  if (state.auth && screen === "adminPayouts") return state.auth.isAdmin
    ? <AdminPayoutsScreen key={payoutId ?? partnerId ?? "list"} csrfToken={state.auth.csrfToken} payoutId={payoutId} partnerId={partnerId} />
    : <main className="app-shell min-h-dvh bg-canvas text-ink"><p role="alert">Выплаты в этом разделе доступны только администратору.</p><a href="/shop">В каталог</a></main>;
  // Retail checkout is always available. The partner workflow is an explicit mode so a
  // partner can also buy personally without exposing partner prices to that purchase.
  const partnerOrderMode = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("mode") === "partner";
  if (state.auth?.partnerGuideReacceptRequired && partnerOrderMode && (screen === "shop" || screen === "checkout"))
    return <main className="app-shell min-h-dvh space-y-4 bg-canvas text-ink"><h1>Обновились условия продавца</h1>
      <p>Для доступа к партнёрским ценам и материалам подтвердите актуальную памятку.</p>
      <a className="app-button app-button-primary" href="/partner/onboarding">Открыть памятку</a></main>;
  if (state.auth && partnerOrderMode && screen === "checkout" && access && !channels.PARTNER)
    return <main className="app-shell min-h-dvh bg-canvas text-ink"><p role="alert">Магазин отключил заказы, которые оформляет продавец.</p>
      <a href="/partner">В партнёрский кабинет</a></main>;
  if (state.auth && partnerOrderMode && screen === "checkout" && channels.PARTNER && state.auth.shop?.fulfillment !== "PICKUP") return <DropshipCheckoutScreen csrfToken={state.auth.csrfToken}
    supportContact={state.auth.sellerContact ?? state.auth.supportContact} partner={state.auth.partner ?? null} termsReacceptRequired={state.auth.partnerTermsReacceptRequired ?? false} />;
  if (state.auth && screen === "cart") return <CartScreen csrfToken={state.auth.csrfToken} directOrders={channels.DIRECT} />;
  if (state.auth && screen === "checkout") return <CheckoutScreen csrfToken={state.auth.csrfToken} shop={state.auth.shop} />;
  if (state.auth) return <Storefront name={state.auth.user.firstName} csrfToken={state.auth.csrfToken}
    supportContact={state.auth.supportContact} nativeCommerce={state.auth.nativeCommerce ?? false} partner={state.auth.shop?.partnersEnabled === false ? null : state.auth.partner ?? null}
    partnerTermsReacceptRequired={!!(state.auth.partnerTermsReacceptRequired || state.auth.partnerGuideReacceptRequired)} shop={state.auth.shop} />;
  return <main className="app-shell flex min-h-dvh items-center justify-center bg-canvas text-ink">
    <div className="app-auth text-center"><h1>Watch</h1>
      <p className="mt-4 text-muted" role={state.error ? "alert" : "status"}>{state.error ?? "Вход через Telegram…"}</p>
      {state.error && <button className="app-button mt-4" onClick={() => window.location.reload()}>Повторить вход</button>}</div>
  </main>;
}
