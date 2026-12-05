import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import app from "../src/worker/index";
import { createApp } from "../src/worker/app";

const principal = { id: "bookkeeper-1", role: "bookkeeper" as const };
const miniflare = new Miniflare(convertV4MiniflareOptions({
  modules: true,
  script: "export default { fetch() { return new Response('ready') } }",
  d1Databases: { DB: "books-test-only" },
}));
let db: Awaited<ReturnType<typeof miniflare.getD1Database>>;
const api = createApp(principal);

beforeAll(async () => {
  db = await miniflare.getD1Database("DB");
  const migration = await (await import("node:fs/promises")).readFile("migrations/0001_transfers.sql", "utf8");
  for (const statement of migration.split(";").map((sql) => sql.trim()).filter(Boolean)) {
    await db.prepare(statement).run();
  }
  await db.prepare("INSERT INTO accounts (id, name, balance_minor) VALUES ('cash-a', 'Cash A', 1000), ('cash-b', 'Cash B', 300)").run();
});
afterAll(async () => { await miniflare.dispose(); });

describe("D1 transfer API", () => {
  it("keeps the transfer preview unchanged until a reviewed transfer posts", async () => {
    const preview = () => api.request("/api/reports/transfers/preview", {}, { DB: db });
    const baseline = await preview();
    expect(baseline.status).toBe(200);
    const before = await baseline.json();
    expect(before).toEqual({
      scope: "internal_transfers_only", publishable: false, totalCashMinor: 1300,
      accounts: [
        { id: "cash-a", name: "Cash A", balanceMinor: 1000 },
        { id: "cash-b", name: "Cash B", balanceMinor: 300 },
      ],
    });
    const draft = await api.request("/api/transfers", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ sourceAccountId: "cash-a", destinationAccountId: "cash-b", amountMinor: 50 }),
    }, { DB: db });
    expect(draft.status).toBe(201);
    const transfer = await draft.json<{ id: string }>();
    expect(transfer).toMatchObject({
      status: "draft", sourceAccountId: "cash-a", destinationAccountId: "cash-b", amountMinor: 50,
    });
    expect(await (await preview()).json()).toEqual(before);
    expect((await api.request(`/api/transfers/${transfer.id}/post`, { method: "POST" }, { DB: db })).status).toBe(409);
    expect(await (await preview()).json()).toEqual(before);
    expect((await app.request("/api/reports/transfers/preview", { headers: { "x-user-id": principal.id } }, { DB: db })).status).toBe(404);
    const otherRole = createApp({ id: "synthetic-pic", role: "pic" });
    expect((await otherRole.request("/api/reports/transfers/preview", {}, { DB: db })).status).toBe(403);
  });

  it("requires evidence and review before posting", async () => {
    const draft = await api.request("/api/transfers", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ sourceAccountId: "cash-a", destinationAccountId: "cash-b", amountMinor: 250 }),
    }, { DB: db });
    const { id } = await draft.json<{ id: string }>();
    expect((await api.request(`/api/transfers/${id}/review`, { method: "POST" }, { DB: db })).status).toBe(409);
    expect((await api.request(`/api/transfers/${id}/post`, { method: "POST" }, { DB: db })).status).toBe(409);
    expect((await db.prepare("SELECT status FROM transfers WHERE id = ?").bind(id).first<{ status: string }>())?.status).toBe("draft");
  });

  it("posts balanced entries once and retains evidence history", async () => {
    const draft = await api.request("/api/transfers", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ sourceAccountId: "cash-a", destinationAccountId: "cash-b", amountMinor: 250 }),
    }, { DB: db });
    const { id } = await draft.json<{ id: string }>();
    await api.request(`/api/transfers/${id}/evidence`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reference: "synthetic://transfer-1" }) }, { DB: db });
    await api.request(`/api/transfers/${id}/review`, { method: "POST" }, { DB: db });
    expect((await api.request(`/api/transfers/${id}/post`, { method: "POST" }, { DB: db })).status).toBe(200);
    expect((await api.request(`/api/transfers/${id}/post`, { method: "POST" }, { DB: db })).status).toBe(409);
    expect((await db.prepare("SELECT id, balance_minor FROM accounts ORDER BY id").all()).results).toEqual([
      { id: "cash-a", balance_minor: 750 }, { id: "cash-b", balance_minor: 550 },
    ]);
    expect(await (await api.request("/api/reports/transfers/preview", {}, { DB: db })).json()).toMatchObject({
      totalCashMinor: 1300, accounts: [{ id: "cash-a", balanceMinor: 750 }, { id: "cash-b", balanceMinor: 550 }],
    });
    const history = await (await api.request(`/api/transfers/${id}`, { method: "GET" }, { DB: db })).json<{
      transfer: { status: string; evidence_reference: string }; entries: Array<{ side: string; amount_minor: number }>;
    }>();
    expect(history.transfer).toMatchObject({ status: "posted", evidence_reference: "synthetic://transfer-1" });
    expect(history.entries.map((entry) => [entry.side, entry.amount_minor]).sort()).toEqual([["credit", 250], ["debit", 250]]);
  });

  it("warns about a reused evidence reference and lists matching transfers", async () => {
    const createTransfer = async () => {
      const response = await api.request("/api/transfers", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ sourceAccountId: "cash-a", destinationAccountId: "cash-b", amountMinor: 25 }),
      }, { DB: db });
      return response.json<{ id: string }>();
    };
    const original = await createTransfer();
    const repeated = await createTransfer();
    await api.request(`/api/transfers/${original.id}/evidence`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ reference: "synthetic://same-receipt" }),
    }, { DB: db });
    const response = await api.request(`/api/transfers/${repeated.id}/evidence`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ reference: "synthetic://same-receipt" }),
    }, { DB: db });
    expect(response.status).toBe(200);
    expect((await response.json<{ duplicateEvidence: Array<{ id: string }> }>()).duplicateEvidence.map(({ id }) => id)).toEqual([original.id]);
  });

  it("does not duplicate entries when two post requests race", async () => {
    const draft = await api.request("/api/transfers", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ sourceAccountId: "cash-a", destinationAccountId: "cash-b", amountMinor: 50 }),
    }, { DB: db });
    const { id } = await draft.json<{ id: string }>();
    await api.request(`/api/transfers/${id}/evidence`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reference: "synthetic://race" }) }, { DB: db });
    await api.request(`/api/transfers/${id}/review`, { method: "POST" }, { DB: db });
    const responses = await Promise.all([
      api.request(`/api/transfers/${id}/post`, { method: "POST" }, { DB: db }),
      api.request(`/api/transfers/${id}/post`, { method: "POST" }, { DB: db }),
    ]);
    expect(responses.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect((await db.prepare("SELECT id FROM journal_entries WHERE transfer_id = ?").bind(id).all()).results).toHaveLength(2);
  });

  it("rolls back status and balances if the second batch statement fails", async () => {
    const balancesBefore = (await db.prepare("SELECT id, balance_minor FROM accounts ORDER BY id").all()).results;
    const draft = await api.request("/api/transfers", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ sourceAccountId: "cash-a", destinationAccountId: "cash-b", amountMinor: 100 }),
    }, { DB: db });
    const { id } = await draft.json<{ id: string }>();
    await api.request(`/api/transfers/${id}/evidence`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reference: "synthetic://rollback" }) }, { DB: db });
    await api.request(`/api/transfers/${id}/review`, { method: "POST" }, { DB: db });
    await db.prepare("INSERT INTO journal_entries (id, transfer_id, account_id, side, amount_minor) VALUES (?, ?, ?, 'debit', ?)").bind(`${id}:debit`, id, "cash-b", 100).run();
    expect((await api.request(`/api/transfers/${id}/post`, { method: "POST" }, { DB: db })).status).toBe(409);
    expect((await db.prepare("SELECT status FROM transfers WHERE id = ?").bind(id).first<{ status: string }>())?.status).toBe("reviewed");
    expect((await db.prepare("SELECT side, amount_minor FROM journal_entries WHERE transfer_id = ?").bind(id).all()).results).toEqual([
      { side: "debit", amount_minor: 100 },
    ]);
    expect((await db.prepare("SELECT id, balance_minor FROM accounts ORDER BY id").all()).results).toEqual(balancesBefore);
  });

  it("leaves the preview and journal unchanged when the source cannot cover the transfer", async () => {
    const preview = async () => (await api.request("/api/reports/transfers/preview", {}, { DB: db })).json();
    const before = await preview();
    const draft = await api.request("/api/transfers", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ sourceAccountId: "cash-a", destinationAccountId: "cash-b", amountMinor: 2000 }),
    }, { DB: db });
    expect(draft.status).toBe(201);
    const { id } = await draft.json<{ id: string }>();
    const path = `/api/transfers/${id}`;
    expect((await api.request(path + "/evidence", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ reference: "synthetic://insufficient-cash" }),
    }, { DB: db })).status).toBe(200);
    expect((await api.request(path + "/review", { method: "POST" }, { DB: db })).status).toBe(200);
    expect((await api.request(path + "/post", { method: "POST" }, { DB: db })).status).toBe(409);
    const history = await api.request(path, {}, { DB: db });
    expect(history.status).toBe(200);
    expect(await history.json()).toMatchObject({ transfer: { status: "reviewed" }, entries: [] });
    expect(await preview()).toEqual(before);
  });

  it("keeps production fail-closed and leaves the health endpoint available", async () => {
    expect((await app.request("/api/")).status).toBe(200);
    expect((await app.request("/api/transfers", {
      method: "POST", headers: { "content-type": "application/json", "x-user-id": principal.id }, body: "{}",
    }, { DB: db })).status).toBe(404);
  });
});
