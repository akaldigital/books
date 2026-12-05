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
  await applyTestMigrations(db, (filename) => filename < "0006");
  await db.prepare("INSERT INTO accounts (id, name, balance_minor) VALUES ('migration-source', 'Synthetic Legacy Source', 750), ('migration-destination', 'Synthetic Legacy Destination', 550)").run();
  await db.prepare("INSERT INTO transfers (id, source_account_id, destination_account_id, amount_minor, evidence_reference, reviewed_by, status, created_by, posted_at) VALUES ('migration-transfer', 'migration-source', 'migration-destination', 250, 'synthetic://migration', 'synthetic-reviewer', 'posted', 'synthetic-bookkeeper', '2026-12-02 09:00:00')").run();
  await db.prepare("INSERT INTO journal_entries (id, transfer_id, account_id, side, amount_minor) VALUES ('migration-transfer:credit', 'migration-transfer', 'migration-source', 'credit', 250), ('migration-transfer:debit', 'migration-transfer', 'migration-destination', 'debit', 250)").run();
  await applyTestMigrations(db, (filename) => filename >= "0006");
  await db.prepare("INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('bookkeeper-1', 'Synthetic Bookkeeper', 'journal-harness@example.test', 1, 0, 0)").run();
  await db.prepare("INSERT INTO accounts (id, name, balance_minor, opening_balance_minor, account_class, is_cash_account) VALUES ('cash-a', 'Cash A', 1000, 1000, 'asset', 1), ('cash-b', 'Cash B', 300, 300, 'asset', 1)").run();
});
afterAll(async () => { await miniflare.dispose(); });

