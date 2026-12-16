import type { Db } from "@statewalker/db-api";
import { inTransaction } from "@statewalker/db-sqlite";

/** How often a transaction that could not start is tried again, and the longest pause. */
const MAX_ATTEMPTS = 60;
const MAX_DELAY_MS = 100;

/**
 * `inTransaction`, tried again while SQLite refuses to start it because another connection
 * to the database holds the write lock (`SQLITE_BUSY`, "database is locked").
 *
 * db-sqlite opens a write transaction with `BEGIN IMMEDIATE` and sets no busy timeout, so
 * that statement fails at once while another connection is between the statements of its
 * own transaction: another process over the same file, or another `Db` over it in this one,
 * whose transaction awaits between statements. Waiting inside SQLite (a busy timeout) would
 * block the thread that has to finish the other transaction, so the wait happens here, with
 * timers. Only a transaction that did not start is tried again: once `fn` runs, any error
 * is rethrown as it is, so `fn` never runs twice.
 */
export async function inBusyRetriedTransaction<T>(db: Db, fn: (tx: Db) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    let started = false;
    try {
      return await inTransaction(db, (tx) => {
        started = true;
        return fn(tx);
      });
    } catch (error) {
      if (started || attempt >= MAX_ATTEMPTS || !isBusy(error)) throw error;
      // Exponential, capped, with jitter, so two waiting connections drift apart.
      const delay = Math.min(MAX_DELAY_MS, 2 ** attempt) * (0.5 + Math.random() / 2);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

/** SQLITE_BUSY from node:sqlite (`errcode` 5, extended codes included) or by its message. */
function isBusy(error: unknown): boolean {
  const { errcode, message } = (error ?? {}) as { errcode?: unknown; message?: unknown };
  if (typeof errcode === "number" && (errcode & 0xff) === 5) return true;
  return typeof message === "string" && /database is locked|SQLITE_BUSY/.test(message);
}
