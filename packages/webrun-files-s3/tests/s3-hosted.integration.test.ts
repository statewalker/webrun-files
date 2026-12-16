/**
 * The `createExclusive` suite, two-instance races included, against hosted S3-compatible
 * stores: AWS S3, Cloudflare R2, and a MinIO server of your own. Each store runs only when
 * its variables are set, and is skipped otherwise; a skipped store has not been raced.
 *
 *     AWS S3:  AWS_S3_BUCKET, AWS_REGION, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY
 *     R2:      R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY
 *     MinIO:   MINIO_ENDPOINT, MINIO_BUCKET, MINIO_ACCESS_KEY_ID, MINIO_SECRET_ACCESS_KEY
 *
 * The bucket must exist. Every test writes under a fresh prefix and removes it afterwards.
 * Run with `pnpm test:integration` (Docker is needed only by the RustFS file), or this file
 * alone: `pnpm vitest run --config vitest.integration.config.ts tests/s3-hosted`.
 */

import { S3Client, type S3ClientConfig } from "@aws-sdk/client-s3";
import { createCreateExclusiveTests } from "@statewalker/webrun-files-tests";
import { describe, it } from "vitest";
import { S3FilesApi } from "../src/s3-files-api.js";

interface HostedStore {
  name: string;
  /** The variables that must all be set for this store to run. */
  required: string[];
  bucket: (env: NodeJS.ProcessEnv) => string;
  config: (env: NodeJS.ProcessEnv) => S3ClientConfig;
}

const keys = (id: string, secret: string) => (env: NodeJS.ProcessEnv) => ({
  accessKeyId: env[id] as string,
  secretAccessKey: env[secret] as string,
});

const STORES: HostedStore[] = [
  {
    name: "AWS S3",
    required: ["AWS_S3_BUCKET", "AWS_REGION", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
    bucket: (env) => env.AWS_S3_BUCKET as string,
    config: (env) => ({
      region: env.AWS_REGION,
      credentials: keys("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY")(env),
    }),
  },
  {
    name: "Cloudflare R2",
    required: ["R2_ACCOUNT_ID", "R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"],
    bucket: (env) => env.R2_BUCKET as string,
    config: (env) => ({
      endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      region: "auto",
      credentials: keys("R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY")(env),
    }),
  },
  {
    name: "MinIO",
    required: ["MINIO_ENDPOINT", "MINIO_BUCKET", "MINIO_ACCESS_KEY_ID", "MINIO_SECRET_ACCESS_KEY"],
    bucket: (env) => env.MINIO_BUCKET as string,
    config: (env) => ({
      endpoint: env.MINIO_ENDPOINT,
      region: "us-east-1",
      forcePathStyle: true,
      credentials: keys("MINIO_ACCESS_KEY_ID", "MINIO_SECRET_ACCESS_KEY")(env),
    }),
  },
];

let counter = 0;

for (const store of STORES) {
  const missing = store.required.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    describe.skip(`S3FilesApi on ${store.name}`, () => {
      it(`not raced: set ${missing.join(", ")}`, () => {});
    });
    continue;
  }
  const bucket = store.bucket(process.env);
  const config = store.config(process.env);

  createCreateExclusiveTests(`S3FilesApi on ${store.name}`, async () => {
    const prefix = `webrun-files-tests/create-exclusive-${Date.now()}-${counter++}`;
    const client = new S3Client(config);
    const api = new S3FilesApi({ client, bucket, prefix });
    return {
      api,
      // Its own client, as a second process over the bucket would have.
      openSecond: async () => {
        const other = new S3Client(config);
        return {
          api: new S3FilesApi({ client: other, bucket, prefix }),
          cleanup: async () => other.destroy(),
        };
      },
      cleanup: async () => {
        await api.remove("/");
        client.destroy();
      },
    };
  });
}
