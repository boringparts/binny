import {
  defineSourceAdapter,
  defineSourceAdapterAction,
} from "@binny/source-adapter-sdk";
import { z } from "zod";

import { sampleActionDescription } from "./helper.ts";

const configSchema = z.object({ section: z.string() });
const extensionsSchema = z.object({}).strict();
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

export default defineSourceAdapter({
  id: "binny-runtime.protocol-fixture",
  version: "1.0.0",
  environment: {
    browser: { required: false, profileReuseAfterRestart: false },
  },
  configSchema,
  extensionsSchema,
  actions: {
    check: defineSourceAdapterAction(configSchema, extensionsSchema, {
      description:
        "Report that the lightweight test environment has no real source configured.",
      params: z.object({}),
      output: diagnosticOutputSchema,
      async execute() {
        return {
          availability: "unknown" as const,
          scope: ["sample"],
          basis: "The test source adapter has no external source to check.",
          problems: [
            {
              code: "sample_source_unconfigured",
              message:
                "The test source adapter is not connected to an external source.",
              impact: "Real source availability could not be determined.",
              requiresHuman: false,
            },
          ],
        };
      },
    }),
    collect: defineSourceAdapterAction(configSchema, extensionsSchema, {
      description: "Run the lightweight test collection action.",
      params: z.object({}),
      output: z.object({ completedScopes: z.array(z.string()) }),
      async execute() {
        return { completedScopes: ["sample"] };
      },
    }),
    sample: defineSourceAdapterAction(configSchema, extensionsSchema, {
      description: sampleActionDescription,
      params: z.object({ limit: z.int().min(1) }),
      output: z.object({ sampled: z.boolean() }),
      async execute() {
        return { sampled: true };
      },
    }),
  },
});
