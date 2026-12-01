import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

import {
  defineSourceAdapter,
  defineSourceAdapterAction,
  requirePlaywrightBrowserConnection,
} from "@binny/source-adapter-sdk";
import { z } from "zod";

const require = createRequire(import.meta.url);
const patchrightPackage = JSON.parse(
  readFileSync(require.resolve("patchright-core/package.json"), "utf8"),
) as { readonly version: string };

const configSchema = z.object({}).strict();
const extensionsSchema = z.object({}).strict();
const outputSchema = z.object({ playwrightVersion: z.string() }).strict();

export default defineSourceAdapter({
  id: "test.browser-playwright-version",
  version: "1.0.0",
  environment: {
    browser: { required: true, profileReuseAfterRestart: true },
  },
  configSchema,
  extensionsSchema,
  actions: {
    check: defineSourceAdapterAction(configSchema, extensionsSchema, {
      description: "Verify the Playwright connection protocol version.",
      params: z.object({}).strict(),
      output: outputSchema,
      async execute(context) {
        const connection = requirePlaywrightBrowserConnection(
          context.browser,
          patchrightPackage.version,
        );
        return { playwrightVersion: connection.playwrightVersion };
      },
    }),
    collect: defineSourceAdapterAction(configSchema, extensionsSchema, {
      description: "Verify the Playwright connection protocol version.",
      params: z.object({}).strict(),
      output: outputSchema,
      async execute(context) {
        const connection = requirePlaywrightBrowserConnection(
          context.browser,
          patchrightPackage.version,
        );
        return { playwrightVersion: connection.playwrightVersion };
      },
    }),
  },
});
