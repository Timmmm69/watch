import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { PartnerAdmissionAdminPage, PartnerAdmissionPage, PartnerAdmissionSettings, PartnerApplicationStatus,
  PartnerGuide, PartnerGuideAcceptance } from "@watch/contracts";
import { inventoryTransaction } from "../inventory/native.js";
import type { PartnerRulesService } from "../shop/partner-rules.js";
import { lockShopSettings, shopChannels, shopCheckoutProfile } from "../shop/settings.js";

type Queryable = Pick<Pool, "query">;
type Profile = Awaited<ReturnType<typeof shopCheckoutProfile>>;
type Settings = Omit<PartnerAdmissionSettings, "sellerContact"> & { seller_contact: string };
type Application = { id: string; status: PartnerApplicationStatus };

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export class PartnerAdmissionError extends Error {
  constructor(readonly code: "EDIT_CONFLICT" | "PARTNER_PROGRAM_DISABLED" | "ADMISSION_MODE_CHANGED" | "NOT_FOUND") {
    super(code);
  }
}

export class PartnerAdmissionService {
  constructor(private readonly pool: Pool, private readonly rules: Pick<PartnerRulesService, "shop">,
    private readonly botUsername: string) {}

  private async settings(db: Queryable) {
    return (await db.query<Settings>("SELECT version,mode,seller_contact,notes FROM partner_admission_settings")).rows[0];
  }

  private mode(settings: Settings | undefined, profile: Profile): PartnerAdmissionSettings["mode"] {
    return settings?.mode ?? (profile?.store_model?.audience === "PARTNERS" ? "INVITE" : "OPEN");
  }

  async sellerContact(): Promise<string | undefined> {
    return (await this.settings(this.pool))?.seller_contact;
  }

  private async guide(db: Queryable, settings: Settings, profile: Profile): Promise<PartnerGuide> {
    const channels = shopChannels(profile);
    const scheme = profile?.store_model?.scheme;
    const { version: rulesVersion, currency, rule, holdDays, minimumPayoutMinor } = await this.rules.shop(db);
    const snapshot = { notes: settings.notes, sellerOrders: channels.PARTNER, referralOrders: channels.REFERRAL,
      stockOwner: scheme?.stockOwner ?? null, paymentRecipient: scheme?.paymentRecipient ?? null,
      currency, rules: { rule, holdDays, minimumPayoutMinor } };
    return { ...snapshot, version: digest(JSON.stringify([profile?.version ?? 0, rulesVersion, snapshot])) };
  }

  private async application(db: Queryable, userId: string) {
    return (await db.query<Application>(`SELECT id,status FROM partner_applications WHERE user_id=$1
      ORDER BY submitted_at DESC,id DESC LIMIT 1`, [userId])).rows[0];
  }

  async page(userId: string, partnerId?: string, token?: string): Promise<PartnerAdmissionPage> {
    return inventoryTransaction(this.pool, async db => {
      await lockShopSettings(db);
      const settings = await this.settings(db);
      const profile = await shopCheckoutProfile(db);
      const enabled = profile?.partners_enabled !== false;
      const mode = this.mode(settings, profile);
      const application = (await this.application(db, userId))?.status ?? null;
      const invitationValid = enabled && mode === "INVITE" && !!token && !!await this.findInvite(db, userId, token);
      const canRead = partnerId || mode === "OPEN" || (mode === "APPLICATION" && application === "APPROVED") || invitationValid;
      return { enabled, mode, sellerContact: settings?.seller_contact ?? "", invitationValid,
        guide: settings && enabled && canRead ? await this.guide(db, settings, profile) : null, application,
        history: partnerId ? await this.history(db, partnerId) : [] };
    });
  }

  async history(db: Queryable, partnerId: string): Promise<PartnerGuideAcceptance[]> {
    const { rows } = await db.query<{ guide: PartnerGuide; accepted_at: Date }>(`
      SELECT guide,accepted_at FROM partner_guide_acceptances WHERE partner_id=$1
      ORDER BY accepted_at DESC,guide_version`, [partnerId]);
    return rows.map(row => ({ guide: row.guide, acceptedAt: row.accepted_at.toISOString() }));
  }

  partnerHistory(partnerId: string) {
    return this.history(this.pool, partnerId);
  }

