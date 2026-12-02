import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { isIP } from "node:net";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const script = fileURLToPath(import.meta.url);
const source = fileURLToPath(new URL("../../", import.meta.url));
const assets = new URL("./shop-onboarding/", import.meta.url);
const documents = [
  ["PARTNER_TERMS", "partnerTerms", "partner-terms.md"],
  ["SALES_TERMS", "salesTerms", "sales-terms.md"],
  ["PRIVACY", "privacy", "privacy.md"],
];
const digest = (value) => createHash("sha256").update(value).digest("hex");
const secret = () => randomBytes(32).toString("base64url");
const safeValue = (value) => typeof value === "string" && !/['\x00-\x1f\x7f\\]/.test(value);
const composePath = (path) => sep === "\\" ? path.replaceAll("\\", "/") : path;
const statePath = (directory) => join(directory, "shop.json");
const readState = async (directory) => JSON.parse(await readFile(statePath(directory), "utf8"));
const invitePath = (directory) => join(directory, "invitation.json");
const readInvitation = async (directory) => JSON.parse(await readFile(invitePath(directory), "utf8"));

async function save(path, value, mode = 0o600) {
  const pending = path + "." + randomUUID();
  try {
    await writeFile(pending, value, { flag: "wx", mode });
    await rename(pending, path);
  } finally {
    await unlink(pending).catch((error) => { if (error.code !== "ENOENT") throw error; });
  }
}

async function saveState(directory, state) {
  await save(statePath(directory), JSON.stringify(state) + "\n");
}

function origin(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error("Укажите HTTPS-адрес"); }
  if (!safeValue(value) || url.protocol !== "https:" || url.pathname !== "/" || url.search || url.hash
    || url.username || url.password || url.port || !url.hostname.includes(".") || isIP(url.hostname)) {
    throw new Error("Укажите отдельный HTTPS-домен без пути");
  }
  return url.origin;
}

export async function createInvitation(directory, options, now = Date.now()) {
  const shopOrigin = origin(options.shopOrigin);
  const setupOrigin = origin(options.setupOrigin);
  const proxyAddress = typeof options.proxySubnet === "string" && options.proxySubnet.endsWith(".0/24")
    ? options.proxySubnet.slice(0, -3) : "";
  if (shopOrigin === setupOrigin || !/^[a-f0-9]{40}$/.test(options.release)
    || isIP(proxyAddress) !== 4 || !/^(10\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.)/.test(proxyAddress)
    || !Number.isInteger(options.overdueSeconds) || options.overdueSeconds < 60 || options.overdueSeconds > 2592000
    || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(options.storageBucket)
    || !/^(auto|ru1)$/.test(options.storageRegion)
    || !/^https:\/\/([a-f0-9]{32}\.r2\.cloudflarestorage\.com|s3\.ru1\.storage\.beget\.cloud)\/?$/.test(options.storageEndpoint)
    || ![options.accessKeyFile, options.secretKeyFile].every((value) => typeof value === "string" && isAbsolute(value))) {
    throw new Error("Проверьте параметры экземпляра, релиза и отдельного медиахранилища");
  }
  const keys = await Promise.all([options.accessKeyFile, options.secretKeyFile].map((file) => readFile(file, "utf8")));
  if (keys.some((value) => !value.trim() || /\s/.test(value.trim()))) throw new Error("Проверьте файлы ключей медиахранилища");
  const folder = join(await realpath(dirname(resolve(directory))), basename(resolve(directory)));
  const fromCheckout = relative(await realpath(source), folder);
  if ((!fromCheckout || (!fromCheckout.startsWith(".." + sep) && !isAbsolute(fromCheckout)))
    || !safeValue(composePath(folder)) || /[$%]/.test(folder)) {
    throw new Error("Создайте каталог магазина вне checkout");
  }
  const id = randomUUID();
  await mkdir(folder, { mode: 0o700 });
  const secretDir = join(folder, "secrets");
  // Docker Compose bind mounts retain host permissions. The private parent
  // prevents host users from traversing to files read by distinct container UIDs.
  await mkdir(secretDir, { mode: 0o700 });
  const passwords = { postgres: secret(), migrate: secret(), app: secret() };
  const mounts = {
    postgres_password: passwords.postgres,
    migrate_password: passwords.migrate,
    app_password: passwords.app,
    migrate_database_url: "postgresql://watch_migrator:" + passwords.migrate + "@postgres:5432/watch",
    app_database_url: "postgresql://watch_app:" + passwords.app + "@postgres:5432/watch",
    telegram_webhook_secret: secret(),
    csrf_secret: secret(),
    storage_access_key: keys[0].trim(),
    storage_secret_key: keys[1].trim(),
  };
  await Promise.all(Object.entries(mounts).map(([name, value]) => save(join(secretDir, name), value + "\n", 0o644)));
  await saveState(folder, {
    id, status: "invited", config: {
      shopOrigin, setupOrigin, release: options.release, proxySubnet: options.proxySubnet, overdueSeconds: options.overdueSeconds,
      storageBucket: options.storageBucket, storageEndpoint: options.storageEndpoint, storageRegion: options.storageRegion,
    },
  });
  return renewInvitation(folder, now);
}

