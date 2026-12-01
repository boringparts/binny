import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  archiveQueryContractVersion,
  publicApiProtocolVersion,
} from "@binny/contracts";

import { captureCli } from "../capture-cli.ts";

void describe("CLI service URL", () => {
  void it("omits the service URL from the bin update request body", async () => {
    let request: Request | undefined;
    let requestBody: unknown;
    const requests: string[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const received = new Request(input, init);
      requests.push(new URL(received.url).pathname);
      if (new URL(received.url).pathname === "/meta") {
        return Response.json({
          product: { name: "Binny", version: "1.2.3" },
          protocols: { httpApi: publicApiProtocolVersion },
          capabilities: ["archives.search", "archive.query-contract"],
          contracts: {
            archiveQuery: {
              version: archiveQueryContractVersion,
              path: "/meta/query",
            },
          },
        });
      }
      request = received;
      requestBody = await request.json();
      return Response.json(
        {
          error: {
            code: "invalid_input",
            message: "The request contains unsupported fields.",
          },
        },
        { status: 400 },
      );
    };
    const { exitCode, output } = await captureCli(
      [
        "bin",
        "update",
        "rss-main",
        "--identity",
        "account-primary",
        "--config",
        JSON.stringify({ userAgent: "Binny E2E updated", key: "aaz" }),
        "--url",
        "http://selected.test",
      ],
      {
        version: "1.2.3",
        apiUrl: "http://from-environment.test",
        fetch,
      },
    );

    assert.equal(exitCode, 1);
    assert.match(output, /The request contains unsupported fields/u);
    assert.deepEqual(requests, ["/meta", "/bins/rss-main"]);
    assert.ok(request !== undefined);
    assert.equal(request.method, "PATCH");
    assert.equal(new URL(request.url).origin, "http://selected.test");
    assert.deepEqual(requestBody, {
      identityId: "account-primary",
      config: { userAgent: "Binny E2E updated", key: "aaz" },
    });
  });

  void it("omits the service URL from the run list query and schedule update body", async () => {
    const scheduleId = "550e8400-e29b-41d4-a716-446655440000";
    const capturedRequests: {
      readonly method: string;
      readonly url: string;
      readonly body?: unknown;
    }[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const received = new Request(input, init);
      const url = new URL(received.url);
      if (url.pathname === "/meta") {
        return Response.json({
          product: { name: "Binny", version: "1.2.3" },
          protocols: { httpApi: publicApiProtocolVersion },
          capabilities: ["archives.search", "archive.query-contract"],
          contracts: {
            archiveQuery: {
              version: archiveQueryContractVersion,
              path: "/meta/query",
            },
          },
        });
      }
      if (url.pathname === "/runs") {
        capturedRequests.push({ method: received.method, url: received.url });
        return Response.json({ runs: [] });
      }
      if (url.pathname === `/bins/rss-main/schedules/${scheduleId}`) {
        capturedRequests.push({
          method: received.method,
          url: received.url,
          body: await received.json(),
        });
        return Response.json({
          scheduleId,
          binId: "rss-main",
          action: "sync",
          expression: "0 0 * * * *",
          timeZone: "UTC",
          params: {},
          overlapPolicy: "queue",
          enabled: true,
          nextDueAt: "2026-11-25T00:00:00.000Z",
          createdAt: "2026-11-24T00:00:00.000Z",
          updatedAt: "2026-11-24T00:00:00.000Z",
        });
      }
      return new Response("Not found", { status: 404 });
    };

    const { exitCode: listExit } = await captureCli(
      ["run", "list", "--limit", "5", "--url", "http://selected.test"],
      {
        version: "1.2.3",
        apiUrl: "http://from-environment.test",
        fetch,
      },
    );
    assert.equal(listExit, 0);

    const { exitCode: scheduleExit } = await captureCli(
      [
        "schedule",
        "update",
        "rss-main",
        scheduleId,
        "--time-zone",
        "Asia/Shanghai",
        "--url",
        "http://selected.test",
      ],
      {
        version: "1.2.3",
        apiUrl: "http://from-environment.test",
        fetch,
      },
    );
    assert.equal(scheduleExit, 0);

    assert.equal(capturedRequests.length, 2);
    assert.equal(capturedRequests[0]?.url, "http://selected.test/runs?limit=5");
    assert.deepEqual(capturedRequests[1]?.body, {
      timeZone: "Asia/Shanghai",
    });
  });
});
