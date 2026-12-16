---
"@statewalker/webrun-files-sqlite": patch
---

A write transaction that SQLite refuses to start because another connection to the same database file holds the write lock (`SQLITE_BUSY`, "database is locked") is now tried again, with a short capped backoff, instead of failing at once. Two `SqliteFilesApi` instances over one file, in one process or two, then race `createExclusive` as a compare-and-swap: exactly one wins and the other returns `false` rather than throwing. Only a transaction that did not start is retried, so no callback runs twice. `SqlarFilesApi.move` gets the same retry.
