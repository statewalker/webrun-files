# @statewalker/webrun-files-composite

## What it is

A small toolkit of `FilesApi` decorators that lets you build a layered
virtual filesystem on top of any existing `FilesApi` implementation. It
ships three decorator classes and three layering helpers:

- **`CompositeFilesApi`** — mounts multiple `FilesApi` backends at different
  composite-namespace prefixes (longest-prefix wins), with optional
  per-mount sub-directory remapping.
- **`GuardedFilesApi`** — runs every call through an ordered list of
  per-operation policies that can deny access by throwing.
- **`FilteredFilesApi`** — hides selected paths so that the wrapped API
  behaves as if they did not exist.
- **`readOnly(api)`** — a read-only view: every mutating call (`write`,
  `mkdir`, `remove`, `move`, `copy`) throws `"read-only: <path>"`.
- **`overlay(top, ...lower)`** — a read-only union of layers: reads resolve
  top → bottom, `list` merges and dedupes with the upper layer winning, OCI
  whiteouts in a layer hide content below it, and every mutation throws.
- **`cow(base, writable, opts?)`** — copy-on-write: all changes go to
  `writable` and `base` is never mutated; deletions persist as OCI whiteouts
  (`.wh.<name>`, `.wh..wh..opq`), whose names `CowOptions` can change. See
  [Deletions: the OCI whiteout encoding](#deletions-the-oci-whiteout-encoding).

`globToRegExp(glob, { extended?, globstar?, flags? })` is exported too, with
the types `PathFilter`, `FileGuard`, `FileOperation`, `CowOptions` and
`GlobToRegExpOptions`. The marker names are exported as `WHITEOUT_PREFIX`,
`OPAQUE_WHITEOUT` and `LEGACY_OPAQUE_WHITEOUT`, and `LayerStack` resolves a
path through layers with them.

## Why it exists

Real file systems are rarely flat. Applications need to combine
storage backends (local FS for projects, in-memory FS for transient data,
remote FS for shared documents), forbid writes to system folders, and hide
implementation-detail paths from end users. Implementing all of this inside
each storage backend leaks concerns and makes backends hard to swap.

This package keeps each backend pure and pushes composition / access /
visibility into orthogonal decorators that can be stacked in any order. The
three concerns are deliberately split across separate classes:

- **mounting** is structural and never denies access — `CompositeFilesApi`.
  (It throws only on invalid mount operations: mounting at `/`, removing a
  mount point.)
- **access control** must throw to stay safe by default — `GuardedFilesApi`.
- **visibility** must silently lie to keep the consumer model simple —
  `FilteredFilesApi`.

## How to use

```bash
pnpm add @statewalker/webrun-files-composite @statewalker/webrun-files
```

One entry point, `@statewalker/webrun-files-composite`: ESM (`dist/esm/index.js`), CommonJS
(`dist/cjs/index.cjs`), types (`dist/index.d.ts`); sources in `src/`. No runtime-specific
imports: browsers, workers, Node.js.

The decorators all implement `FilesApi`, so they compose freely. A typical
stack: a composite root that mounts a few backends, wrapped first with a
filter to hide internals, then with guards to forbid writes to system
folders.

```ts
import {
  CompositeFilesApi,
  FilteredFilesApi,
  GuardedFilesApi,
  newPathFilter,
} from "@statewalker/webrun-files-composite";

const composite = new CompositeFilesApi(localFs, "/projects")
  .mount("/docs", s3Fs, "/documentation")
  .mount("/cache", memFs);

const visible = new FilteredFilesApi(composite, newPathFilter("/.git"));

const safe = new GuardedFilesApi(visible, [
  {
    operations: ["write", "remove", "move", "mkdir"],
    check: (p) => !p.startsWith("/.system/"),
    message: "system folder is read-only",
  },
]);
```

## Examples

### Mount multiple backends

```ts
import { CompositeFilesApi } from "@statewalker/webrun-files-composite";

const fs = new CompositeFilesApi(rootFs).mount("/docs", docsFs).mount("/cache", memFs);

await fs.write("/readme.txt", [encoder.encode("Hello")]); // → rootFs:/readme.txt
await fs.write("/docs/guide.md", [encoder.encode("# Guide")]); // → docsFs:/guide.md
await fs.write("/cache/tmp.dat", [encoder.encode("temp")]); // → memFs:/tmp.dat
```

### Remap to a sub-directory of the backend

```ts
const fs = new CompositeFilesApi(rootFs, "/projects").mount("/docs", s3Fs, "/documentation");

await fs.write("/readme.md", data); // → rootFs:/projects/readme.md
await fs.write("/docs/api.md", data); // → s3Fs:/documentation/api.md
```

### Hide paths

```ts
import {
  FilteredFilesApi,
  newGlobPathFilter,
  newPathFilter,
  newRegexpPathFilter,
} from "@statewalker/webrun-files-composite";

// Prefix-based
const visible = new FilteredFilesApi(rawFs, newPathFilter("/.git", "/node_modules"));
await visible.exists("/.git"); // false (even if it exists in rawFs)
await visible.write("/.git/HEAD", x); // throws "Path is hidden: /.git/HEAD"

// Regexp-based: hide every dotfile and every *.log file
const noLogs = new FilteredFilesApi(rawFs, newRegexpPathFilter(/\/\.[^/]+$/, /\.log$/));

// Glob-based: hide every .log anywhere, plus the entire .git tree
const noJunk = new FilteredFilesApi(rawFs, newGlobPathFilter("**/*.log", "/.git", "/.git/**"));
```

- `newPathFilter(...prefixes)` hides any path equal to one of the given
  prefixes or living under `${prefix}/`. Matching is boundary-aware:
  `"/priv"` does **not** match `"/private"`.
- `newRegexpPathFilter(...regexps)` hides any path matched by at least one
  regexp; the path is normalized before testing (single leading slash, no
  trailing slash).
- `newGlobPathFilter(...globs)` hides any path matched by at least one glob.
  Globs are compiled in `extended` + `globstar` mode: `*` stays inside one
  path segment, `**` spans any number of segments, `?` / `[abc]` / `{a,b}`
  do what bash does. Note that `/foo/**` matches descendants of `/foo` but
  **not** `/foo` itself — list both `"/foo"` and `"/foo/**"` to cover
  both, or just use `newPathFilter("/foo")` for a prefix-only filter.

For ad-hoc logic, pass any `(path) => boolean | Promise<boolean>` predicate
directly (returning `true` for visible, `false` for hidden).

### Guard operations

```ts
import { GuardedFilesApi } from "@statewalker/webrun-files-composite";

const guarded = new GuardedFilesApi(fs, [
  {
    operations: ["write", "remove", "move", "mkdir"],
    check: (p) => !p.startsWith("/.settings/"),
    message: "settings folder is read-only",
  },
  {
    operations: ["write"],
    check: (p) => !p.includes(".."),
    message: "no path traversal",
  },
]);
```

Guards are evaluated in the order they were passed. The first denying
guard throws `Error("<message>: <normalized-path>")`, where `message`
defaults to `"Access denied"`. A guard that lists
`"read"` also fires on the source side of `move`/`copy` and on every
`exists` call; one that lists `"write"` fires on the target side of
`move`/`copy`; one that lists `"list"` also fires on `stats`.

### Cross-mount move/copy

When source and target resolve to different backend instances,
`CompositeFilesApi` performs a recursive copy and (for `move`) then removes the
source; when both resolve to the same backend instance — even through two
different mounts — the call is delegated to that backend's own `move`/`copy`. Use guards/filters
to gate these flows by composite path:

```ts
await fs.move("/cache/draft.md", "/docs/draft.md"); // memFs → s3Fs
```

### Read-only, overlay and copy-on-write views

```ts
import { cow, overlay, readOnly } from "@statewalker/webrun-files-composite";
import { MemFilesApi } from "@statewalker/webrun-files-mem";

const ro = readOnly(sourceFiles);
await ro.write("/a.txt", data); // throws "read-only: /a.txt"

// userFiles shadows defaultFiles; the union is read-only
const view = overlay(userFiles, defaultFiles);

// Changes land in the MemFilesApi; templateFiles is never modified
const draft = cow(templateFiles, new MemFilesApi());
await draft.remove("/obsolete.md"); // recorded as /.wh.obsolete.md in the writable layer
```

### Deletions: the OCI whiteout encoding

`overlay` and `cow` record and read deletions exactly as the
[OCI image spec](https://github.com/opencontainers/image-spec/blob/main/layer.md#whiteouts)
does, so a `cow` writable layer is an OCI layer over its base, and OCI layers
stack with `overlay`:

| Marker                      | Where              | Hides, in the layers **below** its own              |
| --------------------------- | ------------------ | --------------------------------------------------- |
| `.wh.<name>` (empty file)   | beside `<name>`    | `<name>`, file or directory, and all it holds       |
| `.wh..wh..opq` (empty file) | inside a directory | every child the lower layers have in that directory |

- A marker never hides content in its own layer, and never shows itself:
  names starting with `.wh.` are reserved, and `list`, `stats`, `exists` and
  `read` treat them as absent.
- A non-directory in an upper layer hides whatever the lower layers hold
  beneath that path.
- `cow.remove(path)` writes `.wh.<name>` beside the path when the base still
  shows it, for a file and a directory alike. Writing under, or `mkdir` of, a
  removed directory lifts that whiteout and writes `.wh..wh..opq` in the
  directory first, so only the new children show.

```ts
const view = overlay(
  layerTwo, // holds /.wh.file1, /a/.wh.file2, /bin/.wh..wh..opq, /file4
  layerOne, // holds /file1, /a/file2, /bin/tool, /c/file3
);
// view lists /a/, /bin/ (empty), /c/file3 and /file4
```

**Older writable layers.** Before this encoding, `cow` recorded a removed base
directory as `<dir>/.wh..opq` inside it, which left the directory visible and
empty. `cow` still reads `.wh..opq` (`LEGACY_OPAQUE_WHITEOUT`) as an opaque
marker when `CowOptions.opaqueName` is left at its default, so those layers
keep their meaning; it no longer writes it. `overlay` reads it as OCI does: a
whiteout of a file named `.opq`.

**Rolling back.** An older `cow` reading a writable layer written by this one
changes its meaning: it ignores whiteouts on ancestors, so after `remove("/dir")`
(`/.wh.dir`) it shows the base's `/dir/x` again, and it does not treat
`.wh..wh..opq` as opaque. To go back, rewrite each `.wh.<dir>` in those layers
as `<dir>/.wh..opq` (and each `.wh..wh..opq` as `.wh..opq`), or discard them.

### Exclusive create through a composite

```ts
const fs = new CompositeFilesApi(nodeFiles).mount("/cache", memFiles);

if (fs.createExclusive) {
  await fs.createExclusive("/repo/.git/index.lock", [lockBytes]); // nodeFiles: O_EXCL
  await fs.createExclusive("/cache/job.lock", [lockBytes]); // memFiles: in-instance
}

fs.mount("/remote", httpFiles); // a backend without createExclusive...
fs.createExclusive; // ...hides it: undefined
"createExclusive" in fs; // false
```

`CompositeFilesApi` has `createExclusive` only while every backend, the root and each mount,
has its own. A call goes to the backend that owns the path, so the exclusion reaches exactly as
far as that backend's does. Defining the method and then refusing it for some paths would make
feature detection lie, so a composite with one incapable mount has no method at all, and callers
take their fallback. A mount point, and a directory that exists only because a mount lies under
it, count as existing.

Whether the method is there is decided at each access, `in` and `typeof` included: the
composite is a proxy that asks its mounts, and `createExclusive` itself is a prototype method,
so a subclass overrides it as usual. A reference to the method taken before a `mount()` of an
incapable backend still calls, and throws for paths on that backend.

`GuardedFilesApi` and `FilteredFilesApi` have the method while what they wrap has it, checked
the same way at each access, so a guard or filter over a composite loses it when the composite
does. A guard checks it as a `write`, and a filter refuses a hidden path with
`"Path is hidden"`, as for `write`. So `readOnly()` throws. `overlay` (read-only) and `cow` do not offer it: a create in
the writable layer of `cow` could not also exclude what the base and the whiteouts say.

## Internals

### How the decorators stack

```
+---------------------+
|  GuardedFilesApi    |  policy: throw on denied operations
+---------------------+
|  FilteredFilesApi   |  visibility: pretend hidden paths don't exist
+---------------------+
|  CompositeFilesApi  |  routing: longest-prefix mount, sub-dir remap
+---------------------+
|   backend FilesApi  |  storage: mem / node / s3 / browser …
+---------------------+
```

The decorators implement `FilesApi`, so any of them can wrap any other in
any order. The diagram above is the typical stack but not the only valid
one (e.g. you can put a `FilteredFilesApi` _behind_ a mount to scope its
filter to that mount only).

### CompositeFilesApi — path resolution

1. Input paths are normalized (leading `/`, no trailing `/`, repeated slashes
   and `.` segments collapsed; `..` is kept as a segment, and backslashes are
   not converted).
2. The mount with the **longest matching prefix** wins. The implicit `/`
   mount set by the constructor is always last.
3. The matched prefix is stripped and the mount's `fsPath` is prepended.
4. Mount points themselves appear as synthetic directories in `list()` and
   `stats()`, and `remove()` on a mount point throws. In a listing, a mount
   point replaces any entry the parent backend has at the same path.
5. `list()` merges the owning backend's listing (minus the subtrees of mounts
   inside the listed directory), each such mount's listing (recursive listings
   include nested mounts), and the mount points, into one path-ordered stream.
   `{ after }` is translated into each backend's own paths, and a mount whose
   whole subtree sorts at or before it is not listed at all.

