import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { drizzle } from "drizzle-orm/d1";
import { authSchema } from "./auth-schema";

export interface AuthBindings {
  DB: D1Database;
  AUTH_URL?: string;
  AUTH_SECRET?: string;
}

export type BooksEmailMessage = {
  purpose: "invitation" | "password-reset" | "leader-email-verification";
  email: string;
  token: string;
  url?: string;
  expiresAt: number;
};

export type BooksEmailDelivery = {
  deliver(message: BooksEmailMessage): Promise<void>;
};

export function createBooksAuth(bindings: AuthBindings, emailDelivery?: BooksEmailDelivery) {
  if (!bindings.AUTH_URL || !bindings.AUTH_SECRET || bindings.AUTH_SECRET.length < 32) {
    throw new Error("Books auth requires AUTH_URL and a 32-character AUTH_SECRET binding");
  }
  const baseURL = new URL(bindings.AUTH_URL);
  if (baseURL.protocol !== "https:" && baseURL.hostname !== "localhost") {
    throw new Error("AUTH_URL must use HTTPS outside localhost");
  }

  return betterAuth({
    appName: "Books",
    baseURL: baseURL.origin,
    secret: bindings.AUTH_SECRET,
    trustedOrigins: [baseURL.origin],
    database: drizzleAdapter(drizzle(bindings.DB), {
      provider: "sqlite",
      schema: authSchema,
      transaction: false,
    }),
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      resetPasswordTokenExpiresIn: 60 * 60,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: async ({ user, token, url }) => {
        if (!emailDelivery) throw new Error("Password recovery delivery is not configured");
        await emailDelivery.deliver({
          purpose: "password-reset",
          email: user.email,
          token,
          url,
          expiresAt: Date.now() + 60 * 60 * 1000,
        });
      },
    },
    rateLimit: { enabled: true, storage: "database" },
  });
}
