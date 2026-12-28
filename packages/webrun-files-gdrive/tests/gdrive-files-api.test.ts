import { readText, writeText } from "@statewalker/webrun-files";
import {
  collectGenerator,
  createBigFilesApiTests,
  createFilesApiTests,
  toBytes,
} from "@statewalker/webrun-files-tests";
import { describe, expect, it } from "vitest";
import { GDriveError, GDriveFilesApi, type GDriveFilesApiOptions } from "../src/index.js";
import { FakeDrive, type FakeItem, refuse } from "./fake-drive.js";

const UNIT = 256 * 1024;
const FOLDER = "application/vnd.google-apps.folder";

const open = (drive: FakeDrive, more: Partial<GDriveFilesApiOptions> = {}) =>
  new GDriveFilesApi({ token: () => "token", fetch: drive.fetch, retryDelayMs: 1, ...more });

createFilesApiTests("GDriveFilesApi", async () => ({ api: open(new FakeDrive()) }));
createBigFilesApiTests(
  "GDriveFilesApi",
  async () => ({ api: open(new FakeDrive(), { blockSize: UNIT }) }),
  { size: 10 * 1024 * 1024 },
);

/** The items of a name still in the drive. */
const named = (drive: FakeDrive, name: string): FakeItem[] =>
  [...drive.items.values()].filter((i) => i.name === name && !i.trashed);

const names = async (files: GDriveFilesApi, dir = "/") =>
  (await collectGenerator(files.list(dir, { recursive: true }))).map((e) => e.path);

