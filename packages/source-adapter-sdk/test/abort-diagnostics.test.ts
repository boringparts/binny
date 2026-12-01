import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { describe, it } from "node:test";

import {
  cleanContent,
  classifyAbortCause,
  createActionCancelledReason,
  fetchSourceResponse,
  fetchValidatedMedia,
  isActionCancelledReason,
  isSourceAccessBudgetExceededError,
  MediaFetchError,
  readFailureDiagnosticContext,
  SourceAccessBudgetExceededError,
  SourceRequestError,
  uploadCleanedMedia,
} from "../src/index.ts";

void describe("abort diagnostics and evidence-based classification", () => {
  void it("distinguishes user_cancelled, action_budget_exhausted, source_request_timeout, and unknown strictly from evidence", () => {
    const cancelReason = createActionCancelledReason();
    assert.equal(isActionCancelledReason(cancelReason), true);
    assert.equal(
      isActionCancelledReason(new DOMException("aborted", "AbortError")),
      false,
    );

    const cancelledController = new AbortController();
    cancelledController.abort(cancelReason);
    assert.equal(
      classifyAbortCause({
        error: new DOMException("The operation was aborted", "AbortError"),
        signal: cancelledController.signal,
        timeoutSignal: AbortSignal.abort(
          new DOMException("timed out", "TimeoutError"),
        ),
      }),
      "user_cancelled",
    );

    const budgetError = new SourceAccessBudgetExceededError(
      "elapsed-time-limit",
    );
    assert.equal(isSourceAccessBudgetExceededError(budgetError), true);
    assert.equal(
      isSourceAccessBudgetExceededError({
        name: "SourceAccessBudgetExceededError",
        reason: "request-limit",
      }),
      true,
    );
    const budgetController = new AbortController();
    budgetController.abort(budgetError);
    assert.equal(
      classifyAbortCause({
        error: new DOMException("aborted", "AbortError"),
        signal: budgetController.signal,
      }),
      "action_budget_exhausted",
    );

    const timeoutController = new AbortController();
    timeoutController.abort(new DOMException("timed out", "TimeoutError"));
    assert.equal(
      classifyAbortCause({
        error: new DOMException("timed out", "TimeoutError"),
        signal: new AbortController().signal,
        timeoutSignal: timeoutController.signal,
      }),
      "source_request_timeout",
    );

    assert.equal(
      classifyAbortCause({
        error: new DOMException(
          "signal is aborted without reason",
          "AbortError",
        ),
        signal: new AbortController().signal,
      }),
      "unknown",
    );

    assert.equal(
      classifyAbortCause({
        error: Object.assign(new Error("connect ECONNREFUSED"), {
          code: "ECONNREFUSED",
        }),
        signal: new AbortController().signal,
      }),
      undefined,
    );
  });

  void it("classifies media timeout, unreasoned AbortError, and user cancellation in article-archive helpers", async () => {
    const server = createServer((req, res) => {
      if (req.url === "/slow.png") {
        // Leave open until client aborts.
        return;
      }
      res.writeHead(200, { "content-type": "image/png" });
      res.end(Buffer.from("png"));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address !== null && typeof address !== "string");
    const slowUrl = `http://127.0.0.1:${String(address.port)}/slow.png`;

    try {
      await assert.rejects(
        () =>
          fetchValidatedMedia(
            { kind: "inline-image", url: slowUrl },
            new AbortController().signal,
            { timeoutMs: 30 },
          ),
        (error: unknown) => {
          assert.ok(error instanceof MediaFetchError);
          assert.equal(error.abortCause, "source_request_timeout");
          assert.equal(error.target, slowUrl);
          return true;
        },
      );

      const originalFetch = globalThis.fetch;
      globalThis.fetch = async () => {
        throw new DOMException(
          "signal is aborted without reason",
          "AbortError",
        );
      };
      try {
        await assert.rejects(
          () =>
            fetchValidatedMedia(
              { kind: "inline-image", url: slowUrl },
              new AbortController().signal,
            ),
          (error: unknown) => {
            assert.ok(error instanceof MediaFetchError);
            assert.equal(error.abortCause, "unknown");
            assert.equal(error.target, slowUrl);
            return true;
          },
        );
      } finally {
        globalThis.fetch = originalFetch;
      }

      const cancelController = new AbortController();
      const cleaned = cleanContent(`<p><img src="${slowUrl}" alt="slow"></p>`, {
        format: "html",
        baseUrl: `http://127.0.0.1:${String(address.port)}/`,
      });
      setTimeout(
        () => cancelController.abort(createActionCancelledReason()),
        20,
      );
      await assert.rejects(
        () =>
          uploadCleanedMedia(
            {
              signal: cancelController.signal,
              resources: {
                upload: async () => {
                  throw new Error("should not upload");
                },
                resolve: async () => ({
                  resources: [],
                  items: [],
                  mediaByUrl: {},
                }),
              },
            },
            cleaned,
            { timeoutMs: 5_000 },
          ),
        (error: unknown) => isActionCancelledReason(error),
      );
    } finally {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    }
  });

  void it("classifies timeout, unknown abort, and user cancellation in fetchSourceResponse", async () => {
    const server = createServer((_req, _res) => {
      // Leave open to trigger timeout / cancellation.
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address !== null && typeof address !== "string");
    const slowUrl = `http://127.0.0.1:${String(address.port)}/slow`;

    try {
      await assert.rejects(
        () =>
          fetchSourceResponse({
            url: slowUrl,
            signal: new AbortController().signal,
            stage: "fetching-feed",
            timeoutMs: 30,
          }),
        (error: unknown) => {
          assert.ok(error instanceof SourceRequestError);
          const diag = readFailureDiagnosticContext(error);
          assert.equal(diag.stage, "fetching-feed");
          assert.equal(diag.target, slowUrl);
          assert.equal(diag.abortCause, "source_request_timeout");
          return true;
        },
      );

      const controller = new AbortController();
      setTimeout(() => controller.abort(createActionCancelledReason()), 20);
      await assert.rejects(
        () =>
          fetchSourceResponse({
            url: slowUrl,
            signal: controller.signal,
            stage: "fetching-feed",
            timeoutMs: 5_000,
          }),
        (error: unknown) => isActionCancelledReason(error),
      );
    } finally {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    }
  });

  void it("retries idempotent GET requests on UND_ERR_CONNECT_TIMEOUT / ECONNRESET and does not retry ECONNREFUSED or timeoutSignal expiration", async () => {
    const originalFetch = globalThis.fetch;
    try {
      // 1. UND_ERR_CONNECT_TIMEOUT followed by ECONNRESET then 200 OK
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new TypeError("fetch failed", {
            cause: Object.assign(new Error("Connect Timeout Error"), {
              code: "UND_ERR_CONNECT_TIMEOUT",
            }),
          });
        }
        if (attempts === 2) {
          throw new TypeError("fetch failed", {
            cause: Object.assign(new Error("read ECONNRESET"), {
              code: "ECONNRESET",
            }),
          });
        }
        return new Response("ok", { status: 200 });
      };

      const okRes = await fetchSourceResponse({
        url: "https://blog.google/rss/",
        signal: new AbortController().signal,
        stage: "fetching-feed",
      });
      assert.equal(attempts, 3);
      assert.equal(okRes.status, 200);
      assert.equal(await okRes.text(), "ok");

      // 2. ECONNREFUSED must not retry
      let refusedAttempts = 0;
      globalThis.fetch = async () => {
        refusedAttempts += 1;
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("connect ECONNREFUSED"), {
            code: "ECONNREFUSED",
          }),
        });
      };
      await assert.rejects(
        () =>
          fetchSourceResponse({
            url: "https://blog.google/rss/",
            signal: new AbortController().signal,
            stage: "fetching-feed",
          }),
        (error: unknown) => error instanceof SourceRequestError,
      );
      assert.equal(refusedAttempts, 1);

      // 3. timeoutSignal expiration must not retry even if cause looks like ETIMEDOUT
      let timedOutAttempts = 0;
      globalThis.fetch = async (_input, init) => {
        timedOutAttempts += 1;
        await new Promise((resolve) => setTimeout(resolve, 40));
        assert.equal(init?.signal?.aborted, true);
        throw Object.assign(new DOMException("timed out", "TimeoutError"), {
          code: "ETIMEDOUT",
        });
      };
      await assert.rejects(
        () =>
          fetchSourceResponse({
            url: "https://blog.google/rss/",
            signal: new AbortController().signal,
            stage: "fetching-feed",
            timeoutMs: 10,
          }),
        (error: unknown) =>
          error instanceof SourceRequestError &&
          error.abortCause === "source_request_timeout",
      );
      assert.equal(timedOutAttempts, 1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  void it("retries Contentful-style .svg?w=3840&q=50 on HTTP 400 without query params and keeps candidate.url key", async () => {
    const svgUrlWithQuery =
      "https://images.ctfassets.net/kftzwdyauwt9/guiding-responsive-legend-poster.svg?w=3840&q=50";
    const requestedUrls: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      requestedUrls.push(url);
      if (url.includes("?")) {
        return new Response("Invalid raster params for SVG", { status: 400 });
      }
      return new Response("<svg xmlns='http://www.w3.org/2000/svg'></svg>", {
        status: 200,
        headers: { "content-type": "image/svg+xml" },
      });
    };

    try {
      const fetched = await fetchValidatedMedia(
        { kind: "inline-image", url: svgUrlWithQuery },
        new AbortController().signal,
      );
      assert.equal(fetched.mediaType, "image/svg+xml");
      assert.deepEqual(requestedUrls, [
        svgUrlWithQuery,
        "https://images.ctfassets.net/kftzwdyauwt9/guiding-responsive-legend-poster.svg",
      ]);

      const cleaned = cleanContent(
        `<article><img src="${svgUrlWithQuery}" alt="Legend" /></article>`,
        { format: "html", baseUrl: "https://openai.com/news/" },
      );
      const uploadedResult = await uploadCleanedMedia(
        {
          signal: new AbortController().signal,
          resources: {
            async upload(body, mediaType) {
              const size = body instanceof Blob ? body.size : 0;
              return {
                ok: true,
                resource: {
                  resourceId: "00000000-0000-4000-8000-000000000099",
                  sha256: "a".repeat(64),
                  mediaType,
                  size,
                },
              };
            },
            async resolve() {
              return { items: [], resources: [], mediaByUrl: {} };
            },
          },
        },
        cleaned,
      );
      assert.equal(uploadedResult.hasMediaFailures, false);
      assert.equal(
        uploadedResult.uploaded.get(svgUrlWithQuery)?.resourceId,
        "00000000-0000-4000-8000-000000000099",
      );

      // Non-SVG assets with query params must NOT trigger the .svg query-strip retry on HTTP 400.
      const pngUrlWithQuery =
        "https://images.ctfassets.net/kftzwdyauwt9/chart-poster.png?w=3840&q=50";
      const pngRequestedUrls: string[] = [];
      globalThis.fetch = async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        pngRequestedUrls.push(url);
        return new Response("Bad Request", { status: 400 });
      };
      await assert.rejects(
        () =>
          fetchValidatedMedia(
            { kind: "inline-image", url: pngUrlWithQuery },
            new AbortController().signal,
          ),
        (error: unknown) =>
          error instanceof MediaFetchError && error.statusCode === 400,
      );
      assert.deepEqual(pngRequestedUrls, [pngUrlWithQuery]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
