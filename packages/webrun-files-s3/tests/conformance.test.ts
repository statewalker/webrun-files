/** The shared suites, over the real AWS client and an S3 server in memory (./s3-server.ts). */
import { S3Client } from "@aws-sdk/client-s3";
import { createBigFilesApiTests, createFilesApiTests } from "@statewalker/webrun-files-tests";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { S3FilesApi } from "../src/index.js";
import { type S3Server, startS3Server } from "./s3-server.js";

/** One server for the file; pages of two entries make every listing cross their boundaries. */
let server: S3Server;
let paged: S3Server;
beforeAll(async () => {
  server = await startS3Server();
  paged = await startS3Server({ pageSize: 2 });
});
afterAll(() => Promise.all([server.close(), paged.close()]));

const open = ({ endpoint }: S3Server, prefix: string) => {
  const client = new S3Client({
    endpoint,
    region: "us-east-1",
    credentials: { accessKeyId: "key", secretAccessKey: "secret" },
    forcePathStyle: true,
  });
  return {
    api: new S3FilesApi({ client, bucket: "bucket", prefix }),
    cleanup: async () => client.destroy(),
  };
};
let prefixes = 0;

for (const [name, of] of [
  ["S3FilesApi", () => server],
  ["S3FilesApi, 2 keys a page", () => paged],
] as const)
  createFilesApiTests(name, async () => {
    const prefix = `test-${prefixes++}`;
    return { ...open(of(), prefix), openSecond: async () => open(of(), prefix) };
  });

createBigFilesApiTests("S3FilesApi", async () => open(server, "big"), { size: 32 * 1024 * 1024 });

describe("S3FilesApi", () => {
  it("leaves no object behind when the source of a big file fails", async () => {
    const { api, cleanup } = open(server, "failing");
    async function* failing() {
      yield new Uint8Array(6 * 1024 * 1024);
      throw new Error("source failed");
    }
    await expect(api.write("/a.bin", failing())).rejects.toThrow("source failed");
    expect([...server.objects.keys()].filter((key) => key.startsWith("failing"))).toEqual([]);
    await cleanup();
  });
});
