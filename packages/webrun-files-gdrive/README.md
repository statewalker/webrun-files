# @statewalker/webrun-files-gdrive

## What it is

`GDriveFilesApi`, an implementation of `FilesApi` from `@statewalker/webrun-files` over a folder of
Google Drive: My Drive, a folder in it, or a shared drive.

## Why it exists

Drive finds files by id, not by path, and lets a folder hold several files of one name. This
package gives it paths, with the Drive API v3 called through `fetch` and WebCrypto alone, so it runs
in Node, in browsers and their Workers, and in workerd.

## How to use

```bash
pnpm add @statewalker/webrun-files-gdrive @statewalker/webrun-files
```

One entry point: ESM (`dist/esm/index.js`), CommonJS (`dist/cjs/index.cjs`), types
(`dist/index.d.ts`); sources in `src/`.

```typescript
interface GDriveFilesApiOptions {
  token: (o?: { renew?: boolean }) => string | Promise<string>; // OAuth access tokens
  folderId?: string; // the folder acting as the root; My Drive when absent
  blockSize?: number; // bytes per block of a large upload, a multiple of 256 KiB; 8 MiB
  folderCacheMs?: number; // how long a folder's id is reused; 5000
  retryDelayMs?: number; // the first wait before a refused request is repeated; 250
  fetch?: typeof fetch;
}
```

A folder's id is the last part of its address in Drive (`drive.google.com/drive/folders/<id>`).

`token` is the application's own sign-in, or `driveAccessToken(json)`, which reads the credentials
files Google's tools write:

- **a service account's key** (`"type": "service_account"`), from the Google Cloud console. Share
  the folder with the account's address. A service account has no storage of its own, so it can
  read a person's shared folder but creates files only in a **shared drive**;
- **a person's grant** (`"type": "authorized_user"`, with a refresh token), as
  `gcloud auth application-default login` writes it with `--client-id-file` (your own OAuth client)
  and the Drive scope in `--scopes`. While that client is in Google's "testing" status, the grant
  ends after 7 days.

## Examples

```typescript
import { readText, writeText } from "@statewalker/webrun-files";
import { driveAccessToken, GDriveFilesApi } from "@statewalker/webrun-files-gdrive";

const files = new GDriveFilesApi({
  token: driveAccessToken(credentialsJson),
  folderId: "1AbC…",
});

await writeText(files, "/docs/hello.txt", "Hello, Drive!");
console.log(await readText(files, "/docs/hello.txt"));
```

## Internals

### How calls map to the Drive API

| Call     | Requests                                                                                                       |
| -------- | -------------------------------------------------------------------------------------------------------------- |
| any path | one `files.list` per folder on the way whose id is not known, and one for the last name                        |
| `read`   | `files.get` with `alt=media`, and `Range` when `start` or `length` is given                                    |
| `write`  | up to 5 MB: one upload; above: a resumable upload. Into the existing file's id when there is one               |
| `mkdir`  | `files.create` of each missing folder                                                                          |
| `list`   | `files.list` of the folder's children, a page of 1000 at a time, sorted in memory; one per folder if recursive |
| `move`   | one `files.update` (name and parent), so a folder moves whole                                                  |
| `copy`   | `files.copy` per file                                                                                          |
| `remove` | `files.update` to `trashed`                                                                                    |

### What is different from a file system

- **Removed files go to Drive's trash**, where a person can restore them for 30 days. So does a
  file replaced by `move` or `copy`. `write` over a file keeps its id, and Drive keeps its earlier
  version.
- **There is no `createExclusive`.** Drive can't create a name only if it is free, so code that
  needs lock files (git) must do without them here.
- **Two files with one name**: a path means the folder if one is there, else the file changed last,
  and `remove` removes them all. `move` moves that file and puts the older ones in the trash;
  of several folders with one name it moves none and throws. Within one `GDriveFilesApi`, concurrent writes create a name once;
  two clients creating it at the same moment make two files.
- **Google's own documents** (Docs, Sheets, Slides) and shortcuts are left out: they have no bytes
  to read. Removing a folder moves them to the trash with it.
- **A `/` in a Drive name** shows as the full-width `／`.
- **A folder moved or deleted elsewhere** is noticed after `folderCacheMs`; until then a write can
  land in it.
- **Refusals are `GDriveError`s** with the HTTP `status` and Google's `reason`
  (`insufficientFilePermissions`, `storageQuotaExceeded`). Requests refused for their rate, and
  failures that may pass, are tried again; a create is not repeated when it may have happened.

### Testing

`pnpm test` runs the shared suites against a fake of the Drive API written for these tests
(`tests/fake-drive.ts`): Google has no emulator. **It has not been run against Google Drive
itself.**

### Dependencies

`@statewalker/webrun-files` only.

## License

MIT
