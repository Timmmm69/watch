import { OwnerCatalogService } from "./catalog/owner.js";
import { config } from "dotenv";
import { fileURLToPath } from "node:url";
import { currentLegalDocuments, loadApiRuntimeConfig, telegramAccessAllowlist } from "@watch/config";
import { createDatabasePool } from "@watch/db";
import { createApp } from "./app.js";
import { AnalyticsService } from "./analytics/analytics.js";
import { SessionStore } from "./auth/session.js";
import { CatalogService } from "./catalog/catalog.js";
import { AssetService, S3ObjectStorage } from "./catalog/assets.js";
import { LegalDocuments } from "./legal/legal.js";
import { PartnerService } from "./partner/partner.js";
import { PartnerAdmissionService } from "./partner/admission.js";
import { AdminPartnerService } from "./partner/admin.js";
import { ReferralService } from "./referral/referral.js";
import { TelegramInbox } from "./telegram/inbox.js";
import { InventoryService } from "./inventory/service.js";
import { CartService } from "./cart/cart.js";
import { CheckoutService } from "./orders/checkout.js";
import { DropshipCheckoutService } from "./orders/dropship-checkout.js";
import { AdminOrderService } from "./orders/admin.js";
import { AdminReturnService } from "./returns/returns.js";
import { OrderViewService } from "./orders/views.js";
import { PartnerEarningsService } from "./finance/earnings.js";
import { PayoutService } from "./finance/payouts.js";
import { OrderMoneyService } from "./finance/money.js";
import { verifyS12FinancialData } from "./finance/gate.js";
import { createConfiguredInventoryOrchestrator } from "./inventory/runtime.js";
import { verifyInstalledRelease } from "./operations/readiness.js";
import { ShopSettingsService } from "./shop/settings.js";
import { PartnerRulesService } from "./shop/partner-rules.js";
import { FulfillmentRolesService } from "./shop/fulfillment-roles.js";
import { PartnerFulfillmentService } from "./orders/partner-fulfillment.js";
import { PartnerSettlementService } from "./finance/partner-settlement.js";

config({ path: fileURLToPath(new URL("../../../.env", import.meta.url)), quiet: true });

