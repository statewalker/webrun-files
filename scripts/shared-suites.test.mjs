// Every FilesApi in this repository runs the same tests: the shared contract
// (`createFilesApiTests`) and the big file (`createBigFilesApiTests`) of webrun-files-tests, in its
// package's `pnpm test`, so on every pull request. A suite that needs Docker
// (*.integration.test.ts) does not count.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const root = join(import.meta.dirname, "..");

/** Each implementation, by its package: its class, or the function that makes it, and what the
 * names of its suites start with. A new implementation is added here with its tests. */
const IMPLEMENTATIONS = {
  "webrun-files-azure": { AzureBlobFilesApi: "AzureBlobFilesApi" },
  "webrun-files-browser": { BrowserFilesApi: "BrowserFilesApi" },
  "webrun-files-composite": {
    CompositeFilesApi: "CompositeFilesApi",
    CowFilesApi: "cow",
    FilteredFilesApi: "FilteredFilesApi",
    GuardedFilesApi: "GuardedFilesApi",
    OverlayFilesApi: "overlay",
    readOnly: "readOnly",
  },
  "webrun-files-gdrive": { GDriveFilesApi: "GDriveFilesApi" },
  "webrun-files-http": { HttpFilesApi: "HTTP stubs" },
  "webrun-files-mem": { MemFilesApi: "MemFilesApi" },
  "webrun-files-node": { NodeFilesApi: "NodeFilesApi" },
  "webrun-files-rpc": { FilesRpcClient: "FilesRpcClient" },
  "webrun-files-s3": { S3FilesApi: "S3FilesApi" },
  "webrun-files-sqlite": { SqlarFilesApi: "SqlarFilesApi", SqliteFilesApi: "SqliteFilesApi" },
};

const read = (path) => readFileSync(join(root, path), "utf8");
const listed = Object.entries(IMPLEMENTATIONS).flatMap(([pkg, names]) =>
  Object.keys(names).map((name) => `${pkg}: ${name}`),
);

test("every implementation is listed here", () => {
  const found = globSync("packages/*/src/**/*.ts", { cwd: root }).flatMap((path) =>
    [...read(path).matchAll(/^(?:export )?class (\w+)[^{]*\bimplements [^{]*\bFilesApi\b/gm)].map(
      ([, name]) => `${path.split(/[\\/]/)[1]}: ${name}`,
    ),
  );
  // `readOnly` is a GuardedFilesApi set up by a function, not a class
  assert.deepEqual(
    [...found, "webrun-files-composite: readOnly"].sort(),
    listed.sort(),
    "an implementation of FilesApi without the shared suites, or one that is gone",
  );
});

for (const [pkg, implementations] of Object.entries(IMPLEMENTATIONS)) {
  const tests = globSync(`packages/${pkg}/tests/**/*.test.ts`, { cwd: root })
    .filter((path) => !path.endsWith(".integration.test.ts"))
    .map(read)
    .join("\n");
  for (const [name, title] of Object.entries(implementations))
    for (const suite of ["createFilesApiTests", "createBigFilesApiTests"])
      test(`${name} runs ${suite}`, () => {
        // a name given in the call, or, for suites made in a loop, one in the loop's table
        const direct = new RegExp(`\\b${suite}\\(\\s*["'\`]${title}\\b`).test(tests);
        const looped =
          new RegExp(`\\b${suite}\\(\\s*name\\b`).test(tests) &&
          new RegExp(`^\\s*\\[["'\`]${title}\\b`, "m").test(tests);
        assert.ok(direct || looped, `${pkg}: no ${suite}("${title}…") in its tests`);
      });
}
