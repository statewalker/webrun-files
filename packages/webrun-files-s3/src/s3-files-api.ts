/**
 * S3 implementation of FilesApi
 *
 * Provides a filesystem-like interface over S3 object storage.
 */

import type { HeadObjectCommandOutput, S3Client } from "@aws-sdk/client-s3";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import type {
  FileInfo,
  FileStats,
  FilesApi,
  ListOptions,
  ReadOptions,
} from "@statewalker/webrun-files";
import {
  basename,
  comparePaths,
  MoveIncompleteError,
  normalizePath,
  removeMovedSource,
} from "@statewalker/webrun-files";

/** Default part size for multipart uploads: 5MB (S3 minimum) */
const DEFAULT_PART_SIZE = 5 * 1024 * 1024;

/** Threshold for using multipart upload: 5MB */
const MULTIPART_THRESHOLD = 5 * 1024 * 1024;

export interface S3FilesApiOptions {
  /**
   * Pre-configured S3Client instance.
   */
  client: S3Client;

  /**
   * S3 bucket name.
   */
  bucket: string;

  /**
   * Optional key prefix (acts as root directory).
   * @example "projects/my-app/data"
   */
  prefix?: string;

  /**
   * Part size for multipart uploads in bytes.
   * S3 requires minimum 5MB for all parts except the last.
   * @default 5242880 (5MB)
   */
  multipartPartSize?: number;
}

/**
 * S3 filesystem implementation of FilesApi.
 *
 * Provides a filesystem-like interface over S3 object storage.
 * Works with AWS S3 and S3-compatible services.
 */
export class S3FilesApi implements FilesApi {
  private client: S3Client;
  private bucket: string;
  private prefix: string;
  private partSize: number;

  constructor(options: S3FilesApiOptions) {
    this.client = options.client;
    this.bucket = options.bucket;
    this.prefix = (options.prefix ?? "").replace(/^\/+|\/+$/g, "");
    this.partSize = options.multipartPartSize ?? DEFAULT_PART_SIZE;
  }

  private resolveKey(path: string): string {
    const normalized = normalizePath(path);
    const relativePath = normalized.startsWith("/") ? normalized.substring(1) : normalized;

    if (this.prefix) {
      return relativePath ? `${this.prefix}/${relativePath}` : this.prefix;
    }
    return relativePath;
  }

  private keyToPath(key: string): string {
    let relativePath = key;
    if (this.prefix && key.startsWith(this.prefix)) {
      relativePath = key.substring(this.prefix.length);
      if (relativePath.startsWith("/")) {
        relativePath = relativePath.substring(1);
      }
    }
    return `/${relativePath}`;
  }

  async *read(path: string, options?: ReadOptions): AsyncIterable<Uint8Array> {
    const key = this.resolveKey(path);

    try {
      const start = options?.start ?? 0;
      const length = options?.length;

      // Return empty if length is explicitly 0
      if (length === 0) {
        return;
      }

      let range: string | undefined;
      if (start > 0 || length !== undefined) {
        const end = length !== undefined ? start + length - 1 : "";
        range = `bytes=${start}-${end}`;
      }

      const command = new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Range: range,
      });

      const response = await this.client.send(command);

