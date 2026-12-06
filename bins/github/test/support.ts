import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";

import {
  createBinContext,
  type ArchiveCommit,
  type ArchiveResourceMetadata,
  type ArchiveSubmissionInput,
  type BinApiClient,
  type JsonObject,
  type SourceAccessClient,
} from "@boringparts/binny-sdk";
import type { z } from "zod";

import { binDefinition } from "../src/index.ts";

export type GitHubSubmission = ArchiveSubmissionInput<
  z.output<typeof binDefinition.extensionsSchema>
>;

export type RequestRecord = {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | undefined;
  readonly apiVersion: string | undefined;
};

export type TestServer = {
  readonly server: Server;
  readonly base: string;
  readonly requests: RequestRecord[];
  close(): Promise<void>;
};

export async function startServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<TestServer> {
  const requests: RequestRecord[] = [];
  const server = createServer((request, response) => {
    const apiVersion = request.headers["x-github-api-version"];
    requests.push({
      method: request.method ?? "GET",
      path: request.url ?? "/",
      authorization: request.headers.authorization,
      apiVersion: Array.isArray(apiVersion)
        ? apiVersion.join(", ")
        : apiVersion,
    });
    handler(request, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return {
    server,
    base: `http://127.0.0.1:${String(address.port)}`,
    requests,
    async close() {
      server.close();
      await once(server, "close");
    },
  };
}

export function jsonResponse(
  response: ServerResponse,
  status: number,
  value: unknown,
  headers: Readonly<Record<string, string>> = {},
): void {
  response.writeHead(status, {
    "content-type": "application/json",
    ...headers,
  });
  response.end(JSON.stringify(value));
}

export function textResponse(
  response: ServerResponse,
  status: number,
  value: string,
  headers: Readonly<Record<string, string>> = {},
): void {
  response.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    ...headers,
  });
  response.end(value);
}

export function pngBytes(): Uint8Array {
  return new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    0x49, 0x48, 0x44, 0x52,
  ]);
}

export type TestHarness = {
  readonly context: Parameters<typeof binDefinition.actions.sync.execute>[0];
  readonly submissions: GitHubSubmission[];
  readonly uploads: ArchiveResourceMetadata[];
  readonly reports: unknown[];
  getState(): JsonObject | undefined;
};

export function createHarness(input: {
  readonly rawConfig: unknown;
  readonly storedState?: JsonObject | undefined;
  readonly sourceAccess?: SourceAccessClient | undefined;
}): TestHarness {
  const config = binDefinition.configSchema.parse(input.rawConfig);
  let state = input.storedState;
  const submissions: GitHubSubmission[] = [];
  const uploads: ArchiveResourceMetadata[] = [];
  const reports: unknown[] = [];
  let commitSeq = 0;

  const mockClient = {
    archives: {
      $post: async ({ json }: { readonly json: GitHubSubmission }) => {
        submissions.push(json);
        commitSeq += 1;
        const commit: ArchiveCommit = {
          commitId: randomUUID(),
          archiveSeq: String(commitSeq),
          binId: json.binId,
          runId: json.runId ?? "run-1",
          binDefinitionVersion: json.binDefinitionVersion ?? "0.1.0",
          observedAt: "2026-11-23T12:00:00.000Z",
          recordedAt: "2026-11-23T12:00:00.000Z",
          items: json.items.map((item, _index) => ({
            itemId: randomUUID(),
            revisionId: randomUUID(),
            sourceKey: item.sourceKey,
          })),
          relations: [],
        };
        return {
          status: 201,
          async json() {
            return commit;
          },
        };
      },
    },
    resources: {
      $post: async (
        { header }: { readonly header: Readonly<Record<string, string>> },
        init: { readonly init?: RequestInit },
      ) => {
        const body = init.init?.body;
        const bytes =
          body instanceof Blob
            ? new Uint8Array(await body.arrayBuffer())
            : body instanceof Uint8Array
              ? body
              : new Uint8Array();
        const resource: ArchiveResourceMetadata = {
          resourceId: randomUUID(),
          sha256: createHash("sha256").update(bytes).digest("hex"),
          mediaType: header["content-type"] ?? "application/octet-stream",
          size: bytes.byteLength,
        };
        uploads.push(resource);
        return {
          status: 201,
          async json() {
            return resource;
          },
        };
      },
      resolve: {
        $post: async () => {
          throw new Error("resources.resolve should not be called.");
        },
      },
    },
    bins: {
      ":binId": {
        runtime: {
          runs: {
            ":runId": {
              report: {
                $post: async () => ({ status: 200 }),
              },
            },
          },
        },
      },
    },
  } as unknown as BinApiClient;

  const context = createBinContext(
    mockClient,
    {
      binId: "binny-github-test",
      identityId: "binny-github-test-identity",
      runId: randomUUID(),
      referenceTime: "2026-11-23T12:00:00Z",
      binDefinitionVersion: binDefinition.version,
      config,
      signal: new AbortController().signal,
      persistentState: {
        async load() {
          return state;
        },
        async save(next) {
          state = next;
        },
      },
      ...(input.sourceAccess === undefined
        ? {}
        : { sourceAccess: input.sourceAccess }),
      async report(payload) {
        reports.push(payload);
      },
    },
    binDefinition.extensionsSchema,
  );

  return {
    context,
    submissions,
    uploads,
    reports,
    getState: () => state,
  };
}

export function base64(value: string): string {
  return Buffer.from(value, "utf8").toString("base64");
}
