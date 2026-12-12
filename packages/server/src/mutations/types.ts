import type { SQLWrapper } from "drizzle-orm";

export interface TransactionClient {
  execute: (query: string | SQLWrapper<unknown>) => Promise<unknown>;
}
