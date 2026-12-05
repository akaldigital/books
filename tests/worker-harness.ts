import { createApp } from "../src/worker/app";
import type { BooksEmailDelivery } from "../src/worker/auth";

type TestRole = "bookkeeper" | "leader" | "pic";

export const createTestApp = (principal: { id: string; role: TestRole }) => createApp(principal);
export const createTestAuthApp = (delivery?: BooksEmailDelivery) => createApp(undefined, delivery);
