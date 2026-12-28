/**
 * Google Drive's API v3 as far as GDriveFilesApi calls it, in memory, as a `fetch`. Google has no
 * emulator: this follows its reference (developers.google.com/workspace/drive/api). What it keeps
 * of the real one because it bites: files are found by id and one folder may hold several of one
 * name, `name =` ignores case, a new file doesn't replace another, a resumable upload's blocks are
 * multiples of 256 KiB, and what isn't in the query's form is refused.
 */

const FOLDER = "application/vnd.google-apps.folder";
const UNIT = 256 * 1024;

export interface FakeItem {
  id: string;
  name: string;
  mimeType: string;
  parent: string;
  trashed: boolean;
  modifiedTime: string;
  data: Uint8Array;
}

interface Session {
  id?: string;
  metadata: { name?: string; parents?: string[] };
  data: Uint8Array[];
  length: number;
  /** The file, once complete. */
  done?: FakeItem;
}

const concat = (parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));

export class FakeDrive {
  readonly items = new Map<string, FakeItem>();
  readonly calls: string[] = [];
  /** Answers given in place of the next requests. */
  readonly failures: (Response | Error)[] = [];
  /** Tokens the API takes; any when empty. */
  readonly tokens = new Set<string>();
  /** Of the next upload block, only this many bytes are kept. */
  keepOnly: number | undefined;
  readonly sessions = new Map<string, Session>();
  pageSize = 1000;
  #next = 1;
  #time = Date.UTC(2026, 11, 28);

  add(item: Partial<Omit<FakeItem, "id">>): FakeItem {
    const id = `id${this.#next++}`;
    const added: FakeItem = {
      name: "",
      mimeType: "application/octet-stream",
      parent: "root",
      trashed: false,
      modifiedTime: this.#now(),
      data: new Uint8Array(0),
      ...item,
      id,
    };
    this.items.set(id, added);
    return added;
  }

  #now() {
    this.#time += 1000;
    return new Date(this.#time).toISOString();
  }