export async function renewInvitation(directory, now = Date.now()) {
  const state = await readState(directory);
  const token = secret();
  await save(invitePath(directory), JSON.stringify({ tokenHash: digest(token), expiresAt: now + 7 * 24 * 60 * 60 * 1000 }));
  return state.config.setupOrigin + "/#" + token;
}

class FormError extends Error {}

function field(input, key, label, length, pattern) {
  const value = typeof input?.[key] === "string" ? input[key].trim() : "";
  if (!value || value.length > length || (pattern && !pattern.test(value))) throw new FormError("Проверьте поле «" + label + "»");
  return value;
}

function ownerSetup(input) {
  const adminId = field(input, "adminId", "Telegram ID", 19, /^[1-9][0-9]*$/);
  if (BigInt(adminId) > 9223372036854775807n) throw new FormError("Проверьте поле «Telegram ID»");
  return {
    shopName: field(input, "shopName", "Название магазина", 120, /^[^\x00-\x1f\x7f]+$/),
    adminName: field(input, "adminName", "Имя администратора", 100, /^[^\x00-\x1f\x7f]+$/),
    adminId,
    support: field(input, "support", "Контакт поддержки", 33, /^@[A-Za-z][A-Za-z0-9_]{4,31}$/),
    botToken: field(input, "botToken", "Токен бота", 180, /^[0-9]+:[A-Za-z0-9_-]{20,}$/),
    documents: Object.fromEntries(documents.map(([, name], index) => [
      name, field(input, name, ["Условия для партнёров", "Условия продажи", "Политика конфиденциальности"][index], 12000),
    ])),
  };
}

async function checkTelegramBot(token) {
  try {
    const response = await fetch("https://api.telegram.org/bot" + token + "/getMe", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(8000),
    });
    if (response.status === 401 || response.status === 404) return undefined;
    const { ok, result } = await response.json();
    if (response.ok && ok && result?.is_bot) return result.username;
  } catch {
    // Network exceptions can include the request URL and token.
  }
  throw new FormError("Telegram временно недоступен. Попробуйте ещё раз");
}

