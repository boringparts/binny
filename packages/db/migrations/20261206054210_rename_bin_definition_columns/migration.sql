ALTER TABLE "archive_commit" RENAME COLUMN "source_adapter_version" TO "bin_definition_version";--> statement-breakpoint
ALTER TABLE "bin_configurations" RENAME COLUMN "source_adapter" TO "bin_definition";--> statement-breakpoint
ALTER TABLE "manual_runs" RENAME COLUMN "source_adapter_snapshot" TO "bin_definition_snapshot";--> statement-breakpoint
ALTER TABLE "manual_runs" RENAME COLUMN "source_adapter_id" TO "bin_definition_id";--> statement-breakpoint
ALTER TABLE "manual_runs" RENAME COLUMN "source_adapter_version" TO "bin_definition_version";--> statement-breakpoint
ALTER TABLE "runtime_connections" RENAME COLUMN "source_adapter" TO "bin_definition";--> statement-breakpoint
UPDATE "bin_configurations"
SET "bin_definition" = jsonb_set(
  "bin_definition",
  '{id}',
  CASE "bin_definition"->>'id'
    WHEN 'rss-atom' THEN '"rss"'::jsonb
    WHEN 'binny.source-adapter-linuxdo' THEN '"linuxdo"'::jsonb
  END
)
WHERE "bin_definition"->>'id' IN ('rss-atom', 'binny.source-adapter-linuxdo');--> statement-breakpoint
UPDATE "runtime_connections"
SET "bin_definition" = jsonb_set(
  "bin_definition",
  '{id}',
  CASE "bin_definition"->>'id'
    WHEN 'rss-atom' THEN '"rss"'::jsonb
    WHEN 'binny.source-adapter-linuxdo' THEN '"linuxdo"'::jsonb
  END
)
WHERE "bin_definition"->>'id' IN ('rss-atom', 'binny.source-adapter-linuxdo');--> statement-breakpoint
UPDATE "manual_runs"
SET
  "bin_definition_id" = CASE "bin_definition_id"
    WHEN 'rss-atom' THEN 'rss'
    WHEN 'binny.source-adapter-linuxdo' THEN 'linuxdo'
    ELSE "bin_definition_id"
  END,
  "bin_definition_snapshot" = CASE
    WHEN "bin_definition_snapshot"->>'id' IN ('rss-atom', 'binny.source-adapter-linuxdo') THEN jsonb_set(
      "bin_definition_snapshot",
      '{id}',
      CASE "bin_definition_snapshot"->>'id'
        WHEN 'rss-atom' THEN '"rss"'::jsonb
        WHEN 'binny.source-adapter-linuxdo' THEN '"linuxdo"'::jsonb
      END
    )
    ELSE "bin_definition_snapshot"
  END
WHERE "bin_definition_id" IN ('rss-atom', 'binny.source-adapter-linuxdo')
   OR "bin_definition_snapshot"->>'id' IN ('rss-atom', 'binny.source-adapter-linuxdo');
