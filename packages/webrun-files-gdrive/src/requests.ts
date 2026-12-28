/** Requests of the Drive API v3: authorized, retried where that is safe, their failures as
 * `GDriveError`. */

import type { AccessTokenProvider } from "./credentials.js";

const API = "https://www.googleapis.com";
const ATTEMPTS = 5;
/** Reasons of a 403 that mean "too fast", not "not allowed". */
const RATE_LIMITED = new Set(["rateLimitExceeded", "userRateLimitExceeded"]);

/** Google refused a request. */
export class GDriveError extends Error {
  override readonly name = "GDriveError";
  constructor(
    /** The HTTP status. */
    readonly status: number,
    /** Google's reason ("notFound", "insufficientFilePermissions", "storageQuotaExceeded"), or "". */
    readonly reason: string,
    message: string,
  ) {
    super(message);
  }
}

export interface DriveRequest {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  /** A path of the API ("/drive/v3/files"), or a whole URL (an upload's session). */
  url: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  body?: BodyInit;
  signal?: AbortSignal;
  /** Not repeated after a failure that may pass: the caller finds out how far it got. */
  once?: boolean;
}

export class DriveRequester {
  readonly #token: AccessTokenProvider;
  readonly #fetch: typeof fetch;
  readonly #delay: number;

  constructor(token: AccessTokenProvider, given?: typeof fetch, delay = 250) {
    this.#token = token;
    this.#fetch = given ? (...args) => given(...args) : (...args) => fetch(...args);
    this.#delay = delay;
  }

  /** Sends once, whatever the answer. */
  async #send(request: DriveRequest, renew: boolean): Promise<Response> {
    const { method, query, body, signal } = request;
    const url = new URL(request.url, API);
    for (const [name, value] of Object.entries(query ?? {})) url.searchParams.set(name, value);
    const token = await this.#token({ renew });
    return this.#fetch(url, {
      method,
      headers: { authorization: `Bearer ${token}`, ...request.headers },
      ...(body !== undefined ? { body } : {}),
      ...(signal ? { signal } : {}),
    });
  }

  /**
   * Sends `request`; throws a `GDriveError` on a refusal, except for the statuses in `expected`.
   * Repeated when Google asks to slow down, once with a new token when it refuses the token, and
   * after a failure that may pass, unless the request creates something (`POST`): repeating that
   * could create it twice, as Drive allows two files of one name.
   */
  async send(request: DriveRequest, expected: number[] = []): Promise<Response> {
    let renew = false;
    const once = request.once || request.method === "POST";
    for (let attempt = 1; ; attempt++) {
      let response: Response;
      try {
        response = await this.#send(request, renew);
      } catch (error) {
        // the token refused: asking again gives the same answer
        const refused = error instanceof GDriveError && error.status < 500 && error.status !== 429;
        if (refused || once || attempt >= ATTEMPTS || request.signal?.aborted) throw error;
        await this.pause(attempt);
        continue;
      }
      if (response.ok || expected.includes(response.status)) return response;
      const error = await errorOf(response, request.method);
      if (error.status === 401 && !renew) {
        renew = true;
        continue;
      }
      renew = false;
      const slowDown = error.status === 429 || RATE_LIMITED.has(error.reason);
      const passing = slowDown || (error.status >= 500 && !once);
      if (error.status === 401 || !passing || attempt >= ATTEMPTS) throw error;
      await this.pause(attempt);
    }
  }

  async json<T>(request: DriveRequest): Promise<T> {
    return (await (await this.send(request)).json()) as T;
  }

  /** The wait before trying again, longer each time, not the same for every client. */
  pause(attempt: number): Promise<void> {
    const ms = this.#delay * 2 ** attempt * (0.5 + Math.random() / 2);
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

async function errorOf(response: Response, method: string): Promise<GDriveError> {
  const text = await response.text().catch(() => "");
  let error: { message?: string; errors?: { reason?: string }[] } = {};
  try {
    error = JSON.parse(text).error ?? {};
  } catch {
    // not Google's JSON (a proxy's page): the status says it
  }
  const reason = error.errors?.[0]?.reason ?? "";
  const message = error.message ?? response.statusText;
  return new GDriveError(
    response.status,
    reason,
    `Google Drive ${method}: ${[`HTTP ${response.status}`, reason, message].filter(Boolean).join(" ")}`,
  );
}
