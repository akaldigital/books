import { readdir, readFile } from "node:fs/promises";
import { createApp } from "../src/worker/app";
import type { BooksEmailDelivery } from "../src/worker/auth";

type TestRole = "bookkeeper" | "leader" | "pic";

export const createTestApp = (principal: { id: string; role: TestRole }) => createApp(principal);
export const createTestAuthApp = (delivery?: BooksEmailDelivery) => createApp(undefined, delivery);

export async function applyTestMigrations(db: D1Database, include = (_filename: string) => true) {
  const migrations = await readdir("migrations");
  for (const filename of migrations.filter((name) => name.endsWith(".sql") && include(name)).sort()) {
    const sql = await readFile("migrations/" + filename, "utf8");
    for (const statement of sql.split(";").map((part) => part.trim()).filter(Boolean)) {
      await db.prepare(statement).run();
    }
  }
}
