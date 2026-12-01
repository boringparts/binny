import { setTimeout as delay } from "node:timers/promises";

import {
  sourceAdapterActionError,
  defineSourceAdapter,
  defineSourceAdapterAction,
  type SourceAdapterArchiveSubmission,
} from "@binny/source-adapter-sdk";
import { z } from "zod";

const configurationSchema = z
  .object({
    section: z.string(),
    label: z
      .string()
      .default("runtime")
      .transform((value) => value + "!"),
  })
  .refine((configuration) => configuration.section !== "forbidden", {
    path: ["section"],
    message: "This category is unavailable.",
  });
const extensionsSchema = z
  .object({
    category: z
      .enum(["post", "comment"])
      .describe("The category assigned to this archived item.")
      .optional(),
    section: z
      .string()
      .describe("The source section assigned to this archived item.")
      .optional(),
    floor: z
      .number()
      .int()
      .describe("The source floor number assigned to this archived item.")
      .optional(),
    labels: z
      .array(z.string())
      .describe("Labels assigned to this archived item.")
      .optional(),
    tiers: z
      .array(z.enum(["basic", "pro"]))
      .describe("The access tiers assigned to this archived item.")
      .optional(),
    featured: z
      .boolean()
      .describe("Whether the source marks this archived item as featured.")
      .optional(),
    nullableCategory: z
      .string()
      .nullable()
      .describe("The category assigned to this archived item.")
      .optional(),
    nullableLabels: z
      .array(z.string())
      .nullable()
      .describe("Labels assigned to this archived item.")
      .optional(),
    adapterLabel: z.string().optional(),
    actionLabel: z.string().optional(),
    referenceTime: z.string().optional(),
    // Declared JSON slots let archive HTTP fixtures verify extension round trips.
    sourceDetails: z.json().optional(),
    attributes: z.json().optional(),
    media: z
      .array(z.strictObject({ url: z.url(), resourceId: z.uuid() }))
      .optional(),
  })
  .strict();
const sourceResultSchema = z.object({
  disposition: z.enum(["material", "manual", "empty", "partial", "slow"]),
  sourceKey: z.string(),
  title: z.string(),
  text: z.string(),
});
const diagnosticOutputSchema = z.object({
  availability: z.enum(["available", "unavailable", "unknown"]),
  scope: z.array(z.string()),
  basis: z.string(),
  problems: z.array(
    z.object({
      code: z.string(),
      message: z.string(),
      impact: z.string(),
      requiresHuman: z.boolean(),
    }),
  ),
});
const collectParamsSchema = z
  .object({
    sourceUrl: z.url(),
    gateKey: z.string().min(1),
    sourceKey: z.string().min(1),
    actionLabel: z
      .string()
      .default("collect")
      .transform((value) => value + "!"),
    invalidOutput: z.boolean().optional(),
    archiveModelVariant: z
      .enum(["baseline", "public-change", "extension-change"])
      .optional(),
    extensionSearchFixture: z.boolean().optional(),
    waitBeforeSourceMs: z.int().min(0).max(60_000).optional(),
    waitAfterCommitMs: z.int().min(0).max(60_000).optional(),
    validationDelayMs: z.int().min(0).max(10_000).optional(),
  })
  .refine(
    async ({ gateKey, validationDelayMs }) => {
      if (validationDelayMs !== undefined) await delay(validationDelayMs);
      return gateKey !== "native-refine-reject";
    },
    {
      path: ["gateKey"],
      message:
        "The controlled action parameter refinement rejected this marker.",
    },
  );

