/** Access tokens from the credentials files Google gives, with `fetch` and WebCrypto only. */

import { GDriveError } from "./requests.js";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive";
/** A token is renewed this long before it expires (ms). */
const MARGIN = 60_000;

/** Gives a valid OAuth access token. `renew`: Google refused the last one, so not that one. */
export type AccessTokenProvider = (o?: { renew?: boolean }) => string | Promise<string>;

export interface DriveCredentialsOptions {
  /** The OAuth scope a service account asks for; all of Drive when absent. */
  scope?: string;
  /** The person a service account acts for (domain-wide delegation, Google Workspace). */
  subject?: string;
  /** The `fetch` to use; the global one when absent. */
  fetch?: typeof fetch;
}

interface ServiceAccount {
  type: "service_account";
  client_email: string;
  private_key: string;
}
interface AuthorizedUser {
  type: "authorized_user";
  client_id: string;
  client_secret: string;
  refresh_token: string;
}

/**
 * Access tokens from a credentials JSON, of either kind Google's tools write:
 *
 * - `"type": "service_account"`: a service account's key, from the Google Cloud console;
 * - `"type": "authorized_user"`: a person's grant (`client_id`, `client_secret`,
 *   `refresh_token`), as `gcloud auth application-default login` writes it.
 *
 * Tokens are asked from Google's own address, whatever the file names, and kept until shortly
 * before they expire.
 */
export function driveAccessToken(
  json: string,
  options: DriveCredentialsOptions = {},
): AccessTokenProvider {
  const credentials = parse(json);
  const { fetch: given } = options;
  let current: { token: Promise<string>; until: number } | undefined;

  const ask = async (): Promise<{ token: string; until: number }> => {
    const response = await (given ?? fetch)(TOKEN_URL, {
      method: "POST",
      body: new URLSearchParams(await grantOf(credentials, options)),
    });
    const answer = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok || typeof answer.access_token !== "string") {
      const { status } = response;
      // Only a refusal is a GDriveError. Anything else may pass (Google busy or failing, an answer
      // cut short): a plain error, as the network's, which the requests try again.
      if (status >= 400 && status < 500 && status !== 408 && status !== 429)
        throw new GDriveError(
          status,
          String(answer.error ?? ""),
          `Google refused the credentials: ${answer.error_description ?? answer.error ?? `HTTP ${status}`}`,
        );
      throw new Error(`Google gave no access token: HTTP ${status}`);
    }
    return {
      token: answer.access_token,
      until: Date.now() + Number(answer.expires_in ?? 3600) * 1000 - MARGIN,
    };
  };

  return ({ renew = false } = {}) => {
    if (renew || !current || current.until <= Date.now()) {
      const asked = ask();
      const entry = { token: asked.then((a) => a.token), until: Number.POSITIVE_INFINITY };
      current = entry;
      asked.then(
        ({ until }) => {
          entry.until = until;
        },
        () => {
          // asked again by the next call
          if (current === entry) current = undefined;
        },
      );
    }
    return current.token;
  };
}

function parse(json: string): ServiceAccount | AuthorizedUser {
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(json) as Record<string, unknown>;
  } catch {
    // the parser's own message could quote the secret
    throw new Error("The Google credentials are not JSON: paste the whole file");
  }
  const has = (...fields: string[]) =>
    fields.every((field) => typeof value?.[field] === "string" && value[field] !== "");
  if (value?.type === "service_account" && has("client_email", "private_key"))
    return value as unknown as ServiceAccount;
  if (value?.type === "authorized_user" && has("client_id", "client_secret", "refresh_token"))
    return value as unknown as AuthorizedUser;
  throw new Error(
    'The Google credentials must be a "service_account" key or an "authorized_user" file with a refresh token',
  );
}

async function grantOf(
  credentials: ServiceAccount | AuthorizedUser,
  { scope = DRIVE_SCOPE, subject }: DriveCredentialsOptions,
): Promise<Record<string, string>> {
  if (credentials.type === "authorized_user") {
    const { client_id, client_secret, refresh_token } = credentials;
    return { grant_type: "refresh_token", client_id, client_secret, refresh_token };
  }
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: credentials.client_email,
    scope,
    aud: TOKEN_URL,
    iat: now,
    exp: now + 3600,
    ...(subject ? { sub: subject } : {}),
  };
  const text = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64url(JSON.stringify(claims))}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    await importKey(credentials.private_key),
    new TextEncoder().encode(text),
  );
  return {
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion: `${text}.${base64url(new Uint8Array(signature))}`,
  };
}

function base64url(value: string | Uint8Array): string {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

async function importKey(pem: string): Promise<CryptoKey> {
  try {
    const raw = atob(pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""));
    return await crypto.subtle.importKey(
      "pkcs8",
      Uint8Array.from(raw, (c) => c.charCodeAt(0)),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
  } catch {
    throw new Error("The service account's private key can't be read: paste the whole file");
  }
}