async function acceptSetup(directory, state, input, validateBot) {
  const data = ownerSetup(input);
  const username = await validateBot(data.botToken);
  if (!/^[A-Za-z0-9_]{5,32}$/.test(username ?? "")) throw new FormError("Telegram не принял токен бота");
  const bootstrap = join(directory, "bootstrap");
  await mkdir(bootstrap, { mode: 0o755, recursive: true });
  const effectiveAt = new Date().toISOString();
  const artifacts = await Promise.all(documents.map(async ([type, name, file]) => {
    const content = data.documents[name] + "\n";
    await save(join(bootstrap, file), content, 0o644);
    return { type, id: randomUUID(), version: "v1", file, sha256: digest(content), effectiveAt,
      requiresReacceptance: type === "PARTNER_TERMS" };
  }));
  await save(join(bootstrap, "manifest.json"), JSON.stringify({ supplierName: data.shopName, documents: artifacts }), 0o644);
  await save(join(directory, "secrets", "telegram_bot_token"), data.botToken + "\n", 0o644);
  const prefix = state.config.proxySubnet.slice(0, -5);
  const values = {
    RELEASE_TAG: state.config.release,
    COMPOSE_PROJECT_NAME: "watch-shop-" + state.id,
    APP_BASE_URL: state.config.shopOrigin,
    TELEGRAM_BOT_USERNAME: username,
    ADMIN_TELEGRAM_IDS: data.adminId,
    SHOP_OWNER_TELEGRAM_ID: data.adminId,
    SUPPORT_CONTACT: data.support,
    PLATFORM_CURRENCY: "BYN",
    BUSINESS_TIMEZONE: "Europe/Minsk",
    ORDER_HOLD_DAYS: "14",
    ORDER_OVERDUE_SECONDS: state.config.overdueSeconds,
    INVENTORY_PROVIDER: "native",
    WATCH_PRIVATE_ACCESS: "1",
    WATCH_PUBLIC_SHOP: "",
    WATCH_BOOTSTRAP_DIR: composePath(bootstrap),
    WATCH_SECRETS_DIR: composePath(join(directory, "secrets")),
    WATCH_PRODUCTION_APPROVAL_PATH: composePath(join(directory, "private-profile.json")),
    WATCH_PROXY_IP: prefix + ".2",
    WATCH_PROXY_SUBNET: prefix + ".0/24",
    WATCH_PROXY_DYNAMIC_RANGE: prefix + ".128/25",
    OBJECT_STORAGE_ENDPOINT: state.config.storageEndpoint,
    OBJECT_STORAGE_REGION: state.config.storageRegion,
    OBJECT_STORAGE_BUCKET: state.config.storageBucket,
  };
  for (const { type, id, version } of artifacts) {
    values["LEGAL_" + type + "_ID"] = id;
    values["LEGAL_" + type + "_VERSION"] = version;
  }
  // These values are validated, generated or operator-only. Literal quotes also
  // prevent Compose from expanding variables from the caller's environment.
  await save(join(directory, "production.env"), Object.entries(values).map(([key, value]) => key + "='" + value + "'").join("\n") + "\n");
  const submitted = { ...state, status: "submitted", shopName: data.shopName, adminId: data.adminId,
    adminName: data.adminName, botUsername: username };
  await saveState(directory, submitted);
  return submitted;
}

const headers = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

function reply(response, status, payload, type = "application/json") {
  response.writeHead(status, { ...headers, "Content-Type": type + "; charset=utf-8" });
  response.end(type === "application/json" ? JSON.stringify(payload) : payload);
}

function statusOf(state) {
  return { id: state.id, status: state.status, shopName: state.shopName, botUsername: state.botUsername,
    shopOrigin: state.config.shopOrigin,
    remaining: state.status === "ready" ? ["Подключить закрытый доступ и webhook", "Проверить вход через Telegram", "Добавить первый товар"] : [] };
}

export function createOnboardingServer(directory, validateBot = checkTelegramBot) {
  // One loopback listener for this setup origin. Serialize submissions in the
  // listener, and publish the state marker only after all input files exist.
  let submitting = false;
  return createServer({ requestTimeout: 15000 }, async (request, response) => {
    try {
      const resource = { "/": ["index.html", "text/html"], "/setup.js": ["setup.js", "text/javascript"],
        "/setup.css": ["setup.css", "text/css"] }[request.url];
      if (request.method === "GET" && resource) {
        return reply(response, 200, await readFile(new URL(resource[0], assets)), resource[1]);
      }
      if (!["/api/setup", "/api/setup/retry"].includes(request.url)) return reply(response, 404, {});
      const [state, invitation] = await Promise.all([readState(directory), readInvitation(directory)]);
      const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.authorization ?? "")?.[1];
      if (!token || invitation.expiresAt <= Date.now()
        || !timingSafeEqual(Buffer.from(invitation.tokenHash), Buffer.from(digest(token)))) {
        return reply(response, 401, { error: "Откройте действующее приглашение владельца" });
      }
      if (request.method === "GET" && request.url === "/api/setup") return reply(response, 200, statusOf(state));
      if (request.method !== "POST" || request.headers["content-type"] !== "application/json"
        || (request.headers.origin && ![state.config.setupOrigin, "http://127.0.0.1:" + request.socket.localPort].includes(request.headers.origin))) {
        return reply(response, 400, { error: "Недопустимый запрос" });
      }
      if (submitting) return reply(response, 409, { error: "Настройка уже сохраняется" });
      submitting = true;
      try {
        // Re-read after acquiring the in-process guard. An earlier request may
        // have completed while this request's state was being read.
        const current = await readState(directory);
        if (request.url.endsWith("/retry")) {
          if (current.status !== "failed") return reply(response, 200, statusOf(current));
          const pending = { ...current, status: "submitted" };
          await saveState(directory, pending);
          return reply(response, 202, statusOf(pending));
        }
        if (current.status !== "invited") return reply(response, 200, statusOf(current));
        const chunks = [];
        let bytes = 0;
        for await (const chunk of request) {
          bytes += chunk.length;
          if (bytes > 160000) return reply(response, 413, { error: "Документы слишком большие" });
          chunks.push(chunk);
        }
        let input;
        try { input = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
        catch { return reply(response, 400, { error: "Проверьте данные формы" }); }
        const next = await acceptSetup(directory, current, input, validateBot);
        return reply(response, 202, statusOf(next));
      } finally {
        submitting = false;
      }
    } catch (error) {
      const invalid = error instanceof FormError;
      reply(response, invalid ? 422 : 503, { error: invalid ? error.message : "Настройка временно недоступна" });
    }
  });
}

