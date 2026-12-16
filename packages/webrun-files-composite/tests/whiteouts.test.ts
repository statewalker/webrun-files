import type { FilesApi } from "@statewalker/webrun-files";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import {
  cow,
  LEGACY_OPAQUE_WHITEOUT,
  OPAQUE_WHITEOUT,
  overlay,
  WHITEOUT_PREFIX,
} from "../src/index.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function readText(api: FilesApi, path: string): Promise<string> {
  let text = "";
  for await (const chunk of api.read(path)) text += decoder.decode(chunk, { stream: true });
  return text + decoder.decode();
}

async function write(api: FilesApi, path: string, text = ""): Promise<void> {
  await api.write(path, text ? [encoder.encode(text)] : []);
}

/** Builds a layer from OCI-style entries: `dir/` is a directory, anything else a file. */
async function layer(...entries: string[]): Promise<MemFilesApi> {
  const api = new MemFilesApi();
  for (const entry of entries) {
    if (entry.endsWith("/")) await api.mkdir(`/${entry.slice(0, -1)}`);
    else await write(api, `/${entry}`, entry);
  }
  return api;
}

/** Every path of a recursive listing, sorted, as `a/b` (directories end with `/`). */
async function tree(api: FilesApi, dir = "/"): Promise<string[]> {
  const out: string[] = [];
  for await (const entry of api.list(dir, { recursive: true })) {
    out.push(`${entry.path.slice(1)}${entry.kind === "directory" ? "/" : ""}`);
  }
  return out.sort();
}

describe("whiteout constants", () => {
  it("are the names OCI writes", () => {
    expect(WHITEOUT_PREFIX).toBe(".wh.");
    expect(OPAQUE_WHITEOUT).toBe(".wh..wh..opq");
    expect(LEGACY_OPAQUE_WHITEOUT).toBe(".wh..opq");
  });
});

// ---------------------------------------------------------------
// overlay — the OCI image-spec examples (layer.md, "Whiteouts")
// ---------------------------------------------------------------

describe("overlay honours OCI whiteouts", () => {
  it("spec example: explicit whiteouts of a file, a nested file and a directory", async () => {
    const base = await layer("file1", "a/file2", "b/", "c/file3");
    const next = await layer(".wh.file1", "a/.wh.file2", ".wh.b", "file4");
    const view = overlay(next, base);

    expect(await tree(view)).toEqual(["a/", "c/", "c/file3", "file4"]);
    expect(await view.exists("/file1")).toBe(false);
    expect(await view.exists("/a/file2")).toBe(false);
    expect(await view.exists("/b")).toBe(false);
    expect(await view.stats("/b")).toBeUndefined();
    expect(await readText(view, "/file1")).toBe("");
    expect(await readText(view, "/c/file3")).toBe("c/file3");
    expect(await readText(view, "/file4")).toBe("file4");
  });

  it("spec example: an opaque whiteout hides every lower child of bin/", async () => {
    const base = await layer(
      "etc/my-app-config",
      "bin/my-app-binary",
      "bin/my-app-tools",
      "bin/tools/my-app-tool-one",
    );
    const next = await layer(`bin/${OPAQUE_WHITEOUT}`);
    const view = overlay(next, base);

    expect(await tree(view)).toEqual(["bin/", "etc/", "etc/my-app-config"]);
    expect(await view.exists("/bin")).toBe(true);
    expect(await view.exists("/bin/my-app-binary")).toBe(false);
    expect(await view.exists("/bin/tools")).toBe(false);
    expect(await view.exists("/bin/tools/my-app-tool-one")).toBe(false);
  });

  it("spec example: explicit whiteouts are equivalent to the opaque one", async () => {
    const base = await layer(
      "etc/my-app-config",
      "bin/my-app-binary",
      "bin/my-app-tools",
      "bin/tools/my-app-tool-one",
    );
    const next = await layer("bin/.wh.my-app-binary", "bin/.wh.my-app-tools", "bin/.wh.tools");
    const view = overlay(next, base);

    expect(await tree(view)).toEqual(["bin/", "etc/", "etc/my-app-config"]);
    expect(await view.exists("/bin/tools/my-app-tool-one")).toBe(false);
  });

  it("spec example: a/b deleted and recreated with a/b/c/foo", async () => {
    const base = await layer("a/b/c/bar");
    const next = await layer(`a/${OPAQUE_WHITEOUT}`, "a/b/c/foo");
    const view = overlay(next, base);

    expect(await tree(view)).toEqual(["a/", "a/b/", "a/b/c/", "a/b/c/foo"]);
    expect(await view.exists("/a/b/c/bar")).toBe(false);
    expect(await readText(view, "/a/b/c/foo")).toBe("a/b/c/foo");
  });

  it("whiteouts apply only to lower layers, not to their own layer", async () => {
    const base = await layer("x");
    const next = await layer(".wh.x", "x");
    // `next` both whites out and carries `x`: its own `x` stays visible.
    const view = overlay(next, base);
    expect(await readText(view, "/x")).toBe("x");
    expect(await tree(view)).toEqual(["x"]);

    const opaque = await layer(`d/${OPAQUE_WHITEOUT}`, "d/own");
    const view2 = overlay(opaque, await layer("d/lower"));
    expect(await tree(view2)).toEqual(["d/", "d/own"]);
  });

  it("a whiteout in a middle layer hides the bottom but not the top", async () => {
    const bottom = await layer("f", "d/inner");
    const middle = await layer(".wh.f", ".wh.d");
    const top = await layer("f");
    const view = overlay(top, middle, bottom);
    expect(await tree(view)).toEqual(["f"]);
    expect(await readText(view, "/f")).toBe("f");
    expect(await view.exists("/d/inner")).toBe(false);
  });

  it("an upper file replacing a lower directory hides the directory's content", async () => {
    const base = await layer("clash/inside");
    const next = await layer("clash");
    const view = overlay(next, base);
    expect((await view.stats("/clash"))?.kind).toBe("file");
    expect(await view.exists("/clash/inside")).toBe(false);
    expect(await readText(view, "/clash/inside")).toBe("");
  });

  it("markers never appear in list, stats, exists or read", async () => {
    const base = await layer("gone", "d/x");
    const next = await layer(".wh.gone", `d/${OPAQUE_WHITEOUT}`);
    const view = overlay(next, base);
    for (const marker of ["/.wh.gone", `/d/${OPAQUE_WHITEOUT}`]) {
      expect(await view.exists(marker)).toBe(false);
      expect(await view.stats(marker)).toBeUndefined();
      expect(await readText(view, marker)).toBe("");
    }
    expect(await tree(view)).toEqual(["d/"]);
    // A marker on the bottom layer is hidden too: `.wh.` names are reserved.
    const alone = overlay(await layer(".wh.nothing", "kept"));
    expect(await tree(alone)).toEqual(["kept"]);
  });

  it("reads the legacy `.wh..opq` as OCI does: a whiteout of `.opq`", async () => {
    const base = await layer("d/x");
    const view = overlay(await layer(`d/${LEGACY_OPAQUE_WHITEOUT}`), base);
    expect(await tree(view)).toEqual(["d/", "d/x"]);
  });
});

