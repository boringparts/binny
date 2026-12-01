# Changelog

## 0.5.0

### Minor Changes

- Renamed package from `@ykdz/binny` to `@boringparts/binny`.
- Require Node.js 24.0.0 or later and use `@boringparts/cli-contract` 0.7.0. Offline `--schema` results and the exported manifest now use version 6. Command results and usage errors keep wire format version 3.
- Help, validation messages, and text output use English. Help uses descriptive placeholders and lists the flags required by each constraint. `schedule update` now publishes its requirement to supply at least one change and reports `countConstraintViolation` when none is supplied.
- Use `--help`, `--schema`, and `binny service query-contract` for usage and request schemas. The published package no longer includes a README.

## 0.4.0

### Minor Changes

- Released 0.4.0.

  - Bumped the public HTTP API protocol from 10 to 14 and the `/meta/query` archive query contract from 4 to 7.
  - Human sessions now connect directly via VNC. `human open` streams `waiting` records with queue reasons such as `runtime_sleeping`, `runtime_waking`, or `bin_busy` and the last wake error if available. Once ready, it emits a single `ready` record with the service URL's host, the published VNC port, and a one-time eight-character password. Removed `viewerUrl` and `viewerPath`. `human get` and `human close` return session state only.
  - `bin extension-fields` now reports adapter-declared `summaryFields` and `searchRelations`. In `archive search`, each match can include `summaryExtensions`, and the request can select related items with `related: { sourceAdapterId, include }`. Each relation resolves against the same archive snapshot and matched bin view, yielding `readable`, `unreadable`, or `none`. The page deduplicates shared revision bodies and resource states in `relatedRevisions`. Text output includes the view summaries, relation states, and deduplicated related revisions.
  - Business output, errors, and text mode now present facts that callers can combine. Removed `suggestion` and embedded instructions from commands including `service info`, `run list`, and `schedule list`, as well as extension-field diagnostics and pagination text. `run get` includes `sessionState` and the known `humanSession` state. When `archive batch-read` exceeds the reference count or 16 MiB response limit, `error.diagnostic` provides `maxReferences`, `requestedReferences`, `maxResponseBytes`, `references`, and `oversizedRevisionId` when one revision alone exceeds the limit.

## 0.3.0

### Minor Changes

- Released 0.3.0.

  - Bumped the public HTTP API protocol from 5 to 10 and the `/meta/query` archive query contract from 3 to 4.
  - Unified runtime sleep and wake on demand. `bin create` and `bin update` replaced `--browser-idle-timeout-seconds` with `--idle-timeout-seconds` (`runtimeSleep.idleTimeoutSeconds`). `bin list` and `bin get` report `sleeping` and `waking`, the `runtimeSleep` policy, and separate browser `power` state. Run lists, run details, and human sessions now report `queueReason` (`runtime_sleeping` or `runtime_waking`) and `lastWakeError`.
  - `run list` now includes `triggerType` and `stopReasonCode`. `run get` reports the `stage`, `target`, and `abortCause` of failures and cancellations when there is direct evidence.
  - Archive search `timeWindow` now accepts half-open intervals of exact ISO 8601 instants with offsets and without `timeZone`. Set `distribution.order` to `"count"` for descending distinct item counts or `"key"` for group-key order. Read a revision that exceeds the `archive batch-read` 16 MiB limit with `archive revision`.
  - Metadata and query contract requests (`/meta` and `/meta/query`) retry transient failures with exponential backoff. Failures report `reason`, `httpStatus`, and `attempts`.

## 0.2.0

### Minor Changes

- Released 0.2.0.

  - Raised the minimum Node.js version to 26.13.0 (26.x).
  - Adopted native named output modes from the CLI contract library. Commands default to structured output and accept `--output text` after the leaf command. The execution envelope moved to version 3 and the manifest to version 5. Removed `--output-format` and its compatibility layer.
  - Added native offline `--schema` discovery and a full export via `binny contract`.
  - Renamed the archive resource destination option to `--save-to` to avoid a conflict with the output selector.
  - Added `binny service query-contract` to read the connected service's search and batch-read contracts by operation and request or response part. The result includes the service version and the contract version it declares. Unreachable services, invalid contracts, and missing operations or parts fail explicitly.
  - Fixed search and extension filter errors can carry structured `diagnostic` details such as `allowedValues`, `allowedItemValues`, `allowedOperations`, `protocolOperations`, and `discovery`. Inline JSON, file, stdin, and direct HTTP requests use the same fixed-search diagnostics. The service validates extension filters against its current declaration. Text errors show the failing path and allowed choices. The optional diagnostic field raised the public HTTP API protocol from 4 to 5 because older clients parse errors strictly. The `/meta/query` contract remained at version 3.

## 0.1.0

The first public Binny CLI connects to a remote service to query the archive, inspect items and revisions, and manage bins and runs.

- The `service`, `schema`, `archive`, and `bin` command groups cover offline discovery, archive full-text search and aggregation, item timelines and revision diffs, and management of bin configuration and runs.
- The CLI bundles the public HTTP API client and contract validators.
