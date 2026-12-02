import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { composeArgs, composeEnv } from "./compose.mjs";
import { createInvitation, createOnboardingServer, prepareShop, renewInvitation } from "./shop-onboarding.mjs";

async function shopFixture(root, name, number) {
  const credentials = join(root, name + "-keys");
  await mkdir(credentials);
  const accessKeyFile = join(credentials, "access");
  const secretKeyFile = join(credentials, "secret");
  await writeFile(accessKeyFile, name + "-access");
  await writeFile(secretKeyFile, name + "-secret");
  const folder = join(root, name);
  const invite = await createInvitation(folder, {
    shopOrigin: "https://" + name + ".company.org", setupOrigin: "https://" + name + "-setup.company.org",
    release: "a".repeat(40), proxySubnet: "10.214." + number + ".0/24", overdueSeconds: 3600, storageBucket: name + "-private",
    storageRegion: "auto", storageEndpoint: "https://" + "a".repeat(32) + ".r2.cloudflarestorage.com",
    accessKeyFile, secretKeyFile,
  });
  let token = new URL(invite).hash.slice(1);
  const botToken = number + ":fixture-" + name + "-not-a-live-credential";
  let server;
  let base;
  const open = async () => {
    server = createOnboardingServer(folder, async (value) => value === botToken ? name + "_bot" : undefined);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = "http://127.0.0.1:" + server.address().port;
  };
  const close = async () => {
    if (server?.listening) await new Promise((done) => server.close(done));
  };
  const request = (body, { authorize = token, path = "/api/setup", origin } = {}) => fetch(base + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: "Bearer " + authorize, ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(origin ? { Origin: origin } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const input = {
    shopName: "Магазин " + name, adminName: "Владелец", adminId: String(number), support: "@" + name + "_support",
    botToken, salesTerms: "# Условия продажи\nУсловия магазина " + name, partnerTerms: "Партнёрские условия",
    privacy: "Политика магазина",
  };
  return { token, folder, input, request, open, close,
    async renew() { token = new URL(await renewInvitation(folder)).hash.slice(1); } };
}

function composeConfig(directory) {
  const file = join(directory, "production.env");
  return JSON.parse(execFileSync("docker", [...composeArgs(file), "config", "--format", "json"], {
    env: composeEnv(file), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }));
}

test("two independent invitations, protected configuration and retry of the same shop", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "watch-onboarding-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const first = await shopFixture(root, "bagshop", 71);
  const second = await shopFixture(root, "showroom", 72);
  await first.open();
  await second.open();
  t.after(async () => { await first.close(); await second.close(); });
  assert.equal((await first.request(undefined, { authorize: second.token })).status, 401);
  assert.equal((await first.request(first.input, { origin: "https://showroom-setup.company.org" })).status, 400);
  assert.equal((await first.request({ ...first.input, botToken: second.input.botToken })).status, 422);
  const pending = await Promise.all([first.request(first.input), first.request(first.input), second.request(second.input)]);
  assert.ok([[200, 202], [202, 409]].some((pair) => pair.join() === pending.slice(0, 2).map((r) => r.status).sort().join()));
  assert.equal(pending[2].status, 202);
  const [a, b] = await Promise.all([pending.slice(0, 2).find((r) => r.status === 202), pending[2]].map((response) => response.json()));
  assert.notEqual(a.id, b.id);
  assert.equal(a.botUsername, "bagshop_bot");
  assert.equal(b.botUsername, "showroom_bot");
  assert.ok(!JSON.stringify(a).includes(first.input.botToken));
  const config = await readFile(join(first.folder, "production.env"), "utf8");
  assert.ok(!config.includes(first.input.botToken));
  assert.ok(!config.includes("bagshop-secret"));
  assert.ok(!(await readFile(join(first.folder, "shop.json"), "utf8")).includes(first.token));
  assert.equal((await readFile(join(first.folder, "secrets", "telegram_bot_token"), "utf8")).trim(), first.input.botToken);
  assert.notEqual(await readFile(join(first.folder, "secrets", "app_database_url"), "utf8"),
    await readFile(join(second.folder, "secrets", "app_database_url"), "utf8"));
  if (process.platform !== "win32") {
    for (const path of [first.folder, join(first.folder, "secrets"), join(first.folder, "production.env")]) {
      assert.equal((await stat(path)).mode & 0o077, 0);
    }
  }
  const artifacts = await readFile(join(first.folder, "bootstrap", "manifest.json"));
  const projects = [composeConfig(first.folder), composeConfig(second.folder)];
  assert.notEqual(projects[0].name, projects[1].name);
  for (const [index, project] of projects.entries()) {
    const other = projects[1 - index];
    assert.notEqual(project.volumes["postgres-data"].name, other.volumes["postgres-data"].name);
    assert.notEqual(project.networks.proxy.ipam.config[0].subnet, other.networks.proxy.ipam.config[0].subnet);
    assert.notEqual(project.secrets.telegram_bot_token.file, other.secrets.telegram_bot_token.file);
    assert.notEqual(project.services.api.environment.OBJECT_STORAGE_BUCKET, other.services.api.environment.OBJECT_STORAGE_BUCKET);
    assert.equal(project.services.api.environment.WATCH_PRIVATE_ACCESS, "1");
    assert.equal(project.services.api.environment.WATCH_PUBLIC_SHOP, "");
    assert.equal(project.services.api.environment.ORDER_HOLD_DAYS, "14");
    assert.equal(project.services.api.environment.ORDER_OVERDUE_SECONDS, "3600");
    assert.equal(project.services.api.environment.TELEGRAM_BOT_TOKEN, undefined);
  }
  const attempts = [];
  assert.equal(await prepareShop(first.folder, async (args) => {
    attempts.push(args);
    throw new Error("temporary service failure");
  }), "failed");
  await first.close();
  await first.open();
  assert.equal((await (await first.request()).json()).status, "failed");
  assert.equal((await first.request({}, { path: "/api/setup/retry" })).status, 202);
  assert.equal(await prepareShop(first.folder, async (args) => { attempts.push(args); }), "ready");
  assert.deepEqual(attempts[0], attempts[1]);
  assert.deepEqual(await readFile(join(first.folder, "bootstrap", "manifest.json")), artifacts);
  assert.equal(await prepareShop(first.folder, () => assert.fail("preparation must not repeat after success")), "ready");
  await first.renew();
  assert.equal((await first.request(undefined, { authorize: first.token })).status, 401);
  const reopened = await (await first.request()).json();
  assert.equal(reopened.id, a.id);
  assert.equal(reopened.status, "ready");
  assert.equal(reopened.remaining.length, 3);
  assert.equal((await (await second.request()).json()).status, "submitted");
});
