import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { LegalDocuments } from "../legal/legal.js";
import { lockShopSettings, shopCheckoutProfile } from "../shop/settings.js";
import type { PartnerAdmissionService } from "./admission.js";

export type PartnerStatus = "ACTIVE" | "BLOCKED";

export interface PartnerSummary {
  id: string;
  status: PartnerStatus;
}

export interface PartnerState {
  partner: PartnerSummary | null;
  partnerTermsReacceptRequired: boolean;
  partnerGuideReacceptRequired?: boolean;
}

export type OnboardResult =
  | { kind: "ok"; partner: PartnerSummary }
  | { kind: "closed" | "applicationRequired" | "inviteRequired" | "guideChanged" | "blocked" }
  | { kind: "stale"; currentDocument: { id: string; version: string } };

export function partnerTermsCurrent(requiresReacceptance: boolean, currentAccepted: boolean): boolean {
  return currentAccepted || !requiresReacceptance;
}

export function partnerProgramMutationAllowed(params: {
  userBlocked: boolean;
  partnerStatus: PartnerStatus;
  partnerTermsCurrent: boolean;
}): boolean {
  return !params.userBlocked && params.partnerStatus === "ACTIVE" && params.partnerTermsCurrent;
}

interface PartnerRow {
  id: string;
  status: PartnerStatus;
}

export class PartnerService {
  constructor(
    private readonly pool: Pool,
    private readonly legal: LegalDocuments,
    private readonly configurableShop = false,
    private readonly admission?: PartnerAdmissionService,
  ) {}

  async loadState(userId: string): Promise<PartnerState> {
    const result = await this.pool.query<PartnerRow>("SELECT id, status FROM partners WHERE user_id = $1", [userId]);
    const partner = result.rows[0];
    if (!partner) return { partner: null, partnerTermsReacceptRequired: false };
    const current = await this.legal.getCurrent("PARTNER_TERMS");
    const accepted = current ? await this.hasAccepted(partner.id, current.id) : false;
    const reacceptRequired = current ? !partnerTermsCurrent(current.requiresReacceptance, accepted) : false;
    return { partner: { id: partner.id, status: partner.status }, partnerTermsReacceptRequired: reacceptRequired,
      ...(this.admission ? { partnerGuideReacceptRequired: await this.admission.requiresAcceptance(partner.id) } : {}) };
  }

  async onboard(userId: string, documentId: string, documentVersion: string, guideVersion?: string, inviteToken?: string): Promise<OnboardResult> {
    const current = await this.legal.getCurrent("PARTNER_TERMS");
    if (!current) throw new Error("No current PARTNER_TERMS document is configured");
    if (documentId !== current.id || documentVersion !== current.version) {
      return { kind: "stale", currentDocument: { id: current.id, version: current.version } };
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if (this.configurableShop || this.admission) await lockShopSettings(client);
      let access: Awaited<ReturnType<PartnerAdmissionService["authorize"]>> | undefined;
      if (this.admission) {
        await this.admission.lockApplicant(client, userId);
        const existing = (await client.query<PartnerRow>("SELECT id,status FROM partners WHERE user_id=$1 FOR UPDATE", [userId])).rows[0];
        const user = (await client.query<{ is_blocked: boolean }>("SELECT is_blocked FROM users WHERE id=$1 FOR SHARE", [userId])).rows[0];
        if (!user || user.is_blocked || existing?.status === "BLOCKED") {
          await client.query("ROLLBACK");
          return { kind: "blocked" };
        }
        access = await this.admission.authorize(client, userId, !!existing, guideVersion, inviteToken);
        if (access.kind !== "allowed") {
          await client.query("ROLLBACK");
          return { kind: access.kind };
        }
      } else if (this.configurableShop) {
        const profile = await shopCheckoutProfile(client);
        if (profile?.partners_enabled === false || (profile?.store_model?.audience === "PARTNERS"
          && !(await client.query("SELECT 1 FROM partners WHERE user_id=$1", [userId])).rowCount)) {
          await client.query("ROLLBACK");
          return { kind: "closed" };
        }
      }
      const inserted = await client.query<PartnerRow>(`
        INSERT INTO partners (user_id, id) VALUES ($1, $2)
        ON CONFLICT (user_id) DO NOTHING
        RETURNING id, status
      `, [userId, randomUUID()]);
      let partner = inserted.rows[0];
      if (!partner) {
        const locked = await client.query<PartnerRow>(
          "SELECT id, status FROM partners WHERE user_id = $1 FOR UPDATE", [userId]
        );
        partner = locked.rows[0];
      }
      if (!partner) throw new Error("Partner creation failed");
      await client.query(
        "INSERT INTO partner_terms_acceptances (partner_id, legal_document_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
        [partner.id, current.id]
      );
      if (access?.kind === "allowed") await this.admission!.recordAcceptance(client, partner.id, access.guide, access.inviteId);
      if (inserted.rows[0]) {
        await client.query(
          `INSERT INTO events (id, type, aggregate_type, aggregate_id, dedupe_key, payload, created_at)
           VALUES ($1, 'PARTNER_ACTIVATED', 'Partner', $2, $3, $4, now())`,
          [randomUUID(), partner.id, `partner:${partner.id}:activated`, JSON.stringify({ v: 1, partnerId: partner.id })]
        );
      }
      await client.query("COMMIT");
      return { kind: "ok", partner: { id: partner.id, status: partner.status } };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  private async hasAccepted(partnerId: string, documentId: string): Promise<boolean> {
    const result = await this.pool.query(
      "SELECT 1 FROM partner_terms_acceptances WHERE partner_id = $1 AND legal_document_id = $2",
      [partnerId, documentId]
    );
    return result.rows.length > 0;
  }
}