  readonly fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const request = new Request(url, {
      ...init,
      ...(init.body ? { duplex: "half" } : {}),
    } as RequestInit);
    this.calls.push(`${request.method} ${url.pathname}`);
    const failure = this.failures.shift();
    if (failure instanceof Error) throw failure;
    if (failure) return failure;
    const token = request.headers.get("authorization")?.replace("Bearer ", "") ?? "";
    if (this.tokens.size && !this.tokens.has(token)) return refuse(401, "authError");
    // as the network does: later, so concurrent calls interleave
    await new Promise((resolve) => setTimeout(resolve, 0));
    return this.#answer(request, url);
  }) as typeof fetch;

  async #answer(request: Request, url: URL): Promise<Response> {
    const { pathname, searchParams: query } = url;
    const { method } = request;
    if (pathname === "/session") return this.#block(request, query.get("upload") ?? "");
    if (query.get("supportsAllDrives") !== "true") return refuse(404, "notFound");
    const [, upload, id, action] =
      /^(\/upload)?\/drive\/v3\/files(?:\/([^/]+))?(?:\/(copy))?$/.exec(pathname) ?? [];
    const item = id ? this.items.get(id) : undefined;
    if (id && !item) return refuse(404, "notFound");
    if (upload) return this.#upload(request, query, item);
    if (method === "GET" && !item) return this.#list(query);
    if (method === "GET" && item && query.get("alt") === "media") return media(request, item);
    if (method === "POST" && action && item) {
      const { name, parents } = await request.json();
      return answer(this.add({ ...item, name, parent: parents[0] }));
    }
    if (method === "POST" && !item) {
      const { name, parents, mimeType } = await request.json();
      return answer(this.add({ name, mimeType, parent: parents[0] }));
    }
    if (method === "PATCH" && item) {
      const { name, trashed } = await request.json();
      if (name !== undefined) item.name = name;
      if (trashed !== undefined) item.trashed = trashed;
      const parent = query.get("addParents");
      if (parent) {
        if (query.get("removeParents") !== item.parent) return refuse(403, "cannotAddParent");
        item.parent = parent;
      }
      return answer(item);
    }
    return refuse(400, "badRequest");
  }

  #trashed(item: FakeItem): boolean {
    const parent = this.items.get(item.parent);
    return item.trashed || (parent ? this.#trashed(parent) : false);
  }

  #list(query: URLSearchParams): Response {
    const string = "'((?:[^'\\\\]|\\\\.)*)'";
    const form = new RegExp(
      `^${string} in parents(?: and \\(name = ${string}(?: or name = ${string})?\\))? and trashed = false$`,
    );
    const [found, ...strings] = form.exec(query.get("q") ?? "") ?? [];
    if (found === undefined || query.get("includeItemsFromAllDrives") !== "true")
      return refuse(400, "invalid");
    const [parent, ...names] = strings
      .filter((s) => s !== undefined)
      .map((s) => s.replace(/\\(.)/g, "$1"));
    const lower = names.map((n) => n.toLowerCase());
    const all = [...this.items.values()].filter(
      (item) =>
        item.parent === parent &&
        !this.#trashed(item) &&
        (lower.length === 0 || lower.includes(item.name.toLowerCase())),
    );
    const start = Number(query.get("pageToken") ?? 0);
    const end = start + Math.min(this.pageSize, Number(query.get("pageSize")));
    return Response.json({
      files: all.slice(start, end).map(described),
      ...(end < all.length ? { nextPageToken: String(end) } : {}),
    });
  }

  async #upload(request: Request, query: URLSearchParams, item?: FakeItem): Promise<Response> {
    if ((request.method === "PATCH") !== !!item) return refuse(400, "badRequest");
    const kind = query.get("uploadType");
    if (kind === "media" && item) return answer(this.#set(item, await request.bytes()));
    if (kind === "multipart" && !item) {
      const boundary = /boundary=(.+)$/.exec(request.headers.get("content-type") ?? "")?.[1];
      const body = Buffer.from(await request.arrayBuffer()).toString("latin1");
      const [, first = "", second = ""] = body.split(`--${boundary}`);
      const content = (part: string) => part.slice(part.indexOf("\r\n\r\n") + 4, -2);
      const { name, parents } = JSON.parse(Buffer.from(content(first), "latin1").toString("utf8"));
      const data = new Uint8Array(Buffer.from(content(second), "latin1"));
      return answer(this.add({ name, parent: parents[0], data }));
    }
    if (kind === "resumable") {
      const upload = String(this.#next++);
      this.sessions.set(upload, {
        ...(item ? { id: item.id } : {}),
        metadata: await request.json(),
        data: [],
        length: 0,
      });
      const location = `https://www.googleapis.com/session?upload=${upload}`;
      return new Response(null, { headers: { location } });
    }
    return refuse(400, "badRequest");
  }

  #set(item: FakeItem, data: Uint8Array): FakeItem {
    item.data = data;
    item.modifiedTime = this.#now();
    return item;
  }

  async #block(request: Request, upload: string): Promise<Response> {
    const session = this.sessions.get(upload);
    if (!session) return refuse(404, "notFound");
    if (request.method === "DELETE") {
      this.sessions.delete(upload);
      return new Response(null, { status: 204 });
    }
    if (/^bytes \*\//.test(request.headers.get("content-range") ?? ""))
      return session.done ? answer(session.done) : progress(session);
    const [, from, to, total] =
      /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(request.headers.get("content-range") ?? "") ?? [];
    let data = await request.bytes();
    if (Number(from) !== session.length || Number(to) - Number(from) + 1 !== data.length)
      return refuse(400, "badRequest");
    if (total === "*" && (Number(to) + 1) % UNIT !== 0) return refuse(400, "badRequest");
    if (this.keepOnly !== undefined) data = data.slice(0, this.keepOnly);
    this.keepOnly = undefined;
    session.data.push(data);
    session.length += data.length;
    if (String(session.length) !== total) return progress(session);
    const { name, parents } = session.metadata;
    const item =
      (session.id && this.items.get(session.id)) ||
      this.add({ name: name ?? "", parent: parents?.[0] ?? "root" });
    session.done = this.#set(item, concat(session.data));
    return answer(session.done);
  }
}

/** How much of an upload is kept. */
const progress = ({ length }: Session) =>
  new Response(null, {
    status: 308,
    headers: length ? { range: `bytes=0-${length - 1}` } : {},
  });

const described = ({ id, name, mimeType, modifiedTime, data }: FakeItem) => ({
  id,
  name,
  mimeType,
  modifiedTime,
  ...(mimeType === FOLDER ? {} : { size: String(data.length) }),
});

const answer = (item: FakeItem) => Response.json(described(item));

export const refuse = (status: number, reason: string) =>
  Response.json(
    { error: { code: status, message: `(${reason})`, errors: [{ reason }] } },
    { status },
  );

function media(request: Request, item: FakeItem): Response {
  if (item.mimeType.startsWith("application/vnd.google-apps."))
    return refuse(403, "fileNotDownloadable");
  const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(request.headers.get("range") ?? "") ?? [];
  if (from === undefined) return new Response(item.data as Uint8Array<ArrayBuffer>);
  if (Number(from) >= item.data.length) return refuse(416, "requestedRangeNotSatisfiable");
  const end = to ? Number(to) + 1 : undefined;
  const part = item.data.slice(Number(from), end) as Uint8Array<ArrayBuffer>;
  return new Response(part, { status: 206 });
}
