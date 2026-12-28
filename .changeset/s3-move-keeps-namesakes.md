---
"@statewalker/webrun-files-s3": patch
---

Moving a file no longer deletes the objects under its name (`docs/x` beside `docs`) when the answer to the deletion is lost, and a file moved onto itself stays.
