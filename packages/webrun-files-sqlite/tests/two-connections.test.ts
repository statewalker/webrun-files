/**
 * `createExclusive` raced across two connections to one database file, as two processes
 * over one file would race it. The in-memory databases of the conformance runs can't be
 * shared, so these runs open a file in a temporary directory.
 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Db } from "@statewalker/db-api";
import { newNodeSqliteDb } from "@statewalker/db-sqlite-node";
import type { FilesApi } from "@statewalker/webrun-files";
import { createCreateExclusiveTests } from "@statewalker/webrun-files-tests";
import { SqlarFilesApi, SqliteFilesApi } from "../src/index.js";

function overOneFile(open: (db: Db) => Promise<FilesApi>) {
  return async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "webrun-files-sqlite-"));
    const file = path.join(dir, "files.db");
    const db = await newNodeSqliteDb({ path: file });
    const api = await open(db);
    return {
      api,
      openSecond: async () => {
        const otherDb = await newNodeSqliteDb({ path: file });
        return { api: await open(otherDb), cleanup: async () => otherDb.close() };
      },
      cleanup: async () => {
        await db.close();
        await fs.rm(dir, { recursive: true, force: true });
      },
    };
  };
}

createCreateExclusiveTests(
  "SqlarFilesApi (node:sqlite file, two connections)",
  overOneFile(async (db) => {
    const files = new SqlarFilesApi(db);
    await files.init();
    return files;
  }),
);

createCreateExclusiveTests(
  "SqliteFilesApi (node:sqlite file, two connections)",
  overOneFile(async (db) => {
    const files = new SqliteFilesApi(db);
    await files.init();
    return files;
  }),
);
