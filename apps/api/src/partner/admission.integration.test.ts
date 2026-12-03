import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PartnerAdmissionAdminPage, PartnerAdmissionPage, PartnerAdmissionSettings } from "@watch/contracts";
import { disposableUrl, dropshipFixture } from "../../test/dropship-fixture.js";
import { telegramLaunch } from "../../test/referral-fixture.js";

const admin = "/api/v1/admin/partner-admission";
const onboarding = "/api/v1/partner/onboarding";
const profile = { version: 0, shopName: "TEST ONLY", catalogLabel: "Товары", currency: "BYN",
  timezone: "Europe/Minsk", fulfillment: "DELIVERY", partnersEnabled: true };
const closedModel = { audience: "PARTNERS", partnerOrders: true, referralOrders: false, directOrders: false,
  closedReferral: false, scheme: { stockOwner: "SHOP", paymentRecipient: "SHOP", shopShareUnitMinor: 8000 } };

describe.skipIf(!disposableUrl())("partner admission on PostgreSQL", () => {
  let fixture: Awaited<ReturnType<typeof dropshipFixture>>;
  beforeEach(async () => {
    fixture = await dropshipFixture(8, "640.00", true, "20261203100000_store_model", false, true, true);
    await fixture.pool.query(await readFile(new URL(
      "../../../../packages/db/prisma/migrations/20261203120000_partner_admission/migration.sql", import.meta.url), "utf8"));
  });
  afterEach(async () => { await fixture?.close(); });

  const owner = () => fixture.owners[2]!.headers;
  const save = (mode: PartnerAdmissionSettings["mode"], version = 0, notes = "Работаем с товарами поставщика.") =>
    fixture.app.inject({ method: "PUT", url: admin, headers: owner(),
      payload: { version, mode, notes, sellerContact: "@seller_test" } });
  const preview = (headers: ReturnType<typeof owner>, inviteToken?: string) =>
    fixture.app.inject({ method: "POST", url: onboarding + "/preview", headers, payload: { inviteToken } });
  async function login(telegramUserId: number, url = "https://t.me/test_bot?startapp=shop") {
    const response = await fixture.app.inject({ method: "POST", url: "/api/v1/auth/telegram",
      payload: { initData: telegramLaunch(url, telegramUserId) } });
    expect(response.statusCode, response.body).toBe(200);
    return { session: response.json(), headers: { cookie: String(response.headers["set-cookie"]).split(";")[0]!,
      "x-csrf-token": response.json().csrfToken as string, origin: owner().origin } };
  }
  const accept = (headers: ReturnType<typeof owner>, guideVersion?: string, inviteToken?: string) =>
    fixture.app.inject({ method: "POST", url: onboarding, headers, payload: { accept: true,
      documentId: fixture.docs.PARTNER_TERMS.id, documentVersion: fixture.docs.PARTNER_TERMS.version, guideVersion, inviteToken } });
  const catalog = (headers: ReturnType<typeof owner>, partner = true) =>
    fixture.app.inject({ method: "GET", url: `/api/v1/catalog/products/${fixture.slug}${partner ? "?view=partner" : ""}`, headers });
  const getAdmin = async () => (await fixture.app.inject({ method: "GET", url: admin, headers: owner() })).json<PartnerAdmissionAdminPage>();

  it("preserves the old closed model until configured and excludes unauthorised accounts and private assets", async () => {
    const active = fixture.owners[0]!;
    expect((await catalog(active.headers)).statusCode).toBe(200);
    expect((await fixture.pool.query("SELECT 1 FROM partner_terms_acceptances WHERE partner_id=$1", [active.partner])).rowCount).toBe(1);
    const guest = await login(77);
    const privateAsset = randomUUID();
    await fixture.pool.query(`INSERT INTO product_assets(id,product_id,type,purpose,storage_key,mime_type,size_bytes)
      VALUES($1,$2,'IMAGE','PARTNER_CONTENT','partner-only.png','image/png',68)`, [privateAsset, fixture.product]);
    const media = (headers: ReturnType<typeof owner>) => fixture.app.inject({ method: "GET",
      url: `/api/v1/catalog/assets/${privateAsset}/media`, headers });
    expect((await media(guest.headers)).statusCode).toBe(404);
    expect((await catalog(guest.headers)).statusCode).toBe(403);
    expect((await catalog(guest.headers, false)).body).not.toContain("TEST ONLY sales material");
    expect(guest.session.supportContact).toBe("@test_support");
    expect(guest.session.sellerContact).toBeUndefined();
    expect((await fixture.app.inject({ method: "PUT", url: admin, headers: guest.headers,
      payload: { version: 0, mode: "OPEN", notes: "", sellerContact: "" } })).statusCode).toBe(403);
    expect((await fixture.app.inject({ method: "PUT", url: "/api/v1/admin/shop-settings", headers: owner(),
      payload: { ...profile, storeModel: closedModel } })).statusCode).toBe(200);
    expect((await accept(guest.headers)).json().error.code).toBe("PARTNER_ACCESS_CLOSED");
    expect((await catalog(guest.headers, false)).statusCode).toBe(403);
    expect((await save("OPEN")).statusCode).toBe(200);
    const guide = (await preview(guest.headers)).json<PartnerAdmissionPage>().guide!;
    expect(guide).toMatchObject({ sellerOrders: true, referralOrders: false, stockOwner: "SHOP", paymentRecipient: "SHOP" });
    expect((await accept(guest.headers)).json().error.code).toBe("PARTNER_GUIDE_CHANGED");
    const results = await Promise.all([accept(guest.headers, guide.version), accept(guest.headers, guide.version)]);
    expect(results.map(result => result.statusCode)).toEqual([200, 200]);
    expect(results[0]!.json().partner).toEqual(results[1]!.json().partner);
    expect((await catalog(guest.headers)).body).toContain("TEST ONLY sales material");
    expect((await media(guest.headers)).statusCode).toBe(200);
    expect((await preview(guest.headers)).json<PartnerAdmissionPage>().history).toHaveLength(1);
    const sellerSession = await login(77);
    expect(sellerSession.session).toMatchObject({ sellerContact: "@seller_test", supportContact: "@test_support" });
    expect((await fixture.pool.query("SELECT 1 FROM attribution_touches")).rowCount).toBe(0);
  });

  it("handles concurrent applications, owner rejection and approval without early access", async () => {
    expect((await save("APPLICATION")).statusCode).toBe(200);
    const seller = await login(77);
    const apply = () => fixture.app.inject({ method: "POST", url: onboarding + "/applications", headers: seller.headers,
      payload: { message: "Работаю с заказами клиентов." } });
    const decisions = (id: string, decision: "APPROVED" | "DECLINED") =>
      fixture.app.inject({ method: "POST", url: `${admin}/applications/${id}`, headers: owner(), payload: { decision } });
    expect((await preview(seller.headers)).json<PartnerAdmissionPage>().guide).toBeNull();
    expect((await accept(seller.headers)).json().error.code).toBe("APPLICATION_APPROVAL_REQUIRED");
    expect((await Promise.all([apply(), apply()])).map(result => result.json().application)).toEqual(["PENDING", "PENDING"]);
    const pending = (await getAdmin()).applications;
    expect(pending).toHaveLength(1);
    expect((await decisions(pending[0]!.id, "DECLINED")).statusCode).toBe(200);
    expect((await preview(seller.headers)).json<PartnerAdmissionPage>().application).toBe("DECLINED");
    expect((await apply()).json().application).toBe("PENDING");
    const newApplication = (await getAdmin()).applications[0]!;
    expect(newApplication.id).not.toBe(pending[0]!.id);
    expect((await decisions(newApplication.id, "APPROVED")).statusCode).toBe(200);
    const updated = (await preview(seller.headers)).json<PartnerAdmissionPage>();
    expect(updated.application).toBe("APPROVED");
    expect((await catalog(seller.headers)).statusCode).toBe(403);
    expect((await accept(seller.headers, updated.guide!.version)).statusCode).toBe(200);
    expect((await catalog(seller.headers)).statusCode).toBe(200);
  });

  it("isolates personal invitations from purchase links and checks replacement, expiry, revocation and replay", async () => {
    expect((await save("INVITE")).statusCode).toBe(200);
    const create = async () => {
      const response = await fixture.app.inject({ method: "POST", url: admin + "/invites", headers: owner(), payload: { telegramUserId: "77" } });
      expect(response.statusCode, response.body).toBe(200);
      const { id, url } = response.json() as { id: string; url: string };
      return { id, url, token: new URL(url).searchParams.get("startapp")!.slice(2) };
    };
    const replaced = await create();
    const expired = await create();
    expect((await getAdmin()).invites.find(invite => invite.id === replaced.id)?.status).toBe("REVOKED");
    expect(JSON.stringify(await getAdmin())).not.toContain(expired.token);
    await fixture.pool.query("UPDATE partner_invites SET expires_at=now()-interval '1 second' WHERE id=$1", [expired.id]);
    const revoked = await create();
    const revoke = (id: string) => fixture.app.inject({ method: "POST", url: `${admin}/invites/${id}/revoke`, headers: owner() });
    expect((await revoke(revoked.id)).statusCode).toBe(200);
    const invitation = await create();
    const seller = await login(77, invitation.url);
    expect(seller.session.launchTarget).toBe(`/partner/onboarding#p_${invitation.token}`);
    const wrong = await login(78, invitation.url);
    expect((await preview(wrong.headers, invitation.token)).json<PartnerAdmissionPage>().guide).toBeNull();
    expect((await accept(wrong.headers, undefined, invitation.token)).json().error.code).toBe("PARTNER_INVITE_REQUIRED");
    for (const previous of [replaced, expired, revoked]) {
      expect((await preview(seller.headers, previous.token)).json<PartnerAdmissionPage>().invitationValid).toBe(false);
      expect((await accept(seller.headers, undefined, previous.token)).statusCode).toBe(403);
    }
    const current = (await preview(seller.headers, invitation.token)).json<PartnerAdmissionPage>();
    expect(current.invitationValid).toBe(true);
    const joined = await accept(seller.headers, current.guide!.version, invitation.token);
    expect(joined.statusCode, joined.body).toBe(200);
    expect((await accept(seller.headers, current.guide!.version, invitation.token)).json()).toEqual(joined.json());
    expect((await getAdmin()).invites.find(invite => invite.id === invitation.id)?.status).toBe("USED");
    expect((await revoke(invitation.id)).statusCode).toBe(404);
    expect((await fixture.pool.query("SELECT 1 FROM attribution_touches")).rowCount).toBe(0);
  });

  it("requires the new guide for new sales while preserving accepted history and committed checkout retries", async () => {
    const headers = fixture.owners[0]!.headers;
    expect((await save("OPEN")).statusCode).toBe(200);
    const first = (await preview(headers)).json<PartnerAdmissionPage>().guide!;
    expect((await accept(headers, first.version)).statusCode).toBe(200);
    const orderKey = randomUUID();
    const checkout = (key: string) => fixture.app.inject({ method: "POST", url: "/api/v1/partner/orders/checkout",
      headers: { ...headers, "idempotency-key": key }, payload: fixture.request() });
    const booked = await checkout(orderKey);
    expect(booked.statusCode, booked.body).toBe(201);
    expect((await save("OPEN", 1, "Обновлённые пояснения")).statusCode).toBe(200);
    expect((await save("OPEN", 1, "Чужое редактирование")).statusCode).toBe(409);
    expect((await accept(headers, first.version)).json().error.code).toBe("PARTNER_GUIDE_CHANGED");
    expect((await catalog(headers)).statusCode).toBe(403);
    const link = () => fixture.app.inject({ method: "POST", url: "/api/v1/partner/referral-links", headers, payload: { productId: null } });
    expect((await link()).json().error.code).toBe("TERMS_REACCEPT_REQUIRED");
    expect((await checkout(randomUUID())).json().error.code).toBe("TERMS_REACCEPT_REQUIRED");
    expect((await checkout(orderKey)).json().id).toBe(booked.json().id);
    expect((await fixture.app.inject({ method: "GET", url: "/api/v1/partner/orders", headers })).statusCode).toBe(200);
    const latest = (await preview(headers)).json<PartnerAdmissionPage>().guide!;
    expect(latest.version).not.toBe(first.version);
    expect((await accept(headers, latest.version)).statusCode).toBe(200);
    expect((await link()).statusCode).toBe(200);
    const history = (await preview(headers)).json<PartnerAdmissionPage>().history;
    expect(history.map(entry => entry.guide.notes)).toEqual(["Обновлённые пояснения", "Работаем с товарами поставщика."]);
    const adminDetail = await fixture.app.inject({ method: "GET", url: `/api/v1/admin/partners/${fixture.owners[0]!.partner}`, headers: owner() });
    expect(adminDetail.json().guideAcceptances).toEqual(history);
    const ruleUpdate = await fixture.app.inject({ method: "PUT", url: "/api/v1/admin/partner-rules", headers: owner(),
      payload: { version: 0, rule: { kind: "PERCENT", basisPoints: 1000 }, holdDays: 7, minimumPayoutMinor: 6000 } });
    expect(ruleUpdate.statusCode, ruleUpdate.body).toBe(200);
    const liveGuide = (await preview(headers)).json<PartnerAdmissionPage>().guide!;
    expect(liveGuide.version).not.toBe(latest.version);
    expect(liveGuide.rules).toEqual({ rule: { kind: "PERCENT", basisPoints: 1000 }, holdDays: 7, minimumPayoutMinor: 6000 });
    expect((await catalog(headers)).statusCode).toBe(403);
    const disable = await fixture.app.inject({ method: "PUT", url: "/api/v1/admin/shop-settings", headers: owner(),
      payload: { ...profile, partnersEnabled: false } });
    expect(disable.statusCode, disable.body).toBe(200);
    expect((await preview(headers)).json<PartnerAdmissionPage>()).toMatchObject({ enabled: false, guide: null, history });
  });
});