describe("GDriveFilesApi", () => {
  it("has no createExclusive: Drive can't promise it", () => {
    expect("createExclusive" in open(new FakeDrive())).toBe(false);
  });

  it("keeps to its folder", async () => {
    const drive = new FakeDrive();
    const { id } = drive.add({ name: "team", mimeType: FOLDER });
    await writeText(open(drive, { folderId: id }), "/docs/a.txt", "a");
    expect(await names(open(drive))).toEqual(["/team", "/team/docs", "/team/docs/a.txt"]);
    expect(await open(drive, { folderId: id }).remove("/")).toBe(true);
    expect(await names(open(drive))).toEqual(["/team"]);
  });

  it("writes into the file that is there, and creates each new name once", async () => {
    const drive = new FakeDrive();
    const files = open(drive);
    await Promise.all(
      Array.from({ length: 6 }, (_, i) => writeText(files, `/new/dir/${i % 2}.txt`, `${i}`)),
    );
    expect(named(drive, "new")).toHaveLength(1);
    expect(named(drive, "dir")).toHaveLength(1);
    expect(named(drive, "0.txt")).toHaveLength(1);
    const [before] = named(drive, "1.txt");
    await writeText(files, "/new/dir/1.txt", "again");
    expect(named(drive, "1.txt").map((i) => i.id)).toEqual([before?.id]);
    expect(await readText(files, "/new/dir/1.txt")).toBe("again");
  });

  it("of two files with one name shows the latest, and removes both", async () => {
    const drive = new FakeDrive();
    drive.add({ name: "a.txt", data: toBytes("old") });
    drive.add({ name: "a.txt", data: toBytes("new") });
    const files = open(drive);
    expect(await names(files)).toEqual(["/a.txt"]);
    expect(await readText(files, "/a.txt")).toBe("new");
    expect(await files.remove("/a.txt")).toBe(true);
    expect(await files.exists("/a.txt")).toBe(false);
  });

  it("tells names apart by case, and finds names with quotes, backslashes and slashes", async () => {
    const drive = new FakeDrive();
    drive.add({ name: "this/that", data: toBytes("slash") });
    const files = open(drive);
    await writeText(files, "/Read.me", "upper");
    expect(await files.exists("/read.me")).toBe(false);
    await writeText(files, "/it's a \\ name", "quoted");
    expect(await readText(files, "/it's a \\ name")).toBe("quoted");
    expect(await readText(files, "/this／that")).toBe("slash");
    expect(await names(files)).toContain("/this／that");
  });

  it("leaves Google's own documents and shortcuts out", async () => {
    const drive = new FakeDrive();
    drive.add({ name: "Report", mimeType: "application/vnd.google-apps.document" });
    drive.add({ name: "Link", mimeType: "application/vnd.google-apps.shortcut" });
    drive.add({ name: "a.pdf", mimeType: "application/pdf" });
    expect(await names(open(drive))).toEqual(["/a.pdf"]);
    expect(await open(drive).exists("/Report")).toBe(false);
  });

  it("lists a folder of several pages", async () => {
    const drive = new FakeDrive();
    drive.pageSize = 7;
    for (let i = 0; i < 30; i++) drive.add({ name: `f${i}` });
    expect(await names(open(drive))).toHaveLength(30);
  });

  it("removes into the trash", async () => {
    const drive = new FakeDrive();
    const files = open(drive);
    await writeText(files, "/d/a.txt", "a");
    await files.remove("/d");
    expect([...drive.items.values()].map((i) => [i.name, i.trashed])).toEqual([
      ["d", true],
      ["a.txt", false],
    ]);
    expect(await names(files)).toEqual([]);
    // the folder's id is forgotten with it
    await writeText(files, "/d/b.txt", "b");
    expect(await names(files)).toEqual(["/d", "/d/b.txt"]);
  });

  it("moves a folder in one change, and only where the target allows it", async () => {
    const drive = new FakeDrive();
    const files = open(drive);
    await writeText(files, "/a/deep/x", "x");
    await writeText(files, "/b/y", "y");
    await writeText(files, "/f", "f");
    for (const [from, to] of [
      ["/a", "/b"],
      ["/f", "/b"],
      ["/a", "/f"],
      ["/a", "/a/c"],
    ] as const)
      expect(await files.move(from, to), `${from} to ${to}`).toBe(false);
    drive.calls.length = 0;
    expect(await files.move("/a", "/c/moved")).toBe(true);
    expect(drive.calls.filter((c) => c.startsWith("PATCH"))).toHaveLength(1);
    expect(await readText(files, "/c/moved/deep/x")).toBe("x");
    expect(await files.exists("/a")).toBe(false);
  });

  it("replaces no folder that holds anything, hidden documents and namesakes included", async () => {
    const drive = new FakeDrive();
    const files = open(drive);
    await files.mkdir("/a/Notes");
    const notes = drive.add({ name: "Notes", mimeType: FOLDER });
    drive.add({ name: "Doc", mimeType: "application/vnd.google-apps.document", parent: notes.id });
    expect(await files.move("/a/Notes", "/Notes")).toBe(false);
    const full = drive.add({ name: "R", mimeType: FOLDER });
    drive.add({ name: "real.txt", parent: full.id });
    drive.add({ name: "R", mimeType: FOLDER });
    expect(await files.move("/a/Notes", "/R")).toBe(false);
    const mixed = drive.add({ name: "M" });
    drive.add({ name: "M", mimeType: FOLDER });
    expect(await files.move("/a/Notes", "/M")).toBe(false);
    expect([notes, full, mixed].map((i) => i.trashed)).toEqual([false, false, false]);
  });

  it("moves the latest of several files with one name, and no folder of several", async () => {
    const drive = new FakeDrive();
    const files = open(drive);
    drive.add({ name: "x", data: toBytes("old") });
    drive.add({ name: "x", data: toBytes("new") });
    expect(await files.move("/x", "/y")).toBe(true);
    expect(await readText(files, "/y")).toBe("new");
    expect(await files.exists("/x")).toBe(false);
    drive.add({ name: "d", mimeType: FOLDER });
    drive.add({ name: "d", mimeType: FOLDER });
    await expect(files.move("/d", "/e")).rejects.toThrow("several items of that name");
    expect(named(drive, "d")).toHaveLength(2);
  });

  it("sends more than 5 MB as a resumable upload, whatever the block size", async () => {
    const drive = new FakeDrive();
    const files = open(drive);
    await files.write("/big", [new Uint8Array(6_000_000)]);
    expect(await files.stats("/big")).toMatchObject({ size: 6_000_000 });
    expect(drive.sessions.size).toBe(1);
  });

  it("copies a folder into itself without end", async () => {
    const files = open(new FakeDrive());
    await writeText(files, "/a/x", "x");
    expect(await files.copy("/a", "/a/copy")).toBe(true);
    expect(await names(files)).toEqual(["/a", "/a/copy", "/a/copy/x", "/a/x"]);
  });

  it("refuses to write over a folder, or to make one where a file is", async () => {
    const files = open(new FakeDrive());
    await writeText(files, "/f", "f");
    await files.mkdir("/d");
    await expect(writeText(files, "/d", "x")).rejects.toThrow("it is a directory");
    await expect(files.mkdir("/f")).rejects.toThrow("a file is there");
    await expect(writeText(files, "/f/x", "x")).rejects.toThrow("a file is there");
  });
});

