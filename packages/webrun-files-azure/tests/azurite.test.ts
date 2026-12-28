/**
 * AzureBlobFilesApi against Azurite, Microsoft's emulator of the Blob service, run in a process of
 * its own on a free port, in memory: no Docker and no account.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { MoveIncompleteError, readText, writeText } from "@statewalker/webrun-files";
import {
  collectGenerator,
  createBigFilesApiTests,
  createFilesApiTests,
  toBytes,
} from "@statewalker/webrun-files-tests";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type AzureBlobCredentials, AzureBlobError, AzureBlobFilesApi } from "../src/index.js";

// The emulator's one account, the same everywhere (public in Microsoft's documentation).
const account = "devstoreaccount1";
const accountKey =
  "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw=="; // gitleaks:allow
const container = "files";

let server: ChildProcess;
let endpoint = "";
let folders = 0;

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

/** An account SAS for everything, valid for an hour, signed as the portal does. */
function sasToken(): string {
  const expiry = `${new Date(Date.now() + 3_600_000).toISOString().slice(0, 19)}Z`;
  const [permissions, services, types, version] = ["rwdlac", "b", "sco", "2021-12-02"];
  const text = [
    account,
    permissions,
    services,
    types,
    "",
    expiry,
    "",
    "https,http",
    version,
    "",
    "",
  ];
  const sig = createHmac("sha256", Buffer.from(accountKey, "base64"))
    .update(text.join("\n"))
    .digest("base64");
  return `?${new URLSearchParams({ sv: version, ss: services, srt: types, sp: permissions, se: expiry, spr: "https,http", sig })}`;
}

const open = (prefix: string, credentials: AzureBlobCredentials = { accountKey }, more = {}) =>
  new AzureBlobFilesApi({ account, container, credentials, endpoint, prefix, ...more });