describe("Manual journals and chart of accounts", () => {
  it("lists the starter chart, edits unused accounts, and protects cash-account history", async () => {
    const createCustom = await db.prepare(
      "INSERT INTO accounts (id, name, balance_minor, opening_balance_minor, account_class, is_cash_account) VALUES ('custom-chart-entry', 'Custom Chart Entry', 0, 0, 'asset', 0)",
    ).run();
    expect(createCustom.success).toBe(true);
    const listing = await api.request("/api/accounts", { method: "GET" }, { DB: db });
    expect(listing.status).toBe(200);
    const { accounts } = await listing.json<{ accounts: Array<{ id: string; name: string; accountClass: string; isCashAccount: boolean }> }>();
    expect(accounts).toEqual(expect.arrayContaining([
      { id: "cash-a", name: "Cash A", accountClass: "asset", isCashAccount: true },
      { id: "cash-b", name: "Cash B", accountClass: "asset", isCashAccount: true },
      { id: "coa-accounts-receivable", name: "Piutang Klien", accountClass: "asset", isCashAccount: false },
      { id: "coa-client-advances", name: "Uang Muka Klien", accountClass: "liability", isCashAccount: false },
      { id: "coa-service-revenue", name: "Pendapatan Jasa", accountClass: "income", isCashAccount: false },
      { id: "coa-operating-expense", name: "Beban Operasional", accountClass: "expense", isCashAccount: false },
    ]));
    const retainedHistory = await api.request("/api/transfers/migration-transfer", { method: "GET" }, { DB: db });
    expect(await retainedHistory.json()).toMatchObject({
      transfer: { id: "migration-transfer", status: "posted", evidence_reference: "synthetic://migration" },
      entries: expect.arrayContaining([
        { id: "migration-transfer:credit", account_id: "migration-source", side: "credit", amount_minor: 250 },
        { id: "migration-transfer:debit", account_id: "migration-destination", side: "debit", amount_minor: 250 },
      ]),
    });

    const renameAndClassify = await api.request("/api/accounts/custom-chart-entry", {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Renamed Synthetic Account", accountClass: "expense" }),
    }, { DB: db });
    expect(renameAndClassify.status).toBe(200);
    await expect(renameAndClassify.json()).resolves.toMatchObject({
      account: { id: "custom-chart-entry", name: "Renamed Synthetic Account", accountClass: "expense", isCashAccount: false },
    });

    expect((await api.request("/api/accounts/cash-a", {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ accountClass: "liability", isCashAccount: false }),
    }, { DB: db })).status).toBe(409);
    expect((await api.request("/api/transfers", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ sourceAccountId: "cash-a", destinationAccountId: "coa-service-revenue", amountMinor: 10 }),
    }, { DB: db })).status).toBe(400);
  });

  it("posts a balanced manual journal once and exposes its evidence and cash impact", async () => {
    const path = "/api/journals";
    const request = (suffix: string, method: string, body?: unknown) => api.request(path + suffix, {
      method, headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }, { DB: db });
    const report = async () => (await api.request("/api/reports/transfers/preview", {}, { DB: db })).json<{
      totalCashMinor: number;
    }>();
    const baseline = (await report()).totalCashMinor;
    const draft = {
      effectiveDate: "2026-11-23", evidenceReference: "synthetic://manual-income",
      lines: [
        { accountId: "cash-b", side: "debit", amountMinor: 120 },
        { accountId: "coa-other-income", side: "credit", amountMinor: 120 },
      ],
    };
    expect((await request("", "POST", { ...draft, lines: draft.lines.slice(0, 1) })).status).toBe(400);
    const created = await request("", "POST", draft);
    expect(created.status).toBe(201);
    const { id } = await created.json<{ id: string }>();
    expect((await request('/' + id + '/post', "POST")).status).toBe(409);
    expect((await request('/' + id + '/review', "POST")).status).toBe(200);
    expect((await report()).totalCashMinor).toBe(baseline);
    const posted = await Promise.all([
      request('/' + id + '/post', "POST"),
      request('/' + id + '/post', "POST"),
    ]);
    expect(posted.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect((await report()).totalCashMinor).toBe(baseline + 120);
    const overdrawn = await request("", "POST", {
      ...draft,
      lines: [
        { accountId: "coa-operating-expense", side: "debit", amountMinor: 1000000 },
        { accountId: "cash-a", side: "credit", amountMinor: 1000000 },
      ],
    });
    expect(overdrawn.status).toBe(201);
    const { id: overdrawnId } = await overdrawn.json<{ id: string }>();
    expect((await request('/' + overdrawnId + '/review', "POST")).status).toBe(200);
    expect((await request('/' + overdrawnId + '/post', "POST")).status).toBe(409);
    const failed = await request('/' + overdrawnId, "GET");
    expect(await failed.json()).toMatchObject({ journal: { status: "reviewed", postedAt: null } });
    expect((await report()).totalCashMinor).toBe(baseline + 120);
    const transfer = await api.request("/api/transfers", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ sourceAccountId: "cash-a", destinationAccountId: "cash-b", amountMinor: 1000000 }),
    }, { DB: db });
    expect(transfer.status).toBe(201);
    const transferPath = "/api/transfers/" + (await transfer.json<{ id: string }>()).id;
    const evidence = await api.request(transferPath + "/evidence", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ reference: "synthetic://overdrawn-transfer" }),
    }, { DB: db });
    expect(evidence.status).toBe(200);
    expect((await api.request(transferPath + "/review", { method: "POST" }, { DB: db })).status).toBe(200);
    expect((await api.request(transferPath + "/post", { method: "POST" }, { DB: db })).status).toBe(409);
    const transferHistory = await api.request(transferPath, {}, { DB: db });
    expect(await transferHistory.json()).toMatchObject({ transfer: { status: "reviewed" }, entries: [] });
    expect((await report()).totalCashMinor).toBe(baseline + 120);
    const detail = await request('/' + id, "GET");
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({ journal: { ...draft, status: "posted" } });
  });

  it("suggests and lets Bookkeeping override the cash asset purchase account", async () => {
    const call = (path: string, body?: unknown) => api.request("/api/journals" + path,
      body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
      { DB: db });
    await db.prepare("INSERT INTO accounts (id, name, account_class, is_cash_account) VALUES ('synthetic-equipment', 'Synthetic Equipment', 'asset', 0)").run();
    const suggestions = await call("/asset-purchases/accounts");
    expect(suggestions.status).toBe(200);
    expect(await suggestions.json()).toMatchObject({ suggestedAssetAccountId: "coa-fixed-assets" });
    const created = await call("/asset-purchases", {
      effectiveDate: "2026-11-26", evidenceReference: "synthetic://asset",
      assetAccountId: "synthetic-equipment", cashAccountId: "cash-b", amountMinor: 10,
    });
    expect(created.status).toBe(201);
    const { id } = await created.json<{ id: string }>();
    expect((await call("/" + id + "/review", {})).status).toBe(200);
    expect((await call("/" + id + "/post", {})).status).toBe(200);
    expect(await (await call("/" + id)).json()).toMatchObject({ journal: { lines: [
      { accountId: "synthetic-equipment", side: "debit", amountMinor: 10 },
      { accountId: "cash-b", side: "credit", amountMinor: 10 },
    ] } });
  });

  it("classifies owner funds and settles only the selected posted tax liability", async () => {
    const call = (path: string, body?: unknown) => api.request("/api/journals" + path,
      body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
      { DB: db });
    const draft = { effectiveDate: "2026-11-26", evidenceReference: "synthetic://transaction-source", cashAccountId: "cash-b" };
    const create = async (path: string, body: unknown) => {
      const response = await call(path, body);
      expect(response.status).toBe(201);
      return (await response.json<{ id: string }>()).id;
    };
    const review = async (id: string) => expect((await call("/" + id + "/review", {})).status).toBe(200);
    const post = (id: string) => call("/" + id + "/post", {});
    for (const [fundingSource, accountId, transactionKind] of [
      ["capital", "coa-owner-capital", "owner_capital"], ["loan", "coa-owner-loan", "owner_loan"],
    ]) {
      const id = await create("/owner-funds", { ...draft, fundingSource, amountMinor: 30 });
      await review(id);
      expect((await post(id)).status).toBe(200);
      expect(await (await call("/" + id)).json()).toMatchObject({ journal: {
        transactionKind, lines: [
          { accountId: "cash-b", side: "debit", amountMinor: 30 },
          { accountId, side: "credit", amountMinor: 30 },
        ],
      } });
    }
    const taxId = await create("", { ...draft, lines: [
      { accountId: "coa-operating-expense", side: "debit", amountMinor: 100 },
      { accountId: "coa-tax-payable", side: "credit", amountMinor: 100 },
    ] });
    const liability = { journalId: taxId, lineNumber: 2 };
    const read = async () => (await call("/tax-liabilities")).json<{ liabilities: unknown[] }>();
    const payment = { ...draft, liability, amountMinor: 60 };
    expect((await call("/tax-payments", payment)).status).toBe(409);
    await review(taxId);
    expect((await post(taxId)).status).toBe(200);
    expect((await read()).liabilities).toContainEqual(expect.objectContaining({ ...liability, outstandingMinor: 100 }));
    const first = await create("/tax-payments", payment);
    const second = await create("/tax-payments", payment);
    await review(first);
    await review(second);
    expect((await read()).liabilities).toContainEqual(expect.objectContaining({ ...liability, outstandingMinor: 100 }));
    const results = await Promise.all([post(first), post(second)]);
    expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);
    const postedId = results[0].status === 200 ? first : second;
    const blockedId = postedId === first ? second : first;
    expect(await (await call("/" + postedId)).json()).toMatchObject({ journal: { status: "posted", liability } });
    expect(await (await call("/" + blockedId)).json()).toMatchObject({ journal: { status: "reviewed", liability } });
    expect((await read()).liabilities).toContainEqual(expect.objectContaining({ ...liability, outstandingMinor: 40 }));
    const settlement = await create("/tax-payments", { ...payment, amountMinor: 40 });
    await review(settlement);
    expect((await post(settlement)).status).toBe(200);
    expect((await read()).liabilities).toEqual([]);
  });

});
