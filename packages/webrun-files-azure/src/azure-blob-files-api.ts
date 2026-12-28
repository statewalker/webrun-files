/**
 * Azure Blob Storage implementation of FilesApi: a container, or a folder in it, over the Blob
 * service's REST API.
 */

import type {
  FileInfo,
  FileStats,
  FilesApi,
  ListOptions,
  ReadOptions,
} from "@statewalker/webrun-files";
import {
  listInPathOrder,
  MoveIncompleteError,
  normalizePath,
  removeMovedSource,
} from "@statewalker/webrun-files";
import { blocksOf } from "./blocks.js";
import { type BlobEntry, type BlobPage, parseListing } from "./listing.js";
import { type AzureBlobCredentials, AzureBlobError, Requester } from "./requests.js";

export { type AzureBlobCredentials, AzureBlobError };

/** One Put Blob up to this size; larger content is sent as blocks of it. */
const DEFAULT_BLOCK_SIZE = 8 * 1024 * 1024;

/** Requests at once while a directory is copied or removed. */
const PARALLEL = 8;

/** The metadata that makes an empty blob a directory: what Azure's own tools (Storage Explorer,
 * the Hadoop drivers) write and read, and what an account with a hierarchical namespace reports
 * for its directories. */
const FOLDER = "x-ms-meta-hdi_isfolder";

export interface AzureBlobFilesApiOptions {
  /** The storage account's name. */
  account: string;
  /** The container; it must exist. */
  container: string;
  credentials: AzureBlobCredentials;
  /** A folder in the container that acts as the root ("team/docs"). */
  prefix?: string;
  /** The Blob service's URL; `https://<account>.blob.core.windows.net` when absent. For another
   * cloud, a custom domain, or an emulator (`http://127.0.0.1:10000/devstoreaccount1`). */
  endpoint?: string;
  /** Bytes per block of a large upload, and the most a write holds in memory; 8 MiB. */
  blockSize?: number;
  /** The `fetch` to use; the global one when absent. */
  fetch?: typeof fetch;
}

type Content = Iterable<Uint8Array> | AsyncIterable<Uint8Array>;

export class AzureBlobFilesApi implements FilesApi {
  readonly #requests: Requester;
  readonly #prefix: string;
  readonly #blockSize: number;

  constructor(options: AzureBlobFilesApiOptions) {
    this.#requests = new Requester(options);
    this.#prefix = normalizePath(options.prefix ?? "").slice(1);
    this.#blockSize = options.blockSize ?? DEFAULT_BLOCK_SIZE;
  }

  /** The blob's name of a normalized path; the root's is the prefix. */
  #nameOf(path: string): string {
    return [this.#prefix, path.slice(1)].filter(Boolean).join("/");
  }