  async requiresAcceptance(partnerId: string, db: Queryable = this.pool): Promise<boolean> {
    const settings = await this.settings(db);
    if (!settings) return false;
    const profile = await shopCheckoutProfile(db);
    if (profile?.partners_enabled === false) return false;
    const guide = await this.guide(db, settings, profile);
    return !(await db.query(`SELECT 1 FROM partner_guide_acceptances WHERE partner_id=$1 AND guide_version=$2`,
      [partnerId, guide.version])).rowCount;
  }

  async lockApplicant(db: PoolClient, userId: string) {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`partner-applicant:${userId}`]);
  }

  private async findInvite(db: PoolClient, userId: string, token: string, lock = false) {
    return (await db.query<{ id: string }>(`SELECT i.id FROM partner_invites i
      JOIN users u ON u.telegram_user_id=i.telegram_user_id WHERE u.id=$1 AND i.token_hash=$2
      AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp()
      ${lock ? "FOR UPDATE OF i" : ""}`, [userId, digest(token)])).rows[0];
  }

  async authorize(db: PoolClient, userId: string, alreadyPartner: boolean, version?: string, inviteToken?: string) {
    const settings = await this.settings(db);
    const profile = await shopCheckoutProfile(db);
    if (profile?.partners_enabled === false) return { kind: "closed" } as const;
    const guide = settings ? await this.guide(db, settings, profile) : null;
    if (!alreadyPartner) {
      const mode = this.mode(settings, profile);
      if (mode === "APPLICATION" && (await this.application(db, userId))?.status !== "APPROVED")
        return { kind: "applicationRequired" } as const;
      if (mode === "INVITE") {
        if (!settings) return { kind: "closed" } as const;
        const invite = inviteToken && await this.findInvite(db, userId, inviteToken, true);
        if (!invite) return { kind: "inviteRequired" } as const;
        if (guide?.version !== version) return { kind: "guideChanged" } as const;
        return { kind: "allowed", guide, inviteId: invite.id } as const;
      }
    }
    return guide && guide.version !== version ? { kind: "guideChanged" } as const
      : { kind: "allowed", guide, inviteId: null } as const;
  }

  async recordAcceptance(db: PoolClient, partnerId: string, guide: PartnerGuide | null, inviteId: string | null) {
    if (guide) await db.query(`INSERT INTO partner_guide_acceptances(partner_id,guide_version,guide)
      VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [partnerId, guide.version, guide]);
    if (inviteId) await db.query("UPDATE partner_invites SET used_by=$1,used_at=clock_timestamp() WHERE id=$2",
      [partnerId, inviteId]);
  }

  async apply(userId: string, message: string) {
    return inventoryTransaction(this.pool, async db => {
      await lockShopSettings(db);
      const profile = await shopCheckoutProfile(db);
      if (profile?.partners_enabled === false) throw new PartnerAdmissionError("PARTNER_PROGRAM_DISABLED");
      if (this.mode(await this.settings(db), profile) !== "APPLICATION") throw new PartnerAdmissionError("ADMISSION_MODE_CHANGED");
      await this.lockApplicant(db, userId);
      if ((await db.query("SELECT 1 FROM partners WHERE user_id=$1", [userId])).rowCount)
        throw new PartnerAdmissionError("ADMISSION_MODE_CHANGED");
      const existing = await this.application(db, userId);
      if (existing && existing.status !== "DECLINED") return { application: existing.status };
      await db.query("INSERT INTO partner_applications(id,user_id,message) VALUES ($1,$2,$3)", [randomUUID(), userId, message]);
      return { application: "PENDING" as const };
    });
  }

  async admin(): Promise<PartnerAdmissionAdminPage> {
    return inventoryTransaction(this.pool, async db => {
      await lockShopSettings(db);
      const settings = await this.settings(db);
      const profile = await shopCheckoutProfile(db);
      const applications = (await db.query<{ id: string; name: string; message: string; telegram_user_id: string; submitted_at: Date }>(`
        SELECT a.id,concat_ws(' ',u.first_name,u.last_name) AS name,a.message,u.telegram_user_id::text,a.submitted_at
        FROM partner_applications a JOIN users u ON u.id=a.user_id WHERE a.status='PENDING'
        ORDER BY a.submitted_at,a.id`)).rows;
      const invites = (await db.query<{ id: string; telegram_user_id: string; expires_at: Date; status: PartnerAdmissionAdminPage["invites"][number]["status"] }>(`
        SELECT id,telegram_user_id::text,expires_at,CASE WHEN used_at IS NOT NULL THEN 'USED'
          WHEN revoked_at IS NOT NULL THEN 'REVOKED' WHEN expires_at <= clock_timestamp() THEN 'EXPIRED' ELSE 'ACTIVE' END AS status
        FROM partner_invites ORDER BY created_at DESC,id`)).rows;
      return { settings: { version: settings?.version ?? 0, mode: this.mode(settings, profile),
        sellerContact: settings?.seller_contact ?? "", notes: settings?.notes ?? "" }, enabled: profile?.partners_enabled !== false,
        guide: settings ? await this.guide(db, settings, profile) : null,
        applications: applications.map(row => ({ id: row.id, name: row.name, message: row.message,
          telegramUserId: row.telegram_user_id, submittedAt: row.submitted_at.toISOString() })),
        invites: invites.map(row => ({ id: row.id, status: row.status, telegramUserId: row.telegram_user_id,
          expiresAt: row.expires_at.toISOString() })) };
    });
  }

  async save(actorId: string, input: PartnerAdmissionSettings) {
    await inventoryTransaction(this.pool, async db => {
      await lockShopSettings(db, true);
      const current = await this.settings(db);
      if (input.version !== (current?.version ?? 0)) throw new PartnerAdmissionError("EDIT_CONFLICT");
      if (current?.mode === input.mode && current.seller_contact === input.sellerContact && current.notes === input.notes) return;
      await db.query(`INSERT INTO partner_admission_settings(singleton_id,version,mode,seller_contact,notes,updated_by)
        VALUES (1,$1,$2,$3,$4,$5) ON CONFLICT (singleton_id) DO UPDATE SET version=EXCLUDED.version,
        mode=EXCLUDED.mode,seller_contact=EXCLUDED.seller_contact,notes=EXCLUDED.notes,updated_by=EXCLUDED.updated_by,updated_at=now()`,
      [input.version + 1, input.mode, input.sellerContact, input.notes, actorId]);
    });
    return this.admin();
  }

  async decide(actorId: string, id: string, decision: Exclude<PartnerApplicationStatus, "PENDING">) {
    const result = await this.pool.query(`UPDATE partner_applications SET status=$3,decided_by=$1,decided_at=clock_timestamp()
      WHERE id=$2 AND status='PENDING'`, [actorId, id, decision]);
    if (!result.rowCount && !(await this.pool.query("SELECT 1 FROM partner_applications WHERE id=$1 AND status=$2", [id, decision])).rowCount)
      throw new PartnerAdmissionError("NOT_FOUND");
    return this.admin();
  }

  async invite(actorId: string, telegramUserId: string) {
    return inventoryTransaction(this.pool, async db => {
      await lockShopSettings(db);
      const profile = await shopCheckoutProfile(db);
      if (profile?.partners_enabled === false) throw new PartnerAdmissionError("PARTNER_PROGRAM_DISABLED");
      const settings = await this.settings(db);
      if (settings?.mode !== "INVITE") throw new PartnerAdmissionError("ADMISSION_MODE_CHANGED");
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`partner-invite:${telegramUserId}`]);
      await db.query(`UPDATE partner_invites SET revoked_at=clock_timestamp() WHERE telegram_user_id=$1
        AND used_at IS NULL AND revoked_at IS NULL AND expires_at>clock_timestamp()`, [telegramUserId]);
      const token = randomBytes(24).toString("base64url");
      const id = randomUUID();
      await db.query(`INSERT INTO partner_invites(id,token_hash,telegram_user_id,created_by,expires_at)
        VALUES ($1,$2,$3,$4,clock_timestamp() + interval '7 days')`, [id, digest(token), telegramUserId, actorId]);
      return { id, url: `https://t.me/${this.botUsername}?startapp=p_${token}` };
    });
  }

  async revoke(id: string) {
    const result = await this.pool.query(`UPDATE partner_invites SET revoked_at=COALESCE(revoked_at,clock_timestamp())
      WHERE id=$1 AND used_at IS NULL`, [id]);
    if (!result.rowCount) throw new PartnerAdmissionError("NOT_FOUND");
    return this.admin();
  }
}
