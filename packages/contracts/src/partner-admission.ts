import { z } from "zod";
import { partnerRuleSchema } from "./partner-rules.js";

export const partnerAdmissionModeSchema = z.enum(["OPEN", "APPLICATION", "INVITE"]);
export const partnerAdmissionSettingsSchema = z.object({
  version: z.number().int().min(0).max(2_147_483_646),
  mode: partnerAdmissionModeSchema,
  sellerContact: z.string().trim().max(240),
  notes: z.string().trim().max(4_000),
}).strict();
export const partnerApplicationSchema = z.object({ message: z.string().trim().max(500) }).strict();
export const partnerApplicationDecisionSchema = z.object({ decision: z.enum(["APPROVED", "DECLINED"]) }).strict();
export const partnerInviteInputSchema = z.object({
  telegramUserId: z.string().trim().regex(/^[1-9]\d{0,15}$/).refine(value => Number.isSafeInteger(Number(value))),
}).strict();
export const partnerInviteTokenSchema = z.string().regex(/^[\w-]{32}$/);
export const partnerInviteLaunchSchema = z.string().regex(/^p_[\w-]{32}$/);
export const partnerGuideVersionSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const partnerAdmissionPreviewSchema = z.object({ inviteToken: partnerInviteTokenSchema.optional() }).strict();

export type PartnerAdmissionSettings = z.infer<typeof partnerAdmissionSettingsSchema>;
export type PartnerApplicationStatus = "PENDING" | "APPROVED" | "DECLINED";
export const partnerGuideSchema = z.object({
  version: partnerGuideVersionSchema, notes: z.string(), sellerOrders: z.boolean(), referralOrders: z.boolean(),
  stockOwner: z.enum(["SHOP", "PARTNER"]).nullable(), paymentRecipient: z.enum(["SHOP", "PARTNER"]).nullable(),
  currency: z.string(), rules: z.object({ rule: partnerRuleSchema.nullable(),
    holdDays: z.number().int().nonnegative(), minimumPayoutMinor: z.number().int().positive() }),
});
export const partnerGuideAcceptanceSchema = z.object({ guide: partnerGuideSchema, acceptedAt: z.iso.datetime() });
export type PartnerGuide = z.infer<typeof partnerGuideSchema>;
export type PartnerGuideAcceptance = z.infer<typeof partnerGuideAcceptanceSchema>;
export type PartnerAdmissionPage = {
  enabled: boolean;
  mode: PartnerAdmissionSettings["mode"];
  sellerContact: string;
  guide: PartnerGuide | null;
  application: PartnerApplicationStatus | null;
  invitationValid: boolean;
  history: PartnerGuideAcceptance[];
};
export type PartnerAdmissionAdminPage = {
  settings: PartnerAdmissionSettings;
  enabled: boolean;
  guide: PartnerGuide | null;
  applications: { id: string; telegramUserId: string; name: string; message: string; submittedAt: string }[];
  invites: { id: string; telegramUserId: string; expiresAt: string; status: "ACTIVE" | "REVOKED" | "USED" | "EXPIRED" }[];
};
