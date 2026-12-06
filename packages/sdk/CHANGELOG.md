# Changelog

## 0.6.0

### Major Changes

- Replaced the `sourceAdapter` naming with the bin-definition vocabulary. Author bin definitions with `defineBin`, `defineBinAction`, and `createBinContext`, and use `BinDefinition` and `BinManifest` as the public authoring types. The package continues to publish as `@boringparts/binny-sdk`; all `SourceAdapter*` exports were removed without compatibility aliases.
- The public protocol matrix is now `httpApi: 15`, `archiveQuery: 8`, and `runtime: 11`. SDK-generated runtimes, manifests, and HTTP clients must move together with the platform because older protocol fields are rejected.
- Bin definitions that need GitHub access read `GITHUB_TOKEN` from the runtime container environment. The token accepts a bare value or a `Bearer ` / `token ` prefix, must not be declared in `configSchema`, and is never returned by configuration or `check` output.

### Minor Changes

- The archive search API now returns `previousRevisionId` for each matched bin view. It identifies the newest earlier revision of the same item in that bin before the matched `archiveSeq`, excluding the current revision and observations separated by a deletion gap. A first observation returns `null`. Pass the pair to `binny archive diff <previousRevisionId> <revisionId>`.
- Archive search candidate pages accept `limit` values from 1 to 500 and default to 20. Distribution, bin-filter, submission, and run-list limits are separate contracts and keep their previous bounds.
- `GET /bins` and `GET /bins/:binId` expose an objective `lastRun` summary with `runId`, `action`, `status`, `triggerType`, `createdAt`, optional `startedAt` and `finishedAt`, and `stopReasonCode` for terminal runs. It is `null` when the bin has no run history.
- Use `binny bin extension-fields <bin-id>` to discover declared extension query fields, summary fields, and `searchRelations`. Related item reads resolve declared relation roles within the matched bin view and archive snapshot and return deduplicated full revisions in `relatedRevisions`.

## 0.5.0

The first published authoring SDK release provides `defineSourceAdapter`, `defineSourceAdapterAction`, `createSourceAdapterContext`, `parseSourceAdapterInput`, `sourceAdapterManifest`, and `sourceAdapterActionError` for building source adapters. It also includes helpers for archive bodies, resources, media, source times, and browser access. The `0.6.0` release renamed these authoring interfaces to the bin-definition vocabulary without compatibility aliases.
