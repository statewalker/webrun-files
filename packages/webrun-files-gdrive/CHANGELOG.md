# @statewalker/webrun-files-gdrive

## 0.1.0

### Minor Changes

- 5c3868c: New package: a `FilesApi` over a folder of Google Drive, with `fetch` and WebCrypto only.

### Patch Changes

- d1a9978: Credentials Google refuses are said at once: `driveAccessToken` throws a `GDriveError` with Google's reason ("invalid_grant"), and a request it refuses the token for is not repeated.
- Updated dependencies
  - @statewalker/webrun-files@0.12.2
