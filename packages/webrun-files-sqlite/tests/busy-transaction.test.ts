import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Db } from "@statewalker/db-api";
import { inTransaction } from "@statewalker/db-sqlite";
import { newNodeSqliteDb } from "@statewalker/db-sqlite-node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inBusyRetriedTransaction } from "../src/busy-transaction.js";

describe("inBusyRetriedTransaction over two connections to one file", () => {
  let dir: string;
  let a: Db;
  let b: Db;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "webrun-files-busy-"));
    const file = path.join(dir, "busy.db");
    a = await newNodeSqliteDb({ path: file });
    b = await newNodeSqliteDb({ path: file });
    await a.exec("CREATE TABLE t (v TEXT)");
  });

  afterEach(async () => {
    await a.close();
    await b.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  /** Opens a transaction on `a` that holds the write lock until `release` is called. */
  async function holdWriteLock() {
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked = () => {};
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const done = inTransaction(a, async (tx) => {
      await tx.query("INSERT INTO t (v) VALUES ('a')");
      locked();
      await released;
    });
    await isLocked;
    return { release, done };
  }

  it("plain inTransaction fails at once while the other connection writes", async () => {
    const holder = await holdWriteLock();
    await expect(inTransaction(b, async () => {})).rejects.toThrow(/database is locked/);
    holder.release();
    await holder.done;
  });

  it("waits for the other connection's transaction, then runs", async () => {
    const holder = await holdWriteLock();
    const waiting = inBusyRetriedTransaction(b, (tx) =>
      tx.query("INSERT INTO t (v) VALUES ('b') RETURNING v"),
    );
    setTimeout(holder.release, 30);
    expect(await waiting).toEqual([{ v: "b" }]);
    await holder.done;
    const rows = await a.query<{ v: string }>("SELECT v FROM t ORDER BY v");
    expect(rows.map((r) => r.v)).toEqual(["a", "b"]);
  });

  it("never runs the callback twice: an error from inside it is rethrown", async () => {
    let calls = 0;
    const busyLooking = new Error("database is locked");
    await expect(
      inBusyRetriedTransaction(b, async () => {
        calls++;
        throw busyLooking;
      }),
    ).rejects.toBe(busyLooking);
    expect(calls).toBe(1);
  });
});