// ---------------------------------------------------------------
// cow — writes OCI's encoding
// ---------------------------------------------------------------

describe("cow writes OCI whiteouts", () => {
  async function setup() {
    const base = await layer("keep", "dir/deep", "dir/sub/nested");
    const writable = new MemFilesApi();
    return { base, writable, api: cow(base, writable) };
  }

  it("remove of a base directory writes /.wh.dir and the directory is gone", async () => {
    const { base, writable, api } = await setup();
    expect(await api.remove("/dir")).toBe(true);
    expect(await writable.exists("/.wh.dir")).toBe(true);
    expect(await writable.exists(`/dir/${LEGACY_OPAQUE_WHITEOUT}`)).toBe(false);
    expect(await writable.exists(`/dir/${OPAQUE_WHITEOUT}`)).toBe(false);

    expect(await api.exists("/dir")).toBe(false);
    expect(await api.stats("/dir")).toBeUndefined();
    expect(await api.exists("/dir/deep")).toBe(false);
    expect(await api.exists("/dir/sub/nested")).toBe(false);
    expect(await tree(api)).toEqual(["keep"]);
    expect(await base.exists("/dir/deep")).toBe(true);
    // persists over a fresh cow on the same writable layer
    expect(await cow(base, writable).exists("/dir")).toBe(false);
  });

  it("remove of a base file writes .wh.<name> beside it", async () => {
    const { writable, api } = await setup();
    expect(await api.remove("/dir/deep")).toBe(true);
    expect(await writable.exists("/dir/.wh.deep")).toBe(true);
    expect(await tree(api)).toEqual(["dir/", "dir/sub/", "dir/sub/nested", "keep"]);
  });

  it("writing under a removed directory writes .wh..wh..opq and lists only new children", async () => {
    const { writable, api } = await setup();
    await api.remove("/dir");
    await write(api, "/dir/fresh", "fresh");

    expect(await writable.exists("/.wh.dir")).toBe(false);
    expect(await writable.exists(`/dir/${OPAQUE_WHITEOUT}`)).toBe(true);
    expect(await tree(api, "/dir")).toEqual(["dir/fresh"]);
    expect(await api.exists("/dir/deep")).toBe(false);
    expect(await api.exists("/dir/sub")).toBe(false);
    expect(await readText(api, "/dir/fresh")).toBe("fresh");
  });

  it("a deep write under a removed directory hides the old subtree at every level", async () => {
    const { writable, api } = await setup();
    await api.remove("/dir");
    await write(api, "/dir/sub/new", "new");
    expect(await writable.exists(`/dir/${OPAQUE_WHITEOUT}`)).toBe(true);
    expect(await tree(api, "/dir")).toEqual(["dir/sub/", "dir/sub/new"]);
    expect(await api.exists("/dir/sub/nested")).toBe(false);
  });

  it("mkdir over a removed directory recreates it empty", async () => {
    const { writable, api } = await setup();
    await api.remove("/dir");
    await api.mkdir("/dir");
    expect(await writable.exists(`/dir/${OPAQUE_WHITEOUT}`)).toBe(true);
    expect((await api.stats("/dir"))?.kind).toBe("directory");
    expect(await tree(api, "/dir")).toEqual([]);
  });

  it("removing a recreated directory whites it out again", async () => {
    const { writable, api } = await setup();
    await api.remove("/dir");
    await write(api, "/dir/fresh", "fresh");
    expect(await api.remove("/dir")).toBe(true);
    expect(await writable.exists("/.wh.dir")).toBe(true);
    expect(await api.exists("/dir")).toBe(false);
    expect(await tree(api)).toEqual(["keep"]);
  });

  it("remove of the root hides the whole base with an opaque marker", async () => {
    const { base, writable, api } = await setup();
    await write(api, "/own", "own");
    expect(await api.remove("/")).toBe(true);
    expect(await writable.exists(`/${OPAQUE_WHITEOUT}`)).toBe(true);
    expect(await tree(api)).toEqual([]);
    expect(await api.exists("/keep")).toBe(false);
    expect(await base.exists("/keep")).toBe(true);
    await write(api, "/new", "new");
    expect(await tree(api)).toEqual(["new"]);
  });

  it("the writable layer reads as an OCI layer through overlay", async () => {
    const { base, writable, api } = await setup();
    await api.remove("/keep");
    await api.remove("/dir");
    await write(api, "/dir/fresh", "fresh");
    expect(await tree(overlay(writable, base))).toEqual(await tree(api));
  });

  it("never writes the legacy opaque marker", async () => {
    const { writable, api } = await setup();
    await api.remove("/dir/sub");
    await api.remove("/dir");
    await api.mkdir("/dir");
    await write(api, "/dir/sub/x", "x");
    const names: string[] = [];
    for await (const e of writable.list("/", { recursive: true })) names.push(e.name);
    expect(names).not.toContain(LEGACY_OPAQUE_WHITEOUT);
  });

  it("reads a writable layer holding the legacy .wh..opq as before", async () => {
    const base = await layer("keep", "dir/deep", "dir/sub/nested");
    const writable = new MemFilesApi();
    // What an older cow wrote for `remove("/dir")` then `write("/dir/fresh")`.
    await write(writable, `/dir/${LEGACY_OPAQUE_WHITEOUT}`);
    await write(writable, "/dir/fresh", "fresh");
    const api = cow(base, writable);

    expect(await api.exists("/dir")).toBe(true);
    expect(await api.exists("/dir/deep")).toBe(false);
    expect(await api.exists("/dir/sub/nested")).toBe(false);
    expect(await tree(api)).toEqual(["dir/", "dir/fresh", "keep"]);

    // And a removal over it now writes the OCI encoding.
    expect(await api.remove("/dir")).toBe(true);
    expect(await writable.exists("/.wh.dir")).toBe(true);
    expect(await tree(api)).toEqual(["keep"]);
  });

  it("CowOptions defaults are the exported constants", async () => {
    const { writable, api } = await setup();
    await api.remove("/keep");
    await api.remove("/dir");
    await api.mkdir("/dir");
    expect(await writable.exists(`/${WHITEOUT_PREFIX}keep`)).toBe(true);
    expect(await writable.exists(`/dir/${OPAQUE_WHITEOUT}`)).toBe(true);
  });

  it("custom marker names are used for writing and reading", async () => {
    const base = await layer("dir/deep");
    const writable = new MemFilesApi();
    const api = cow(base, writable, { whiteoutPrefix: ".del.", opaqueName: ".del..all" });
    await api.remove("/dir");
    expect(await writable.exists("/.del.dir")).toBe(true);
    await write(api, "/dir/x", "x");
    expect(await writable.exists("/dir/.del..all")).toBe(true);
    expect(await tree(api)).toEqual(["dir/", "dir/x"]);
  });
});
