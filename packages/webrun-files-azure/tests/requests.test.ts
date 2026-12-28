/** What a request does when the service fails, and what a listing's XML gives: no emulator. */

import { describe, expect, it } from "vitest";
import { AzureBlobFilesApi } from "../src/index.js";
import { parseListing } from "../src/listing.js";

/** A client whose requests get `answers` in turn; `sent` holds each request. */
function clientOf(answers: (Response | Error)[]) {
  const sent: { url: string; headers: Headers }[] = [];
  const files = new AzureBlobFilesApi({
    account: "acc",
    container: "c",
    credentials: { getToken: async () => `token-${sent.length}` },
    fetch: async (url, init) => {
      sent.push({ url: String(url), headers: new Headers(init?.headers) });
      const answer = answers.shift() ?? new Response(null, { status: 599 });
      if (answer instanceof Error) throw answer;
      return answer;
    },
  });
  return { files, sent };
}

describe("requests", () => {
  it("asks for a bearer token before each one, at the account's own address", async () => {
    const { files, sent } = clientOf([new Response("a"), new Response("b")]);
    for (const path of ["/x y.txt", "/b"]) for await (const _ of files.read(path));
    expect(sent.map((s) => s.url)).toEqual([
      "https://acc.blob.core.windows.net/c/x%20y.txt",
      "https://acc.blob.core.windows.net/c/b",
    ]);
    expect(sent.map((s) => s.headers.get("authorization"))).toEqual([
      "Bearer token-0",
      "Bearer token-1",
    ]);
  });

  it("repeats a write the service was too busy for, or whose connection broke", async () => {
    const { files, sent } = clientOf([
      new Response(null, { status: 503 }),
      new TypeError("fetch failed"),
      new Response(null, { status: 201 }),
    ]);
    await files.write("/a", [new Uint8Array(1)]);
    expect(sent).toHaveLength(3);
  });

  it("does not repeat an exclusive create that may have happened", async () => {
    const none = () => new Response(null, { status: 404 });
    const { files, sent } = clientOf([none(), new Response("<Blobs/>"), new TypeError("broke")]);
    await expect(files.createExclusive("/a", [])).rejects.toThrow("broke");
    expect(sent).toHaveLength(3);
  });
});

describe("parseListing", () => {
  it("reads names with entities, percent-encoded names, and both kinds of directory", () => {
    const blob = (name: string, inner: string) =>
      `<Blob><Name${name}</Name><Properties><Last-Modified>Mon, 28 Dec 2026 20:00:00 GMT</Last-Modified><Content-Length>3</Content-Length>${inner}</Blob>`;
    const page = parseListing(
      `<EnumerationResults><Blobs>${blob(">a&amp;b&#x20;c", "</Properties>")}${blob(' Encoded="true">x%EF%BF%BE', "</Properties>")}${blob(">hns", "<ResourceType>directory</ResourceType></Properties>")}${blob(">marker", "</Properties><Metadata><Hdi_isfolder>true</Hdi_isfolder></Metadata>")}<BlobPrefix><Name>p/</Name></BlobPrefix></Blobs><NextMarker>n&lt;1</NextMarker></EnumerationResults>`,
    );
    expect(page.blobs.map((b) => [b.name, b.directory])).toEqual([
      ["a&b c", false],
      ["x\ufffe", false],
      ["hns", true],
      ["marker", true],
    ]);
    expect(page.blobs[0]).toMatchObject({ size: 3, lastModified: Date.UTC(2026, 11, 28, 20) });
    expect(page).toMatchObject({ prefixes: ["p/"], next: "n<1" });
  });
});
