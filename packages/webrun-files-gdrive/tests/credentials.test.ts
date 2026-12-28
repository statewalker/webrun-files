import { createVerify, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { driveAccessToken, GDriveError, GDriveFilesApi } from "../src/index.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const account = {
  type: "service_account",
  client_email: "robot@project.iam.gserviceaccount.com",
  private_key: privateKey,
  // never used: the token is asked from Google's own address
  token_uri: "https://elsewhere.example/token",
};
const person = {
  type: "authorized_user",
  client_id: "client",
  client_secret: "not-a-secret",
  refresh_token: "refresh",
};

/** Google's token endpoint: numbered tokens, or `refusal`. */
function endpoint(expires_in = 3600, refusal?: object) {
  const asked: { url: string; form: URLSearchParams }[] = [];
  const answer = (async (url: string | URL, init?: RequestInit) => {
    asked.push({ url: String(url), form: init?.body as URLSearchParams });
    return refusal
      ? Response.json(refusal, { status: 400 })
      : Response.json({ access_token: `token-${asked.length}`, expires_in });
  }) as typeof fetch;
  return { asked, fetch: answer };
}

describe("driveAccessToken", () => {
  it("signs a service account's request with its key", async () => {
    const { asked, fetch } = endpoint();
    const token = driveAccessToken(JSON.stringify(account), { fetch, subject: "ann@example.com" });
    expect(await token()).toBe("token-1");
    expect(asked[0]?.url).toBe("https://oauth2.googleapis.com/token");
    const [head = "", claims = "", signature = ""] = (asked[0]?.form.get("assertion") ?? "").split(
      ".",
    );
    expect(JSON.parse(Buffer.from(claims, "base64url").toString())).toMatchObject({
      iss: account.client_email,
      scope: "https://www.googleapis.com/auth/drive",
      aud: "https://oauth2.googleapis.com/token",
      sub: "ann@example.com",
    });
    const verify = createVerify("RSA-SHA256").update(`${head}.${claims}`);
    expect(verify.verify(publicKey, signature, "base64url")).toBe(true);
  });

  it("uses a person's refresh token, and keeps the access token while it is valid", async () => {
    const { asked, fetch } = endpoint();
    const token = driveAccessToken(JSON.stringify(person), { fetch });
    expect(await Promise.all([token(), token()])).toEqual(["token-1", "token-1"]);
    expect(Object.fromEntries(asked[0]?.form ?? [])).toMatchObject({
      grant_type: "refresh_token",
      refresh_token: "refresh",
    });
    expect(await token({ renew: true })).toBe("token-2");
    expect(await token()).toBe("token-2");
  });

  it("asks again when the token is about to expire, or was refused", async () => {
    const { fetch } = endpoint(30);
    const token = driveAccessToken(JSON.stringify(person), { fetch });
    expect(await token()).toBe("token-1");
    expect(await token()).toBe("token-2");
    const refused = endpoint(0, { error: "invalid_grant", error_description: "Token expired" });
    const second = driveAccessToken(JSON.stringify(person), { fetch: refused.fetch });
    await expect(second()).rejects.toThrow("Google refused the credentials: Token expired");
    await expect(second()).rejects.toThrow();
    expect(refused.asked).toHaveLength(2);
  });

  it("asks once for a listing when Google refuses the credentials", async () => {
    const refused = endpoint(0, { error: "invalid_grant" });
    const files = new GDriveFilesApi({
      token: driveAccessToken(JSON.stringify(person), { fetch: refused.fetch }),
      retryDelayMs: 1,
    });
    const listing = async () => {
      for await (const _ of files.list("/")) break;
    };
    await expect(listing()).rejects.toMatchObject({ status: 400, reason: "invalid_grant" });
    await expect(listing()).rejects.toBeInstanceOf(GDriveError);
    expect(refused.asked).toHaveLength(2);
  });

  it.each([
    ["429", () => Response.json({ error: "rate_limit_exceeded" }, { status: 429 })],
    ["503", () => new Response("busy", { status: 503 })],
    ["an answer cut short", () => new Response('{"access_to')],
  ])("asks again for a listing after %s from the token's address", async (_, failure) => {
    const { asked, fetch } = endpoint();
    let failures = 1;
    const files = new GDriveFilesApi({
      token: driveAccessToken(JSON.stringify(person), {
        fetch: (async (url: string, init?: RequestInit) =>
          failures-- > 0 ? failure() : fetch(url, init)) as typeof globalThis.fetch,
      }),
      fetch: (async () => Response.json({ files: [] })) as unknown as typeof globalThis.fetch,
      retryDelayMs: 1,
    });
    for await (const _ of files.list("/")) break;
    expect(asked).toHaveLength(1);
  });

  it("refuses what is not a credentials file, without quoting it", () => {
    expect(() => driveAccessToken("s3cret")).toThrow(/^The Google credentials are not JSON/);
    expect(() => driveAccessToken('{"installed":{"client_secret":"s3cret"}}')).toThrow(
      /must be a "service_account" key or an "authorized_user" file/,
    );
  });
});