      if (response.Body) {
        const stream = response.Body as AsyncIterable<Uint8Array>;
        for await (const chunk of stream) {
          yield chunk;
        }
      }
    } catch (error: unknown) {
      const err = error as { name?: string; $metadata?: { httpStatusCode?: number } };
      // Handle NotFound (404) and InvalidRange (416) - return empty
      if (
        err.name === "NotFound" ||
        err.name === "InvalidRange" ||
        err.$metadata?.httpStatusCode === 404 ||
        err.$metadata?.httpStatusCode === 416
      ) {
        return;
      }
      throw error;
    }
  }

  async write(
    path: string,
    content: Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
  ): Promise<void> {
    await this.upload(this.resolveKey(path), content, false);
  }

  /**
   * A conditional write, `If-None-Match: *`, on the `PutObject` (or, above the multipart
   * threshold, on the `CompleteMultipartUpload`) that makes the object visible: the
   * service creates the key only if no object has it, and answers 412 otherwise. That
   * excludes every client of the bucket. AWS S3 supports it since August 2024; an
   * S3-compatible service that ignores the header gives no exclusion at all, so check
   * yours before relying on this.
   *
   * Only the key itself is exclusive. A directory is a key prefix, so an existing one is
   * turned away by a check before the upload, but one created concurrently with this
   * call is not excluded. Nothing is visible until the content is complete; a failing
   * source aborts the multipart upload and leaves no object.
   */
  async createExclusive(
    path: string,
    content: Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
  ): Promise<boolean> {
    if (normalizePath(path) === "/" || (await this.stats(path))) return false;
    return this.upload(this.resolveKey(path), content, true);
  }

  /**
   * Upload `content` to `key`: one PutObject below the multipart threshold, else a
   * multipart upload. With `exclusive`, the request that creates the object carries
   * `If-None-Match: *`; returns false when the service refuses it because the key exists.
   */
  private async upload(
    key: string,
    content: Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
    exclusive: boolean,
  ): Promise<boolean> {
    const ifNoneMatch = exclusive ? "*" : undefined;
    const sendLast = <T>(send: () => Promise<T>) => (exclusive ? sendConditional(send) : send());

    // Buffer for accumulating small writes
    let buffer: Uint8Array[] = [];
    let bufferSize = 0;
    let uploadId: string | undefined;
    const parts: { ETag: string; PartNumber: number }[] = [];
    let partNumber = 1;

    const flushPart = async (isLast: boolean) => {
      // Empty content still has to create the object.
      if (buffer.length === 0 && !(isLast && !uploadId)) return;

      const partLength = buffer.reduce((sum, c) => sum + c.length, 0);
      const partBuffer = new Uint8Array(partLength);
      let offset = 0;
      for (const chunk of buffer) {
        partBuffer.set(chunk, offset);
        offset += chunk.length;
      }
      buffer = [];
      bufferSize = 0;

      // For small files (under threshold) and this is the only/last part, use simple PutObject
      if (!uploadId && isLast && partLength < MULTIPART_THRESHOLD) {
        const command = new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: partBuffer,
          ContentLength: partLength,
          IfNoneMatch: ifNoneMatch,
        });
        await sendLast(() => this.client.send(command));
        return;
      }

      // Start multipart upload if not already started
      if (!uploadId) {
        const createCommand = new CreateMultipartUploadCommand({
          Bucket: this.bucket,
          Key: key,
        });
        const { UploadId } = await this.client.send(createCommand);
        if (!UploadId) {
          throw new Error("Failed to create multipart upload");
        }
        uploadId = UploadId;
      }

      // Upload the part
      const uploadCommand = new UploadPartCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber,
        Body: partBuffer,
      });

      const response = await this.client.send(uploadCommand);
      if (!response.ETag) {
        throw new Error(`Failed to upload part ${partNumber}`);
      }

      parts.push({
        ETag: response.ETag,
        PartNumber: partNumber,
      });
      partNumber++;
    };

    try {
      // Process chunks as they arrive
      for await (const chunk of content) {
        buffer.push(chunk);
        bufferSize += chunk.length;

        // Flush when buffer reaches part size
        if (bufferSize >= this.partSize) {
          await flushPart(false);
        }
      }

      // Flush remaining data
      await flushPart(true);

      // Complete multipart upload if one was started
      if (uploadId) {
        const completeCommand = new CompleteMultipartUploadCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
          MultipartUpload: {
            Parts: parts.sort((a, b) => a.PartNumber - b.PartNumber),
          },
          IfNoneMatch: ifNoneMatch,
        });
        await sendLast(() => this.client.send(completeCommand));
      }
      return true;
    } catch (error) {
      // Abort multipart upload on error
      if (uploadId) {
        const abortCommand = new AbortMultipartUploadCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
        });

        try {
          await this.client.send(abortCommand);
        } catch {
          // Ignore abort errors
        }
      }

      if (exclusive && isPreconditionFailed(error)) return false;
      throw error;
    }
  }

  async mkdir(path: string): Promise<void> {
    const key = this.resolveKey(path);
    const dirKey = key.endsWith("/") ? key : `${key}/`;

    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: dirKey,
      Body: new Uint8Array(0),
      ContentLength: 0,
    });

    await this.client.send(command);
  }

  /**
   * Keys list in UTF-8 byte order, which is `comparePaths` order for files.
   * A recursive listing is therefore already ordered. A non-recursive one is
   * not quite: the directory `a` arrives as the common prefix `a/`, after keys
   * such as `a-x` and `a.txt` that must follow it, so entries pass through a
   * small reorder buffer (see {@link releaseBound}).
   */
  async *list(path: string, options?: ListOptions): AsyncIterable<FileInfo> {
    const recursive = options?.recursive ?? false;
    const after = options?.after;
    const dirPath = normalizePath(path);
    const prefix = this.resolveKey(path);
    const normalizedPrefix = prefix ? `${prefix}/` : this.prefix ? `${this.prefix}/` : "";

    // `after` as a key, by raw prefix replacement: normalising the path could
    // move the cursor past entries that sort after it.
    const dirPrefix = dirPath === "/" ? "" : dirPath;
    let startAfter: string | undefined;
    if (after !== undefined) {
      if (after.startsWith(`${dirPrefix}/`)) {
        startAfter = normalizedPrefix + after.slice(dirPrefix.length + 1);
      } else if (comparePaths(after, `${dirPrefix}/`) >= 0) {
        return; // the whole directory lies at or before the cursor
      }
    }

    const pending: FileInfo[] = [];
    // A key `a` and keys under `a/` make a file and a directory with the same
    // path. A listing is strictly increasing, so the first released — the file,
    // as `stats` also reports — is kept.
    let released: string | undefined;
    const release = (entry: FileInfo): boolean => {
      if (entry.path === released) return false;
      released = entry.path;
      return after === undefined || comparePaths(entry.path, after) > 0;
    };
    let continuationToken: string | undefined;

    do {
      const command = new ListObjectsV2Command({
        Bucket: this.bucket,
        Prefix: normalizedPrefix,
        Delimiter: recursive ? undefined : "/",
        ContinuationToken: continuationToken,
        StartAfter: continuationToken ? undefined : startAfter,
        MaxKeys: 1000,
      });

      const response = await this.client.send(command);

      // Common prefixes and contents each come sorted; interleave them by key.
      const page: { key: string; entry?: FileInfo }[] = [];
      for (const cpPrefix of recursive ? [] : (response.CommonPrefixes ?? [])) {
        if (!cpPrefix.Prefix) continue;
        const dirKey = cpPrefix.Prefix.endsWith("/")
          ? cpPrefix.Prefix.slice(0, -1)
          : cpPrefix.Prefix;
        const childPath = this.keyToPath(dirKey);
        // A common prefix IS the directory variant: it exists only as an
        // artefact of key naming, so there is nothing to report about it
        // beyond its being a directory.
        page.push({
          key: cpPrefix.Prefix,
          entry: { kind: "directory", name: basename(childPath), path: childPath },
        });
      }
      for (const obj of response.Contents ?? []) {
        if (!obj.Key) continue;
        if (obj.Key === normalizedPrefix) continue;
        if (`${obj.Key}/` === normalizedPrefix) continue;
        // A key ending in "/" is the zero-byte marker `mkdir` writes to make
        // an empty directory visible. It is NOT a file with `size: 0` — it
        // is how this store spells a directory, and it surfaces through
        // `CommonPrefixes` above. Every other key is a file, and a genuinely
        // empty object is the file variant with `size: 0`. It still moves
        // the listing's position forward.
        if (obj.Key.endsWith("/")) {
          page.push({ key: obj.Key });
          continue;
        }
        const filePath = this.keyToPath(obj.Key);
        page.push({
          key: obj.Key,
          entry: {
            kind: "file",
            name: basename(filePath),
            path: filePath,
            size: obj.Size ?? 0,
            lastModified: obj.LastModified?.getTime() ?? 0,
          },
        });
      }
      page.sort((x, y) => comparePaths(x.key, y.key));

      for (const { key, entry } of page) {
        if (recursive) {
          if (entry && release(entry)) yield entry;
          continue;
        }
        if (entry) insertInOrder(pending, entry);
        const bound = releaseBound(this.keyToPath(key));
        while (pending.length > 0 && comparePaths(pending[0].path, bound) < 0) {
          const next = pending.shift() as FileInfo;
          if (release(next)) yield next;
        }
      }

      continuationToken = response.NextContinuationToken;
    } while (continuationToken);

    for (const entry of pending) {
      if (release(entry)) yield entry;
    }
  }

  /** The object at `key`, undefined when there is none. */
  private async headObject(key: string): Promise<HeadObjectCommandOutput | undefined> {
    try {
      return await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
    } catch (error: unknown) {
      const err = error as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (err.name === "NotFound" || err.$metadata?.httpStatusCode === 404) return undefined;
      throw error;
    }
  }

  /** Deletes the object at `key`; S3 answers the same when there is none. */
  private async deleteObject(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  async stats(path: string): Promise<FileStats | undefined> {
    const normalized = normalizePath(path);
    const key = this.resolveKey(path);

    if (normalized === "/") {
      return { kind: "directory" };
    }

    const object = await this.headObject(key);
    if (object)
      return {
        kind: "file",
        size: object.ContentLength ?? 0,
        lastModified: object.LastModified?.getTime() ?? 0,
      };

    // Check if it's a virtual directory
    const prefix = key ? `${key}/` : "";
    const listCommand = new ListObjectsV2Command({
      Bucket: this.bucket,
      Prefix: prefix,
      MaxKeys: 1,
    });

    const listResponse = await this.client.send(listCommand);

    if (
      (listResponse.Contents && listResponse.Contents.length > 0) ||
      (listResponse.CommonPrefixes && listResponse.CommonPrefixes.length > 0)
    ) {
      return { kind: "directory" };
    }

    return undefined;
  }

  async exists(path: string): Promise<boolean> {
    const stats = await this.stats(path);
    return stats !== undefined;
  }

  async remove(path: string): Promise<boolean> {
    const key = this.resolveKey(path);

    if (await this.headObject(key)) {
      await this.deleteObject(key);
      return true;
    }

    // Delete all objects under this prefix (directory)
    const prefix = key ? `${key}/` : "";
    const keysToDelete: string[] = [];

    let continuationToken: string | undefined;

    do {
      const listCommand = new ListObjectsV2Command({
        Bucket: this.bucket,
        Prefix: prefix,
        ContinuationToken: continuationToken,
      });

      const response = await this.client.send(listCommand);

      if (response.Contents) {
        for (const obj of response.Contents) {
          if (obj.Key) {
            keysToDelete.push(obj.Key);
          }
        }
      }

      continuationToken = response.NextContinuationToken;
    } while (continuationToken);

    if (keysToDelete.length === 0) {
      return false;
    }

    for (const keyToDelete of keysToDelete) {
      await this.deleteObject(keyToDelete);
    }

    return true;
  }

  /**
   * S3 has no rename, so a move is a copy, then a delete, and is NOT atomic: while it
   * runs, the object exists under both keys, and a directory (a key prefix) moves object
   * by object. A failed copy throws and keeps the source. If the copy succeeds but the
   * source cannot be deleted, the delete is retried once, then a `MoveIncompleteError`
   * is thrown: the target holds the new content and the source still exists. False is
   * never returned for a half-done move.
   */
  async move(source: string, target: string): Promise<boolean> {
    const from = normalizePath(source);
    const to = normalizePath(target);
    const moved = await this.stats(from);
    if (moved && from === to) return true;
    if (!moved || !(await this.copy(from, to))) return false;
    if (moved.kind === "directory") {
      await removeMovedSource(this, from, to);
      return true;
    }
    // The object itself, not the path: once it is gone the path may be a prefix of other objects,
    // which a second `remove` would take with it.
    let cause: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await this.deleteObject(this.resolveKey(from));
        return true;
      } catch (error) {
        cause = error;
      }
    }
    // Only the answers may have been lost. Said to be incomplete, the move would have its caller
    // remove `from`, which by then is that prefix.
    const left = await this.headObject(this.resolveKey(from)).catch(() => true);
    if (left) throw new MoveIncompleteError(from, to, { cause });
    return true;
  }

  async copy(source: string, target: string): Promise<boolean> {
    const sourceKey = this.resolveKey(source);
    const targetKey = this.resolveKey(target);

    const sourceStats = await this.stats(source);
    if (!sourceStats) return false;

    if (sourceStats.kind === "file") {
      const command = new CopyObjectCommand({
        Bucket: this.bucket,
        Key: targetKey,
        CopySource: encodeURIComponent(`${this.bucket}/${sourceKey}`),
      });

      await this.client.send(command);
      return true;
    }

    // Copy directory (all objects under prefix)
    const sourcePrefix = `${sourceKey}/`;
    const targetPrefix = `${targetKey}/`;

    let continuationToken: string | undefined;
    let copied = false;

    do {
      const listCommand = new ListObjectsV2Command({
        Bucket: this.bucket,
        Prefix: sourcePrefix,
        ContinuationToken: continuationToken,
      });

      const response = await this.client.send(listCommand);

      if (response.Contents) {
        for (const obj of response.Contents) {
          if (!obj.Key) continue;

          const relativePath = obj.Key.substring(sourcePrefix.length);
          const newKey = targetPrefix + relativePath;

          const copyCommand = new CopyObjectCommand({
            Bucket: this.bucket,
            Key: newKey,
            CopySource: encodeURIComponent(`${this.bucket}/${obj.Key}`),
          });

          await this.client.send(copyCommand);
          copied = true;
        }
      }

      continuationToken = response.NextContinuationToken;
    } while (continuationToken);

    return copied;
  }
}