  /** What the names of everything under a normalized path start with; "" for a whole container. */
  #under(path: string): string {
    const name = this.#nameOf(path);
    return name && `${name}/`;
  }

  async *read(path: string, options: ReadOptions = {}): AsyncGenerator<Uint8Array> {
    const { start = 0, length, signal } = options;
    const normal = normalizePath(path);
    if (length === 0 || normal === "/") return;
    const range = `bytes=${start}-${length === undefined ? "" : start + length - 1}`;
    const response = await this.#requests.send(
      {
        method: "GET",
        blob: this.#nameOf(normal),
        // of an empty blob every range is refused (416): asked for only when needed
        ...(start > 0 || length !== undefined ? { headers: { "x-ms-range": range } } : {}),
        ...(signal ? { signal } : {}),
      },
      [404, 416],
    );
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404) await this.#checkContainer(response);
      return;
    }
    if (!response.body) return;
    const reader = response.body.getReader();
    let done = false;
    try {
      for (;;) {
        const next = await reader.read();
        done = next.done;
        if (next.done) return;
        yield next.value;
      }
    } finally {
      if (!done) await reader.cancel().catch(() => {});
    }
  }

  /** A 404 because the container is missing is a wrong configuration, not a missing file. */
  async #checkContainer(response: Response): Promise<void> {
    if (response.headers.get("x-ms-error-code") === "ContainerNotFound")
      throw new AzureBlobError(
        404,
        "ContainerNotFound",
        "Azure Blob: the container does not exist",
      );
  }

  async write(path: string, content: Content): Promise<void> {
    await this.#upload(this.#fileName(path), content, false);
  }

  /**
   * The request that makes the blob visible carries `If-None-Match: *`: the service creates it
   * only if no blob has the name, so every client of the container is excluded. A directory that
   * exists only as the prefix of other names is turned away by a check before the upload; one
   * created at the same moment is not. A failing source leaves no blob.
   */
  async createExclusive(path: string, content: Content): Promise<boolean> {
    if (await this.stats(path)) return false;
    return this.#upload(this.#fileName(path), content, true);
  }

  #fileName(path: string): string {
    const normal = normalizePath(path);
    if (normal === "/") throw new Error("Cannot write to the root: it is a directory");
    return this.#nameOf(normal);
  }

  /** Uploads `content` as `blob`; false when `exclusive` and the blob exists. */
  async #upload(blob: string, content: Content, exclusive: boolean): Promise<boolean> {
    const condition: Record<string, string> = exclusive ? { "if-none-match": "*" } : {};
    // Block ids of one blob must have one length; the random part keeps two writers' blocks apart.
    const upload = crypto.randomUUID();
    const ids: string[] = [];
    try {
      for await (const { data, last } of blocksOf(content, this.#blockSize)) {
        if (last && ids.length === 0) {
          await this.#requests.send({
            method: "PUT",
            blob,
            headers: { "x-ms-blob-type": "BlockBlob", ...condition },
            body: data,
            once: exclusive,
          });
          return true;
        }
        const id = btoa(`${upload}-${String(ids.length).padStart(6, "0")}`);
        await this.#requests.send({
          method: "PUT",
          blob,
          query: { comp: "block", blockid: id },
          body: data,
        });
        ids.push(id);
      }
      const list = ids.map((id) => `<Latest>${id}</Latest>`).join("");
      await this.#requests.send({
        method: "PUT",
        blob,
        query: { comp: "blocklist" },
        headers: condition,
        body: new TextEncoder().encode(
          `<?xml version="1.0" encoding="utf-8"?><BlockList>${list}</BlockList>`,
        ),
        once: exclusive,
      });
      return true;
    } catch (error) {
      if (!exclusive || !(error instanceof AzureBlobError)) throw error;
      if (isTaken(error)) return false;
      // Another writer's commit drops the blocks sent so far: it won, if its blob is there.
      if (error.code === "InvalidBlockList" && (await this.#head(blob))) return false;
      throw error;
    }
  }

  async mkdir(path: string): Promise<void> {
    const normal = normalizePath(path);
    if (normal === "/") return;
    const blob = this.#nameOf(normal);
    try {
      await this.#requests.send({
        method: "PUT",
        blob,
        headers: { "x-ms-blob-type": "BlockBlob", [FOLDER]: "true", "if-none-match": "*" },
        body: new Uint8Array(0),
      });
    } catch (error) {
      if (!(error instanceof AzureBlobError && isTaken(error))) throw error;
      if ((await this.#head(blob))?.kind === "file")
        throw new Error(`Cannot create the directory ${normal}: a file is there`);
    }
  }

  /** One page of names starting with `prefix`, grouped by directory when `delimited`. */
  async #page(
    prefix: string,
    o: { delimited?: boolean; marker?: string; max?: number },
  ): Promise<BlobPage> {
    const response = await this.#requests.send({
      method: "GET",
      query: {
        restype: "container",
        comp: "list",
        include: "metadata",
        ...(prefix ? { prefix } : {}),
        ...(o.delimited ? { delimiter: "/" } : {}),
        ...(o.marker ? { marker: o.marker } : {}),
        ...(o.max ? { maxresults: String(o.max) } : {}),
      },
    });
    return parseListing(await response.text());
  }

  async *#pages(prefix: string, o: { delimited?: boolean; max?: number }) {
    let marker = "";
    do {
      const page = await this.#page(prefix, { ...o, marker });
      yield page;
      marker = page.next;
    } while (marker);
  }

  /** Every blob under a normalized path, directory markers included, among them the "docs/" some
   * tools keep an empty directory with. */
  async #allUnder(path: string): Promise<BlobEntry[]> {
    const under = this.#under(path);
    const found: BlobEntry[] = [];
    for await (const { blobs } of this.#pages(under, {})) found.push(...blobs);
    return found;
  }

  /**
   * One delimited listing per directory, each held in memory while it is sorted: the service's own
   * recursive order is not the FilesApi's in an account with a hierarchical namespace.
   */
  async *list(path: string, options?: ListOptions): AsyncGenerator<FileInfo> {
    yield* listInPathOrder(normalizePath(path), (dir) => this.#children(dir), options);
  }

  async #children(dir: string): Promise<Iterable<FileInfo>> {
    const under = this.#under(dir);
    const parent = dir === "/" ? "" : dir;
    const entries = new Map<string, FileInfo>();
    const add = (name: string, stats: FileStats) => {
      // a file wins over the directory of the same name, as in `stats`
      if (name && !(entries.get(name)?.kind === "file"))
        entries.set(name, { name, path: `${parent}/${name}`, ...stats });
    };
    for await (const { blobs, prefixes } of this.#pages(under, { delimited: true })) {
      for (const name of prefixes) add(name.slice(under.length, -1), { kind: "directory" });
      for (const { name, directory, size, lastModified } of blobs)
        add(
          name.slice(under.length),
          directory ? { kind: "directory" } : { kind: "file", size, lastModified },
        );
    }
    return entries.values();
  }

  /** The stats of the blob itself, not of the names under it. */
  async #head(blob: string): Promise<FileStats | undefined> {
    const response = await this.#requests.send({ method: "HEAD", blob }, [404]);
    if (response.status === 404) {
      await this.#checkContainer(response);
      return undefined;
    }
    const { headers } = response;
    if (headers.get(FOLDER) === "true" || headers.get("x-ms-resource-type") === "directory")
      return { kind: "directory" };
    return {
      kind: "file",
      size: Number(headers.get("content-length")),
      lastModified: Date.parse(headers.get("last-modified") ?? ""),
    };
  }

  async stats(path: string): Promise<FileStats | undefined> {
    const normal = normalizePath(path);
    if (normal === "/") return { kind: "directory" };
    const own = await this.#head(this.#nameOf(normal));
    if (own) return own;
    // a page may be empty and still have a next one
    for await (const { blobs } of this.#pages(this.#under(normal), { max: 1 }))
      if (blobs.length > 0) return { kind: "directory" };
    return undefined;
  }

  async exists(path: string): Promise<boolean> {
    return (await this.stats(path)) !== undefined;
  }

  async remove(path: string): Promise<boolean> {
    const normal = normalizePath(path);
    // A file may share its name with a prefix of others: those are not its content, and stay.
    if (normal !== "/" && (await this.#head(this.#nameOf(normal)))?.kind === "file") {
      // A 404 here is a deletion whose answer was lost: the file was there.
      await this.#delete(this.#nameOf(normal));
      return true;
    }
    const under = await this.#allUnder(normal);
    await parallel(
      under.filter((b) => !b.directory),
      (b) => this.#delete(b.name),
    );
    // With a hierarchical namespace a directory must be empty: the deepest first.
    const directories = under.filter((b) => b.directory).sort((a, b) => depth(b) - depth(a));
    for (const { name } of directories) await this.#delete(name);
    const own = normal !== "/" && (await this.#delete(this.#nameOf(normal)));
    return own || under.length > 0;
  }

  async #delete(blob: string): Promise<boolean> {
    // a blob with snapshots is only deleted with them
    const response = await this.#requests.send(
      { method: "DELETE", blob, headers: { "x-ms-delete-snapshots": "include" } },
      [404],
    );
    if (response.status === 404) await this.#checkContainer(response);
    return response.ok;
  }

  /** Not atomic: Blob Storage has no rename, so this is `copy`, then `remove`. */
  async move(source: string, target: string): Promise<boolean> {
    const from = normalizePath(source);
    const to = normalizePath(target);
    const [moved, there] = await Promise.all([this.stats(from), this.stats(to)]);
    if (!moved || from === "/") return false;
    if (from === to) return true;
    if (to === "/" || to.startsWith(`${from}/`)) return false;
    if (there && there.kind !== moved.kind) return false;
    if (there?.kind === "directory") for await (const _ of this.list(to)) return false;
    if (!(await this.copy(from, to))) return false;
    if (moved.kind === "directory") {
      await removeMovedSource(this, from, to);
      return true;
    }
    // The blob itself, not the path: once it is gone the path may be a directory of other blobs,
    // which a second `remove` would take with it.
    try {
      await this.#delete(this.#nameOf(from));
    } catch (cause) {
      // Only the answers may have been lost. Said to be incomplete, the move would have its caller
      // remove `from`, which by then is that directory.
      const left = await this.#head(this.#nameOf(from)).catch(() => true);
      if (left) throw new MoveIncompleteError(from, to, { cause });
    }
    return true;
  }

  async copy(source: string, target: string): Promise<boolean> {
    const from = normalizePath(source);
    const to = normalizePath(target);
    const stats = await this.stats(from);
    if (!stats) return false;
    if (from === to) return true;
    if (stats.kind === "file") {
      if ((await this.stats(to))?.kind === "directory")
        throw new Error(`Cannot copy a file to ${to}: it is a directory`);
      await this.#copyBlob(this.#nameOf(from), this.#fileName(to));
      return true;
    }
    // listed whole before the first copy: the target may be inside the source
    const [under, targetUnder] = [this.#under(from), this.#under(to)];
    const entries = (await this.#allUnder(from)).filter(({ name }) => name !== under);
    await this.mkdir(to);
    await parallel(entries, async ({ name, directory }) => {
      const relative = name.slice(under.length);
      if (directory) await this.mkdir(`${to}/${relative}`);
      else await this.#copyBlob(name, targetUnder + relative);
    });
    return true;
  }

  /** A copy inside the service, waited for (within an account it is mostly done at once). */
  async #copyBlob(source: string, target: string): Promise<void> {
    let response = await this.#requests.send({
      method: "PUT",
      blob: target,
      headers: { "x-ms-copy-source": this.#requests.url(source).href },
    });
    for (let wait = 100; ; wait = Math.min(wait * 2, 5000)) {
      const status = response.headers.get("x-ms-copy-status");
      if (status === "success" || status === null) return;
      if (status !== "pending")
        throw new Error(`Azure Blob: the copy of ${source} to ${target} ${status}`);
      await new Promise((resolve) => setTimeout(resolve, wait));
      response = await this.#requests.send({ method: "HEAD", blob: target });
    }
  }
}

const depth = ({ name }: BlobEntry) => name.split("/").length;

/** A conditional create was refused because the blob is there. */
const isTaken = ({ status, code }: AzureBlobError) =>
  status === 412 || code === "BlobAlreadyExists" || code === "ResourceAlreadyExists";

/** Runs `work` on every item, a few at once; the first failure is thrown. */
async function parallel<T>(items: T[], work: (item: T) => Promise<unknown>): Promise<void> {
  const queue = items.values();
  await Promise.all(
    Array.from({ length: Math.min(PARALLEL, items.length) }, async () => {
      for (const item of queue) await work(item);
    }),
  );
}
