# @statewalker/webrun-files-tests

## What it is

Shared Vitest suites that define, as executable tests, what a correct `FilesApi` implementation
does, plus small helpers for writing such tests. Private to this repository (`"private": true`),
not published to npm; packages here depend on it as `workspace:^`.

## Why it exists

Every backend in this repository implements the same interface. Written separately, their tests would drift and each
backend would end up with its own idea of edge cases: empty files, range reads past the end,
directory metadata, listing order. One parametrized suite that every backend runs keeps them in
agreement, and gives the author of a new backend a ready-made definition of done.

## How to use

Add it as a development dependency inside this workspace (`"@statewalker/webrun-files-tests":
"workspace:^"`). `vitest` and `@statewalker/webrun-files` are peer dependencies. The package
builds to `dist/esm` and `dist/cjs` (`pnpm build`); backends import the built suites, so rebuild
it after changing a suite.

Call a suite factory at the top level of a test file with a name and a factory that returns a fresh
`{ api, cleanup?, openSecond? }` (`openSecond`, below, opts into the two-instance races):

| Export                                            | Registers                                                          |
| ------------------------------------------------- | ------------------------------------------------------------------ |
| `createFilesApiTests(name, factory)`              | 91 tests: the interface contract, including the three suites below |
| `createFileStatsConformanceTests(name, factory)`  | 12 tests of the `FileStats` union                                  |
| `createListOrderTests(name, factory)`             | 8 tests of listing order and `after`                               |
| `createCreateExclusiveTests(name, factory)`       | 13 tests of `createExclusive`, each skipped when the API lacks it  |
| `createBigFilesApiTests(name, factory, options?)` | 11 tests on one big (256 MiB by default) streamed file             |

## What each suite checks

### `createFilesApiTests` — the interface contract

```typescript
import { createFilesApiTests } from "@statewalker/webrun-files-tests";
import { MyCustomFilesApi } from "./my-custom-files-api";

createFilesApiTests("MyCustomFilesApi", async () => {
  const api = new MyCustomFilesApi();
  return {
    api,
    cleanup: async () => {
      await api.clear();
    },
  };
});
```

The factory runs before each test, so every test gets a fresh, isolated instance. One call
registers 91 tests: 58 covering every `FilesApi` method, plus the 12 of
`createFileStatsConformanceTests`, the 8 of `createListOrderTests` and the 13 of
`createCreateExclusiveTests` (all below), which it always includes.

| Category              | Tests | What's covered                                                                                                                                   |
| --------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| write() and read()    | 10    | Small text, empty files (also from no chunks), multiple chunks, async iterables, overwrite, nested dirs, binary/null bytes, a 1 MB file, Unicode |
| read() with options   | 6     | Start position, length, ranges, length 0, start beyond the file, length clamped to the file                                                      |
| stats()               | 5     | File stats, directory stats, non-existent paths, size after overwrite, root directory                                                            |
| exists()              | 4     | Existing files/directories, non-existent paths, after removal                                                                                    |
| list()                | 7     | Direct children, no duplicates, kind and path, recursive listing, non-existent directory, a file path, the root                                  |
| remove()              | 4     | Files, directories (recursive), non-existent paths, siblings untouched                                                                           |
| copy()                | 4     | Files, directories (recursive), non-existent source, overwrite                                                                                   |
| move()                | 3     | Files, directories, non-existent source                                                                                                          |
| mkdir()               | 3     | Single directory, nested directories, idempotency                                                                                                |
| Path handling         | 6     | Double slashes, missing leading slash, trailing slashes, dot segments, special characters, long paths                                            |
| Concurrent operations | 3     | Parallel writes, reads and listings                                                                                                              |
| Error handling        | 3     | Reading, removing and `stats()` on non-existent paths                                                                                            |

### `createListOrderTests` — listing order and `after`

Every `list()` must yield paths in strictly increasing `comparePaths` order (Unicode code point, i.e.
UTF-8 bytes), and `{ after }` must yield exactly the entries that follow a path. The fixture, under
`/order`, holds names chosen to break naive orderings: `B` (before `a`), `a b.txt`, `a-x` and
`a.txt` (between the directory `a` and its children, since ` `, `-` and `.` sort before `/`),
`é.txt`, and `\uFFFD.txt` before `😀.txt` (a surrogate pair, which `<` puts first).

The 8 tests check:

