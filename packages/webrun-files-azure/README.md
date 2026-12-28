# @statewalker/webrun-files-azure

## What it is

`AzureBlobFilesApi`, an implementation of `FilesApi` from `@statewalker/webrun-files` that stores
files as blobs in a container of Azure Blob Storage, under an optional folder of it.

## Why it exists

Blob Storage has names, not files and directories, and its API (blocks, server-side copies,
delimited listings, signed requests) is far from a file system's. This package maps the file
operations onto its REST API with `fetch` and WebCrypto alone, so it runs in Node, in browsers and
their Workers, and in workerd, without Azure's SDK.

## How to use

```bash
pnpm add @statewalker/webrun-files-azure @statewalker/webrun-files
```

One entry point: ESM (`dist/esm/index.js`), CommonJS (`dist/cjs/index.cjs`), types
(`dist/index.d.ts`); sources in `src/`.

```typescript
interface AzureBlobFilesApiOptions {
  account: string; // the storage account's name
  container: string; // must exist
  credentials: { accountKey: string } | { sasToken: string } | { getToken(): Promise<string> };
  prefix?: string; // a folder in the container acting as the root ("team/docs")
  endpoint?: string; // default https://<account>.blob.core.windows.net
  blockSize?: number; // bytes per block of a large upload, default 8 MiB
  fetch?: typeof fetch;
}
```

- `accountKey`: one of the account's two keys. It opens everything in the account.
- `sasToken`: a shared access signature, limited to a container, to some rights and in time. It
  needs read, add, create, write, delete and list.
- `getToken`: a Microsoft Entra ID access token for `https://storage.azure.com/`, asked for before
  each request.

In a page or a browser's Worker, the account must allow the page's origin (its CORS settings, for
the methods GET, HEAD, PUT and DELETE, with all headers allowed and exposed).

## Examples

```typescript
import { readText, writeText } from "@statewalker/webrun-files";
import { AzureBlobFilesApi } from "@statewalker/webrun-files-azure";

const files = new AzureBlobFilesApi({
  account: "myaccount",
  container: "documents",
  credentials: { sasToken: "?sv=2021-12-02&ss=b&…" },
  prefix: "team/docs",
});

await writeText(files, "/hello.txt", "Hello, Azure!"); // blob: team/docs/hello.txt
console.log(await readText(files, "/hello.txt"));
```

### The Azurite emulator

```typescript
const files = new AzureBlobFilesApi({
  endpoint: "http://127.0.0.1:10000/devstoreaccount1",
  account: "devstoreaccount1",
  container: "files",
  credentials: { accountKey: azuriteKey },
});
```

## Internals

### How calls map to the REST API

| Call              | Requests                                                                                      |
| ----------------- | --------------------------------------------------------------------------------------------- |
| `read`            | Get Blob, with `x-ms-range` when `start` or `length` is given; streams the body               |
| `write`           | up to `blockSize`: one Put Blob; above: a Put Block per block, then Put Block List            |
| `createExclusive` | a `stats` check, then as `write` with `If-None-Match: *` on the request that makes it visible |
| `mkdir`           | Put Blob of an empty directory marker, with `If-None-Match: *`                                |
| `list`            | List Blobs with the delimiter `/`, one listing per directory                                  |
| `stats`           | Get Blob Properties, then a List Blobs of one name when no blob has the path                  |
| `copy`            | Copy Blob per file, inside the service                                                        |
| `move`            | `copy`, then `remove`                                                                         |
| `remove`          | List Blobs, then Delete Blob for each (with its snapshots)                                    |

A write holds at most one block in memory.

### How directories are represented

A directory is a common prefix of names, or an empty blob with the metadata `hdi_isfolder=true`:
the marker Azure's own tools use, and what an account with a hierarchical namespace (Data Lake
Storage Gen2) reports for its real directories. `mkdir` writes that marker, so an empty directory
is kept and shows as a folder in Storage Explorer. A directory without a marker is gone with its
last file.

Listings are made one directory at a time, even recursive ones: an account with a hierarchical
namespace orders a flat listing differently from `FilesApi`. A directory's entries are held in
memory while they are sorted.

### What breaks, and how it looks

- **`move` and directory `copy` are not atomic.** Blob Storage has no rename. When the copy
  succeeded but the source can't be deleted, `move` throws a `MoveIncompleteError`.
- **Two large writes of one blob at once**: committing one drops the other's blocks, and that write
  throws an `AzureBlobError` with the code `InvalidBlockList`. `createExclusive` answers `false`.
- **`write` to a path that is a directory is not refused**: the blob is written beside the names
  under it. The path is then a file, `list` shows only the file, and `remove` and `move` of it leave
  those names alone.
- **Refusals are `AzureBlobError`s** with the HTTP `status` and the service's `code`
  (`AuthenticationFailed`, `ContainerNotFound`). A missing container is an error, not a missing
  file. Busy answers and broken connections are tried again, up to four times.

### Testing

`pnpm test` runs the shared suites against [Azurite](https://github.com/Azure/Azurite), Microsoft's
emulator, which the tests start by themselves from its npm package: with the account key and with a
SAS, and `createExclusive` across two instances. Azurite has no hierarchical namespace, so that
kind of account, bearer tokens and Azure itself are not covered by a real run; the parts specific
to them are tested on prepared answers.

### Dependencies

`@statewalker/webrun-files` only.

## License

MIT
