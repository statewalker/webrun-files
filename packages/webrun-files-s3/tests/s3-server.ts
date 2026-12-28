/**
 * An S3 server in memory, as far as `S3FilesApi` uses one, so that the shared suites run on every
 * `pnpm test`, without Docker. The real AWS client talks to it over HTTP. RustFS, in
 * `s3-files-api.integration.test.ts`, checks the same suites against a real server.
 *
 * What it keeps of S3 because it bites: keys list in UTF-8 byte order, a page at a time, common
 * prefixes counted as entries; a part smaller than 5 MiB, but the last, is refused; a conditional
 * write answers 412 when the key exists; a range past the end answers 416.
 */
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { comparePaths } from "@statewalker/webrun-files";

const MIN_PART = 5 * 1024 * 1024;

interface Stored {
  data: Buffer;
  modified: Date;
}

/** An answer other than a success: S3's error `code`. */
class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

const escaped = (text: string) =>
  text.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c] as string);
const etagOf = (data: Buffer) => `"${createHash("md5").update(data).digest("hex")}"`;

export interface S3Server {
  endpoint: string;
  /** Every object, by its key in the only bucket there is. */
  objects: Map<string, Stored>;
  close(): Promise<void>;
}

export async function startS3Server({ pageSize = 1000 } = {}): Promise<S3Server> {
  const objects = new Map<string, Stored>();
  const uploads = new Map<string, Map<number, Buffer>>();
  let ids = 0;

  const found = (key: string): Stored => {
    const object = objects.get(key);
    if (!object) throw new Refusal(404, "NoSuchKey");
    return object;
  };
  const store = (key: string, data: Buffer, req: IncomingMessage) => {
    if (req.headers["if-none-match"] === "*" && objects.has(key))
      throw new Refusal(412, "PreconditionFailed");
    objects.set(key, { data, modified: new Date() });
  };

  function list(query: URLSearchParams): string {
    const prefix = query.get("prefix") ?? "";
    const delimiter = query.get("delimiter");
    const after = query.get("continuation-token") ?? query.get("start-after") ?? "";
    const limit = Math.min(pageSize, Number(query.get("max-keys") ?? 1000));
    const entries = new Map<string, Stored | undefined>();
    for (const key of [...objects.keys()].sort(comparePaths)) {
      if (!key.startsWith(prefix)) continue;
      const cut = delimiter ? key.indexOf(delimiter, prefix.length) : -1;
      const entry = cut < 0 ? key : key.slice(0, cut + 1);
      if (after && comparePaths(entry, after) <= 0) continue;
      entries.set(entry, cut < 0 ? objects.get(key) : undefined);
      if (entries.size > limit) break;
    }
    const page = [...entries].slice(0, limit);
    const more = entries.size > limit;
    const body = page.map(([key, object]) =>
      object
        ? `<Contents><Key>${escaped(key)}</Key><LastModified>${object.modified.toISOString()}</LastModified><Size>${object.data.length}</Size></Contents>`
        : `<CommonPrefixes><Prefix>${escaped(key)}</Prefix></CommonPrefixes>`,
    );
    const next = more
      ? `<NextContinuationToken>${escaped(page.at(-1)?.[0] ?? "")}</NextContinuationToken>`
      : "";
    return `<ListBucketResult><IsTruncated>${more}</IsTruncated>${body.join("")}${next}</ListBucketResult>`;
  }

  function complete(id: string, asked: string): Buffer {
    const parts = uploads.get(id);
    if (!parts) throw new Refusal(404, "NoSuchUpload");
    const numbers = [...asked.matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((m) =>
      Number(m[1]),
    );
    return Buffer.concat(
      numbers.map((number, i) => {
        const part = parts.get(number);
        if (!part) throw new Refusal(400, "InvalidPart");
        if (i < numbers.length - 1 && part.length < MIN_PART)
          throw new Refusal(400, "EntityTooSmall");
        return part;
      }),
    );
  }

  const server = createServer(async (req, res) => {
    const answer = (status: number, body: string | Buffer = "", headers = {}) => {
      res.writeHead(status, { "content-length": Buffer.byteLength(body), ...headers });
      res.end(req.method === "HEAD" ? undefined : body);
    };
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const url = new URL(req.url ?? "/", "http://s3");
      const key = decodeURIComponent(url.pathname).split("/").slice(2).join("/");
      const uploadId = url.searchParams.get("uploadId");
      switch (`${req.method}${uploadId ? " part" : ""}`) {
        case "GET": {
          if (!key) return answer(200, list(url.searchParams));
          const { data, modified } = found(key);
          const headers = { "last-modified": modified.toUTCString(), etag: etagOf(data) };
          const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
          if (!range) return answer(200, data, headers);
          const start = Number(range[1]);
          if (start >= data.length) throw new Refusal(416, "InvalidRange");
          const end = Math.min(data.length, range[2] ? Number(range[2]) + 1 : data.length);
          return answer(206, data.subarray(start, end), {
            ...headers,
            "content-range": `bytes ${start}-${end - 1}/${data.length}`,
          });
        }
        case "HEAD": {
          const { data, modified } = found(key);
          return answer(200, "", {
            "content-length": data.length,
            "last-modified": modified.toUTCString(),
          });
        }
        case "PUT": {
          const source = req.headers["x-amz-copy-source"];
          if (source === undefined) {
            store(key, body, req);
            return answer(200, "", { etag: etagOf(body) });
          }
          const from = decodeURIComponent(String(source)).replace(/^\//, "");
          store(key, found(from.slice(from.indexOf("/") + 1)).data, req);
          return answer(200, "<CopyObjectResult></CopyObjectResult>");
        }
        case "DELETE":
          objects.delete(key);
          return answer(204);
        case "POST": {
          const id = `upload-${++ids}`;
          uploads.set(id, new Map());
          return answer(
            200,
            `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
          );
        }
        case "PUT part": {
          const parts = uploads.get(uploadId as string);
          if (!parts) throw new Refusal(404, "NoSuchUpload");
          parts.set(Number(url.searchParams.get("partNumber")), body);
          return answer(200, "", { etag: etagOf(body) });
        }
        case "POST part":
          store(key, complete(uploadId as string, String(body)), req);
          uploads.delete(uploadId as string);
          return answer(200, "<CompleteMultipartUploadResult></CompleteMultipartUploadResult>");
        case "DELETE part":
          uploads.delete(uploadId as string);
          return answer(204);
        default:
          throw new Refusal(405, "MethodNotAllowed");
      }
    } catch (error) {
      const { status, code } =
        error instanceof Refusal ? error : new Refusal(500, `InternalError: ${error}`);
      answer(status, `<Error><Code>${escaped(code)}</Code></Error>`);
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    objects,
    close: () =>
      new Promise((done) => {
        server.close(() => done());
        server.closeAllConnections();
      }),
  };
}
