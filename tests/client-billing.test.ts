import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { applyTestMigrations, createTestApp } from "./worker-harness";

const principal = { id: "bookkeeper-1", role: "bookkeeper" as const };
const miniflare = new Miniflare(convertV4MiniflareOptions({
  modules: true,
  script: "export default { fetch() { return new Response('ready') } }",
  d1Databases: { DB: "books-test-only" },
}));
let db: Awaited<ReturnType<typeof miniflare.getD1Database>>;
const api = createTestApp(principal);

beforeAll(async () => {
  db = await miniflare.getD1Database("DB");
  // Upgrade a database already on Ticket 05 to all current migrations.
  await applyTestMigrations(db, (filename) => filename < "0010" && !filename.startsWith("0005_"));
  await applyTestMigrations(db, (filename) => filename.startsWith("0005_") || filename >= "0010");
  await db.prepare("INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('bookkeeper-1', 'Synthetic Bookkeeper', 'billing-harness@example.test', 1, 0, 0)").run();
  await db.prepare("INSERT INTO accounts (id, name, balance_minor, opening_balance_minor, is_cash_account) VALUES ('cash-b', 'Cash B', 300, 300, 1)").run();
  await db.prepare(`
    INSERT INTO projects (id, name, status, status_changed_at, initial_target_date, current_target_date, created_by, created_at, updated_at)
    VALUES ('synthetic-billing-project', 'Synthetic Billing Project', 'waiting_start', 0, '2026-12-10', '2026-12-10', 'bookkeeper-1', 0, 0)
  `).run();
});
afterAll(async () => { await miniflare.dispose(); });

describe("Client billing", () => {
  it("posts invoices and receipts with traceable installment and advance balances", async () => {
    const request = (path: string, method = "GET", body?: unknown) => api.request("/api/journals" + path, {
      method, ...(body === undefined ? {} : {
        headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      }),
    }, { DB: db });
    const source = { clientReference: "synthetic-client", effectiveDate: "2026-11-25",
      evidenceReference: "synthetic://client-books", cashAccountId: "cash-b" };
    const create = async (path: string, data: unknown) => {
      const response = await request("/client" + path, "POST", data);
      expect(response.status).toBe(201);
      return (await response.json<{ id: string }>()).id;
    };
    const review = async (id: string) => expect((await request("/" + id + "/review", "POST")).status).toBe(200);
    const post = (id: string) => request("/" + id + "/post", "POST");
    const finish = async (id: string) => { await review(id); expect((await post(id)).status).toBe(200); };
    const detail = async (path: string) => {
      const response = await request("/client" + path);
      expect(response.status).toBe(200);
      return response.json();
    };

    expect(await detail("/template?acceptedOn=2026-11-24&deliveredOnAcceptance=true")).toMatchObject({
      suggestedEffectiveDate: "2026-11-24", suggestedAdvanceAccountId: "coa-client-advances",
    });
    expect(await detail("/template?acceptedOn=2026-11-24&deliveredOnAcceptance=false")).toMatchObject({
      suggestedEffectiveDate: null,
    });
    expect((await request("/client/invoices", "POST", { ...source, projectId: "missing-project", amountMinor: 100 })).status).toBe(400);
    const invoice = await create("/invoices", { ...source, projectId: "synthetic-billing-project", amountMinor: 100 });
    expect((await request("/client/receipts", "POST", { ...source, invoiceId: invoice, amountMinor: 30 })).status).toBe(409);
    await finish(invoice);
    expect((await request("/client/receipts", "POST", {
      ...source, effectiveDate: "2026-11-24", invoiceId: invoice, amountMinor: 30,
    })).status).toBe(409);
    const first = await create("/receipts", { ...source, invoiceId: invoice, amountMinor: 30 });
    await review(first);
    expect(await detail("/invoices/" + invoice)).toMatchObject({ outstandingMinor: 100 });
    expect((await post(first)).status).toBe(200);
    expect(await detail("/invoices/" + invoice)).toMatchObject({
      outstandingMinor: 70, allocations: [{ journalId: first, evidenceReference: source.evidenceReference }],
    });
    expect(await (await request("/" + first)).json()).toMatchObject({
      journal: { clientSource: { invoiceId: invoice, projectId: "synthetic-billing-project" } },
    });
    const second = await create("/receipts", { ...source, invoiceId: invoice, amountMinor: 40 });
    await finish(second);
    expect(await detail("/invoices/" + invoice)).toMatchObject({ outstandingMinor: 30 });

    const advance = await create("/advances", { ...source, effectiveDate: "2026-11-26", amountMinor: 50 });
    await finish(advance);
    const wrongClientInvoice = await create("/invoices", { ...source, clientReference: "other-synthetic-client", amountMinor: 20 });
    await finish(wrongClientInvoice);
    expect((await request("/client/applications", "POST", {
      ...source, invoiceId: wrongClientInvoice, advanceId: advance, amountMinor: 10,
    })).status).toBe(409);
    expect((await request("/client/applications", "POST", {
      ...source, invoiceId: invoice, advanceId: advance, amountMinor: 30,
    })).status).toBe(409);
    const application = await create("/applications", { ...source, effectiveDate: "2026-11-26", invoiceId: invoice, advanceId: advance, amountMinor: 30 });
    const competitor = await create("/applications", { ...source, effectiveDate: "2026-11-26", invoiceId: invoice, advanceId: advance, amountMinor: 30 });
    await review(application);
    await review(competitor);
    expect(await detail("/advances/" + advance)).toMatchObject({ outstandingMinor: 50 });
    const race = await Promise.all([post(application), post(competitor)]);
    expect(race.map(({ status }) => status).sort()).toEqual([200, 409]);
    const applied = race[0].status === 200 ? application : competitor;
    expect(await detail("/invoices/" + invoice)).toMatchObject({ outstandingMinor: 0 });
    expect(await detail("/advances/" + advance)).toMatchObject({
      outstandingMinor: 20, allocations: [{ journalId: applied, evidenceReference: source.evidenceReference }],
    });
    expect(await (await request("/" + applied)).json()).toMatchObject({ journal: { lines: [
      { accountId: "coa-client-advances", side: "debit", amountMinor: 30 },
      { accountId: "coa-accounts-receivable", side: "credit", amountMinor: 30 },
    ] } });
    const thirdInvoice = await create("/invoices", { ...source, amountMinor: 20 });
    const fourthInvoice = await create("/invoices", { ...source, amountMinor: 20 });
    await finish(thirdInvoice);
    await finish(fourthInvoice);
    const acrossInvoices = await Promise.all([thirdInvoice, fourthInvoice].map((invoiceId) =>
      create("/applications", { ...source, effectiveDate: "2026-11-26", invoiceId, advanceId: advance, amountMinor: 20 })));
    for (const draft of acrossInvoices) await review(draft);
    const advanceRace = await Promise.all(acrossInvoices.map(post));
    expect(advanceRace.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(await detail("/advances/" + advance)).toMatchObject({ outstandingMinor: 0 });
    const full = await create("/receipts", { ...source, invoiceId: wrongClientInvoice, amountMinor: 20 });
    await finish(full);
    expect(await detail("/invoices/" + wrongClientInvoice)).toMatchObject({ outstandingMinor: 0 });
  });

});