`overlay` and `cow` list their merged directories in the same path order, and
`FilteredFilesApi` and `GuardedFilesApi` pass `after` through unchanged.

### GuardedFilesApi — effective operation matrix

| API method        | Operations checked                             |
| ----------------- | ---------------------------------------------- |
| `read`            | `read`                                         |
| `write`           | `write`                                        |
| `createExclusive` | `write`                                        |
| `mkdir`           | `mkdir`                                        |
| `remove`          | `remove`                                       |
| `list`            | `list` on the path AND on each directory entry |
| `stats`           | `list`                                         |
| `exists`          | `read`                                         |
| `move(s, t)`      | `move`+`read` on `s`; `move`+`write` on `t`    |
| `copy(s, t)`      | `copy`+`read` on `s`; `copy`+`write` on `t`    |

This expansion makes `read`/`write`-scoped guards apply naturally to
`move`/`copy` as well, so callers don't need to repeat the same prefix in
multiple operation lists.

### FilteredFilesApi — silent vs loud failures

| Hidden path on call                   | Behaviour                                               |
| ------------------------------------- | ------------------------------------------------------- |
| `read` / `list`                       | empty iterable                                          |
| `stats`                               | `undefined`                                             |
| `exists`                              | `false`                                                 |
| `remove`                              | `false`                                                 |
| `move` / `copy`                       | `false` (no side effect)                                |
| `write` / `mkdir` / `createExclusive` | throws `"Path is hidden"` (silent drop would lose data) |

