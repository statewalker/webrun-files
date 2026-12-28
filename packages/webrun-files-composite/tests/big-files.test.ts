import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { createBigFilesApiTests } from "@statewalker/webrun-files-tests";
import {
  CompositeFilesApi,
  cow,
  FilteredFilesApi,
  GuardedFilesApi,
  newPathFilter,
} from "../src/index.js";

// The suite works under /big, so mounting there routes every call through the mount.
createBigFilesApiTests("CompositeFilesApi (mounted)", async () => {
  const composite = new CompositeFilesApi(new MemFilesApi());
  composite.mount("/big", new MemFilesApi());
  return { api: composite };
});

// These hand the streams of the store beneath through: a smaller file shows it.
const options = { size: 16 * 1024 * 1024 };
createBigFilesApiTests(
  "cow",
  async () => ({ api: cow(new MemFilesApi(), new MemFilesApi()) }),
  options,
);
createBigFilesApiTests(
  "FilteredFilesApi",
  async () => ({ api: new FilteredFilesApi(new MemFilesApi(), newPathFilter("/.hidden")) }),
  options,
);
createBigFilesApiTests(
  "GuardedFilesApi",
  async () => ({ api: new GuardedFilesApi(new MemFilesApi(), []) }),
  options,
);