- the non-recursive listing is exactly the expected sequence, directories included;
- the recursive listing is strictly increasing and holds every file in place (which directories a
  recursive listing includes is left to the backend: S3 has none);
- for each listing mode, resuming after every entry yields exactly the rest;
- for each mode, cursors that are not entries — between entries, before the directory, past it, and
  unnormalised ones like `/order/./z` — yield exactly the entries after them;
- paging in chunks of three with `after` reassembles the full listing;
- the root lists in order.

### `createCreateExclusiveTests` — the optional `createExclusive`

```typescript
const results = await Promise.all(
  Array.from({ length: 10 }, (_, i) =>
    api.createExclusive("/race/index.lock", slowly(`writer ${i}`)),
  ),
);
// exactly one `true`, and the file holds that writer's content
```

`createExclusive` is optional, so each of these 13 tests skips itself when the instance under
test has no such method, and an implementation that adds it is checked without any change to its
test file. They check that:

- the first call returns `true` and the content reads back, also for an empty file and an async
  source of several chunks;
- a second call returns `false` and leaves the content as it was, as does a file made by `write()`;
- an existing directory, empty or holding files, makes it return `false`;
- missing parent directories are created;
- a source that fails part way rejects with its own error and leaves no file, and the path can be
  created afterwards;
- of 10 concurrent calls on one path, whose sources yield after macrotasks so that they
  interleave, exactly one returns `true`, and the stored content is that call's.

The last 3 race **two instances over one store**, as two processes over one bucket, directory or
database file would. They run only when the factory's context has `openSecond`, which opens
another instance over the same store with nothing in-process shared with `api` (its own client,
connection or handle) and returns `{ api, cleanup? }`; that `cleanup` runs before the context's
own. Without `openSecond` they are skipped, which is not a pass: the backend was not raced. They
check that:

- a file the first instance created makes the second's call return `false`, content unchanged;
- over 10 rounds of one call from each instance on a fresh path, alternating which starts first,
  exactly one returns `true`, the other returns `false` (it does not throw), and both instances
  read the winner's content;
- of 10 calls on one path, 5 from each instance, exactly one wins, with its content.

```typescript
createFilesApiTests("NodeFilesApi", async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "files-"));
  return {
    api: new NodeFilesApi({ rootDir }),
    openSecond: async () => ({ api: new NodeFilesApi({ rootDir }) }),
    cleanup: () => fs.rm(rootDir, { recursive: true, force: true }),
  };
});
```

Backends that race two instances here: `NodeFilesApi` (one directory), `SqlarFilesApi` and
`SqliteFilesApi` (two `node:sqlite` connections to one file), `BrowserFilesApi` (one root, one
`lockScope`), and `S3FilesApi` (two clients over one bucket: RustFS in `test:integration`, and AWS
S3, R2 or MinIO when their credentials are set). `MemFilesApi` instances share no store, and the
HTTP and RPC clients and the composite wrappers have no `createExclusive` of their own.

### `createFileStatsConformanceTests` — the `FileStats` union

`FileStats` is a discriminated union on `kind`. These 12 tests check at runtime that `stats()` and
`list()` return exactly one variant: a file with numeric `size` and `lastModified` and nothing else,
a directory with `kind` alone (no `size`, no `lastModified`), a zero-byte file as a file with
`size: 0`, and `list()` agreeing with `stats()` on every entry. `createFilesApiTests` already runs
them; call this directly only to run them on their own.

### `createBigFilesApiTests` — big files, streamed

```typescript
import { createBigFilesApiTests } from "@statewalker/webrun-files-tests";

createBigFilesApiTests("MyCustomFilesApi", async () => ({ api: new MyCustomFilesApi() }), {
  size: 256 * 1024 * 1024, // default: 256 MiB
  timeout: 10 * 60_000, // per test and for the initial write; default: 10 minutes
});
```

One API instance and one file of `size` bytes are created for the whole suite (`beforeAll`), and
`cleanup` runs once at the end. The suite never holds the file in memory: its content is
`positionByte(offset)`, generated as it is written and checked as it is read. That content does not
compress, so backends that compress are exercised with input that grows.

The file is written in uneven chunks (1 MiB + 7 B, 65 537 B, 3 MiB − 1 B, 4 093 B, cycled) so chunk
boundaries never line up with a backend's own. The 11 tests check:

