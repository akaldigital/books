import { expenseRoutes } from "./expenses";
import { clientBillingRoutes } from "./client-billing";
import { journalRoutes } from "./journals";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { createBooksAuth, type BooksEmailDelivery } from "./auth";

type Role = "bookkeeper" | "leader" | "pic";
type Principal = { id: string; roles: Role[] };
type Bindings = Env & { DB: D1Database; AUTH_URL?: string; AUTH_SECRET?: string };
type Variables = { principal: Principal };
type App = Hono<{ Bindings: Bindings; Variables: Variables }>;
type AppContext = Context<{ Bindings: Bindings; Variables: Variables }>;
const inviteLifetimeMs = 24 * 60 * 60 * 1000;
const recoveryLifetimeMs = 60 * 60 * 1000;
const allowedRoles = new Set<Role>(["bookkeeper", "leader", "pic"]);

const accountClasses = new Set(["asset", "liability", "equity", "income", "expense"]);

function isRole(value: unknown): value is Role {
  return typeof value === "string" && allowedRoles.has(value as Role);
}

function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function createOpaqueToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function hashToken(token: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function createApp(
  testPrincipal?: { id: string; role: Role },
  emailDelivery?: BooksEmailDelivery,
) {
  const application: App = new Hono<{ Bindings: Bindings; Variables: Variables }>();

  const resolvePrincipal = async (c: AppContext): Promise<Principal | null> => {
    if (testPrincipal) return { id: testPrincipal.id, roles: [testPrincipal.role] };
    const auth = createBooksAuth(c.env);
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session?.user?.id) return null;
    const membership = await c.env.DB.prepare(
      "SELECT user_id FROM books_members WHERE user_id = ? AND revoked_at IS NULL",
    ).bind(session.user.id).first<{ user_id: string }>();
    if (!membership) return null;
    const roleRows = await c.env.DB.prepare(
      "SELECT role FROM books_member_roles WHERE user_id = ? AND revoked_at IS NULL",
    ).bind(membership.user_id).all<{ role: string }>();
    return { id: membership.user_id, roles: roleRows.results.map(({ role }: { role: string }) => role).filter(isRole) };
  };

  const requireRole = async (c: AppContext, role: Role) => {
    const principal = await resolvePrincipal(c);
    if (!principal) return { response: c.json({ error: "unauthorized" }, 401) as Response };
    if (!principal.roles.includes(role)) return { response: c.json({ error: "forbidden" }, 403) as Response };
    return { principal };
  };

  application.get("/api/", (c) => c.json({ name: "Books" }));

  const requireBookkeeper: MiddlewareHandler<{ Bindings: Bindings; Variables: Variables }> = async (c, next) => {
    let authorization;
    try {
      authorization = await requireRole(c, "bookkeeper");
    } catch {
      return c.json({ error: "authorization unavailable" }, 503);
    }
    if (authorization.response) return authorization.response;
    c.set("principal", authorization.principal);
    await next();
  };
  application.use("/api/journals/*", requireBookkeeper);
  application.route("/api/journals/client", clientBillingRoutes(isValidIsoDate));
  application.route("/api/journals/expenses", expenseRoutes(isValidIsoDate));
  application.route("/api/journals", journalRoutes(isValidIsoDate));
  application.use("/api/transfers/*", requireBookkeeper);
  application.use("/api/reports/transfers/preview", requireBookkeeper);

  application.get("/api/accounts", async (c) => {
    let authorization;
    try {
      authorization = await requireRole(c, "bookkeeper");
    } catch {
      return c.json({ error: "authorization unavailable" }, 503);
    }
    if (authorization.response) return authorization.response;
    const result = await c.env.DB.prepare(
      "SELECT id, name, account_class, is_cash_account FROM accounts ORDER BY account_class, name, id",
    ).all<{ id: string; name: string; account_class: string; is_cash_account: number }>();
    return c.json({ accounts: result.results.map(({ id, name, account_class, is_cash_account }) => ({
      id,
      name,
      accountClass: account_class,
      isCashAccount: is_cash_account === 1,
    })) });
  });

  application.patch("/api/accounts/:id", async (c) => {
    let authorization;
    try {
      authorization = await requireRole(c, "bookkeeper");
    } catch {
      return c.json({ error: "authorization unavailable" }, 503);
    }
    if (authorization.response) return authorization.response;

    let body: { name?: unknown; accountClass?: unknown; isCashAccount?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid account update" }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).some((key) => !["name", "accountClass", "isCashAccount"].includes(key)) ||
        Object.keys(body).length === 0) {
      return c.json({ error: "invalid account update" }, 400);
    }
    const name = body.name === undefined ? undefined : typeof body.name === "string" ? body.name.trim() : "";
    if (name !== undefined && (!name || name.length > 100)) return c.json({ error: "invalid account name" }, 400);
    if (body.accountClass !== undefined && (typeof body.accountClass !== "string" || !accountClasses.has(body.accountClass))) {
      return c.json({ error: "invalid account class" }, 400);
    }
    if (body.isCashAccount !== undefined && typeof body.isCashAccount !== "boolean") {
      return c.json({ error: "invalid cash account classification" }, 400);
    }

    const id = c.req.param("id");
    const current = await c.env.DB.prepare(
      "SELECT id, name, account_class, is_cash_account, balance_minor, opening_balance_minor FROM accounts WHERE id = ?",
    ).bind(id).first<{
      id: string; name: string; account_class: string; is_cash_account: number;
      balance_minor: number; opening_balance_minor: number;
    }>();
    if (!current) return c.json({ error: "account not found" }, 404);

    const accountClass = body.accountClass === undefined ? current.account_class : body.accountClass as string;
    const isCashAccount = body.isCashAccount === undefined ? current.is_cash_account === 1 : body.isCashAccount;
    if (isCashAccount && accountClass !== "asset") {
      return c.json({ error: "cash accounts must be classified as assets" }, 400);
    }
    const classificationChanged = accountClass !== current.account_class || isCashAccount !== (current.is_cash_account === 1);
    const updated = await c.env.DB.prepare(`
      UPDATE accounts SET name = ?, account_class = ?, is_cash_account = ?
      WHERE id = ? AND account_class = ? AND is_cash_account = ?
        AND (? = 0 OR (
          balance_minor = 0 AND opening_balance_minor = 0
          AND NOT EXISTS (SELECT 1 FROM transfers WHERE source_account_id = accounts.id OR destination_account_id = accounts.id)
          AND NOT EXISTS (SELECT 1 FROM journal_entries WHERE account_id = accounts.id)
          AND NOT EXISTS (SELECT 1 FROM general_journal_lines WHERE account_id = accounts.id)
        ))
    `).bind(name ?? current.name, accountClass, isCashAccount ? 1 : 0, id, current.account_class,
      current.is_cash_account, classificationChanged ? 1 : 0).run();
    if (!updated.meta.changes) return c.json({ error: "account is in use or its classification changed" }, 409);
    return c.json({ account: { id, name: name ?? current.name, accountClass, isCashAccount } });
  });

  application.on(["GET", "POST"], "/api/auth/*", async (c) => {
    if (c.req.path === "/api/auth/request-password-reset" && !emailDelivery) {
      return c.json({ error: "recovery delivery is unavailable" }, 503);
    }
    try {
      return await createBooksAuth(c.env, emailDelivery).handler(c.req.raw);
    } catch (error) {
      console.error("Books auth request failed", error);
      return c.json({ error: "authentication is not configured" }, 503);
    }
  });

  application.post("/api/admin/invitations", async (c) => {
    let authorization;
    try {
      authorization = await requireRole(c, "leader");
    } catch {
      return c.json({ error: "authorization unavailable" }, 503);
    }
    if (authorization.response) return authorization.response;
    if (!emailDelivery) return c.json({ error: "invitation delivery is unavailable" }, 503);
    let body: { email?: unknown; roles?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid invitation" }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "invalid invitation" }, 400);
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !Array.isArray(body.roles) ||
        body.roles.length > 3 ||
        body.roles.length === 0 || !body.roles.every(isRole) || new Set(body.roles).size !== body.roles.length) {
      return c.json({ error: "invalid invitation" }, 400);
    }
    const existing = await c.env.DB.prepare("SELECT id FROM user WHERE lower(email) = ?")
      .bind(email).first<{ id: string }>();
    if (existing) return c.json({ error: "account already exists" }, 409);
    const createdAt = Date.now();
    await c.env.DB.prepare(
      "UPDATE books_invitations SET revoked_at = ? WHERE lower(email) = ? AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at <= ?",
    ).bind(createdAt, email, createdAt).run();
    const pending = await c.env.DB.prepare(
      "SELECT id FROM books_invitations WHERE lower(email) = ? AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ?",
    ).bind(email, createdAt).first<{ id: string }>();
    if (pending) return c.json({ error: "invitation already pending" }, 409);

    const token = createOpaqueToken();
    const tokenHash = await hashToken(token);
    const id = crypto.randomUUID();
    const expiresAt = createdAt + inviteLifetimeMs;
    try {
      await c.env.DB.prepare(
        "INSERT INTO books_invitations (id, email, token_hash, roles_json, invited_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).bind(id, email, tokenHash, JSON.stringify(body.roles), authorization.principal.id, createdAt, expiresAt).run();
    } catch {
      return c.json({ error: "invitation already pending" }, 409);
    }
    try {
      await emailDelivery.deliver({ purpose: "invitation", email, token, expiresAt });
    } catch {
      await c.env.DB.prepare("UPDATE books_invitations SET revoked_at = ? WHERE id = ? AND consumed_at IS NULL")
        .bind(Date.now(), id).run();
      return c.json({ error: "invitation delivery failed" }, 503);
    }
    return c.json({ id, email, expiresAt }, 201);
  });

  application.post("/api/admin/users/:id/recovery", async (c) => {
    let authorization;
    try {
      authorization = await requireRole(c, "leader");
    } catch {
      return c.json({ error: "authorization unavailable" }, 503);
    }
    if (authorization.response) return authorization.response;
    if (!emailDelivery) return c.json({ error: "recovery delivery is unavailable" }, 503);
    let body: { newEmail?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid recovery request" }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "invalid recovery request" }, 400);
    }
    const newEmail = typeof body.newEmail === "string" ? body.newEmail.trim().toLowerCase() : "";
    if (!newEmail || newEmail.length > 254 || !/^[^\s@]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(newEmail)) {
      return c.json({ error: "invalid recovery request" }, 400);
    }
    const userId = c.req.param("id");
    const target = await c.env.DB.prepare(
      "SELECT user.email FROM user JOIN books_members ON books_members.user_id = user.id WHERE user.id = ? AND books_members.revoked_at IS NULL",
    ).bind(userId).first<{ email: string }>();
    if (!target) return c.json({ error: "account not found" }, 404);
    if (target.email.toLowerCase() === newEmail) return c.json({ error: "replacement email must be different" }, 400);
    const emailInUse = await c.env.DB.prepare("SELECT id FROM user WHERE lower(email) = ? AND id != ?")
      .bind(newEmail, userId).first<{ id: string }>();
    if (emailInUse) return c.json({ error: "replacement email already belongs to an account" }, 409);
    const current = Date.now();
    await c.env.DB.prepare(
      "UPDATE books_account_recoveries SET revoked_at = ? WHERE user_id = ? AND consumed_at IS NULL AND revoked_at IS NULL",
    ).bind(current, userId).run();
    const token = createOpaqueToken();
    const tokenHash = await hashToken(token);
    const id = crypto.randomUUID();
    const expiresAt = current + recoveryLifetimeMs;
    try {
      await c.env.DB.prepare(
        "INSERT INTO books_account_recoveries (id, user_id, requested_by, previous_email, new_email, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).bind(id, userId, authorization.principal.id, target.email, newEmail, tokenHash, current, expiresAt).run();
    } catch {
      return c.json({ error: "recovery request could not be created" }, 409);
    }
    try {
      await emailDelivery.deliver({
        purpose: "leader-email-verification",
        email: newEmail,
        token,
        url: `${new URL(c.env.AUTH_URL!).origin}/account-recovery?token=${token}`,
        expiresAt,
      });
    } catch {
      await c.env.DB.prepare("UPDATE books_account_recoveries SET revoked_at = ? WHERE id = ? AND consumed_at IS NULL")
        .bind(Date.now(), id).run();
      return c.json({ error: "recovery delivery failed" }, 503);
    }
    return c.json({ id, userId, expiresAt }, 202);
  });

  application.post("/api/recovery/leader/complete", async (c) => {
    let body: { token?: unknown; newPassword?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid recovery" }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "invalid recovery" }, 400);
    const token = typeof body.token === "string" ? body.token.trim() : "";
    const newPassword = typeof body.newPassword === "string" ? body.newPassword : "";
    if (!/^[a-f0-9]{64}$/.test(token) || newPassword.length < 8 || newPassword.length > 128) {
      return c.json({ error: "invalid recovery" }, 400);
    }
    const tokenHash = await hashToken(token);
    const recovery = await c.env.DB.prepare(
      "SELECT id, user_id, new_email FROM books_account_recoveries WHERE token_hash = ? AND email_verified_at IS NULL AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ?",
    ).bind(tokenHash, Date.now()).first<{ id: string; user_id: string; new_email: string }>();
    if (!recovery) return c.json({ error: "recovery is invalid, expired, or used" }, 410);
    const emailInUse = await c.env.DB.prepare("SELECT id FROM user WHERE lower(email) = ? AND id != ?")
      .bind(recovery.new_email.toLowerCase(), recovery.user_id).first<{ id: string }>();
    if (emailInUse) return c.json({ error: "replacement email already belongs to an account" }, 409);
    const credential = await c.env.DB.prepare(
      "SELECT id FROM account WHERE userId = ? AND providerId = 'credential'",
    ).bind(recovery.user_id).first<{ id: string }>();
    if (!credential) return c.json({ error: "credential recovery is unavailable" }, 409);
    const auth = createBooksAuth(c.env, emailDelivery);
    const context = await auth.$context;
    const passwordHash = await context.password.hash(newPassword);
    const now = Date.now();
    const consumeId = crypto.randomUUID();
    const recoveryGuard = "EXISTS (SELECT 1 FROM books_account_recoveries WHERE id = ? AND consumed_by = ? AND email_verified_at = ?)";
    try {
      const results = await c.env.DB.batch([
        c.env.DB.prepare("UPDATE books_account_recoveries SET email_verified_at = ?, consumed_at = ?, consumed_by = ? WHERE id = ? AND email_verified_at IS NULL AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ?")
          .bind(now, now, consumeId, recovery.id, now),
        c.env.DB.prepare(`UPDATE user SET email = ?, emailVerified = 1, updatedAt = ? WHERE id = ? AND ${recoveryGuard} AND EXISTS (SELECT 1 FROM books_members WHERE user_id = ? AND revoked_at IS NULL)`)
          .bind(recovery.new_email, now, recovery.user_id, recovery.id, consumeId, now, recovery.user_id),
        c.env.DB.prepare(`UPDATE account SET password = ?, updatedAt = ? WHERE userId = ? AND providerId = 'credential' AND ${recoveryGuard}`)
          .bind(passwordHash, now, recovery.user_id, recovery.id, consumeId, now),
        c.env.DB.prepare(`DELETE FROM session WHERE userId = ? AND ${recoveryGuard}`)
          .bind(recovery.user_id, recovery.id, consumeId, now),
      ]);
      if (!results[0]?.meta.changes) return c.json({ error: "recovery is invalid, expired, or used" }, 410);
      if (!results[1]?.meta.changes || !results[2]?.meta.changes) {
        return c.json({ error: "account recovery could not be completed" }, 409);
      }
    } catch {
      return c.json({ error: "account recovery could not be completed" }, 409);
    }
    return c.json({ userId: recovery.user_id, email: recovery.new_email, emailVerified: true }, 200);
  });

  application.post("/api/invitations/accept", async (c) => {
    let body: { token?: unknown; name?: unknown; password?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid invitation" }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "invalid invitation" }, 400);
    const token = typeof body.token === "string" ? body.token.trim() : "";
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (!/^[a-f0-9]{64}$/.test(token) || !name || name.length > 120 || password.length < 8 || password.length > 128) {
      return c.json({ error: "invalid invitation" }, 400);
    }
    const tokenHash = await hashToken(token);
    const invite = await c.env.DB.prepare(
      "SELECT id, email, roles_json, invited_by FROM books_invitations WHERE token_hash = ? AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ?",
    ).bind(tokenHash, Date.now()).first<{ id: string; email: string; roles_json: string; invited_by: string }>();
    if (!invite) return c.json({ error: "invitation is invalid, expired, or used" }, 410);
    const existing = await c.env.DB.prepare("SELECT id FROM user WHERE lower(email) = ?")
      .bind(invite.email.toLowerCase()).first<{ id: string }>();
    if (existing) return c.json({ error: "account already exists" }, 409);
    let roles: unknown;
    try {
      roles = JSON.parse(invite.roles_json);
    } catch {
      return c.json({ error: "invitation is invalid, expired, or used" }, 410);
    }
    if (!Array.isArray(roles) || roles.length === 0 || !roles.every(isRole)) {
      return c.json({ error: "invitation is invalid, expired, or used" }, 410);
    }
    const auth = createBooksAuth(c.env, emailDelivery);
    const context = await auth.$context;
    const passwordHash = await context.password.hash(password);
    const userId = crypto.randomUUID();
    const accountId = crypto.randomUUID();
    const now = Date.now();
    const statements = [
      c.env.DB.prepare("UPDATE books_invitations SET consumed_at = ?, accepted_user_id = ? WHERE id = ? AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ?")
        .bind(now, userId, invite.id, now),
      c.env.DB.prepare("INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) SELECT ?, ?, email, 1, ?, ? FROM books_invitations WHERE id = ? AND accepted_user_id = ?")
        .bind(userId, name, now, now, invite.id, userId),
      c.env.DB.prepare("INSERT INTO account (id, accountId, providerId, userId, password, createdAt, updatedAt) SELECT ?, ?, 'credential', ?, ?, ?, ? FROM books_invitations WHERE id = ? AND accepted_user_id = ?")
        .bind(accountId, userId, userId, passwordHash, now, now, invite.id, userId),
      c.env.DB.prepare("INSERT INTO books_members (user_id, invited_by, created_at) SELECT ?, invited_by, ? FROM books_invitations WHERE id = ? AND accepted_user_id = ?")
        .bind(userId, now, invite.id, userId),
      ...roles.map((role) => c.env.DB.prepare("INSERT INTO books_member_roles (id, user_id, role, granted_by, granted_at) SELECT ?, ?, ?, invited_by, ? FROM books_invitations WHERE id = ? AND accepted_user_id = ?")
        .bind(crypto.randomUUID(), userId, role, now, invite.id, userId)),
    ];
    try {
      const results = await c.env.DB.batch(statements);
      if (!results[0]?.meta.changes) return c.json({ error: "invitation is invalid, expired, or used" }, 410);
    } catch {
      return c.json({ error: "invitation could not be accepted" }, 409);
    }
    return c.json({ userId, email: invite.email }, 201);
  });

  application.post("/api/admin/users/:id/revoke", async (c) => {
    let authorization;
    try {
      authorization = await requireRole(c, "leader");
    } catch {
      return c.json({ error: "authorization unavailable" }, 503);
    }
    if (authorization.response) return authorization.response;
    const targetId = c.req.param("id");
    if (targetId === authorization.principal.id) return c.json({ error: "cannot revoke your own access" }, 409);
    const now = Date.now();
    try {
      const results = await c.env.DB.batch([
        c.env.DB.prepare("UPDATE books_members SET revoked_at = ?, revoked_by = ? WHERE user_id = ? AND revoked_at IS NULL")
          .bind(now, authorization.principal.id, targetId),
        c.env.DB.prepare("UPDATE books_member_roles SET revoked_at = ?, revoked_by = ? WHERE user_id = ? AND revoked_at IS NULL")
          .bind(now, authorization.principal.id, targetId),
        c.env.DB.prepare("DELETE FROM session WHERE userId = ?").bind(targetId),
      ]);
      if (!results[0]?.meta.changes) return c.json({ error: "account not found or already revoked" }, 404);
      return c.json({ userId: targetId, revokedAt: now });
    } catch {
      return c.json({ error: "access could not be revoked" }, 409);
    }
  });

  application.get("/api/reports/transfers/preview", async (c) => {
    const { results } = await c.env.DB.prepare(
      "SELECT id, name, balance_minor AS balanceMinor FROM accounts WHERE is_cash_account = 1 ORDER BY id",
    ).all<{ id: string; name: string; balanceMinor: number }>();
    return c.json({
      scope: "internal_transfers_only",
      publishable: false,
      accounts: results,
      totalCashMinor: results.reduce((total, account) => total + account.balanceMinor, 0),
    });
  });

  application.post("/api/transfers", async (c) => {
    const principal = c.get("principal");
    const body = await c.req.json<{ sourceAccountId?: unknown; destinationAccountId?: unknown; amountMinor?: unknown }>().catch(() => null);
    const { sourceAccountId, destinationAccountId, amountMinor } = body ?? {};
    if (typeof sourceAccountId !== "string" || typeof destinationAccountId !== "string" ||
        !sourceAccountId || !destinationAccountId || sourceAccountId === destinationAccountId ||
        typeof amountMinor !== "number" || !Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
      return c.json({ error: "invalid transfer" }, 400);
    }
    const id = crypto.randomUUID();
    const result = await c.env.DB.prepare(`
      INSERT INTO transfers (id, source_account_id, destination_account_id, amount_minor, status, created_by)
      SELECT ?, ?, ?, ?, 'draft', ?
      WHERE (SELECT COUNT(*) FROM accounts WHERE id IN (?, ?) AND is_cash_account = 1) = 2
    `).bind(id, sourceAccountId, destinationAccountId, amountMinor, principal.id, sourceAccountId, destinationAccountId).run();
    if (!result.meta.changes) return c.json({ error: "two cash or bank accounts are required" }, 400);
    return c.json({ id, status: "draft", sourceAccountId, destinationAccountId, amountMinor }, 201);
  });

  application.post("/api/transfers/:id/evidence", async (c) => {
    const body = await c.req.json<{ reference?: unknown }>().catch(() => null);
    if (typeof body?.reference !== "string" || !body.reference.trim()) return c.json({ error: "reference required" }, 400);
    const existing = await c.env.DB.prepare(
      "SELECT id, source_account_id, destination_account_id, amount_minor, status FROM transfers WHERE evidence_reference = ? AND id != ? ORDER BY created_at DESC",
    ).bind(body.reference.trim(), c.req.param("id")).all();
    const result = await c.env.DB.prepare(
      "UPDATE transfers SET evidence_reference = ? WHERE id = ? AND status = 'draft'",
    ).bind(body.reference.trim(), c.req.param("id")).run();
    return result.meta.changes
      ? c.json({ evidenceReference: body.reference.trim(), duplicateEvidence: existing.results })
      : c.json({ error: "not found" }, 404);
  });

  application.post("/api/transfers/:id/review", async (c) => {
    const principal = c.get("principal");
    const result = await c.env.DB.prepare(
      "UPDATE transfers SET status = 'reviewed', reviewed_by = ? WHERE id = ? AND status = 'draft' AND length(trim(evidence_reference)) > 0",
    ).bind(principal.id, c.req.param("id")).run();
    return result.meta.changes ? c.json({ status: "reviewed" }) : c.json({ error: "not reviewable" }, 409);
  });

  application.post("/api/transfers/:id/post", async (c) => {
    const id = c.req.param("id");
    const transfer = await c.env.DB.prepare(
      "SELECT id, source_account_id, destination_account_id, amount_minor FROM transfers WHERE id = ? AND status = 'reviewed' AND reviewed_by IS NOT NULL AND length(trim(evidence_reference)) > 0",
    ).bind(id).first<{ id: string; source_account_id: string; destination_account_id: string; amount_minor: number }>();
    if (!transfer) return c.json({ error: "not postable" }, 409);

    try {
      const [posted] = await c.env.DB.batch([
        c.env.DB.prepare("UPDATE transfers SET status = 'posted', posted_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'reviewed' AND reviewed_by IS NOT NULL AND length(trim(evidence_reference)) > 0").bind(id),
        c.env.DB.prepare("INSERT INTO journal_entries (id, transfer_id, account_id, side, amount_minor) SELECT ?, id, destination_account_id, 'debit', amount_minor FROM transfers WHERE id = ? AND status = 'posted'").bind(`${id}:debit`, id),
        c.env.DB.prepare("INSERT INTO journal_entries (id, transfer_id, account_id, side, amount_minor) SELECT ?, id, source_account_id, 'credit', amount_minor FROM transfers WHERE id = ? AND status = 'posted'").bind(`${id}:credit`, id),
        c.env.DB.prepare("UPDATE accounts SET balance_minor = CASE WHEN balance_minor > 9007199254740991 - ? THEN -1 ELSE balance_minor + ? END WHERE id = ? AND EXISTS (SELECT 1 FROM journal_entries WHERE transfer_id = ? AND side = 'debit')").bind(transfer.amount_minor, transfer.amount_minor, transfer.destination_account_id, id),
        c.env.DB.prepare("UPDATE accounts SET balance_minor = balance_minor - ? WHERE id = ? AND EXISTS (SELECT 1 FROM journal_entries WHERE transfer_id = ? AND side = 'credit')").bind(transfer.amount_minor, transfer.source_account_id, id),
      ]);
      if (!posted.meta.changes) return c.json({ error: "not postable" }, 409);
      return c.json({ status: "posted" });
    } catch {
      return c.json({ error: "posting failed" }, 409);
    }
  });

  application.get("/api/transfers/:id", async (c) => {
    const transfer = await c.env.DB.prepare(
      "SELECT id, source_account_id, destination_account_id, amount_minor, evidence_reference, status FROM transfers WHERE id = ?",
    ).bind(c.req.param("id")).first();
    if (!transfer) return c.json({ error: "not found" }, 404);
    const entries = await c.env.DB.prepare("SELECT id, account_id, side, amount_minor FROM journal_entries WHERE transfer_id = ?")
      .bind(c.req.param("id")).all();
    return c.json({ transfer, entries: entries.results });
  });

  return application;
}
