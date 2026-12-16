---
"@statewalker/webrun-files-sqlite": patch
---

Writes that run outside a transaction now wait for another connection's write lock instead of failing with `SQLITE_BUSY` ("database is locked"). `SqlarFilesApi` (`write`, `createExclusive`, `mkdir`, `symlink`, `copy`, `remove`, `init`) and `SqliteFilesApi` (`mkdir`, `init`) run each such statement in a transaction of its own, with the same short capped backoff as transactions get: only a `BEGIN IMMEDIATE` that SQLite refused is tried again, so no statement runs twice. `createExclusive` on a second connection returns `true` or `false` while the first connection is inside a `move`. A `Db` without db-sqlite's transaction hook runs these statements as before, without the retry.
