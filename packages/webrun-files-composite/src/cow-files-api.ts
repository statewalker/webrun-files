import type {
  FileInfo,
  FileStats,
  FilesApi,
  ListOptions,
  ReadOptions,
} from "@statewalker/webrun-files";
import {
  basename,
  dirname,
  joinPath,
  listInPathOrder,
  normalizePath,
  removeMovedSource,
} from "@statewalker/webrun-files";
import {
  LayerStack,
  LEGACY_OPAQUE_WHITEOUT,
  OPAQUE_WHITEOUT,
  WHITEOUT_PREFIX,
} from "./whiteouts.js";

/** Options for {@link cow}. */
export interface CowOptions {
  /**
   * Filename prefix for per-path whiteout markers, stored in the writable
   * layer. A whiteout for `/dir/name` lives at `/dir/<prefix>name`, for a
   * file and a directory alike. Defaults to {@link WHITEOUT_PREFIX} (`".wh."`).
   */
  whiteoutPrefix?: string;
  /**
   * Filename for the opaque-directory marker, stored as a child of a
   * directory recreated over a removed one, so the base's old content stays
   * hidden. Defaults to {@link OPAQUE_WHITEOUT} (`".wh..wh..opq"`). With the
   * default, the legacy {@link LEGACY_OPAQUE_WHITEOUT} (`".wh..opq"`) is still
   * read as opaque, never written.
   */
  opaqueName?: string;
}

/**
 * Copy-on-write view: a writable layer over a read-only `base`. The `base`
 * is **never** mutated — every change (write, delete, move) is recorded in
 * the `writable` layer, using marker files to record deletions.
 *
 * Resolution precedence for any path:
 * 1. the `writable` layer, if it has the path;
 * 2. otherwise `base`, unless a marker in `writable` hides it there;
 * 3. otherwise the path is absent.
 *
 * Deletions are persisted as OCI whiteouts inside the writable layer, so they
 * survive across process restarts, work over any `FilesApi` backend, and the
 * writable layer reads as an OCI layer over `base` (see {@link overlay}).
 * Removing `/a/b` writes `/a/.wh.b`; recreating a removed directory writes
 * `.wh..wh..opq` in it. Markers are hidden from `read` / `list` / `stats` /
 * `exists`.
 *
 * Use {@link cow} to construct one.
 */
class CowFilesApi implements FilesApi {
  private readonly base: FilesApi;
  private readonly writable: FilesApi;
  private readonly whiteoutPrefix: string;
  private readonly opaqueName: string;
  private readonly stack: LayerStack;

  constructor(base: FilesApi, writable: FilesApi, opts?: CowOptions) {
    this.base = base;
    this.writable = writable;
    this.whiteoutPrefix = opts?.whiteoutPrefix ?? WHITEOUT_PREFIX;
    this.opaqueName = opts?.opaqueName ?? OPAQUE_WHITEOUT;
    const opaqueNames =
      opts?.opaqueName === undefined
        ? [OPAQUE_WHITEOUT, LEGACY_OPAQUE_WHITEOUT]
        : [this.opaqueName];
    this.stack = new LayerStack([writable, base], {
      whiteoutPrefix: this.whiteoutPrefix,
      opaqueNames,
    });
  }

  // --- marker helpers ---

  private whiteoutPath(path: string): string {
    const p = normalizePath(path);
    return joinPath(dirname(p), `${this.whiteoutPrefix}${basename(p)}`);
  }

  private opaquePath(dir: string): string {
    return joinPath(normalizePath(dir), this.opaqueName);
  }

  /**
   * Makes `path` writable in the view: every whiteout on it or an ancestor is
   * lifted. A removed directory that comes back is marked opaque first, so the
   * base's old content stays hidden (the marker is written before the
   * whiteout goes, so an interrupted call never shows that content).
   */
  private async liftWhiteouts(path: string, asDirectory: boolean): Promise<void> {
    const p = normalizePath(path);
    if (p === "/") return;
    let dir = "/";
    const segments = p.slice(1).split("/");
    for (let j = 0; j < segments.length; j++) {
      dir = joinPath(dir, segments[j] as string);
      const marker = this.whiteoutPath(dir);
      if (!(await this.writable.exists(marker))) continue;
      const becomesDirectory = j < segments.length - 1 || asDirectory;
      if (becomesDirectory && (await this.base.stats(dir))?.kind === "directory") {
        await this.writable.write(this.opaquePath(dir), []);
      }
      await this.writable.remove(marker);
    }
  }

  // --- FilesApi ---

  async *read(path: string, options?: ReadOptions): AsyncIterable<Uint8Array> {
    const found = await this.stack.locate(path);
    if (found) yield* found.layer.read(path, options);
  }

  async write(
    path: string,
    content: Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
  ): Promise<void> {
    await this.liftWhiteouts(path, false);
    await this.writable.write(path, content);
  }

  async mkdir(path: string): Promise<void> {
    await this.liftWhiteouts(path, true);
    await this.writable.mkdir(path);
  }

