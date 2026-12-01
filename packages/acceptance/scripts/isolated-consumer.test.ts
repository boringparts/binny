import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { describe, it } from "node:test";

import {
  archiveQueryContractVersion,
  publicApiProtocolVersion,
} from "@binny/contracts";

import { createIsolatedCliConsumer } from "./isolated-consumer.ts";

const artifactRoot = (() => {
  const value = process.env.BINNY_ACCEPTANCE_BUILD_CONTEXT;
  assert.ok(
    value !== undefined && value.trim() !== "",
    "BINNY_ACCEPTANCE_BUILD_CONTEXT must be set to the repository root.",
  );
  return value;
})();

async function startMockService(): Promise<{
  readonly url: string;
  readonly close: () => Promise<void>;
}> {
  const server = createServer((request, response) => {
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname === "/meta") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          product: { name: "Binny", version: "0.5.0" },
          protocols: { httpApi: publicApiProtocolVersion },
          capabilities: ["archives.search", "archive.query-contract"],
          contracts: {
            archiveQuery: {
              version: archiveQueryContractVersion,
              path: "/meta/query",
            },
          },
        }),
      );
      return;
    }
    if (pathname === "/meta/query") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          version: archiveQueryContractVersion,
          operations: {
            search: {
              method: "POST",
              path: "/archives/search",
              description: "Search rules supplied by the connected service.",
              requestSchema: {
                type: "object",
                properties: {
                  text: { type: "object" },
                  bins: { type: "array", items: { type: "string" } },
                },
              },
              responseSchema: {
                type: "object",
                properties: { results: { type: "array" } },
              },
            },
          },
        }),
      );
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { code: "not_found" } }));
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      }),
  };
}

void describe("isolated CLI consumer", () => {
  void it("installs @boringparts/binny@0.5.0 in isolation on Node 24 and Node 26 and passes contract and URL checks", async () => {
    const service = await startMockService();
    const consumer = await createIsolatedCliConsumer({ artifactRoot });
    try {
      assert.match(
        path.basename(consumer.cliTarballPath),
        /^boringparts-binny-0\.5\.0\.tgz$/u,
      );
      const version = await consumer.run(["--version"]);
      assert.equal(version.code, 0, version.stderr);
      assert.match(version.stdout, /binny 0\.5\.0/u);
      await consumer.verifyOfflineSchema();
      await consumer.verifyRemoteUrlSelection(service.url);
    } finally {
      await consumer.close();
      await service.close();
    }
  });
});
