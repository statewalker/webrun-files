/**
 * The shared suites over the views that never write: what is written beneath a view reads through
 * it as through any FilesApi.
 */
import type { FilesApi } from "@statewalker/webrun-files";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { createBigFilesApiTests, createFilesApiTests } from "@statewalker/webrun-files-tests";
import { overlay, readOnly } from "../src/index.js";

/** Reads through `view`, writes to `store`, which it shows. */
function writtenBeneath(view: FilesApi, store: MemFilesApi): FilesApi {
  return {
    read: (path, options) => view.read(path, options),
    list: (path, options) => view.list(path, options),
    stats: (path) => view.stats(path),
    exists: (path) => view.exists(path),
    write: (path, content) => store.write(path, content),
    createExclusive: (path, content) => store.createExclusive(path, content),
    mkdir: (path) => store.mkdir(path),
    remove: (path) => store.remove(path),
    move: (source, target) => store.move(source, target),
    copy: (source, target) => store.copy(source, target),
  };
}

const VIEWS: [string, (store: FilesApi) => FilesApi][] = [
  ["readOnly", (store) => readOnly(store)],
  ["overlay (written to its top)", (store) => overlay(store, new MemFilesApi())],
  ["overlay (written beneath an empty top)", (store) => overlay(new MemFilesApi(), store)],
];

for (const [name, viewOf] of VIEWS) {
  const factory = async () => {
    const store = new MemFilesApi();
    return { api: writtenBeneath(viewOf(store), store) };
  };
  createFilesApiTests(name, factory);
  createBigFilesApiTests(name, factory, { size: 16 * 1024 * 1024 });
}
