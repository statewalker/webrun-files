import type { FileInfo, FileStats, FilesApi } from "@statewalker/webrun-files";
import { joinPath, normalizePath } from "@statewalker/webrun-files";

/**
 * Prefix of an OCI whiteout: an empty file `.wh.<name>` hides `<name>` in
 * the layers below, beside it in the same directory (OCI image spec,
 * `layer.md`, "Whiteouts").
 */
export const WHITEOUT_PREFIX = ".wh.";

/**
 * Name of OCI's opaque whiteout: an empty file `.wh..wh..opq` in a directory
 * hides everything the layers below have in that directory.
 */
export const OPAQUE_WHITEOUT = ".wh..wh..opq";

/**
 * The opaque marker `cow` wrote before it followed OCI. `cow` still reads it
 * as opaque so older writable layers keep their meaning, but never writes it.
 * An OCI tool (and `overlay`) reads it as a whiteout of a file named `.opq`.
 */
export const LEGACY_OPAQUE_WHITEOUT = ".wh..opq";

/** Marker names a {@link LayerStack} reads. */
export interface MarkerNames {
  /** Prefix of a per-name whiteout. */
  whiteoutPrefix: string;
  /** Names that make their directory opaque. */
  opaqueNames: readonly string[];
}

/**
 * Resolves paths through layers ordered **top first**, honouring whiteouts and
 * opaque markers the way OCI applies them:
 *
 * - a marker hides content only in the layers **below** its own;
 * - `.wh.<name>` hides `<name>` (and all it holds) below;
 * - an opaque marker hides every child of its directory below;
 * - a non-directory hides whatever lower layers hold beneath that path;
 * - markers themselves are never visible (names with the prefix are reserved).
 */
export class LayerStack {
  readonly layers: readonly FilesApi[];
  private readonly names: MarkerNames;

  constructor(layers: readonly FilesApi[], names: MarkerNames) {
    this.layers = layers;
    this.names = names;
  }

  /** True for a whiteout or opaque marker name. */
  isMarker(name: string): boolean {
    return name.startsWith(this.names.whiteoutPrefix) || this.names.opaqueNames.includes(name);
  }

  /** The name a whiteout entry hides, or undefined for a non-whiteout. */
  private hiddenBy(name: string): string | undefined {
    if (!name.startsWith(this.names.whiteoutPrefix)) return undefined;
    if (this.names.opaqueNames.includes(name)) return undefined;
    const hidden = name.slice(this.names.whiteoutPrefix.length);
    return hidden.length > 0 ? hidden : undefined;
  }

  private async isOpaque(layer: FilesApi, dir: string): Promise<boolean> {
    for (const name of this.names.opaqueNames) {
      if (await layer.exists(joinPath(dir, name))) return true;
    }
    return false;
  }

  private async hasWhiteout(layer: FilesApi, dir: string, name: string): Promise<boolean> {
    return layer.exists(joinPath(dir, `${this.names.whiteoutPrefix}${name}`));
  }

  /**
   * How many layers, from the top, may show content at `path`: layers at or
   * past the returned index are hidden there by a marker or a non-directory
   * above. Zero when the path cannot exist in this view.
   */
  async reach(path: string): Promise<number> {
    const p = normalizePath(path);
    let limit = this.layers.length;
    if (p === "/") return limit;
    const segments = p.slice(1).split("/");
    if (segments.some((s) => this.isMarker(s))) return 0;
    let dir = "/";
    for (let j = 0; j < segments.length; j++) {
      const name = segments[j] as string;
      for (let i = 0; i < limit - 1; i++) {
        const layer = this.layers[i] as FilesApi;
        if ((await this.isOpaque(layer, dir)) || (await this.hasWhiteout(layer, dir, name))) {
          limit = i + 1;
          break;
        }
      }
      const child = joinPath(dir, name);
      if (j < segments.length - 1) {
        limit = await this.directoryReach(child, limit);
        if (limit === 0) return 0;
      }
      dir = child;
    }
    return limit;
  }

  /**
   * Narrows `limit` for the content below directory `dir`: the topmost layer
   * holding `dir` must hold a directory, and a lower layer holding a
   * non-directory there cuts off itself and everything beneath it.
   */
  private async directoryReach(dir: string, limit: number): Promise<number> {
    let seenDirectory = false;
    for (let i = 0; i < limit; i++) {
      const kind = (await (this.layers[i] as FilesApi).stats(dir))?.kind;
      if (!kind) continue;
      if (kind !== "directory") return seenDirectory ? i : 0;
      seenDirectory = true;
    }
    return seenDirectory ? limit : 0;
  }

  /** The topmost visible layer holding `path`, with its stats. */
  async locate(path: string): Promise<{ layer: FilesApi; stats: FileStats } | undefined> {
    const limit = await this.reach(path);
    for (let i = 0; i < limit; i++) {
      const layer = this.layers[i] as FilesApi;
      const stats = await layer.stats(path);
      if (stats) return { layer, stats };
    }
    return undefined;
  }

  /**
   * Visible direct children of directory `dir`, the topmost layer winning a
   * name clash. Markers are hidden; each layer's whiteouts and opaque marker
   * apply to the layers below it.
   */
  async children(dir: string): Promise<FileInfo[]> {
    const d = normalizePath(dir);
    const limit = await this.directoryReach(d, await this.reach(d));
    const merged = new Map<string, FileInfo>();
    const hidden = new Set<string>();
    for (let i = 0; i < limit; i++) {
      const layer = this.layers[i] as FilesApi;
      if ((await layer.stats(d))?.kind !== "directory") continue;
      const whiteouts: string[] = [];
      let opaque = false;
      for await (const entry of layer.list(d)) {
        if (this.isMarker(entry.name)) {
          if (this.names.opaqueNames.includes(entry.name)) opaque = true;
          const name = this.hiddenBy(entry.name);
          if (name !== undefined) whiteouts.push(name);
          continue;
        }
        if (merged.has(entry.name) || hidden.has(entry.name)) continue;
        merged.set(entry.name, entry);
      }
      if (opaque) break;
      for (const name of whiteouts) hidden.add(name);
    }
    return [...merged.values()];
  }
}
