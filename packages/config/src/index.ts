import { z } from "zod";
import { createPrivateKey } from "node:crypto";
import { isIP } from "node:net";
import { isProductionValue, isPublicProductionUrl, isProductionSupportContact, isProductionStorageEndpoint, readProductionApprovalWithDigest, type ProductionApproval } from "./production.js";
export { productionApprovalSchema, readProductionApproval, assertApprovedLegalArtifact, assertProductionApprovalAcceptance } from "./production.js";
export type { ProductionApproval } from "./production.js";

export interface GoogleSheetsServiceAccount {
  type: "service_account";
  project_id: string;
  client_email: string;
  private_key: string;
}

export function parseGoogleServiceAccount(value: string): GoogleSheetsServiceAccount {
  try {
    if (value.length > 65536 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw new Error();
    const decoded = Buffer.from(value, "base64");
    if (!decoded.length || decoded.toString("base64") !== value) throw new Error();
    const json: unknown = JSON.parse(decoded.toString("utf8"));
    const account = z.object({
      type: z.literal("service_account"),
      project_id: z.string().min(1),
      client_email: z.email(),
      private_key: z.string().min(1)
    }).parse(json);
    if (createPrivateKey(account.private_key).asymmetricKeyType !== "rsa") throw new Error();
    // Only explicit service-account fields enter GoogleAuth; no external URLs or credential types.
    return account;
  } catch {
    throw new Error("GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON_B64 must encode valid service-account JSON with an RSA private key");
  }
}

export function parseAdminIds(value: string): string[] {
  if (value.trim() === "") return [];
  const ids = value.split(",").map((part) => part.trim());
  if (ids.some((id) => !/^[1-9][0-9]*$/.test(id) || BigInt(id) > 9223372036854775807n || BigInt(id).toString() !== id)) {
    throw new Error("ADMIN_TELEGRAM_IDS must contain canonical positive 64-bit integers");
  }
  if (new Set(ids).size !== ids.length) throw new Error("ADMIN_TELEGRAM_IDS must be unique");
  return ids;
}

function parseCsrfSecret(value: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("CSRF_SECRET must be unpadded base64url");
  const decoded = Buffer.from(value, "base64url");
  if (decoded.length < 32 || decoded.toString("base64url") !== value) {
    throw new Error("CSRF_SECRET must encode at least 32 bytes canonically");
  }
  return decoded;
}

const legalVersion = z.string().min(1).max(64);

export const apiRuntimeConfigSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  RELEASE_TAG: z.string().optional(),
  WATCH_PRODUCTION_APPROVAL_FILE: z.string().optional(),
  // Explicit owner-operated friends-only deployment; never a commercial approval.
  WATCH_PRIVATE_ACCESS: z.preprocess((value) => value === "" ? undefined : value, z.enum(["1"]).optional()),
  // Owner opt-in: every verified Telegram identity may enter the shop; roles stay separate.
  WATCH_PUBLIC_SHOP: z.preprocess((value) => value === "" ? undefined : value, z.enum(["1"]).optional()),
  PRIVATE_TELEGRAM_IDS: z.string().transform(parseAdminIds).optional(),
  // Explicit private prepare/stage or bootstrap/import CLI policy; never authorizes traffic.
  WATCH_CLOSED_ACCEPTANCE: z.preprocess((value) => value === "" ? undefined : value, z.enum(["1"]).optional()),
  // Only individual proxy addresses are accepted; no wildcard/CIDR/hop-count trust.
  API_TRUSTED_PROXY_IP: z.string().refine((value) => isIP(value) !== 0, "API_TRUSTED_PROXY_IP must be an exact IP address").optional(),
  APP_BASE_URL: z.url(),
  DATABASE_URL: z.url().refine((value) => {
    const protocol = new URL(value).protocol;
    return protocol === "postgresql:" || protocol === "postgres:";
  }, "DATABASE_URL must be a PostgreSQL URL"),
  API_HOST: z.string().min(1).default("127.0.0.1"),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  TELEGRAM_BOT_TOKEN: z.string().regex(/^[0-9]+:[A-Za-z0-9_-]+$/),
  TELEGRAM_BOT_USERNAME: z.string().regex(/^[A-Za-z0-9_]{5,32}$/),
  TELEGRAM_WEBHOOK_SECRET: z.string().regex(/^[A-Za-z0-9_-]{32,256}$/),
  SUPPORT_CONTACT: z.string().min(1),
  ADMIN_TELEGRAM_IDS: z.string().transform(parseAdminIds),
  SHOP_OWNER_TELEGRAM_ID: z.string().regex(/^[1-9][0-9]{0,18}$/).optional(),
  CSRF_SECRET: z.string().transform(parseCsrfSecret),
  PLATFORM_CURRENCY: z.string().regex(/^[A-Z]{3}$/, "PLATFORM_CURRENCY must be a 3-letter ISO 4217 code"),
  BUSINESS_TIMEZONE: z.string().refine((value) => {
    try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; } catch { return false; }
  }, "BUSINESS_TIMEZONE must be an IANA timezone").default("UTC"),
  ORDER_HOLD_DAYS: z.coerce.number().int().min(0).max(3650).default(14),
  MIN_PAYOUT_MINOR: z.coerce.number().int().min(1).max(2147483647).default(5000),
  ORDER_OVERDUE_SECONDS: z.coerce.number().int().min(1).max(31536000).optional(),
  INVENTORY_SYNC_INTERVAL_SECONDS: z.coerce.number().int().min(1).max(3600).default(120),
  INVENTORY_MAX_AGE_SECONDS: z.coerce.number().int().min(1).max(86400).default(600),
  INVENTORY_PROVIDER: z.enum(["google_sheets", "native"]).optional(),
  TELEGRAM_UPDATE_RETENTION_DAYS: z.coerce.number().int().min(1).max(30).default(30),
  OBJECT_STORAGE_ENDPOINT: z.url().optional(),
  OBJECT_STORAGE_REGION: z.string().min(1).optional(),
  OBJECT_STORAGE_BUCKET: z.string().min(1).optional(),
  OBJECT_STORAGE_ACCESS_KEY_ID: z.string().min(1).optional(),
  OBJECT_STORAGE_SECRET_ACCESS_KEY: z.string().min(1).optional(),
  GOOGLE_SHEETS_SPREADSHEET_ID: z.string().regex(/^[A-Za-z0-9_-]+$/).optional(),
  GOOGLE_SHEETS_WORKSHEET_NAME: z.string().trim().min(1).max(100).optional(),
  GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON_B64: z.string().transform(parseGoogleServiceAccount).optional(),
  LEGAL_PARTNER_TERMS_ID: z.string().uuid(),
  LEGAL_PARTNER_TERMS_VERSION: legalVersion,
  LEGAL_SALES_TERMS_ID: z.string().uuid().optional(),
  LEGAL_SALES_TERMS_VERSION: legalVersion.optional(),
  LEGAL_PRIVACY_ID: z.string().uuid().optional(),
  LEGAL_PRIVACY_VERSION: legalVersion.optional()
}).superRefine((value, ctx) => {
  if (value.SHOP_OWNER_TELEGRAM_ID && !value.ADMIN_TELEGRAM_IDS.includes(value.SHOP_OWNER_TELEGRAM_ID)) {
    ctx.addIssue({ code: "custom", message: "The shop owner must be a configured administrator", path: ["SHOP_OWNER_TELEGRAM_ID"] });
  }
  if (value.WATCH_PRIVATE_ACCESS === "1" && (value.INVENTORY_PROVIDER !== "native" || value.ADMIN_TELEGRAM_IDS.length === 0)) {
    ctx.addIssue({ code: "custom", message: "Private access requires native inventory and a configured owner", path: ["WATCH_PRIVATE_ACCESS"] });
  }
  if (value.NODE_ENV === "production") {
    const origin = new URL(value.APP_BASE_URL);
    if (origin.protocol !== "https:" || origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) {
      ctx.addIssue({ code: "custom", message: "Production APP_BASE_URL must be a single HTTPS origin", path: ["APP_BASE_URL"] });
    }
    if (!isPublicProductionUrl(value.APP_BASE_URL)) {
      ctx.addIssue({ code: "custom", message: "Production APP_BASE_URL requires a real public domain", path: ["APP_BASE_URL"] });
    }
    if (!isProductionSupportContact(value.SUPPORT_CONTACT)) {
      ctx.addIssue({ code: "custom", message: "Production SUPPORT_CONTACT must be an actionable contact", path: ["SUPPORT_CONTACT"] });
    }
    for (const field of ["SUPPORT_CONTACT", "GOOGLE_SHEETS_SPREADSHEET_ID", "GOOGLE_SHEETS_WORKSHEET_NAME", "OBJECT_STORAGE_BUCKET",
      "TELEGRAM_BOT_USERNAME", "TELEGRAM_BOT_TOKEN", "OBJECT_STORAGE_ACCESS_KEY_ID", "OBJECT_STORAGE_SECRET_ACCESS_KEY",
      "LEGAL_PARTNER_TERMS_VERSION", "LEGAL_SALES_TERMS_VERSION", "LEGAL_PRIVACY_VERSION"] as const) {
      if (value[field] && !isProductionValue(value[field])) ctx.addIssue({ code: "custom", message: `Production ${field} contains a placeholder`, path: [field] });
    }
    if (value.INVENTORY_PROVIDER === "google_sheets" && !/^[A-Za-z0-9_-]{20,}$/.test(value.GOOGLE_SHEETS_SPREADSHEET_ID ?? "")) {
      ctx.addIssue({ code: "custom", message: "Production requires a real Google Sheet ID", path: ["GOOGLE_SHEETS_SPREADSHEET_ID"] });
    }
    if (value.OBJECT_STORAGE_ENDPOINT && !isProductionStorageEndpoint(value.OBJECT_STORAGE_ENDPOINT)) {
      ctx.addIssue({ code: "custom", message: "Production storage requires a Cloudflare R2 account or Beget ru1 HTTPS endpoint", path: ["OBJECT_STORAGE_ENDPOINT"] });
    }
    if (!value.API_TRUSTED_PROXY_IP) {
      ctx.addIssue({ code: "custom", message: "Production requires an exact trusted reverse-proxy IP", path: ["API_TRUSTED_PROXY_IP"] });
    }
    for (const field of ["LEGAL_SALES_TERMS_ID", "LEGAL_SALES_TERMS_VERSION", "LEGAL_PRIVACY_ID", "LEGAL_PRIVACY_VERSION",
      "INVENTORY_PROVIDER", "OBJECT_STORAGE_ENDPOINT", "OBJECT_STORAGE_REGION", "OBJECT_STORAGE_BUCKET",
      "OBJECT_STORAGE_ACCESS_KEY_ID", "OBJECT_STORAGE_SECRET_ACCESS_KEY"] as const) {
      if (!value[field]) ctx.addIssue({ code: "custom", message: `Production requires ${field}`, path: [field] });
    }
    if (value.OBJECT_STORAGE_ENDPOINT && new URL(value.OBJECT_STORAGE_ENDPOINT).protocol !== "https:") {
      ctx.addIssue({ code: "custom", message: "Production object storage requires HTTPS", path: ["OBJECT_STORAGE_ENDPOINT"] });
    }
  }
  if (value.INVENTORY_PROVIDER === "google_sheets") {
    for (const field of ["GOOGLE_SHEETS_SPREADSHEET_ID", "GOOGLE_SHEETS_WORKSHEET_NAME", "GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON_B64"] as const) {
      if (value[field] === undefined) ctx.addIssue({ code: "custom", message: `${field} is required for google_sheets`, path: [field] });
    }
  }
  for (const [idKey, versionKey] of [
    ["LEGAL_SALES_TERMS_ID", "LEGAL_SALES_TERMS_VERSION"],
    ["LEGAL_PRIVACY_ID", "LEGAL_PRIVACY_VERSION"]
  ] as const) {
    if ((value[idKey] === undefined) !== (value[versionKey] === undefined)) {
      ctx.addIssue({
        code: "custom",
        message: `${idKey} and ${versionKey} must be provided together`,
        path: [idKey]
      });
    }
  }
});

