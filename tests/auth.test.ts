import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { app } from "../src/worker/index";
import { createTestApp, createTestAuthApp } from "./worker-harness";
import { createBooksAuth } from "../src/worker/auth";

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
  const migration = await (await import("node:fs/promises")).readFile("migrations/0001_transfers.sql", "utf8");
  for (const statement of migration.split(";").map((sql) => sql.trim()).filter(Boolean)) {
    await db.prepare(statement).run();
  }
  const authMigration = await (await import("node:fs/promises")).readFile("migrations/0002_auth.sql", "utf8");
  for (const statement of authMigration.split(";").map((sql) => sql.trim()).filter(Boolean)) {
    await db.prepare(statement).run();
  }
  const accessMigration = await (await import("node:fs/promises")).readFile("migrations/0003_books_access.sql", "utf8");
  for (const statement of accessMigration.split(";").map((sql) => sql.trim()).filter(Boolean)) {
    await db.prepare(statement).run();
  }
  const recoveryMigration = await (await import("node:fs/promises")).readFile("migrations/0004_account_recovery.sql", "utf8");
  for (const statement of recoveryMigration.split(";").map((sql) => sql.trim()).filter(Boolean)) {
    await db.prepare(statement).run();
  }
  await db.prepare("INSERT INTO accounts (id, name, balance_minor) VALUES ('cash-a', 'Cash A', 1000), ('cash-b', 'Cash B', 300)").run();
});
afterAll(async () => { await miniflare.dispose(); });

