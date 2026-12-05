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
  await applyTestMigrations(db, (filename) => filename < "0011");
  await applyTestMigrations(db, (filename) => filename.startsWith("0011_"));
  await db.prepare("INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('bookkeeper-1', 'Synthetic Bookkeeper', 'expenses-harness@example.test', 1, 0, 0)").run();
  await db.prepare("INSERT INTO accounts (id, name, balance_minor, opening_balance_minor, is_cash_account) VALUES ('cash-b', 'Cash B', 300, 300, 1)").run();
  await db.prepare(`
    INSERT INTO projects (id, name, status, status_changed_at, initial_target_date, current_target_date, created_by, created_at, updated_at)
    VALUES ('synthetic-expense-project', 'Synthetic Expense Project', 'waiting_start', 0, '2026-12-10', '2026-12-10', 'bookkeeper-1', 0, 0)
  `).run();
});
afterAll(async () => { await miniflare.dispose(); });

describe("Expenses and payables", () => {
  it("posts routine expenses, vendor bills and staff reimbursement with linked sources", async () => {
    const apiPath = "/api/journals";
    const request = (path: string, body?: unknown) => api.request(apiPath + path,
      body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
      { DB: db });
    const create = async (path: string, payload: unknown) => {
      const response = await request("/expenses" + path, payload);
      expect(response.status).toBe(201);
      return (await response.json<{ id: string }>()).id;
    };
    const post = (id: string) => request("/" + id + "/post", {});
    const review = async (id: string) => expect((await request("/" + id + "/review", {})).status).toBe(200);
    const finish = async (id: string) => { await review(id); expect((await post(id)).status).toBe(200); };
    const cash = async () => {
      const { totalCashMinor } = await (await api.request("/api/reports/transfers/preview", {}, { DB: db }))
        .json<{ totalCashMinor: number }>();
      return totalCashMinor;
    };
    const baseline = await cash();
    const input = { effectiveDate: "2026-11-28", evidenceReference: "synthetic://expense-source",
      cashAccountId: "cash-b", counterpartyReference: "synthetic-vendor", amountMinor: 30 };
    const subscription = await request("/expenses/template?category=subscription");
    expect(subscription.status).toBe(200);
    expect(await subscription.json()).toMatchObject({ suggestedExpenseAccountId: "coa-subscriptions" });
    expect(await (await request("/expenses/template?category=honorarium")).json())
      .toMatchObject({ suggestedExpenseAccountId: "coa-honoraria" });
    const direct = await create("/direct", { ...input, category: "subscription" });
    await finish(direct);
    const honor = await create("/direct", { ...input, category: "honorarium", expenseAccountId: "coa-operating-expense" });
    await finish(honor);
    expect(await (await request("/" + honor)).json()).toMatchObject({ journal: { lines: [
      { accountId: "coa-operating-expense", side: "debit" },
      { accountId: "cash-b", side: "credit" },
    ] } });
    expect(await cash()).toBe(baseline - 60);

    expect(await (await request("/expenses/template?serviceReceivedOn=2026-11-22")).json())
      .toMatchObject({ suggestedEffectiveDate: "2026-11-22" });
    const bill = await create("/vendor-bills", { ...input, effectiveDate: "2026-11-22", projectId: "synthetic-expense-project" });
    const staff = await create("/staff-advances", { ...input, counterpartyReference: "synthetic-staff" });
    expect((await request("/expenses/settlements", { ...input, payableId: bill })).status).toBe(409);
    await finish(bill);
    await finish(staff);
    expect(await cash()).toBe(baseline - 60);
    expect(await (await request("/" + staff)).json()).toMatchObject({ journal: { lines: [
      { accountId: "coa-operating-expense", side: "debit" },
      { accountId: "coa-staff-reimbursements", side: "credit" },
    ] } });
    expect((await request("/expenses/settlements", { ...input, effectiveDate: "2026-11-21", payableId: bill })).status).toBe(409);
    const pay = await create("/settlements", { ...input, payableId: bill });
    const reimbursement = await create("/settlements", { ...input, payableId: staff });
    const competing = await create("/settlements", { ...input, payableId: staff });
    await review(pay);
    expect(await (await request("/expenses/payables/" + bill)).json()).toMatchObject({ outstandingMinor: 30 });
    expect((await post(pay)).status).toBe(200);
    expect(await (await request("/" + pay)).json()).toMatchObject({
      journal: { expenseSource: { payableId: bill, projectId: "synthetic-expense-project" } },
    });
    await review(reimbursement);
    await review(competing);
    const raced = await Promise.all([post(reimbursement), post(competing)]);
    expect(raced.map(({ status }) => status).sort()).toEqual([200, 409]);
    const paid = raced[0].status === 200 ? reimbursement : competing;
    expect(await (await request("/expenses/payables/" + staff)).json()).toMatchObject({
      outstandingMinor: 0, settlements: [{ journalId: paid, evidenceReference: input.evidenceReference }],
    });
    expect(await (await request("/expenses/payables/" + bill)).json()).toMatchObject({
      outstandingMinor: 0, settlements: [{ journalId: pay }],
    });
    expect(await (await request("/" + paid)).json()).toMatchObject({ journal: {
      expenseSource: { payableId: staff }, lines: [
        { accountId: "coa-staff-reimbursements", side: "debit" },
        { accountId: "cash-b", side: "credit" },
      ],
    } });
    const { payables } = await (await request("/expenses/payables")).json<{ payables: Array<{ journalId: string }> }>();
    expect(payables.map(({ journalId }) => journalId)).not.toContain(bill);
    expect(payables.map(({ journalId }) => journalId)).not.toContain(staff);
    expect(await cash()).toBe(baseline - 120);
  });

});