  async stats(path: string): Promise<FileStats | undefined> {
    return (await this.stack.locate(path))?.stats;
  }

  async exists(path: string): Promise<boolean> {
    return (await this.stack.locate(path)) !== undefined;
  }

  /** Merged children, walked in `comparePaths` order. */
  async *list(path: string, options?: ListOptions): AsyncIterable<FileInfo> {
    const dir = normalizePath(path);
    if ((await this.stats(dir))?.kind !== "directory") return;
    yield* listInPathOrder(dir, (d) => this.stack.children(d), options);
  }

  async remove(path: string): Promise<boolean> {
    const p = normalizePath(path);
    if (!(await this.stack.locate(p))) return false;
    if (p === "/") {
      // Clear the writable root child by child: backends differ on removing "/" itself.
      const children: string[] = [];
      for await (const entry of this.writable.list(p)) children.push(entry.path);
      for (const child of children) await this.writable.remove(child);
    } else if (await this.writable.exists(p)) {
      await this.writable.remove(p);
    }
    // With the writable entry gone, whatever still shows comes from the base:
    // hide it with a whiteout beside it (OCI's `.wh.<name>`, file or directory).
    // The root has no parent to hold a whiteout: mark it opaque instead.
    if (p === "/") {
      if ((await this.stack.children(p)).length > 0) {
        await this.writable.write(this.opaquePath(p), []);
      }
    } else if (await this.stack.locate(p)) {
      await this.writable.write(this.whiteoutPath(p), []);
    }
    return true;
  }

  /**
   * NOT atomic: the composite view of the source is copied into the writable layer,
   * then the source is removed (deleted from the writable layer and/or hidden behind
   * a whiteout). While it runs the content exists in both places, and a directory
   * appears in the target file by file. A failed copy throws and keeps the source. If
   * the copy succeeds but the source cannot be removed, the removal is retried once,
   * then a `MoveIncompleteError` is thrown: the target holds the new content and the
   * source still exists. False is never returned for a half-done move.
   *
   * An existing target (as the composite view shows it) is treated as POSIX
   * `rename(2)` treats it, like `MemFilesApi` and `NodeFilesApi`: a file replaces a
   * file, and a directory replaces an empty directory. Everything else returns false
   * and changes nothing: a file onto a directory, a directory onto a file or onto a
   * non-empty directory, a directory into its own subtree, a target below a file, and
   * a missing source. A move onto itself is a successful no-op.
   */
  async move(source: string, target: string): Promise<boolean> {
    const from = normalizePath(source);
    const to = normalizePath(target);
    const stats = await this.stats(from);
    if (!stats) return false;
    if (from === to) return true;
    if (from === "/" || to.startsWith(`${from}/`)) return false;
    for (let dir = dirname(to); dir !== "/"; dir = dirname(dir)) {
      const kind = (await this.stats(dir))?.kind;
      if (kind === "file") return false;
      if (kind === "directory") break;
    }
    const targetStats = await this.stats(to);
    if (targetStats) {
      if (targetStats.kind !== stats.kind) return false;
      if (targetStats.kind === "directory") {
        for await (const _ of this.list(to)) return false;
      }
    }
    await this.copyInto(from, to, stats);
    await removeMovedSource(this, from, to);
    return true;
  }

  async copy(source: string, target: string): Promise<boolean> {
    const stats = await this.stats(source);
    if (!stats) return false;
    await this.copyInto(source, target, stats);
    return true;
  }

  /** Copies the composite view of `src` into the writable layer at `tgt`. */
  private async copyInto(src: string, tgt: string, stats: FileStats): Promise<void> {
    if (stats.kind === "file") {
      await this.write(tgt, this.read(src));
      return;
    }
    await this.mkdir(tgt);
    for await (const entry of this.list(src)) {
      await this.copyInto(entry.path, joinPath(tgt, entry.name), entry);
    }
  }
}

/**
 * Builds a copy-on-write `FilesApi`: a `writable` layer over a read-only
 * `base`. Reads fall through to `base`; every write goes to `writable`;
 * `base` is never mutated. Deletions are persisted as OCI whiteouts in
 * `writable` (`.wh.<name>` beside a removed file or directory, `.wh..wh..opq`
 * in a directory recreated over a removed one), so they survive over any
 * backend and across restarts, and `writable` reads as an OCI layer.
 *
 * @param base The read-only lower layer. Never mutated.
 * @param writable The upper layer that captures all changes and markers.
 * @param opts Marker naming overrides (see {@link CowOptions}).
 * @returns A read/write `FilesApi` composing the two layers.
 *
 * @example
 * ```ts
 * const fs = cow(releaseFiles, new MemFilesApi());
 * await fs.write("/a.txt", data); // captured in the writable layer
 * await fs.remove("/base-only");  // whiteout marker; base untouched
 * ```
 */
export function cow(base: FilesApi, writable: FilesApi, opts?: CowOptions): FilesApi {
  return new CowFilesApi(base, writable, opts);
}