describe("Better Auth session routes", () => {
  const authEnvironment = {
    get DB() { return db; },
    AUTH_URL: "http://localhost:8787",
    AUTH_SECRET: "test-only-secret-with-more-than-thirty-two-characters",
  };

  it("rejects public signup and fails closed without auth bindings", async () => {
    const denied = await api.request("/api/auth/sign-up/email", {
      method: "POST", headers: { origin: authEnvironment.AUTH_URL, "content-type": "application/json" },
      body: JSON.stringify({ name: "Synthetic User", email: "synthetic@example.test", password: "a-long-test-password" }),
    }, { DB: db, AUTH_URL: authEnvironment.AUTH_URL, AUTH_SECRET: authEnvironment.AUTH_SECRET });
    expect(denied.status).toBe(400);

    const unconfigured = await app.request("/api/auth/get-session", { method: "GET" }, { DB: db });
    expect(unconfigured.status).toBe(503);
    const missingResetDelivery = await app.request("/api/auth/request-password-reset", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "synthetic@example.test" }),
    }, { DB: db });
    expect(missingResetDelivery.status).toBe(503);
  });

  it("creates and revokes an authenticated session through login and logout", async () => {
    const auth = createBooksAuth({ DB: db, AUTH_URL: authEnvironment.AUTH_URL, AUTH_SECRET: authEnvironment.AUTH_SECRET });
    const context = await auth.$context;
    const password = await context.password.hash("a-long-test-password");
    const now = Date.now();
    await db.prepare("INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)")
      .bind("test-user-1", "Synthetic User", "login@example.test", now, now).run();
    await db.prepare("INSERT INTO account (id, accountId, providerId, userId, password, createdAt, updatedAt) VALUES (?, ?, 'credential', ?, ?, ?, ?)")
      .bind("test-account-1", "test-user-1", "test-user-1", password, now, now).run();
    expect((await db.prepare("SELECT id, email FROM user WHERE id = ?").bind("test-user-1").first()).id).toBe("test-user-1");
    expect(await context.adapter.findOne({ model: "user", where: [{ field: "email", value: "login@example.test" }] })).toBeTruthy();

    const signIn = await api.request("/api/auth/sign-in/email", {
      method: "POST", headers: { origin: authEnvironment.AUTH_URL, "content-type": "application/json" },
      body: JSON.stringify({ email: "login@example.test", password: "a-long-test-password" }),
    }, { DB: db, AUTH_URL: authEnvironment.AUTH_URL, AUTH_SECRET: authEnvironment.AUTH_SECRET });
    expect(signIn.status, await signIn.clone().text()).toBe(200);
    const cookies = signIn.headers.getSetCookie().map((cookie) => cookie.split(";", 1)[0]).join("; ");
    expect(cookies).toContain("better-auth.session_token=");

    const active = await api.request("/api/auth/get-session", { headers: { cookie: cookies, origin: authEnvironment.AUTH_URL } }, {
      DB: db, AUTH_URL: authEnvironment.AUTH_URL, AUTH_SECRET: authEnvironment.AUTH_SECRET,
    });
    expect((await active.json<{ user: { id: string } }>()).user.id).toBe("test-user-1");

    const signOut = await api.request("/api/auth/sign-out", {
      method: "POST", headers: { cookie: cookies, origin: authEnvironment.AUTH_URL },
    }, { DB: db, AUTH_URL: authEnvironment.AUTH_URL, AUTH_SECRET: authEnvironment.AUTH_SECRET });
    expect(signOut.status).toBe(200);
    const inactive = await api.request("/api/auth/get-session", { headers: { cookie: cookies, origin: authEnvironment.AUTH_URL } }, {
      DB: db, AUTH_URL: authEnvironment.AUTH_URL, AUTH_SECRET: authEnvironment.AUTH_SECRET,
    });
    expect(await inactive.json()).toBeNull();
  });

  it("authorizes transfer requests from verified session roles only", async () => {
    const roleApi = createTestAuthApp({ deliver: async () => undefined });
    const seedAccount = async (id: string, email: string, roles: string[]) => {
      const auth = createBooksAuth(authEnvironment);
      const context = await auth.$context;
      const password = await context.password.hash("a-long-test-password");
      const now = Date.now();
      await db.prepare("INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)")
        .bind(id, "Synthetic User", email, now, now).run();
      await db.prepare("INSERT INTO account (id, accountId, providerId, userId, password, createdAt, updatedAt) VALUES (?, ?, 'credential', ?, ?, ?, ?)")
        .bind(`${id}-account`, id, id, password, now, now).run();
      await db.prepare("INSERT INTO books_members (user_id, created_at) VALUES (?, ?)").bind(id, now).run();
      for (const role of roles) {
        await db.prepare("INSERT INTO books_member_roles (id, user_id, role, granted_at) VALUES (?, ?, ?, ?)")
          .bind(`${id}-${role}`, id, role, now).run();
      }
      await db.prepare("DELETE FROM rateLimit").run();
      const response = await roleApi.request("/api/auth/sign-in/email", {
        method: "POST", headers: { origin: authEnvironment.AUTH_URL, "content-type": "application/json" },
        body: JSON.stringify({ email, password: "a-long-test-password" }),
      }, authEnvironment);
      expect(response.status).toBe(200);
      return response.headers.getSetCookie().map((cookie) => cookie.split(";", 1)[0]).join("; ");
    };

    const noSession = await roleApi.request("/api/transfers", {
      method: "POST", headers: { "content-type": "application/json", "x-user-id": "bookkeeper", "x-role": "bookkeeper" },
      body: JSON.stringify({ sourceAccountId: "cash-a", destinationAccountId: "cash-b", amountMinor: 25, userId: "bookkeeper" }),
    }, authEnvironment);
    expect(noSession.status).toBe(401);

    const bookkeeperCookie = await seedAccount("role-bookkeeper", "role-bookkeeper@example.test", ["bookkeeper"]);
    const leaderCookie = await seedAccount("role-leader", "role-leader@example.test", ["leader"]);
    const combinedCookie = await seedAccount("role-combined", "role-combined@example.test", ["leader", "bookkeeper"]);
    const transferRequest = (cookie: string) => roleApi.request("/api/transfers", {
      method: "POST", headers: { cookie, origin: authEnvironment.AUTH_URL, "content-type": "application/json" },
      body: JSON.stringify({ sourceAccountId: "cash-a", destinationAccountId: "cash-b", amountMinor: 25, createdBy: "role-leader" }),
    }, authEnvironment);
    const bookkeeperTransfer = await transferRequest(bookkeeperCookie);
    expect(bookkeeperTransfer.status).toBe(201);
    const bookkeeperTransferId = (await bookkeeperTransfer.json<{ id: string }>()).id;
    expect((await db.prepare("SELECT created_by FROM transfers WHERE id = ?").bind(bookkeeperTransferId).first<{ created_by: string }>())?.created_by)
      .toBe("role-bookkeeper");
    expect((await transferRequest(leaderCookie)).status).toBe(403);
    expect((await transferRequest(combinedCookie)).status).toBe(201);
    const preview = (headers: Record<string, string>) => app.request("/api/reports/transfers/preview", { headers }, authEnvironment);
    expect((await preview({ "x-role": "bookkeeper" })).status).toBe(401);
    expect((await preview({ cookie: leaderCookie })).status).toBe(403);
    expect((await preview({ cookie: bookkeeperCookie })).status).toBe(200);
    expect((await preview({ cookie: combinedCookie })).status).toBe(200);
    const noLeader = await roleApi.request("/api/admin/invitations", {
      method: "POST", headers: { cookie: bookkeeperCookie, origin: authEnvironment.AUTH_URL, "content-type": "application/json" },
      body: JSON.stringify({ email: "invitee@example.test", roles: ["pic"] }),
    }, authEnvironment);
    expect(noLeader.status).toBe(403);
    const noLeaderRevoke = await roleApi.request("/api/admin/users/role-combined/revoke", {
      method: "POST", headers: { cookie: bookkeeperCookie, origin: authEnvironment.AUTH_URL },
    }, authEnvironment);
    expect(noLeaderRevoke.status).toBe(403);
    const leaderInvite = await roleApi.request("/api/admin/invitations", {
      method: "POST", headers: { cookie: leaderCookie, origin: authEnvironment.AUTH_URL, "content-type": "application/json" },
      body: JSON.stringify({ email: "invitee@example.test", roles: ["pic"] }),
    }, authEnvironment);
    expect(leaderInvite.status).toBe(201);
    const combinedInvite = await roleApi.request("/api/admin/invitations", {
      method: "POST", headers: { cookie: combinedCookie, origin: authEnvironment.AUTH_URL, "content-type": "application/json" },
      body: JSON.stringify({ email: "invitee2@example.test", roles: ["bookkeeper"] }),
    }, authEnvironment);
    expect(combinedInvite.status).toBe(201);
  });

  it("accepts invitations once before expiry and revokes active sessions without deleting account history", async () => {
    const deliveries: Array<{ email: string; token: string; expiresAt: number }> = [];
    const roleApi = createTestAuthApp({ deliver: async (message) => { deliveries.push(message); } });
    const auth = createBooksAuth(authEnvironment);
    const context = await auth.$context;
    const ownerPassword = await context.password.hash("a-long-test-password");
    const now = Date.now();
    await db.prepare("INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('invite-owner', 'Synthetic Owner', 'invite-owner@example.test', 1, ?, ?)")
      .bind(now, now).run();
    await db.prepare("INSERT INTO account (id, accountId, providerId, userId, password, createdAt, updatedAt) VALUES ('invite-owner-account', 'invite-owner', 'credential', 'invite-owner', ?, ?, ?)")
      .bind(ownerPassword, now, now).run();
    await db.prepare("INSERT INTO books_members (user_id, created_at) VALUES ('invite-owner', ?)").bind(now).run();
    await db.prepare("INSERT INTO books_member_roles (id, user_id, role, granted_at) VALUES ('invite-owner-leader', 'invite-owner', 'leader', ?)").bind(now).run();
    await db.prepare("DELETE FROM rateLimit").run();
    const ownerLogin = await roleApi.request("/api/auth/sign-in/email", {
      method: "POST", headers: { origin: authEnvironment.AUTH_URL, "content-type": "application/json" },
      body: JSON.stringify({ email: "invite-owner@example.test", password: "a-long-test-password" }),
    }, authEnvironment);
    const ownerCookie = ownerLogin.headers.getSetCookie().map((cookie) => cookie.split(";", 1)[0]).join("; ");
    const issued = await roleApi.request("/api/admin/invitations", {
      method: "POST", headers: { cookie: ownerCookie, origin: authEnvironment.AUTH_URL, "content-type": "application/json" },
      body: JSON.stringify({ email: "new-member@example.test", roles: ["bookkeeper", "pic"] }),
    }, authEnvironment);
    expect(issued.status).toBe(201);
    expect(deliveries).toHaveLength(1);
    const invite = deliveries[0];
    expect(invite.email).toBe("new-member@example.test");
    const acceptRequest = () => roleApi.request("/api/invitations/accept", {
      method: "POST", headers: { origin: authEnvironment.AUTH_URL, "content-type": "application/json" },
      body: JSON.stringify({ token: invite.token, name: "Synthetic Invitee", password: "a-long-test-password" }),
    }, authEnvironment);
    const race = await Promise.all([acceptRequest(), acceptRequest()]);
    expect(race.map(({ status }) => status).sort()).toEqual([201, 410]);
    const accepted = race.find(({ status }) => status === 201)!;
    const replay = await acceptRequest();
    expect(replay.status).toBe(410);
    const expiredToken = "a".repeat(64);
    const expiredHash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(expiredToken));
    const expiredHashHex = [...new Uint8Array(expiredHash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    await db.prepare("INSERT INTO books_invitations (id, email, token_hash, roles_json, invited_by, created_at, expires_at) VALUES ('expired-invite', 'expired@example.test', ?, '[\"pic\"]', 'invite-owner', ?, ?)")
      .bind(expiredHashHex, now - 86_400_000, now - 1).run();
    const expired = await roleApi.request("/api/invitations/accept", {
      method: "POST", headers: { origin: authEnvironment.AUTH_URL, "content-type": "application/json" },
      body: JSON.stringify({ token: expiredToken, name: "Expired Invitee", password: "a-long-test-password" }),
    }, authEnvironment);
    expect(expired.status).toBe(410);

    await db.prepare("DELETE FROM rateLimit").run();
    const inviteeLogin = await roleApi.request("/api/auth/sign-in/email", {
      method: "POST", headers: { origin: authEnvironment.AUTH_URL, "content-type": "application/json" },
      body: JSON.stringify({ email: "new-member@example.test", password: "a-long-test-password" }),
    }, authEnvironment);
    const inviteeCookie = inviteeLogin.headers.getSetCookie().map((cookie) => cookie.split(";", 1)[0]).join("; ");
    const revoke = await roleApi.request("/api/admin/users/new-member-id/revoke", {
      method: "POST", headers: { cookie: ownerCookie, origin: authEnvironment.AUTH_URL },
    }, authEnvironment);
    expect(revoke.status).toBe(404);
    const acceptedBody = await accepted.json<{ userId: string }>();
    const revoked = await roleApi.request(`/api/admin/users/${acceptedBody.userId}/revoke`, {
      method: "POST", headers: { cookie: ownerCookie, origin: authEnvironment.AUTH_URL },
    }, authEnvironment);
    expect(revoked.status).toBe(200);
    const staleSession = await roleApi.request("/api/transfers", {
      method: "POST", headers: { cookie: inviteeCookie, origin: authEnvironment.AUTH_URL, "content-type": "application/json" },
      body: JSON.stringify({ sourceAccountId: "cash-a", destinationAccountId: "cash-b", amountMinor: 25 }),
    }, authEnvironment);
    expect(staleSession.status).toBe(401);
    expect(await db.prepare("SELECT id FROM user WHERE id = ?").bind(acceptedBody.userId).first()).toBeTruthy();
    expect(await db.prepare("SELECT revoked_at FROM books_members WHERE user_id = ?").bind(acceptedBody.userId).first<{ revoked_at: number }>()).toBeTruthy();
    expect((await db.prepare("SELECT id FROM session WHERE userId = ?").bind(acceptedBody.userId).all()).results).toHaveLength(0);
  });

  it("recovers a password through the registered email with expiry, replay, and session invalidation", async () => {
    const deliveries: Array<{ purpose: string; email: string; token: string }> = [];
    const recoveryApi = createTestAuthApp({ deliver: async (message) => { deliveries.push(message); } });
    const auth = createBooksAuth(authEnvironment);
    const context = await auth.$context;
    const originalHash = await context.password.hash("original-test-password");
    const now = Date.now();
    await db.prepare("INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('self-recovery-user', 'Synthetic Recovery', 'self-recovery@example.test', 1, ?, ?)")
      .bind(now, now).run();
    await db.prepare("INSERT INTO account (id, accountId, providerId, userId, password, createdAt, updatedAt) VALUES ('self-recovery-account', 'self-recovery-user', 'credential', 'self-recovery-user', ?, ?, ?)")
      .bind(originalHash, now, now).run();
    await db.prepare("INSERT INTO books_members (user_id, created_at) VALUES ('self-recovery-user', ?)").bind(now).run();
    await db.prepare("INSERT INTO books_member_roles (id, user_id, role, granted_at) VALUES ('self-recovery-role', 'self-recovery-user', 'bookkeeper', ?)").bind(now).run();
    const login = async (password: string) => recoveryApi.request("/api/auth/sign-in/email", {
      method: "POST", headers: { origin: authEnvironment.AUTH_URL, "content-type": "application/json" },
      body: JSON.stringify({ email: "self-recovery@example.test", password }),
    }, authEnvironment);
    await db.prepare("DELETE FROM rateLimit").run();
    const initialLogin = await login("original-test-password");
    expect(initialLogin.status).toBe(200);
    const sessionCookie = initialLogin.headers.getSetCookie().map((cookie) => cookie.split(";", 1)[0]).join("; ");
    const resetRequest = await recoveryApi.request("/api/auth/request-password-reset", {
      method: "POST", headers: { origin: authEnvironment.AUTH_URL, "content-type": "application/json" },
      body: JSON.stringify({ email: "self-recovery@example.test", redirectTo: `${authEnvironment.AUTH_URL}/reset-password` }),
    }, authEnvironment);
    expect(resetRequest.status).toBe(200);
    const firstMessage = deliveries.find(({ purpose }) => purpose === "password-reset");
    expect(firstMessage?.email).toBe("self-recovery@example.test");
    expect(firstMessage?.token).toBeTruthy();
    await db.prepare("UPDATE verification SET expiresAt = ? WHERE identifier = ?")
      .bind(Date.now() - 1, `reset-password:${firstMessage?.token}`).run();
    const expired = await recoveryApi.request("/api/auth/reset-password", {
      method: "POST", headers: { origin: authEnvironment.AUTH_URL, "content-type": "application/json" },
      body: JSON.stringify({ token: firstMessage?.token, newPassword: "replacement-test-password" }),
    }, authEnvironment);
    expect(expired.status).toBe(400);
    expect((await db.prepare("SELECT email FROM user WHERE id = 'self-recovery-user'").first<{ email: string }>())?.email)
      .toBe("self-recovery@example.test");

    const nextReset = await recoveryApi.request("/api/auth/request-password-reset", {
      method: "POST", headers: { origin: authEnvironment.AUTH_URL, "content-type": "application/json" },
      body: JSON.stringify({ email: "self-recovery@example.test", redirectTo: `${authEnvironment.AUTH_URL}/reset-password` }),
    }, authEnvironment);
    expect(nextReset.status).toBe(200);
    const resetMessage = deliveries.filter(({ purpose }) => purpose === "password-reset").at(-1)!;
    const completed = await recoveryApi.request("/api/auth/reset-password", {
      method: "POST", headers: { origin: authEnvironment.AUTH_URL, "content-type": "application/json" },
      body: JSON.stringify({ token: resetMessage.token, newPassword: "replacement-test-password" }),
    }, authEnvironment);
    expect(completed.status).toBe(200);
    const replay = await recoveryApi.request("/api/auth/reset-password", {
      method: "POST", headers: { origin: authEnvironment.AUTH_URL, "content-type": "application/json" },
      body: JSON.stringify({ token: resetMessage.token, newPassword: "another-test-password" }),
    }, authEnvironment);
    expect(replay.status).toBe(400);
    const session = await recoveryApi.request("/api/auth/get-session", {
      headers: { cookie: sessionCookie, origin: authEnvironment.AUTH_URL },
    }, authEnvironment);
    expect(await session.json()).toBeNull();
    expect((await db.prepare("SELECT id, email FROM user WHERE id = 'self-recovery-user'").first()).id).toBe("self-recovery-user");
    expect((await db.prepare("SELECT id FROM books_member_roles WHERE user_id = 'self-recovery-user' AND revoked_at IS NULL").all()).results)
      .toEqual([{ id: "self-recovery-role" }]);
    const unknown = await recoveryApi.request("/api/auth/request-password-reset", {
      method: "POST", headers: { origin: authEnvironment.AUTH_URL, "content-type": "application/json" },
      body: JSON.stringify({ email: "unknown-recovery@example.test", redirectTo: `${authEnvironment.AUTH_URL}/reset-password` }),
    }, authEnvironment);
    expect(unknown.status).toBe(200);
    expect((await unknown.json()).message).toBe((await nextReset.clone().json()).message);
    expect(deliveries.filter(({ purpose }) => purpose === "password-reset")).toHaveLength(2);
    await db.prepare("DELETE FROM rateLimit").run();
    expect((await login("replacement-test-password")).status).toBe(200);
  });

  it("lets a leader verify a replacement email before changing credentials while retaining account history", async () => {
    const deliveries: Array<{ purpose: string; email: string; token: string }> = [];
    const recoveryApi = createTestAuthApp({ deliver: async (message) => { deliveries.push(message); } });
    const auth = createBooksAuth(authEnvironment);
    const context = await auth.$context;
    const credentialHash = await context.password.hash("original-target-password");
    const now = Date.now();
    await db.prepare("INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('recovery-leader', 'Synthetic Leader', 'recovery-leader@example.test', 1, ?, ?), ('lost-email-user', 'Synthetic Member', 'lost-old@example.test', 1, ?, ?)")
      .bind(now, now, now, now).run();
    await db.prepare("INSERT INTO account (id, accountId, providerId, userId, password, createdAt, updatedAt) VALUES ('recovery-leader-account', 'recovery-leader', 'credential', 'recovery-leader', ?, ?, ?), ('lost-email-account', 'lost-email-user', 'credential', 'lost-email-user', ?, ?, ?)")
      .bind(credentialHash, now, now, credentialHash, now, now).run();
    await db.prepare("INSERT INTO books_members (user_id, created_at) VALUES ('recovery-leader', ?), ('lost-email-user', ?)")
      .bind(now, now).run();
    await db.prepare("INSERT INTO books_member_roles (id, user_id, role, granted_at) VALUES ('recovery-leader-role', 'recovery-leader', 'leader', ?), ('lost-email-role', 'lost-email-user', 'bookkeeper', ?)")
      .bind(now, now).run();
    await db.prepare("INSERT INTO transfers (id, source_account_id, destination_account_id, amount_minor, status, created_by) VALUES ('lost-user-history', 'cash-a', 'cash-b', 15, 'draft', 'lost-email-user')").run();
    const login = async (email: string, password: string) => recoveryApi.request("/api/auth/sign-in/email", {
      method: "POST", headers: { origin: authEnvironment.AUTH_URL, "content-type": "application/json" },
      body: JSON.stringify({ email, password }),
    }, authEnvironment);
    await db.prepare("DELETE FROM rateLimit").run();
    const leaderLogin = await login("recovery-leader@example.test", "original-target-password");
    const leaderCookie = leaderLogin.headers.getSetCookie().map((cookie) => cookie.split(";", 1)[0]).join("; ");
    const targetLogin = await login("lost-old@example.test", "original-target-password");
    const targetCookie = targetLogin.headers.getSetCookie().map((cookie) => cookie.split(";", 1)[0]).join("; ");
    const requestRecovery = (cookie: string, newEmail: string) => recoveryApi.request("/api/admin/users/lost-email-user/recovery", {
      method: "POST", headers: { cookie, origin: authEnvironment.AUTH_URL, "content-type": "application/json" },
      body: JSON.stringify({ newEmail }),
    }, authEnvironment);
    expect((await requestRecovery(targetCookie, "replacement@example.test")).status).toBe(403);
    const noDeliveryApi = createTestAuthApp();
    expect((await noDeliveryApi.request("/api/admin/users/lost-email-user/recovery", {
      method: "POST", headers: { cookie: leaderCookie, origin: authEnvironment.AUTH_URL, "content-type": "application/json" },
      body: JSON.stringify({ newEmail: "replacement@example.test" }),
    }, authEnvironment)).status).toBe(503);
    const started = await requestRecovery(leaderCookie, "replacement@example.test");
    expect(started.status).toBe(202);
    const recoveryId = (await started.json<{ id: string }>()).id;
    const message = deliveries.find(({ purpose }) => purpose === "leader-email-verification");
    expect(message?.email).toBe("replacement@example.test");
    expect(await db.prepare("SELECT requested_by, previous_email, token_hash FROM books_account_recoveries WHERE id = ?")
      .bind(recoveryId).first<{ requested_by: string; previous_email: string; token_hash: string }>())
      .toMatchObject({ requested_by: "recovery-leader", previous_email: "lost-old@example.test" });
    const verifiedRecovery = (await db.prepare("SELECT token_hash FROM books_account_recoveries WHERE id = ?")
      .bind(recoveryId).first<{ token_hash: string }>())!;
    expect(verifiedRecovery.token_hash).not.toBe(message?.token);
    expect(await db.prepare("SELECT email FROM user WHERE id = 'lost-email-user'").first<{ email: string }>()).toMatchObject({ email: "lost-old@example.test" });
    const complete = (token: string) => recoveryApi.request("/api/recovery/leader/complete", {
      method: "POST", headers: { origin: authEnvironment.AUTH_URL, "content-type": "application/json" },
      body: JSON.stringify({ token, newPassword: "recovered-target-password" }),
    }, authEnvironment);
    expect((await complete("f".repeat(64))).status).toBe(410);
    await db.prepare("UPDATE books_account_recoveries SET expires_at = ? WHERE id = ?").bind(Date.now() - 1, recoveryId).run();
    expect((await complete(message!.token)).status).toBe(410);
    expect((await db.prepare("SELECT email FROM user WHERE id = 'lost-email-user'").first<{ email: string }>()).email)
      .toBe("lost-old@example.test");

    const renewed = await requestRecovery(leaderCookie, "replacement@example.test");
    expect(renewed.status).toBe(202);
    const freshMessage = deliveries.filter(({ purpose }) => purpose === "leader-email-verification").at(-1)!;
    const restored = await complete(freshMessage.token);
    expect(restored.status).toBe(200);
    expect((await complete(freshMessage.token)).status).toBe(410);
    const account = await db.prepare("SELECT id, email, emailVerified FROM user WHERE id = 'lost-email-user'").first();
    expect(account).toMatchObject({ id: "lost-email-user", email: "replacement@example.test", emailVerified: 1 });
    expect((await db.prepare("SELECT id, role FROM books_member_roles WHERE user_id = 'lost-email-user'").all()).results)
      .toEqual([{ id: "lost-email-role", role: "bookkeeper" }]);
    expect(await db.prepare("SELECT id, created_by FROM transfers WHERE id = 'lost-user-history'").first())
      .toMatchObject({ id: "lost-user-history", created_by: "lost-email-user" });
    const oldSession = await recoveryApi.request("/api/auth/get-session", {
      headers: { cookie: targetCookie, origin: authEnvironment.AUTH_URL },
    }, authEnvironment);
    expect(await oldSession.json()).toBeNull();
    expect((await db.prepare("SELECT id FROM session WHERE userId = 'lost-email-user'").all()).results).toHaveLength(0);
    await db.prepare("DELETE FROM rateLimit").run();
    expect((await login("replacement@example.test", "recovered-target-password")).status).toBe(200);
  });
});