export type ApiRuntimeConfig = z.infer<typeof apiRuntimeConfigSchema> & { productionApproval?: ProductionApproval; productionApprovalSha256?: string };

export function telegramAccessAllowlist(runtime: Pick<ApiRuntimeConfig,
  "WATCH_PRIVATE_ACCESS" | "WATCH_PUBLIC_SHOP" | "ADMIN_TELEGRAM_IDS" | "PRIVATE_TELEGRAM_IDS">): Set<string> | undefined {
  return runtime.WATCH_PRIVATE_ACCESS === "1" && runtime.WATCH_PUBLIC_SHOP !== "1"
    ? new Set([...runtime.ADMIN_TELEGRAM_IDS, ...(runtime.PRIVATE_TELEGRAM_IDS ?? [])]) : undefined;
}

export type LegalDocumentType = "PARTNER_TERMS" | "SALES_TERMS" | "PRIVACY";

export interface LegalDocumentRef {
  id: string;
  version: string;
}

export function currentLegalDocuments(config: ApiRuntimeConfig): Partial<Record<LegalDocumentType, LegalDocumentRef>> {
  const current: Partial<Record<LegalDocumentType, LegalDocumentRef>> = {
    PARTNER_TERMS: { id: config.LEGAL_PARTNER_TERMS_ID, version: config.LEGAL_PARTNER_TERMS_VERSION }
  };
  if (config.LEGAL_SALES_TERMS_ID !== undefined && config.LEGAL_SALES_TERMS_VERSION !== undefined) {
    current.SALES_TERMS = { id: config.LEGAL_SALES_TERMS_ID, version: config.LEGAL_SALES_TERMS_VERSION };
  }
  if (config.LEGAL_PRIVACY_ID !== undefined && config.LEGAL_PRIVACY_VERSION !== undefined) {
    current.PRIVACY = { id: config.LEGAL_PRIVACY_ID, version: config.LEGAL_PRIVACY_VERSION };
  }
  return current;
}