- the exact size from `stats()`;
- a full read, byte for byte;
- range reads: the first 100 bytes, 64 bytes across each MiB boundary for the first 8 MiB, 1 MiB
  from the middle, the last 1 000 bytes, a length running past the end (clamped), and a start past
  the end (nothing);
- stopping a read after the first chunk, after which the file still reads;
- `copy` of the big file, a range read of the copy, and `remove` of the copy leaving the original;
- overwriting a copy of the big file with 3 bytes.

## Types the factories use

```typescript
interface FilesApiTestContext {
  api: FilesApi;
  cleanup?: () => Promise<void>;
}

type FilesApiFactory = () => Promise<FilesApiTestContext>;

interface BigFilesTestContext {
  api: FilesApi;
  cleanup?: () => Promise<void>;
}

type BigFilesApiFactory = () => Promise<BigFilesTestContext>;

interface BigFilesTestOptions {
  size?: number; // bytes; default 256 MiB
  timeout?: number; // ms; default 10 minutes
}
```

## Helpers for writing tests

```typescript
import {
  asFileStats, // Narrow a stats()/list() result to the file variant, or throw a readable error
  encode, // string → Uint8Array
  decode, // Uint8Array → string
  toBytes, // alias of encode
  fromBytes, // alias of decode
  collectStream, // async iterable of Uint8Array → one Uint8Array
  collectGenerator, // async iterable → array
  randomBytes, // random binary data
  patternContent, // bytes (i + seed) % 256
  allBytesContent, // the 256 byte values 0–255
  positionByte, // the big-file content byte at an offset (a hash of the offset)
  positionContent, // lazy async generator of positionByte content, in given chunk sizes
} from "@statewalker/webrun-files-tests";
```

`positionContent(size, chunkSizes = [64 KiB], start = 0)` yields `size` bytes starting at offset
`start`, creating each chunk only when it is pulled — useful for streaming and backpressure tests.

## Examples

### Node.js backend

```typescript
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeFilesApi } from "@statewalker/webrun-files-node";
import { createFilesApiTests } from "@statewalker/webrun-files-tests";

createFilesApiTests("NodeFilesApi", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "files-test-"));
  return {
    api: new NodeFilesApi({ rootDir }),
    cleanup: async () => {
      await rm(rootDir, { recursive: true, force: true });
    },
  };
});
```

### In-memory backend

```typescript
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { createBigFilesApiTests, createFilesApiTests } from "@statewalker/webrun-files-tests";

createFilesApiTests("MemFilesApi", async () => ({ api: new MemFilesApi() }));
createBigFilesApiTests("MemFilesApi", async () => ({ api: new MemFilesApi() }));
```

### A transport: the client over its server

A transport (a client and the server it talks to) is tested as one `FilesApi`: the client is the
`api`, served from any backend. Run it through the transport you ship, or a simulated one that
clones, delays and duplicates calls, so the suite also covers what the transport does to them.

```typescript
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { newFilesRpcClient, newFilesRpcServer } from "@statewalker/webrun-files-rpc";
import { createFilesApiTests } from "@statewalker/webrun-files-tests";

createFilesApiTests("FilesRpcClient over FilesRpcServer", async () => {
  const server = newFilesRpcServer({ fs: new MemFilesApi() });
  return { api: newFilesRpcClient({ rpc: server }), cleanup: () => server.close() };
});
```

`webrun-files-http` and `webrun-files-rpc` test themselves this way.

Keep `createBigFilesApiTests` in its own test file (this repository uses `tests/big-files.test.ts`):
Vitest runs test files in parallel, and a 256 MiB suite competes for CPU and memory.

## Internals

### Why the big-file suite never holds the file

A 256 MiB buffer per backend, times parallel test files, would exhaust memory before it found a
bug. The content is a function of the offset (`positionByte`), generated while writing and checked
while reading, so the suite's own memory stays at one chunk. Because that content does not compress,
backends that compress are tested with input that grows.

### Constraints

- The factories register tests at import time, so call them at the top level of a test file, not
  inside a test.
- `createBigFilesApiTests` creates one instance for the whole suite (`beforeAll`); the other suites
  call the factory before each test.
- `TestSuiteOptions` is exported but no suite takes it; the factories receive only `name` and
  `factory`.

### Dependencies

Peers: `vitest` (`^4.1.4 || ^5.0.3`) and `@statewalker/webrun-files`. No other runtime dependency.

## License

MIT