const runtimeConfig = loadApiRuntimeConfig();
if (runtimeConfig.INVENTORY_PROVIDER !== "native") throw new Error("Watch commerce requires INVENTORY_PROVIDER=native and explicit inventory initialization");
const pool = createDatabasePool(runtimeConfig.DATABASE_URL);
const adminTelegramIds = new Set(runtimeConfig.ADMIN_TELEGRAM_IDS);
const ownerTelegramId = runtimeConfig.SHOP_OWNER_TELEGRAM_ID ?? (adminTelegramIds.size === 1 ? runtimeConfig.ADMIN_TELEGRAM_IDS[0] : undefined);
const legalDocuments = new LegalDocuments(pool, currentLegalDocuments(runtimeConfig));
const partnerRules = new PartnerRulesService(pool, runtimeConfig.PLATFORM_CURRENCY, runtimeConfig.ORDER_HOLD_DAYS, runtimeConfig.MIN_PAYOUT_MINOR);
const partnerAdmission = new PartnerAdmissionService(pool, partnerRules, runtimeConfig.TELEGRAM_BOT_USERNAME);
const partnerService = new PartnerService(pool, legalDocuments, true, partnerAdmission);
const catalogService = new CatalogService(pool, runtimeConfig.PLATFORM_CURRENCY, undefined, runtimeConfig.INVENTORY_MAX_AGE_SECONDS, undefined, true, true, true);
const inventoryService = new InventoryService(pool, undefined, runtimeConfig.INVENTORY_MAX_AGE_SECONDS);
const inventoryOrchestrator = createConfiguredInventoryOrchestrator(pool, runtimeConfig);
const storageFields = ["OBJECT_STORAGE_ENDPOINT", "OBJECT_STORAGE_REGION", "OBJECT_STORAGE_BUCKET", "OBJECT_STORAGE_ACCESS_KEY_ID", "OBJECT_STORAGE_SECRET_ACCESS_KEY"] as const;
for (const field of storageFields) {
  if (!process.env[field]) throw new Error(`${field} is required for Product media storage`);
}
const objectStorage = new S3ObjectStorage(
  process.env.OBJECT_STORAGE_BUCKET!, process.env.OBJECT_STORAGE_ENDPOINT!,
  process.env.OBJECT_STORAGE_REGION!, process.env.OBJECT_STORAGE_ACCESS_KEY_ID!,
  process.env.OBJECT_STORAGE_SECRET_ACCESS_KEY!
);
const assetService = new AssetService(pool, objectStorage, undefined, true);
const checkReadiness = async () => {
  await verifyInstalledRelease(pool, runtimeConfig);
};
const app = createApp({
  shopSettings: new ShopSettingsService(pool, runtimeConfig.PLATFORM_CURRENCY, runtimeConfig.BUSINESS_TIMEZONE),
  partnerRules,
  partnerAdmission,
  fulfillmentRoles: new FulfillmentRolesService(pool),
  partnerFulfillment: new PartnerFulfillmentService(pool, runtimeConfig.ORDER_OVERDUE_SECONDS),
  partnerSettlement: new PartnerSettlementService(pool),
  ownerCatalog: new OwnerCatalogService(pool, runtimeConfig.PLATFORM_CURRENCY, objectStorage, fileURLToPath(new URL("../fixtures/demo-catalog/", import.meta.url)), true),
  nativeCommerce: true,
  supportContact: runtimeConfig.SUPPORT_CONTACT,
  ...(runtimeConfig.API_TRUSTED_PROXY_IP ? { trustedProxyIp: runtimeConfig.API_TRUSTED_PROXY_IP } : {}),
  analytics: new AnalyticsService(pool, runtimeConfig.PLATFORM_CURRENCY, runtimeConfig.BUSINESS_TIMEZONE,
    runtimeConfig.INVENTORY_MAX_AGE_SECONDS, runtimeConfig.ORDER_OVERDUE_SECONDS, true),
  checkReadiness,
  auth: {
    store: new SessionStore(pool, adminTelegramIds, telegramAccessAllowlist(runtimeConfig)),
    csrfSecret: runtimeConfig.CSRF_SECRET,
    appBaseUrl: runtimeConfig.APP_BASE_URL,
    adminIds: () => adminTelegramIds,
    ...(ownerTelegramId ? { ownerTelegramId } : {}),
    botToken: runtimeConfig.TELEGRAM_BOT_TOKEN
  },
  legal: legalDocuments,
  partner: partnerService,
  adminPartners: new AdminPartnerService(pool, legalDocuments),
  referral: new ReferralService(pool, legalDocuments, runtimeConfig.TELEGRAM_BOT_USERNAME, partnerAdmission),
  catalog: { service: catalogService },
  cart: new CartService(pool, runtimeConfig.PLATFORM_CURRENCY, runtimeConfig.INVENTORY_MAX_AGE_SECONDS, true),
  orders: new AdminOrderService(pool, runtimeConfig.ORDER_HOLD_DAYS, runtimeConfig.ORDER_OVERDUE_SECONDS,
    "NONE"),
  returns: new AdminReturnService(pool, true),
  money: new OrderMoneyService(pool),
  orderViews: new OrderViewService(pool, runtimeConfig.SUPPORT_CONTACT),
  earnings: new PartnerEarningsService(pool),
  payouts: new PayoutService(pool, runtimeConfig.PLATFORM_CURRENCY, currentLegalDocuments(runtimeConfig).PARTNER_TERMS!, runtimeConfig.MIN_PAYOUT_MINOR, true),
  buyerCheckout: new CheckoutService(pool, runtimeConfig.PLATFORM_CURRENCY, currentLegalDocuments(runtimeConfig), undefined, true),
  partnerCheckout: new DropshipCheckoutService(pool, runtimeConfig.PLATFORM_CURRENCY, currentLegalDocuments(runtimeConfig), true, partnerAdmission),
  inventory: { service: inventoryService, ...(inventoryOrchestrator ? { orchestrator: inventoryOrchestrator } : {}) },
  assets: { service: assetService },
  webhook: { secret: runtimeConfig.TELEGRAM_WEBHOOK_SECRET, inbox: new TelegramInbox(pool) }
});
pool.on("error", (error) => {
  app.log.error({ errorName: error.name }, "Idle database connection failed");
});
app.addHook("onClose", async () => pool.end());

try {
  await checkReadiness();
  await verifyS12FinancialData(pool);
  await app.listen({ host: runtimeConfig.API_HOST, port: runtimeConfig.API_PORT });
} catch (error) {
  app.log.error({ errorName: error instanceof Error ? error.name : "Unknown" }, "Startup verification failed");
  await app.close();
  process.exitCode = 1;
}