### What it refuses, and what is not atomic

- The root mount (`/`) is fixed at construction; you cannot remount it.
- Mount points are immutable — `remove()` on a mount point throws.
- Cross-mount `move` is copy + delete; not atomic: while it runs the content exists in both
  places. If the copy succeeds but the source cannot be removed, the removal is retried once,
  then `move` throws a `MoveIncompleteError` (the target holds the new content, the source still
  exists) instead of returning `false`. A move within one mount is delegated, and is as atomic
  as that backend's.
- `cow` `move` is copy + delete too, and not atomic: the composite view of the source is copied
  into the writable layer, then the source is removed (or hidden behind a whiteout). A source
  that cannot be removed is retried once, then throws `MoveIncompleteError`. An existing target
  is treated as `rename(2)` treats it, like `MemFilesApi`: a file replaces a file and a directory
  an empty directory; a file onto a directory, a directory onto a file or a non-empty directory,
  a directory into its own subtree, or a target below a file returns `false` and changes nothing.
- `newPathFilter()` (no args) hides nothing; entries that normalize to
  `"/"` (empty string, `"/"`) are dropped because they would otherwise hide
  the whole tree.
- `newRegexpPathFilter()` (no args) hides nothing. Avoid stateful flags
  (`/g`, `/y`) — `RegExp.prototype.test` mutates `lastIndex` between calls
  and will give surprising results.
- `newGlobPathFilter()` (no args) hides nothing. Globs are anchored
  (compiled without the RegExp `g` flag) and run in `globstar` mode, so
  `*` does not cross `/`; use `**` to span segments. `/foo/**` matches
  descendants of `/foo` but not `/foo` itself.

### Dependencies

- `@statewalker/webrun-files` — core `FilesApi` interface and path utilities.

### Credits

- `globToRegExp` (in [`src/glob-to-regexp.ts`](src/glob-to-regexp.ts)) is a
  TypeScript port of [`glob-to-regexp`](https://github.com/fitzgen/glob-to-regexp)
  by Nick Fitzgerald (BSD 2-Clause). The port preserves the original
  semantics; only the surface API has been re-typed for TypeScript. See the
  upstream repository for the full license text.

## License

MIT