export default defineSourceAdapter({
  id: "binny-runs.manual-run-fixture",
  version: "1.0.0",
  environment: {
    browser: { required: false, profileReuseAfterRestart: false },
  },
  configSchema: configurationSchema,
  extensionsSchema,
  actions: {
    check: defineSourceAdapterAction(configurationSchema, extensionsSchema, {
      description: "Check the controlled source and report its availability.",
      params: z.object({
        sourceUrl: z.url(),
        gateKey: z.string().min(1),
        sourceKey: z.string().min(1),
        submitArchive: z.boolean().optional(),
      }),
      output: diagnosticOutputSchema,
      async execute(context, params) {
        void context.archive;
        const response = await fetch(
          new URL("/source/check", params.sourceUrl),
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              runId: context.runId,
              binId: context.binId,
              gateKey: params.gateKey,
              sourceKey: params.sourceKey,
            }),
            signal: context.signal,
          },
        );
        if (!response.ok) {
          throw sourceAdapterActionError({
            code: "source_check_failed",
            message: "The source did not complete its availability check.",
            impact: "This check returned no diagnostic result.",
            requiresHuman: false,
          });
        }
        const diagnostic = diagnosticOutputSchema.parse(await response.json());
        if (params.submitArchive === true) {
          await context.archive.submit({
            requestId: "binny-runs:check:" + context.runId,
            items: [
              {
                sourceKey: {
                  namespace: "binny-runs.check-fixture",
                  key: params.sourceKey,
                },
                title: null,
                sourcePublishedAt: null,
                sourceModifiedAt: null,
                extensions: {},
                body: { text: "Archive submitted by the check action" },
                capture: {
                  scope: { gateKey: params.gateKey },
                  completeness: "complete",
                  missing: [],
                },
              },
            ],
          });
        }
        return diagnostic;
      },
    }),
    collect: defineSourceAdapterAction(configurationSchema, extensionsSchema, {
      description: "Parse and submit material from the controlled source.",
      params: collectParamsSchema,
      output: z.object({ completedScopes: z.array(z.string()) }),
      async execute(context, params) {
        if (params.waitBeforeSourceMs !== undefined)
          await delay(params.waitBeforeSourceMs);
        if (params.extensionSearchFixture === true) {
          const isCommentView = context.binId === "binny-runs-two";
          const submission = {
            requestId: "binny-runs:extension-search-fixture:" + context.binId,
            items: [
              {
                sourceKey: {
                  namespace: "binny-runs.extension-search-fixture",
                  key: "multi-view-item",
                },
                title: isCommentView
                  ? "Extension comment view"
                  : "Extension post view",
                sourcePublishedAt: null,
                sourceModifiedAt: null,
                extensions: isCommentView
                  ? {
                      category: "comment",
                      floor: 8,
                      labels: ["reply", "release"],
                      featured: false,
                    }
                  : {
                      category: "post",
                      floor: 7,
                      labels: ["release", "news", "release"],
                      featured: true,
                    },
                body: {
                  text: isCommentView
                    ? "release details"
                    : "model announcement",
                },
                capture: {
                  scope: { fixture: "extension-search" },
                  completeness: "complete" as const,
                  missing: [],
                },
              },
              {
                sourceKey: {
                  namespace: "binny-runs.extension-search-fixture",
                  key: "missing-fields",
                },
                title: "Extension fields missing",
                sourcePublishedAt: null,
                sourceModifiedAt: null,
                extensions: {},
                body: { text: "optional extension fields are absent" },
                capture: {
                  scope: { fixture: "extension-search" },
                  completeness: "complete" as const,
                  missing: [],
                },
              },
              {
                sourceKey: {
                  namespace: "binny-runs.extension-search-fixture",
                  key: "nullable-fields",
                },
                title: "Extension fields null",
                sourcePublishedAt: null,
                sourceModifiedAt: null,
                extensions: {
                  nullableCategory: null,
                  nullableLabels: null,
                },
                body: { text: "optional extension fields are null" },
                capture: {
                  scope: { fixture: "extension-search" },
                  completeness: "complete" as const,
                  missing: [],
                },
              },
              {
                sourceKey: {
                  namespace: "binny-runs.extension-search-fixture",
                  key: "empty-list-fields",
                },
                title: "Extension fields empty",
                sourcePublishedAt: null,
                sourceModifiedAt: null,
                extensions: { labels: [] },
                body: { text: "optional extension list is empty" },
                capture: {
                  scope: { fixture: "extension-search" },
                  completeness: "complete" as const,
                  missing: [],
                },
              },
            ],
          } satisfies SourceAdapterArchiveSubmission<
            z.output<typeof extensionsSchema>
          >;
          await context.archive.submit(submission);
          return { completedScopes: ["archive/extension-search"] };
        }
        if (params.archiveModelVariant !== undefined) {
          const publicFactsChanged = params.archiveModelVariant !== "baseline";
          const extensionChange =
            params.archiveModelVariant === "extension-change";
          const submission = {
            requestId: "binny-runs:typed-archive-model:" + context.runId,
            items: [
              {
                sourceKey: {
                  namespace: "binny-runs.typed-archive-model",
                  key: "stable-item",
                },
                title: publicFactsChanged
                  ? "Typed archive public change"
                  : "Typed archive baseline",
                sourcePublishedAt: publicFactsChanged
                  ? { precision: "day", value: "2026-11-08" }
                  : { precision: "month", value: "2026-11" },
                sourceModifiedAt: publicFactsChanged
                  ? {
                      precision: "instant",
                      value: "2026-11-08T12:30:00+01:00",
                      timeZone: "Europe/Paris",
                    }
                  : {
                      precision: "instant",
                      value: "2026-11-08T12:00:00+02:00",
                      timeZone: "+02:00",
                    },
                extensions: {
                  section: extensionChange
                    ? "archive-model-extension-change"
                    : "archive-model",
                  adapterLabel: context.config.label,
                  actionLabel: params.actionLabel,
                },
                body: { text: "Typed archive stable body" },
                capture: {
                  scope: { fixture: "archive-model" },
                  completeness: "complete",
                  missing: [],
                },
              },
            ],
          } satisfies SourceAdapterArchiveSubmission<
            z.output<typeof extensionsSchema>
          >;
          await context.archive.submit(submission);
          return { completedScopes: ["archive/typed-version"] };
        }
        const response = await fetch(
          new URL("/source/collect", params.sourceUrl),
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              runId: context.runId,
              binId: context.binId,
              gateKey: params.gateKey,
              sourceKey: params.sourceKey,
            }),
            signal: context.signal,
          },
        );
        if (!response.ok) {
          throw sourceAdapterActionError({
            code: "source_unavailable",
            message: "The source is temporarily unable to provide material.",
            impact: "This source scope was not archived.",
            requiresHuman: false,
          });
        }

        const source = sourceResultSchema.parse(await response.json());
        if (source.disposition === "manual") {
          throw sourceAdapterActionError({
            code: "source_requires_human",
            message:
              "The source requires manual intervention before reading can resume.",
            impact:
              "Item " + source.sourceKey + " was not archived in this run.",
            path: ["source", "title"],
            requiresHuman: true,
          });
        }
        if (source.disposition === "empty") {
          throw sourceAdapterActionError({
            code: "source_returned_no_material",
            message: "The source returned no material to archive.",
            impact:
              "Item " +
              source.sourceKey +
              " retains its previously archived state.",
            requiresHuman: false,
          });
        }

        const submission = {
          requestId: "binny-runs:manual-run:" + context.runId,
          items: [
            {
              sourceKey: {
                namespace: "binny-runs.controlled-source",
                key: source.sourceKey,
              },
              title: source.title,
              sourcePublishedAt: { precision: "month", value: "2026-11" },
              sourceModifiedAt: {
                precision: "instant",
                value: context.referenceTime,
                timeZone: "UTC",
              },
              extensions: {
                section: context.config.section,
                adapterLabel: context.config.label,
                actionLabel: params.actionLabel,
                referenceTime: context.referenceTime,
              },
              body: { text: source.text },
              capture: {
                scope: { gateKey: params.gateKey },
                completeness: "complete",
                missing: [],
              },
            },
          ],
        } satisfies SourceAdapterArchiveSubmission<
          z.output<typeof extensionsSchema>
        >;
        await context.archive.submit(submission);
        if (source.disposition === "slow") {
          const marker = await fetch(
            new URL("/control/mark", params.sourceUrl),
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                runId: context.runId,
                gateKey: params.gateKey,
                marker: "committed",
              }),
            },
          );
          if (!marker.ok)
            throw new Error(
              "The controlled source did not record the submission marker.",
            );
          await delay(params.waitAfterCommitMs ?? 10_000);
          const lateMarker = await fetch(
            new URL("/control/mark", params.sourceUrl),
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                runId: context.runId,
                gateKey: params.gateKey,
                marker: "after-stop-delay",
              }),
            },
          );
          if (!lateMarker.ok)
            throw new Error(
              "The controlled source did not record the delayed marker.",
            );
          await context.archive.submit({
            ...submission,
            requestId: submission.requestId + ":late",
          });
        }
        if (source.disposition === "partial") {
          // Replay the request to verify that the SDK submits idempotently before failing this run.
          await context.archive.submit(submission);
          throw sourceAdapterActionError({
            code: "source_requires_human",
            message:
              "The remaining source scope requires manual intervention before reading can resume.",
            impact:
              "Item " +
              source.sourceKey +
              " was saved. The remaining scope was not archived in this run.",
            path: ["source", "title"],
            requiresHuman: true,
          });
        }
        const completedScopes = ["source/" + source.sourceKey];
        return params.invalidOutput === true
          ? { completedScopes: [123] as unknown as string[] }
          : { completedScopes };
      },
    }),
    discover: defineSourceAdapterAction(configurationSchema, extensionsSchema, {
      description:
        "Return the local controlled adapter's standard discovery results.",
      params: z.object({
        prefix: z
          .string()
          .default("entry")
          .refine((value) => value.trim().length > 0)
          .transform((value) => value + "!"),
      }),
      output: z.object({ name: z.string() }),
      async execute(context, params) {
        return {
          name: `${params.prefix}:${context.config.label}:${context.config.section}`,
        };
      },
    }),
  },
});