beforeAll(async () => {
  const port = await freePort();
  endpoint = `http://127.0.0.1:${port}/${account}`;
  const require = createRequire(import.meta.url);
  const main = require.resolve("azurite/dist/src/blob/main.js");
  server = spawn(
    process.execPath,
    [main, "--inMemoryPersistence", "--silent", "--disableTelemetry", "--blobPort", String(port)],
    { stdio: "ignore" },
  );
  // Create Container, signed with the SAS; repeated until the emulator answers.
  for (let tries = 0; ; tries++) {
    const created = await fetch(`${endpoint}/${container}${sasToken()}&restype=container`, {
      method: "PUT",
      headers: { "x-ms-version": "2021-12-02" },
    }).catch(() => undefined);
    if (created?.status === 201) return;
    if (tries > 100) throw new Error(`Azurite did not start: ${created?.status}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}, 30_000);

afterAll(() => {
  server?.kill();
});

for (const [name, credentials] of [
  ["account key", () => ({ accountKey })],
  ["SAS", () => ({ sasToken: sasToken() })],
] as const)
  createFilesApiTests(`AzureBlobFilesApi, ${name}`, async () => {
    const prefix = `suite-${folders++}`;
    return {
      api: open(prefix, credentials()),
      openSecond: async () => ({ api: open(prefix, credentials()) }),
    };
  });

createBigFilesApiTests("AzureBlobFilesApi", async () => ({ api: open("big") }), {
  size: 20 * 1024 * 1024,
});

describe("AzureBlobFilesApi", () => {
  it("keeps to its prefix", async () => {
    await writeText(open("one"), "/a.txt", "one");
    await writeText(open("one-more"), "/a.txt", "other");
    expect(await readText(open(""), "/one/a.txt")).toBe("one");
    expect(await open("one").remove("/")).toBe(true);
    expect(await readText(open("one-more"), "/a.txt")).toBe("other");
  });

  it("writes an empty file for no chunks", async () => {
    const files = open("empty");
    await files.write("/a.txt", []);
    expect(await files.stats("/a.txt")).toMatchObject({ kind: "file", size: 0 });
  });

  it("keeps an empty directory, listed once with its files, and through copy and move", async () => {
    const files = open("dirs");
    await files.mkdir("/d/empty");
    await files.mkdir("/d/full");
    await writeText(files, "/d/full/a.txt", "a");
    const names = async (dir: string) =>
      (await collectGenerator(files.list(dir, { recursive: true }))).map(
        (e) => `${e.kind} ${e.path}`,
      );
    expect(await names("/d")).toEqual([
      "directory /d/empty",
      "directory /d/full",
      "file /d/full/a.txt",
    ]);
    expect(await files.move("/d", "/e")).toBe(true);
    expect(await files.exists("/d")).toBe(false);
    expect(await names("/e")).toEqual([
      "directory /e/empty",
      "directory /e/full",
      "file /e/full/a.txt",
    ]);
  });

  it("refuses to make a directory where a file is", async () => {
    const files = open("clash");
    await writeText(files, "/a", "a");
    await expect(files.mkdir("/a")).rejects.toThrow("a file is there");
    expect(await readText(files, "/a")).toBe("a");
  });

  it("moves nothing onto a directory that has files, onto another kind, or into itself", async () => {
    const files = open("moves");
    await writeText(files, "/a/x", "x");
    await writeText(files, "/b/y", "y");
    await writeText(files, "/f", "f");
    expect(await files.move("/a", "/b")).toBe(false);
    expect(await files.move("/f", "/b")).toBe(false);
    expect(await files.move("/a", "/f")).toBe(false);
    expect(await files.move("/a", "/a/c")).toBe(false);
    expect(await readText(files, "/a/x")).toBe("x");
    expect(await readText(files, "/f")).toBe("f");
  });

  it("moves and removes a file without the blobs its name is a prefix of", async () => {
    const files = open("shared-name");
    await writeText(files, "/docs/x", "x");
    await writeText(files, "/docs", "file");
    expect(await files.move("/docs", "/y")).toBe(true);
    expect(await readText(files, "/y")).toBe("file");
    expect(await readText(files, "/docs/x")).toBe("x");
    await writeText(files, "/docs", "file");
    expect(await files.remove("/docs")).toBe(true);
    expect(await readText(files, "/docs/x")).toBe("x");
    await expect(files.copy("/y", "/docs")).rejects.toThrow("it is a directory");
  });

  it("does so when the answers to the deletion are lost", async () => {
    let lost = 0;
    // Each deletion is done; the first `lost` answers to one never arrive.
    const losing = (async (url: URL, init?: RequestInit) => {
      const response = await fetch(url, init);
      if (init?.method === "DELETE" && lost-- > 0) throw new TypeError("connection reset");
      return response;
    }) as typeof fetch;
    const files = open("lost", undefined, { fetch: losing });
    await writeText(files, "/docs/x", "x");
    for (const work of [() => files.move("/docs", "/y"), () => files.remove("/docs")]) {
      await writeText(files, "/docs", "file");
      lost = 1;
      expect(await work()).toBe(true);
      expect(await readText(files, "/docs/x")).toBe("x");
    }
    await writeText(files, "/docs", "file");
    lost = 4; // every attempt
    expect(await files.move("/docs", "/y")).toBe(true);
    expect(await readText(files, "/docs/x")).toBe("x");
  });

  it("says the move of a file is incomplete when its source could not be deleted", async () => {
    const refusing = (async (url: URL, init?: RequestInit) =>
      init?.method === "DELETE"
        ? new Response(null, { status: 403 })
        : fetch(url, init)) as typeof fetch;
    const files = open("refused", undefined, { fetch: refusing });
    await writeText(files, "/a", "a");
    await expect(files.move("/a", "/b")).rejects.toBeInstanceOf(MoveIncompleteError);
    expect(await readText(files, "/a")).toBe("a");
    expect(await readText(files, "/b")).toBe("a");
  });

  it("moves and removes a directory another tool marked with a trailing slash", async () => {
    const files = open("slash");
    const mark = async (name: string) => {
      const response = await fetch(`${endpoint}/${container}/slash/${name}/${sasToken()}`, {
        method: "PUT",
        headers: { "x-ms-version": "2021-12-02", "x-ms-blob-type": "BlockBlob" },
      });
      expect(response.status).toBe(201);
    };
    await mark("docs");
    await writeText(files, "/docs/a", "a");
    expect(await files.move("/docs", "/z")).toBe(true);
    expect(await files.exists("/docs")).toBe(false);
    expect(await readText(files, "/z/a")).toBe("a");
    await mark("empty");
    expect(await files.remove("/empty")).toBe(true);
    expect(await files.exists("/empty")).toBe(false);
  });

  it("copies and removes directories of several listing pages' worth of names", async () => {
    const files = open("many");
    const names = Array.from({ length: 40 }, (_, i) => `/d/${i} & <${i}>.txt`);
    for (const name of names) await files.write(name, [toBytes(name)]);
    expect(await files.copy("/d", "/d/copy")).toBe(true);
    expect(await collectGenerator(files.list("/d/copy"))).toHaveLength(40);
    expect(await readText(files, "/d/copy/7 & <7>.txt")).toBe("/d/7 & <7>.txt");
    expect(await files.remove("/d")).toBe(true);
    expect(await files.exists("/d")).toBe(false);
  });

  it("creates exclusively through blocks: one of two writers wins", async () => {
    const files = [1, 2].map(() => open("blocks", undefined, { blockSize: 1000 }));
    const results = await Promise.all(
      files.map((f, i) => f.createExclusive("/big.lock", [new Uint8Array(5500).fill(i + 1)])),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    const chunks = await collectGenerator((files[0] as AzureBlobFilesApi).read("/big.lock"));
    const bytes = Buffer.concat(chunks);
    expect(bytes.length).toBe(5500);
    expect(new Set(bytes)).toEqual(new Set([results[0] ? 1 : 2]));
  });

  it("says why it is refused: a wrong key, a missing container", async () => {
    const refusal = (files: AzureBlobFilesApi) => files.exists("/a").catch((e: unknown) => e);
    const wrongKey = await refusal(open("", { accountKey: btoa("wrong") }));
    expect(wrongKey).toBeInstanceOf(AzureBlobError);
    expect(wrongKey).toMatchObject({ status: 403, code: "AuthorizationFailure" });
    expect(await refusal(open("", undefined, { container: "missing" }))).toMatchObject({
      status: 404,
      code: "ContainerNotFound",
    });
  });
});
