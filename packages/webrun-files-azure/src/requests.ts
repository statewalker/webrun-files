/**
 * Requests of the Blob service's REST API: authorized (Shared Key, SAS or a bearer token), retried
 * where that is safe, their failures as `AzureBlobError`. Only `fetch` and WebCrypto are used.
 */

/** The REST version every request asks for: names XML can't hold come percent-encoded from
 * 2021-02-12 on. */
const API_VERSION = "2021-12-02";

/** How the storage account lets this client in: one of its keys, a shared access signature
 * (the query string the portal gives, with or without its "?"), or a Microsoft Entra ID token,
 * asked for before each request. */
export type AzureBlobCredentials =
  | { accountKey: string }
  | { sasToken: string }
  | { getToken: () => string | Promise<string> };

/** The Blob service refused a request. */
export class AzureBlobError extends Error {
  override readonly name = "AzureBlobError";
  constructor(
    /** The HTTP status. */
    readonly status: number,
    /** The service's error code ("AuthenticationFailed", "ContainerNotFound"), "" when it gave none. */
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface BlobRequest {
  method: "GET" | "HEAD" | "PUT" | "DELETE";
  /** The blob's name in the container; the container itself when absent. */
  blob?: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  body?: Uint8Array<ArrayBuffer>;
  signal?: AbortSignal;
  /** Not repeated when its outcome is unknown (a create that must happen once). */
  once?: boolean;
}

export interface RequesterOptions {
  account: string;
  container: string;
  credentials: AzureBlobCredentials;
  endpoint?: string;
  fetch?: typeof fetch;
}

const ATTEMPTS = 4;

/** The headers Shared Key signs by position, in its order (Content-Length is handled apart). */
const SIGNED = [
  "content-encoding",
  "content-language",
  "content-length",
  "content-md5",
  "content-type",
  "date",
  "if-modified-since",
  "if-match",
  "if-none-match",
  "if-unmodified-since",
  "range",
];

export class Requester {
  readonly #account: string;
  readonly #base: string;
  readonly #credentials: AzureBlobCredentials;
  readonly #sas: [string, string][];
  readonly #fetch: typeof fetch;
  #key: Promise<CryptoKey> | undefined;

  constructor(options: RequesterOptions) {
    const { account, container, credentials } = options;
    const endpoint = options.endpoint ?? `https://${account}.blob.core.windows.net`;
    this.#account = account;
    this.#base = `${endpoint.replace(/\/+$/, "")}/${encodeURIComponent(container)}`;
    this.#credentials = credentials;
    this.#sas =
      "sasToken" in credentials ? [...new URLSearchParams(credentials.sasToken.trim())] : [];
    // called unbound: a browser's fetch refuses another `this`
    const given = options.fetch;
    this.#fetch = given ? (...args) => given(...args) : (...args) => fetch(...args);
  }

  /** A blob's URL, with the SAS when there is one: also what a copy names as its source. */
  url(blob?: string, query: Record<string, string> = {}): URL {
    const path = blob === undefined ? "" : `/${blob.split("/").map(encodeURIComponent).join("/")}`;
    const url = new URL(this.#base + path);
    for (const [name, value] of [...Object.entries(query), ...this.#sas])
      url.searchParams.set(name, value);
    // a space as %20: "+" is a space only in forms
    url.search = url.search.replaceAll("+", "%20");
    return url;
  }

  /** Sends `request`; answers whatever its status. */
  async #send(request: BlobRequest): Promise<Response> {
    const { method, blob, query, body, signal } = request;
    const url = this.url(blob, query);
    const headers: Record<string, string> = {
      "x-ms-date": new Date().toUTCString(),
      "x-ms-version": API_VERSION,
      ...(body ? { "content-type": "application/octet-stream" } : {}),
      ...request.headers,
    };
    if ("getToken" in this.#credentials)
      headers.authorization = `Bearer ${await this.#credentials.getToken()}`;
    else if ("accountKey" in this.#credentials)
      headers.authorization = await this.#sign(method, url, headers, body?.length ?? 0);
    return this.#fetch(url, {
      method,
      headers,
      ...(body ? { body } : {}),
      ...(signal ? { signal } : {}),
    });
  }

  /** Sends `request`, again after a passing failure (the service busy or failing, the network);
   * throws an `AzureBlobError` on a refusal, except for the statuses in `expected`. */
  async send(request: BlobRequest, expected: number[] = []): Promise<Response> {
    for (let attempt = 1; ; attempt++) {
      let response: Response | undefined;
      let failure: unknown;
      try {
        response = await this.#send(request);
      } catch (error) {
        failure = error;
      }
      if (response && (response.ok || expected.includes(response.status))) return response;
      // 503: refused before anything was done; another failure may have come after the write
      const passing =
        response?.status === 503 ||
        (!request.once && (!response || response.status === 500 || response.status === 408));
      if (!passing || attempt >= ATTEMPTS || request.signal?.aborted) {
        if (!response) throw failure;
        throw await errorOf(response, request);
      }
      await response?.body?.cancel();
      await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** attempt));
    }
  }

  /** The `Authorization` header of Shared Key (learn.microsoft.com, "Authorize with Shared Key"). */
  async #sign(
    method: string,
    url: URL,
    headers: Record<string, string>,
    length: number,
  ): Promise<string> {
    const own = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    if (length > 0) own.set("content-length", String(length));
    const canonicalHeaders = [...own]
      .filter(([name]) => name.startsWith("x-ms-"))
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, value]) => `${name}:${value.trim()}\n`)
      .join("");
    const params = [...url.searchParams]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, value]) => `\n${name.toLowerCase()}:${value}`)
      .join("");
    const text = [
      method,
      ...SIGNED.map((name) => own.get(name) ?? ""),
      `${canonicalHeaders}/${this.#account}${url.pathname}${params}`,
    ].join("\n");
    this.#key ??= importKey((this.#credentials as { accountKey: string }).accountKey);
    const signature = await crypto.subtle.sign(
      "HMAC",
      await this.#key,
      new TextEncoder().encode(text),
    );
    return `SharedKey ${this.#account}:${btoa(String.fromCharCode(...new Uint8Array(signature)))}`;
  }
}

async function importKey(accountKey: string): Promise<CryptoKey> {
  let raw: Uint8Array<ArrayBuffer>;
  try {
    raw = Uint8Array.from(atob(accountKey.trim()), (c) => c.charCodeAt(0));
  } catch {
    throw new Error("The Azure account key is not base64: copy it again from the portal");
  }
  return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

async function errorOf(response: Response, { method, blob }: BlobRequest): Promise<AzureBlobError> {
  const text = await response.text().catch(() => "");
  const code =
    response.headers.get("x-ms-error-code") ?? /<Code>([^<]*)<\/Code>/.exec(text)?.[1] ?? "";
  const reason = /<Message>([^<\n]*)/.exec(text)?.[1] ?? response.statusText;
  return new AzureBlobError(
    response.status,
    code,
    `Azure Blob ${method} ${blob ?? "container"}: ${[`HTTP ${response.status}`, code, reason].filter(Boolean).join(" ")}`,
  );
}
