import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

import {
  sourceAdapterActionError,
  defineSourceAdapter,
  defineSourceAdapterAction,
  requirePlaywrightBrowserConnection,
  type SourceAdapterContext,
} from "@binny/source-adapter-sdk";
import { chromium, type Page } from "patchright-core";
import { z } from "zod";

const adapterRequire = createRequire(import.meta.url);
const installedPatchrightVersion = (() => {
  const packageJsonPath = adapterRequire.resolve(
    "patchright-core/package.json",
  );
  const manifest = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
    readonly version?: unknown;
  };
  if (
    typeof manifest.version !== "string" ||
    manifest.version.trim().length === 0
  ) {
    throw new Error(`Invalid patchright-core version in ${packageJsonPath}.`);
  }
  return manifest.version;
})();

const configSchema = z.object({ baseUrl: z.url() });
const extensionsSchema = z.object({}).strict();
const collectParamsSchema = z.object({
  gateId: z.string().uuid().optional(),
});
type BrowserConfig = z.output<typeof configSchema>;
const diagnosticOutputSchema = z.object({
  availability: z.enum(["available", "unavailable", "unknown"]),
  scope: z.array(z.string()),
  basis: z.string(),
  sessionState: z.enum(["authenticated", "unauthenticated"]).optional(),
  problems: z.array(
    z.object({
      code: z.string(),
      message: z.string(),
      impact: z.string(),
      requiresHuman: z.boolean(),
    }),
  ),
});
const collectOutputSchema = z.object({ completedScopes: z.array(z.string()) });

async function withSharedPage<T>(
  context: Pick<SourceAdapterContext, "browser">,
  callback: (page: Page) => Promise<T>,
  closePageOnReturn = true,
): Promise<T> {
  const connection = requirePlaywrightBrowserConnection(
    context.browser,
    installedPatchrightVersion,
  );

  const connectedBrowser = await chromium.connect(connection.endpoint);
  try {
    const persistentContext = connectedBrowser.contexts()[0];
    if (persistentContext === undefined) {
      throw new Error(
        "The shared browser did not expose a persistent context.",
      );
    }
    const page = await persistentContext.newPage();
    try {
      return await callback(page);
    } finally {
      if (closePageOnReturn) await page.close({ runBeforeUnload: false });
    }
  } finally {
    await connectedBrowser.close();
  }
}

function baseUrlFrom(
  context: Pick<SourceAdapterContext<BrowserConfig>, "config">,
): URL {
  return new URL(context.config.baseUrl);
}

function isAuthenticated(page: Page): Promise<boolean> {
  return page
    .locator("#protected-content")
    .count()
    .then((count) => count > 0);
}

export const sourceAdapter = defineSourceAdapter({
  id: "binny-browser.browser-session-fixture",
  version: "1.0.0",
  description:
    "Verify that manual browser sessions and collection share a persistent browser using a controlled login page.",
  environment: {
    browser: { required: true, profileReuseAfterRestart: true },
  },
  configSchema,
  extensionsSchema,
  actions: {
    check: defineSourceAdapterAction(configSchema, extensionsSchema, {
      description:
        "Check whether the persistent browser can read the controlled protected page.",
      params: z.object({}),
      output: diagnosticOutputSchema,
      async execute(context) {
        const pageResult = await withSharedPage(context, async (page) => {
          const response = await page.goto(
            new URL("protected", baseUrlFrom(context)).href,
            { waitUntil: "domcontentloaded" },
          );
          return {
            authenticated: await isAuthenticated(page),
            status: response?.status() ?? 0,
          };
        });
        if (pageResult.authenticated) {
          return {
            availability: "available" as const,
            scope: ["Controlled protected page"],
            basis: "The persistent browser read the controlled protected page.",
            sessionState: "authenticated" as const,
            problems: [],
          };
        }
        return {
          availability: "unavailable" as const,
          scope: ["Controlled protected page"],
          basis: `The controlled login page returned HTTP ${String(pageResult.status)}.`,
          sessionState: "unauthenticated" as const,
          problems: [
            {
              code: "login_required",
              message:
                "Controlled site is not logged in; persistent browser session is unauthenticated.",
              impact: "Could not read the controlled protected page.",
              requiresHuman: true,
            },
          ],
        };
      },
    }),
    collect: defineSourceAdapterAction(configSchema, extensionsSchema, {
      description:
        "Read the controlled protected page and submit it through the production SDK.",
      params: collectParamsSchema,
      output: collectOutputSchema,
      async execute(context, params) {
        const baseUrl = baseUrlFrom(context);
        const result = await withSharedPage(
          context,
          async (page) => {
            const url = new URL("protected", baseUrl);
            if (params.gateId !== undefined)
              url.searchParams.set("gate", params.gateId);
            const response = await page.goto(url.href, {
              waitUntil: "domcontentloaded",
            });
            if (!(await isAuthenticated(page))) {
              throw sourceAdapterActionError({
                code: "login_required",
                message:
                  "Controlled site requires login; current persistent browser session is unauthenticated.",
                impact:
                  "This collection did not read material from the controlled source.",
                requiresHuman: true,
                sessionState: "unauthenticated",
                stage: "checking-session",
                target: url.href,
              });
            }
            if (params.gateId !== undefined) {
              await page.waitForFunction(
                () =>
                  (window as Window & { binnyBrowserGateReleased?: boolean })
                    .binnyBrowserGateReleased === true,
                undefined,
                { timeout: 120_000 },
              );
            }
            return {
              content: await page.locator("#protected-content").innerText(),
              status: response?.status() ?? 0,
              url: page.url(),
            };
          },
          params.gateId === undefined,
        );

        await context.archive.submit({
          items: [
            {
              sourceKey: {
                namespace: "binny-browser.browser-session-fixture",
                key: `${context.binId}:${context.runId}`,
              },
              title: null,
              sourcePublishedAt: null,
              sourceModifiedAt: null,
              extensions: {},
              body: { text: result.content, searchText: result.content },
              capture: {
                scope: { finalUrl: result.url, status: result.status },
                completeness: "complete",
                missing: [],
              },
            },
          ],
        });
        return { completedScopes: ["Controlled protected page"] };
      },
    }),
  },
});

export default sourceAdapter;