export function loadApiRuntimeConfig(env: NodeJS.ProcessEnv = process.env): ApiRuntimeConfig {
  // Native runtime has no live Google credential/worksheet dependency. The explicit
  // one-shot importer reads its optional credentials independently.
  const runtime = apiRuntimeConfigSchema.parse(env.INVENTORY_PROVIDER === "native" ? {
    ...env, GOOGLE_SHEETS_SPREADSHEET_ID:undefined, GOOGLE_SHEETS_WORKSHEET_NAME:undefined,
    GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON_B64:undefined,
  } : env);
  if (runtime.NODE_ENV !== "production") return runtime;
  if (!env.ORDER_HOLD_DAYS || !env.ORDER_OVERDUE_SECONDS) throw new Error("Production requires explicit ORDER_HOLD_DAYS and ORDER_OVERDUE_SECONDS");
  if (runtime.WATCH_PRIVATE_ACCESS === "1") {
    if (!/^[a-f0-9]{40}$/.test(runtime.RELEASE_TAG ?? "")) throw new Error("Private deployment requires an exact release SHA");
    return runtime;
  }
  const { approval, sha256 } = readProductionApprovalWithDigest(runtime.WATCH_PRODUCTION_APPROVAL_FILE, runtime.WATCH_CLOSED_ACCEPTANCE === "1");
  const bindings = [
    [runtime.INVENTORY_PROVIDER, approval.operatingModel.inventoryProvider],
    [runtime.RELEASE_TAG, approval.releaseSha], [runtime.APP_BASE_URL, approval.appBaseUrl],
    [runtime.SUPPORT_CONTACT, approval.supportContact], [runtime.ORDER_HOLD_DAYS, approval.returns.holdDays],
    [runtime.ORDER_OVERDUE_SECONDS, approval.fulfilment.overdueSeconds],
    ...(runtime.INVENTORY_PROVIDER === "google_sheets" ? [
      [runtime.GOOGLE_SHEETS_SPREADSHEET_ID, approval.infrastructure.spreadsheetId],
      [runtime.GOOGLE_SHEETS_WORKSHEET_NAME, approval.infrastructure.worksheetName],
    ] : []),
    [runtime.OBJECT_STORAGE_ENDPOINT, approval.infrastructure.r2Endpoint], [runtime.OBJECT_STORAGE_BUCKET, approval.infrastructure.r2Bucket],
    ...Object.entries(currentLegalDocuments(runtime)).flatMap(([type, ref]) => {
      const doc = approval.legal[type as LegalDocumentType];
      return [[ref.id, doc.id], [ref.version, doc.version]];
    }),
  ];
  if (bindings.some(([actual, approved]) => actual !== approved)) throw new Error("Production configuration differs from approved release inputs");
  return { ...runtime, productionApproval: approval, productionApprovalSha256: sha256 };
}
