import {
  defineSourceAdapter,
  defineSourceAdapterAction,
} from "@binny/source-adapter-sdk";
import { z } from "zod";

const configSchema = z
  .object({
    section: z
      .string()
      .default("sample")
      .transform((value) => value + "!"),
  })
  .refine(({ section }) => section !== "forbidden!", {
    path: ["section"],
    message: "This category is unavailable.",
  });
const extensionsSchema = z.object({}).strict();

export default defineSourceAdapter({
  id: "binny-runtime.configuration-validation-fixture",
  version: "1.0.0",
  environment: {
    browser: { required: false, profileReuseAfterRestart: false },
  },
  configSchema,
  extensionsSchema,
  actions: {
    check: defineSourceAdapterAction(configSchema, extensionsSchema, {
      description: "Report the configuration validation test status.",
      params: z.object({}),
      output: z.object({ available: z.boolean() }),
      async execute() {
        return { available: true };
      },
    }),
    collect: defineSourceAdapterAction(configSchema, extensionsSchema, {
      description: "Report the configuration validation test scope.",
      params: z.object({}),
      output: z.object({ section: z.string() }),
      async execute(context) {
        return { section: context.config.section };
      },
    }),
  },
});