export async function prepareShop(directory, run) {
  const state = await readState(directory);
  if (!["submitted", "preparing"].includes(state.status)) return state.status;
  await saveState(directory, { ...state, status: "preparing" });
  try {
    await run({ config: join(directory, "production.env"), adminId: state.adminId, adminName: state.adminName, id: state.id });
  } catch {
    // Docker output can contain runtime configuration. Preserve the inputs and
    // retry the same Compose project with the same documents and credentials.
    await saveState(directory, { ...state, status: "failed" });
    return "failed";
  }
  await saveState(directory, { ...state, status: "ready" });
  return "ready";
}

async function stageShop({ config, adminId, adminName, id }) {
  const entries = (await readFile(config, "utf8")).trim().split("\n");
  // Remove externally inherited values that would otherwise take precedence
  // over this shop's Compose env file, including global Compose selectors.
  for (const key of ["COMPOSE_FILE", "COMPOSE_PROFILES", ...entries.map((entry) => entry.split("=", 1)[0])]) delete process.env[key];
  process.env.WATCH_CONFIG_FILE = config;
  const { compose } = await import("./compose.mjs");
  const { deploy } = await import("./deploy.mjs");
  const { verifyPrivateInputs } = await import("./deploy-private.mjs");
  await deploy("stage", compose, undefined, undefined, verifyPrivateInputs);
  await compose(["exec", "-T", "api", "runtime-secrets", "node", "apps/api/dist/operations/cli.js",
    "provision-admin", adminId, adminName, "invite:" + id]);
}

async function main([command, target, option]) {
  if (!target) throw new Error("Укажите каталог экземпляра");
  const directory = resolve(target);
  if (command === "invite") {
    console.log(await createInvitation(directory, JSON.parse(await readFile(option, "utf8"))));
    return;
  }
  if (process.platform !== "win32" && ((await stat(directory)).mode & 0o077)) throw new Error("Каталог экземпляра должен иметь права 0700");
  if (command === "serve") {
    const port = Number(option ?? 3140);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Укажите порт от 1024 до 65535");
    await readState(directory);
    createOnboardingServer(directory).listen(port, "127.0.0.1");
    return;
  }
  if (command === "renew") {
    console.log(await renewInvitation(directory));
    return;
  }
  if (command === "apply") {
    if (await prepareShop(directory, stageShop) === "failed") process.exitCode = 1;
    return;
  }
  if (command === "worker") {
    for (;;) {
      // Advisory process lock is released by the OS even after a hard crash.
      const child = spawn("flock", ["-n", join(directory, "apply.lock"), process.execPath, script, "apply", directory], { stdio: "ignore" });
      await new Promise((done, reject) => { child.once("close", done); child.once("error", reject); });
      await new Promise((done) => setTimeout(done, 5000));
    }
  }
  throw new Error("Используйте invite, renew, serve или worker");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main(process.argv.slice(2)); }
  catch { console.error("Не удалось выполнить команду подключения"); process.exitCode = 1; }
}
