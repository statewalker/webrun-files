---
"@statewalker/webrun-files-composite": minor
---

`overlay` and `cow` follow OCI whiteouts (statewalker/statewalker-root#815).

- `overlay(top, ...lower)` now honours whiteouts from upper layers: `.wh.<name>` hides `<name>` below it, `.wh..wh..opq` hides every lower child of its directory, and a non-directory hides what lower layers hold beneath it. Markers never show in `list`, `stats`, `exists` or `read`.
- `cow.remove()` of a base directory writes `.wh.<dir>` beside it, so the directory is gone from the view (it used to stay visible and empty). Writing under or `mkdir` of a removed directory writes `.wh..wh..opq` in it, OCI's opaque marker; the default `CowOptions.opaqueName` is now `.wh..wh..opq`.
- Writable layers written before keep their meaning: `cow` still reads the old `.wh..opq` as opaque, but no longer writes it. An older `cow` reading a layer written by this version shows removed directories' base content again; see the README, "Deletions: the OCI whiteout encoding", before rolling back.
- New exports: `WHITEOUT_PREFIX`, `OPAQUE_WHITEOUT`, `LEGACY_OPAQUE_WHITEOUT`, and `LayerStack`, which resolves paths through layers with these markers.
