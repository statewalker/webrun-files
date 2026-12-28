/**
 * Google Drive implementation of FilesApi: a folder of My Drive or of a shared drive, over the
 * Drive API v3.
 */

import type {
  FileInfo,
  FileStats,
  FilesApi,
  ListOptions,
  ReadOptions,
} from "@statewalker/webrun-files";
import { basename, dirname, listInPathOrder, normalizePath } from "@statewalker/webrun-files";
import { blocksOf } from "./blocks.js";
import type { AccessTokenProvider } from "./credentials.js";
import { DriveRequester, GDriveError } from "./requests.js";

const FILES = "/drive/v3/files";
const UPLOAD = "/upload/drive/v3/files";
const FOLDER = "application/vnd.google-apps.folder";
const GOOGLE_TYPES = "application/vnd.google-apps.";
const FIELDS = "id,name,mimeType,size,modifiedTime";
const BYTES = "application/octet-stream";
/** A block of a resumable upload is a multiple of this. */
const BLOCK_UNIT = 256 * 1024;
const DEFAULT_BLOCK_SIZE = 8 * 1024 * 1024;
/** The most Drive takes in one request; a larger file is a resumable upload. */
const SINGLE_REQUEST = 5 * 1000 * 1000;
/** How long a folder's id is reused before it is looked up again (ms). */
const DEFAULT_FOLDER_CACHE = 5000;

export interface GDriveFilesApiOptions {
  /** Access tokens: `driveAccessToken(json)`, or the application's own sign-in. */
  token: AccessTokenProvider;
  /** The folder that acts as the root: its id, the last part of its address in Drive. My Drive
   * when absent; for a shared drive, that drive's id. */
  folderId?: string;
  /** Bytes per block of a large upload, a multiple of 256 KiB, and the most a write holds in
   * memory; 8 MiB. */
  blockSize?: number;
  /** How long a folder's id is reused before it is looked up again, in ms (5000): a folder moved
   * or deleted elsewhere is noticed after that long. 0 looks every folder up every time. */
  folderCacheMs?: number;
  /** The wait before a refused request is first repeated, in ms (250, doubled each time). */
  retryDelayMs?: number;
  /** The `fetch` to use; the global one when absent. */
  fetch?: typeof fetch;
}

interface Item {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime: string;
}

type Content = Iterable<Uint8Array> | AsyncIterable<Uint8Array>;

const isFolder = (item: Item) => item.mimeType === FOLDER;

/** Whether an item is a file or a folder with a name a path can hold. Google's own documents and
 * shortcuts are neither: they have no bytes to read. */
const isVisible = ({ name, mimeType }: Item) =>
  (mimeType === FOLDER || !mimeType.startsWith(GOOGLE_TYPES)) &&
  name !== "" &&
  name !== "." &&
  name !== "..";

/** Drive allows "/" in a name; a path shows it as the full-width "／". */
const shown = (name: string) => name.replaceAll("/", "／");

/** Of several items with one name, the one a path means: a folder first, then the latest change. */
const preferred = (a: Item, b: Item) =>
  Number(isFolder(b)) - Number(isFolder(a)) ||
  Date.parse(b.modifiedTime) - Date.parse(a.modifiedTime) ||
  (a.id < b.id ? -1 : 1);

const statsOf = (item: Item): FileStats =>
  isFolder(item)
    ? { kind: "directory" }
    : {
        kind: "file",
        size: Number(item.size ?? 0),
        lastModified: Date.parse(item.modifiedTime),
      };