describe("uploads in blocks", () => {
  const content = Uint8Array.from({ length: 3 * UNIT + 5 }, (_, i) => i % 251);
  const read = async (files: GDriveFilesApi) =>
    Buffer.concat(await collectGenerator(files.read("/big"))).equals(content);

  it("sends again what Drive did not keep", async () => {
    const drive = new FakeDrive();
    drive.keepOnly = 1000;
    const files = open(drive, { blockSize: UNIT });
    await files.write("/big", [content]);
    expect(await read(files)).toBe(true);
  });

  it("ends exactly at a block, new and over an existing file", async () => {
    const drive = new FakeDrive();
    const files = open(drive, { blockSize: UNIT });
    for (const size of [2 * UNIT, 3 * UNIT]) {
      await files.write("/exact", [new Uint8Array(size)]);
      expect(await files.stats("/exact")).toMatchObject({ size });
    }
    expect(named(drive, "exact")).toHaveLength(1);
  });

  it("goes on after a passing failure in the middle", async () => {
    const drive = new FakeDrive();
    const files = open(drive, { blockSize: UNIT });
    async function* broken() {
      yield content.subarray(0, UNIT);
      yield content.subarray(UNIT, 2 * UNIT + 1);
      drive.failures.push(refuse(503, "backendError"), new TypeError("fetch failed"));
      yield content.subarray(2 * UNIT + 1);
    }
    await files.write("/big", broken());
    expect(await read(files)).toBe(true);
  });

  it("goes on when a block arrived but its answer was lost", async () => {
    const drive = new FakeDrive();
    let lost = 0;
    const fetchLosing = (async (input: string | URL, init?: RequestInit) => {
      const response = await drive.fetch(input, init);
      if (String(input).includes("/session") && init?.method === "PUT" && lost++ % 2 === 0)
        throw new TypeError("connection reset");
      return response;
    }) as typeof fetch;
    const files = open(drive, { blockSize: UNIT, fetch: fetchLosing });
    await files.write("/big", [content]);
    expect(await read(files)).toBe(true);
    expect(named(drive, "big")).toHaveLength(1);
  });

  it("leaves the old content, and no session, when the source fails", async () => {
    const drive = new FakeDrive();
    const files = open(drive, { blockSize: UNIT });
    await writeText(files, "/big", "old");
    async function* failing() {
      yield content;
      throw new Error("source failed");
    }
    await expect(files.write("/big", failing())).rejects.toThrow("source failed");
    expect(await readText(files, "/big")).toBe("old");
    expect(drive.sessions.size).toBe(0);
  });
});

describe("requests", () => {
  it("slows down when asked to, a new file included", async () => {
    const drive = new FakeDrive();
    const files = open(drive);
    await files.exists("/a");
    drive.failures.push(refuse(403, "userRateLimitExceeded"), refuse(429, "rateLimitExceeded"));
    await writeText(files, "/a", "a");
    expect(await readText(files, "/a")).toBe("a");
  });

  it("does not repeat a create that may have happened", async () => {
    const drive = new FakeDrive();
    const failing = (async (input: string | URL, init?: RequestInit) => {
      const response = await drive.fetch(input, init);
      return init?.method === "POST" ? refuse(500, "backendError") : response;
    }) as typeof fetch;
    await expect(open(drive, { fetch: failing }).mkdir("/d")).rejects.toBeInstanceOf(GDriveError);
    expect(named(drive, "d")).toHaveLength(1);
  });

  it("asks for a new token once when Google refuses the one it has", async () => {
    const drive = new FakeDrive();
    drive.tokens.add("second");
    const asked: boolean[] = [];
    const token = ({ renew = false } = {}) => {
      asked.push(renew);
      return renew ? "second" : "first";
    };
    expect(await open(drive, { token }).exists("/a")).toBe(false);
    expect(asked).toEqual([false, true]);
    drive.tokens.clear();
    drive.tokens.add("third");
    await expect(open(drive, { token }).exists("/a")).rejects.toMatchObject({ status: 401 });
  });

  it("says why it is refused", async () => {
    const drive = new FakeDrive();
    drive.failures.push(refuse(403, "storageQuotaExceeded"));
    await expect(open(drive).exists("/a")).rejects.toMatchObject({
      status: 403,
      reason: "storageQuotaExceeded",
    });
  });
});
