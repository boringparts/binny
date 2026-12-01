---
"@ykdz/binny": minor
---

Require Node.js 24.0.0 or later and use `@boringparts/cli-contract` 0.7.0. Offline `--schema` results and the exported manifest now use version 6. Command results and usage errors keep wire format version 3.

Help, validation messages, and text output use English. Help uses descriptive placeholders and lists the flags required by each constraint. `schedule update` now publishes its requirement to supply at least one change and reports `countConstraintViolation` when none is supplied.

Use `--help`, `--schema`, and `binny service query-contract` for usage and request schemas. The published package no longer includes a README.