/**
 * Once a delimited listing has reached key position `position` (as a path), a
 * directory still to come — which arrives as `D + "/"` at or after that
 * position — has a path of at least this bound: the shortest prefix of
 * `position` followed by a character that sorts before `/`, or `position`
 * itself if there is none. Buffered entries below the bound are final.
 */
function releaseBound(position: string): string {
  for (let i = 0; i < position.length; i++) {
    if (position.charCodeAt(i) < 0x2f) return position.slice(0, i);
  }
  return position;
}

function insertInOrder(entries: FileInfo[], entry: FileInfo): void {
  let i = entries.length;
  // Equal paths keep arrival order: a file arrives before its same-named prefix.
  while (i > 0 && comparePaths(entries[i - 1].path, entry.path) > 0) i--;
  entries.splice(i, 0, entry);
}

/** The service refused a conditional write because the key exists (HTTP 412). */
function isPreconditionFailed(error: unknown): boolean {
  const err = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return err?.name === "PreconditionFailed" || err?.$metadata?.httpStatusCode === 412;
}

/**
 * Send a request that may carry `If-None-Match`, retrying a 409
 * `ConditionalRequestConflict`: S3 answers that while another conditional write to the
 * key is in flight, and asks the client to retry, after which one of them gets 412.
 */
async function sendConditional<T>(send: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await send();
    } catch (error) {
      const err = error as { name?: string; $metadata?: { httpStatusCode?: number } };
      const conflict =
        err?.name === "ConditionalRequestConflict" || err?.$metadata?.httpStatusCode === 409;
      if (!conflict || attempt >= 4) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt));
    }
  }
}
