/**
 * Writes that run outside a transaction, while another connection to the same file holds the
 * write lock across an await (as `move` does). Each call must wait for the lock and then
 * complete; `createExclusive` returns a boolean and never throws on contention.
 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Db } from "@statewalker/db-api";
import { inTransaction } from "@statewalker/db-sqlite";
import { newNodeSqliteDb } from "@statewalker/db-sqlite-node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqlarFilesApi, SqliteFilesApi } from "../src/index.js";

const enc = new TextEncoder();

type Files = SqlarFilesApi | SqliteFilesApi;

const ADAPTERS: [string, (db: Db) => Promise<Files>][] = [
  [
    "SqlarFilesApi",
    async (db) => {
      const files = new SqlarFilesApi(db);
      await files.init();
      return files;
    },
  ],
  [
    "SqliteFilesApi",
    async (db) => {
      const files = new SqliteFilesApi(db);
      await files.init();
      return files;
    },
  ],
];

for (const [label, open] of ADAPTERS) {
  describe(`${label}: writes outside a transaction while another connection writes`, () => {
    let dir: string;
    let a: Db;
    let b: Db;
    let files: Files;

    beforeEach(async () => {
      dir = await fs.mkdtemp(path.join(os.tmpdir(), "webrun-files-busy-autocommit-"));
      const file = path.join(dir, "files.db");
      a = await newNodeSqliteDb({ path: file });
      b = await newNodeSqliteDb({ path: file });
      await open(a);
      files = await open(b);
      await files.write("/old/f.txt", [enc.encode("old")]);
      await files.write("/taken.lock", [enc.encode("a")]);
    });

    afterEach(async () => {
      await a.close();
      await b.close();
      await fs.rm(dir, { recursive: true, force: true });
    });

    /** A transaction on `a` that holds the write lock across an await until released. */
    async function holdWriteLock() {
      let release = () => {};
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked = () => {};
      const isLocked = new Promise<void>((resolve) => {
        locked = resolve;
      });
      const done = inTransaction(a, async () => {
        locked();
        await released;
      });
      await isLocked;
      return { release, done };
    }

    /**
     * Starts `call` under the lock. Unless `mayFinishEarly` (a call that needs no write, such as
     * `SqliteFilesApi.createExclusive` on a taken path, which only reads), it must still be
     * waiting when the lock is released.
     */
    async function underLock<T>(call: () => Promise<T>, mayFinishEarly = false): Promise<T> {
      const holder = await holdWriteLock();
      let settled = false;
      const running = call().finally(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      const waited = !settled;
      holder.release();
      await holder.done;
      const result = await running;
      if (!mayFinishEarly) expect(waited).toBe(true);
      return result;
    }

    it("createExclusive on a new path returns true", async () => {
      expect(await underLock(() => files.createExclusive("/y.lock", [enc.encode("b")]))).toBe(true);
      expect(await files.exists("/y.lock")).toBe(true);
    });

    it("createExclusive on a taken path returns false", async () => {
      expect(
        await underLock(() => files.createExclusive("/taken.lock", [enc.encode("b")]), true),
      ).toBe(false);
    });

    it("write completes", async () => {
      await underLock(() => files.write("/new/w.txt", [enc.encode("w")]));
      expect((await files.stats("/new/w.txt"))?.kind).toBe("file");
    });

    it("mkdir completes", async () => {
      await underLock(() => files.mkdir("/made/deep"));
      expect((await files.stats("/made/deep"))?.kind).toBe("directory");
    });

    it("remove completes", async () => {
      expect(await underLock(() => files.remove("/old"))).toBe(true);
      expect(await files.exists("/old/f.txt")).toBe(false);
    });
  });
}
