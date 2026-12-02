import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { dropshipFixture, disposableUrl } from "../../test/dropship-fixture.js";
import { PartnerSettlementService } from "./partner-settlement.js";
import { OrderMoneyService } from "./money.js";

let fixture: Awaited<ReturnType<typeof dropshipFixture>> | undefined;
afterEach(async () => { await fixture?.close(); fixture = undefined; });

const when = () => new Date(Date.now() - 1_000).toISOString();

describe.skipIf(!disposableUrl())("stage 4 partner settlement on PostgreSQL", () => {
  it.each([
    ["shop receives 100 and owes partner 20", false, 2_000],
    ["partner receives 100 and owes shop 80", true, 8_000],
  ] as const)("%s, confirms transfer and appends reverse debt after full return", async (_name, partnerReceives, expected) => {
    const f = fixture = await dropshipFixture(1, "80.00", true);
    const owner = f.owners[2]!;
    const partner = f.owners[0]!;
    const placed = (await f.service.checkout(partner.user, randomUUID(), f.request(10_000))).order;
    // This fixture predates Stage 4 checkout roles. It builds a real native Order and then
    // establishes the immutable commercial snapshot exactly once in its isolated schema.
    await f.pool.query("ALTER TABLE order_role_snapshots DISABLE TRIGGER immutable_order_roles; ALTER TABLE order_item_shop_shares DISABLE TRIGGER immutable_order_item_shop_share");
    await f.pool.query(`UPDATE order_role_snapshots SET stock_owner_partner_id=$2,fulfiller_partner_id=$2,
      payment_recipient_partner_id=$3,return_receiver_partner_id=$2 WHERE order_id=$1`, [placed.id, partner.partner, partnerReceives ? partner.partner : null]);
    const line = (await f.pool.query<{ id: string }>("SELECT id FROM order_items WHERE order_id=$1", [placed.id])).rows[0]!;
    await f.pool.query("INSERT INTO order_item_shop_shares(order_item_id,unit_minor) VALUES($1,8000)", [line.id]);
    await f.pool.query("ALTER TABLE order_role_snapshots ENABLE TRIGGER immutable_order_roles; ALTER TABLE order_item_shop_shares ENABLE TRIGGER immutable_order_item_shop_share");
    for (const status of ["CONFIRMED", "FULFILLING", "SHIPPED", "DELIVERED"] as const)
      await f.orders.transition(placed.id, partner.user, status, undefined, true);

    const money = new OrderMoneyService(f.pool);
    await money.record(placed.id, owner.user, { kind: "RECEIPT", amountMinor: 10_000, operationKey: randomUUID(),
      reference: `TEST:${randomUUID()}`, reason: "C receipt", occurredAt: when(), confirmed: true,
      cashHolderPartnerId: partnerReceives ? partner.partner : null }, "money");
    const settlement = new PartnerSettlementService(f.pool);
    const first = await settlement.get(placed.id);
    expect(first.due).toEqual({ debtorPartnerId: partnerReceives ? partner.partner : null,
      creditorPartnerId: partnerReceives ? null : partner.partner, amountMinor: expected });
    const transfer = { operationKey: randomUUID(), reference: `TEST:${randomUUID()}`, occurredAt: when(), confirmed: true,
      amountMinor: expected, debtorPartnerId: first.due!.debtorPartnerId, creditorPartnerId: first.due!.creditorPartnerId };
    await settlement.confirm(owner.user, placed.id, transfer);
    await expect(settlement.confirm(owner.user, placed.id, transfer)).resolves.toMatchObject({ due: null });
    await expect(settlement.confirm(owner.user, placed.id, { ...transfer, amountMinor: expected - 1 }))
      .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect((await settlement.get(placed.id)).due).toBeNull();

    const returned = await f.returns.create(partner.user, { orderId: placed.id, reason: "C full return", items: [{ orderItemId: line.id, quantity: 1 }] }, undefined, undefined, true);
    await f.returns.complete(returned.id, partner.user, undefined, undefined, true);
    const late = await settlement.get(placed.id);
    expect(late.due).toEqual({ debtorPartnerId: transfer.creditorPartnerId, creditorPartnerId: transfer.debtorPartnerId, amountMinor: expected });
    expect(late.entries.filter(entry => entry.kind === "TRANSFER")).toHaveLength(1);
    expect(late.entries.find(entry => entry.kind === "TRANSFER")!.allocations).toHaveLength(1);
  });
});