/** A string of a `q` search. */
const quoted = (text: string) => `'${text.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;

/**
 * Drive finds files by id, and allows several with one name in a folder, so every path is looked
 * up folder by folder. `createExclusive` is absent: Drive can't create a name only if it is free.
 */
export class GDriveFilesApi implements FilesApi {
  readonly #requests: DriveRequester;
  readonly #root: Item;
  readonly #blockSize: number;
  readonly #cacheMs: number;
  readonly #folders = new Map<string, { item: Item; until: number }>();
  /** The last change queued for each path. */
  readonly #changes = new Map<string, Promise<unknown>>();

  constructor(options: GDriveFilesApiOptions) {
    const { token, folderId = "root", blockSize = DEFAULT_BLOCK_SIZE } = options;
    if (blockSize <= 0 || blockSize % BLOCK_UNIT !== 0)
      throw new Error("blockSize must be a multiple of 256 KiB");
    this.#requests = new DriveRequester(token, options.fetch, options.retryDelayMs);
    this.#root = { id: folderId, name: "", mimeType: FOLDER, modifiedTime: "" };
    this.#blockSize = blockSize;
    this.#cacheMs = options.folderCacheMs ?? DEFAULT_FOLDER_CACHE;
  }

  // ---- finding

  async *#search(q: string): AsyncGenerator<Item> {
    let pageToken = "";
    do {
      const page = await this.#requests.json<{ files?: Item[]; nextPageToken?: string }>({
        method: "GET",
        url: FILES,
        query: {
          q: `${q} and trashed = false`,
          fields: `nextPageToken,files(${FIELDS})`,
          pageSize: "1000",
          supportsAllDrives: "true",
          includeItemsFromAllDrives: "true",
          ...(pageToken ? { pageToken } : {}),
        },
      });
      yield* page.files ?? [];
      pageToken = page.nextPageToken ?? "";
    } while (pageToken);
  }

  /** The items a folder has under one name of a path, the preferred first. */
  async #named(folder: Item, name: string): Promise<Item[]> {
    const names = [...new Set([name, name.replaceAll("／", "/")])];
    const either = names.map((n) => `name = ${quoted(n)}`).join(" or ");
    const found: Item[] = [];
    // compared again here: Drive's own comparison ignores case
    for await (const item of this.#search(`${quoted(folder.id)} in parents and (${either})`))
      if (isVisible(item) && shown(item.name) === name) found.push(item);
    return found.sort(preferred);
  }

  /** The folder at a normalized path; undefined when nothing, or a file, is there. */
  async #folder(path: string): Promise<Item | undefined> {
    if (path === "/") return this.#root;
    const known = this.#folders.get(path);
    if (known && known.until > Date.now()) return known.item;
    const [item] = await this.#at(path);
    if (!item || !isFolder(item)) {
      this.#folders.delete(path);
      return undefined;
    }
    this.#remember(path, item);
    return item;
  }

  #remember(path: string, item: Item): void {
    if (this.#cacheMs > 0) this.#folders.set(path, { item, until: Date.now() + this.#cacheMs });
  }

  /** Forgets the folders at and under a path. */
  #forget(path: string): void {
    for (const known of this.#folders.keys())
      if (path === "/" || known === path || known.startsWith(`${path}/`))
        this.#folders.delete(known);
  }

  /** Everything at a normalized path, the item it means first. */
  async #at(path: string): Promise<Item[]> {
    if (path === "/") return [this.#root];
    const parent = await this.#folder(dirname(path));
    return parent ? this.#named(parent, basename(path)) : [];
  }

  // ---- reading

  async stats(path: string): Promise<FileStats | undefined> {
    const [item] = await this.#at(normalizePath(path));
    return item && statsOf(item);
  }

  async exists(path: string): Promise<boolean> {
    return (await this.stats(path)) !== undefined;
  }

  async *list(path: string, options?: ListOptions): AsyncGenerator<FileInfo> {
    const root = normalizePath(path);
    const ids = new Map<string, string>();
    const folder = await this.#folder(root);
    if (!folder) return;
    ids.set(root, folder.id);
    yield* listInPathOrder(
      root,
      async (dir) => {
        const id = ids.get(dir) as string;
        ids.delete(dir);
        const children = new Map<string, Item>();
        for await (const item of this.#search(`${quoted(id)} in parents`)) {
          if (!isVisible(item)) continue;
          const name = shown(item.name);
          const other = children.get(name);
          if (!other || preferred(item, other) < 0) children.set(name, item);
        }
        return [...children].map(([name, item]): FileInfo => {
          const at = `${dir === "/" ? "" : dir}/${name}`;
          if (isFolder(item)) ids.set(at, item.id);
          return { name, path: at, ...statsOf(item) };
        });
      },
      options,
    );
  }

  async *read(path: string, options: ReadOptions = {}): AsyncGenerator<Uint8Array> {
    const { start = 0, length, signal } = options;
    if (length === 0) return;
    const [item] = await this.#at(normalizePath(path));
    if (!item || isFolder(item) || start >= Number(item.size ?? 0)) return;
    const range = `bytes=${start}-${length === undefined ? "" : start + length - 1}`;
    const response = await this.#requests.send(
      {
        method: "GET",
        url: `${FILES}/${item.id}`,
        query: { alt: "media", supportsAllDrives: "true" },
        ...(start > 0 || length !== undefined ? { headers: { range } } : {}),
        ...(signal ? { signal } : {}),
      },
      // removed, or shortened, since it was found
      [404, 416],
    );
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      return;
    }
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

  // ---- writing

  /** Runs `work` after the changes already asked of `path` here, so that two of them don't create
   * the name twice. Other clients of the folder are not held back. */
  #inTurn<T>(path: string, work: () => Promise<T>): Promise<T> {
    const before = this.#changes.get(path) ?? Promise.resolve();
    const done = before.then(work, work);
    this.#changes.set(path, done);
    const clear = () => {
      if (this.#changes.get(path) === done) this.#changes.delete(path);
    };
    done.then(clear, clear);
    return done;
  }

  /** The folder at a normalized path, created with its parents where missing. */
  async #ensureFolder(path: string): Promise<Item> {
    const known = await this.#folder(path);
    if (known) return known;
    const parent = await this.#ensureFolder(dirname(path));
    return this.#inTurn(path, async () => {
      const [item] = await this.#at(path);
      if (item && !isFolder(item))
        throw new Error(`Cannot create the directory ${path}: a file is there`);
      const folder =
        item ??
        (await this.#requests.json<Item>({
          method: "POST",
          url: FILES,
          query: { fields: FIELDS, supportsAllDrives: "true" },
          ...asJson({ name: basename(path), mimeType: FOLDER, parents: [parent.id] }),
        }));
      this.#remember(path, folder);
      return folder;
    });
  }

  async mkdir(path: string): Promise<void> {
    await this.#ensureFolder(normalizePath(path));
  }

  /** Nothing is visible until the content is complete: a failing source leaves the old content, or
   * no file. */
  async write(path: string, content: Content): Promise<void> {
    const normal = normalizePath(path);
    if (normal === "/") throw new Error("Cannot write to the root: it is a directory");
    const parent = await this.#ensureFolder(dirname(normal));
    await this.#inTurn(normal, async () => {
      const [existing] = await this.#named(parent, basename(normal));
      if (existing && isFolder(existing))
        throw new Error(`Cannot write to ${normal}: it is a directory`);
      await this.#upload(existing, { name: basename(normal), parents: [parent.id] }, content);
    });
  }

  /** Uploads `content` into `existing`, or as a new file described by `metadata`. */
  async #upload(existing: Item | undefined, metadata: object, content: Content): Promise<void> {
    const method = existing ? "PATCH" : "POST";
    const url = existing ? `${UPLOAD}/${existing.id}` : UPLOAD;
    const query = { fields: "id", supportsAllDrives: "true" };
    let session = "";
    let offset = 0;
    try {
      for await (const { data, last } of blocksOf(content, this.#blockSize)) {
        if (last && !session && data.length <= SINGLE_REQUEST) {
          // One request: the bytes alone into a file that is there, with the metadata otherwise.
          await this.#requests.send(
            existing
              ? {
                  method,
                  url,
                  query: { ...query, uploadType: "media" },
                  headers: { "content-type": BYTES },
                  body: data,
                }
              : {
                  method,
                  url,
                  query: { ...query, uploadType: "multipart" },
                  ...related(metadata, data),
                },
          );
          return;
        }
        session ||= await this.#startSession(method, url, query, existing ? {} : metadata);
        await this.#sendBlock(session, data, offset, last);
        offset += data.length;
      }
    } catch (error) {
      // The session would expire by itself in a week.
      if (session)
        await this.#requests.send({ method: "DELETE", url: session }, [499]).catch(() => {});
      throw error;
    }
  }

  async #startSession(
    method: "PATCH" | "POST",
    url: string,
    query: Record<string, string>,
    metadata: object,
  ): Promise<string> {
    const response = await this.#requests.send({
      method,
      url,
      query: { ...query, uploadType: "resumable" },
      ...asJson(metadata, { "x-upload-content-type": BYTES }),
    });
    await response.body?.cancel();
    const session = response.headers.get("location");
    if (!session) throw new Error("Google Drive gave no address for the upload");
    return session;
  }

  /**
   * Sends one block of a resumable upload. Drive may keep only a part of it, and an answer may be
   * lost on the way: Drive is then asked how far it got, and the rest is sent.
   */
  async #sendBlock(
    session: string,
    data: Uint8Array<ArrayBuffer>,
    offset: number,
    last: boolean,
  ): Promise<void> {
    const end = offset + data.length;
    const total = last ? String(end) : "*";
    const put = (range: string, body?: Uint8Array<ArrayBuffer>) =>
      this.#requests.send(
        {
          method: "PUT",
          url: session,
          headers: { "content-range": `bytes ${range}/${total}` },
          ...(body ? { body, once: true } : {}),
        },
        [308],
      );
    let from = offset;
    for (let failures = 0; ; ) {
      let response: Response;
      try {
        response = await put(`${from}-${end - 1}`, data.subarray(from - offset));
      } catch (error) {
        const refused = error instanceof GDriveError && error.status < 500;
        if (refused || ++failures >= 5) throw error;
        await this.#requests.pause(failures);
        response = await put("*");
      }
      await response.body?.cancel();
      if (response.ok) return; // 200 or 201: the file is complete
      const kept = /-(\d+)$/.exec(response.headers.get("range") ?? "")?.[1];
      const next = kept === undefined ? 0 : Number(kept) + 1;
      if (next === end && !last) return;
      if (next < from || next >= end) throw new Error("Google Drive lost a part of the upload");
      if (next === from && ++failures >= 5)
        throw new Error("Google Drive does not take the rest of the upload");
      from = next;
    }
  }

  // ---- moving things around

  /** Moves an item to Drive's trash, where a person can restore it for 30 days. */
  async #trash(item: Item): Promise<void> {
    await this.#requests.send(
      {
        method: "PATCH",
        url: `${FILES}/${item.id}`,
        query: { fields: "id", supportsAllDrives: "true" },
        ...asJson({ trashed: true }),
      },
      [404],
    );
  }

  /** Into Drive's trash. Removing the root removes what it holds. */
  async remove(path: string): Promise<boolean> {
    const normal = normalizePath(path);
    let items: Item[] = [];
    if (normal === "/") {
      for await (const item of this.#search(`${quoted(this.#root.id)} in parents`))
        if (isVisible(item)) items.push(item);
    } else {
      items = await this.#at(normal);
    }
    // every item of the name: one left would show in place of the one removed
    for (const item of items) await this.#trash(item);
    this.#forget(normal);
    return items.length > 0;
  }

  /** One request, so a folder moves with all it holds. A file replaced at the target goes to the
   * trash once the new one is in place, and so do older files of the source's name, which would show
   * in its place. */
  async move(source: string, target: string): Promise<boolean> {
    const from = normalizePath(source);
    const to = normalizePath(target);
    const [moved, ...older] = await this.#at(from);
    if (!moved || from === "/") return false;
    if (from === to) return true;
    if (to === "/" || to.startsWith(`${from}/`)) return false;
    const replaced = await this.#at(to);
    for (const item of replaced) {
      if (isFolder(item) !== isFolder(moved)) return false;
      // whatever it holds, the documents a listing leaves out included
      if (isFolder(item))
        for await (const _ of this.#search(`${quoted(item.id)} in parents`)) return false;
    }
    if (isFolder(moved) && older.length > 0)
      throw new Error(`Cannot move ${from}: Google Drive has several items of that name there`);
    const [oldParent, newParent] = [
      (await this.#folder(dirname(from))) as Item,
      await this.#ensureFolder(dirname(to)),
    ];
    await this.#requests.send({
      method: "PATCH",
      url: `${FILES}/${moved.id}`,
      query: {
        fields: "id",
        supportsAllDrives: "true",
        ...(oldParent.id === newParent.id
          ? {}
          : { addParents: newParent.id, removeParents: oldParent.id }),
      },
      ...asJson({ name: basename(to) }),
    });
    this.#forget(from);
    this.#forget(to);
    for (const item of [...replaced, ...older]) await this.#trash(item);
    return true;
  }

  async copy(source: string, target: string): Promise<boolean> {
    const from = normalizePath(source);
    const to = normalizePath(target);
    const [item] = await this.#at(from);
    if (!item) return false;
    if (from === to) return true;
    if (!isFolder(item)) {
      await this.#copyFile(item, to);
      return true;
    }
    // listed whole before the first copy: the target may be inside the source
    const entries: FileInfo[] = [];
    for await (const entry of this.list(from, { recursive: true })) entries.push(entry);
    await this.mkdir(to);
    for (const { kind, path } of entries) {
      const at = to + path.slice(from === "/" ? 0 : from.length);
      if (kind === "directory") await this.mkdir(at);
      else {
        const [file] = await this.#at(path);
        if (file) await this.#copyFile(file, at);
      }
    }
    return true;
  }

  async #copyFile(file: Item, to: string): Promise<void> {
    if (to === "/") throw new Error("Cannot copy a file to the root: it is a directory");
    const parent = await this.#ensureFolder(dirname(to));
    await this.#inTurn(to, async () => {
      const replaced = await this.#named(parent, basename(to));
      if (replaced[0] && isFolder(replaced[0]))
        throw new Error(`Cannot copy a file to ${to}: it is a directory`);
      await this.#requests.send({
        method: "POST",
        url: `${FILES}/${file.id}/copy`,
        query: { fields: "id", supportsAllDrives: "true" },
        ...asJson({ name: basename(to), parents: [parent.id] }),
      });
      for (const item of replaced) await this.#trash(item);
    });
  }
}

const asJson = (value: object, headers: Record<string, string> = {}) => ({
  headers: { "content-type": "application/json; charset=UTF-8", ...headers },
  body: JSON.stringify(value),
});

/** A file's metadata and bytes in one body (`uploadType=multipart`). */
function related(metadata: object, data: Uint8Array<ArrayBuffer>) {
  const boundary = `part-${crypto.randomUUID()}`;
  return {
    headers: { "content-type": `multipart/related; boundary=${boundary}` },
    body: new Blob([
      `--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`,
      `--${boundary}\r\ncontent-type: ${BYTES}\r\n\r\n`,
      data,
      `\r\n--${boundary}--`,
    ]),
  };
}
