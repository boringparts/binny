import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { describe, it } from "node:test";

import {
  fetchGitHubReleaseByTag,
  fetchGitHubReleasesPage,
  GitHubReleaseApiError,
  normalizeGitHubRelease,
  parseGitHubReleaseAtomTarget,
  parseGitHubReleasesFeedUrl,
  parseGitHubRepositorySlug,
} from "@binny/source-adapter-sdk/github-releases";

void describe("@binny/source-adapter-sdk/github-releases", () => {
  void it("identifies repository and decoded tag from GitHub Releases Atom entries", () => {
    assert.deepEqual(parseGitHubRepositorySlug("vllm-project/vllm"), {
      owner: "vllm-project",
      repo: "vllm",
      repository: "vllm-project/vllm",
    });

    assert.deepEqual(
      parseGitHubReleaseAtomTarget({
        entryUrl: "https://github.com/vllm-project/vllm/releases/tag/v0.34.0",
        entryId: "tag:github.com,2008:Repository/630445724/v0.34.0",
      }),
      {
        owner: "vllm-project",
        repo: "vllm",
        repository: "vllm-project/vllm",
        tagName: "v0.34.0",
        releaseUrl: "https://github.com/vllm-project/vllm/releases/tag/v0.34.0",
      },
    );

    // Supports controlled mirror base paths, URL-encoded tags, and slash tags.
    assert.deepEqual(
      parseGitHubReleaseAtomTarget({
        entryUrl:
          "http://127.0.0.1:18080/github/sgl-project/sglang/releases/tag/router-v0.1.0%2Brc1",
      }),
      {
        owner: "sgl-project",
        repo: "sglang",
        repository: "sgl-project/sglang",
        tagName: "router-v0.1.0+rc1",
        releaseUrl:
          "http://127.0.0.1:18080/github/sgl-project/sglang/releases/tag/router-v0.1.0%2Brc1",
      },
    );

    // Falls back to feedUrl + Atom tag URI when link is missing or non-tag.
    assert.deepEqual(
      parseGitHubReleaseAtomTarget({
        feedUrl: "https://github.com/ggml-org/llama.cpp/releases.atom",
        entryId: "tag:github.com,2008:Repository/612354784/b12651",
      }),
      {
        owner: "ggml-org",
        repo: "llama.cpp",
        repository: "ggml-org/llama.cpp",
        tagName: "b12651",
        releaseUrl: "https://github.com/ggml-org/llama.cpp/releases/tag/b12651",
      },
    );

    assert.equal(
      parseGitHubReleaseAtomTarget({
        entryUrl: "https://example.com/blog/post-1",
        entryId: "urn:uuid:1234",
      }),
      undefined,
    );
  });

  void it("normalizes official release payloads while preserving published_at, raw body, and assets", () => {
    const vllm = normalizeGitHubRelease({
      id: 447739190,
      tag_name: "v0.34.0",
      name: "v0.34.0",
      prerelease: false,
      draft: false,
      published_at: "2026-11-16T23:22:00Z",
      html_url: "https://github.com/vllm-project/vllm/releases/tag/v0.34.0",
      body: "## Highlights\n\n- Feature A\n\n## New Contributors\n* @alice made their first contribution",
      assets: [
        {
          id: 99001,
          name: "vllm-0.34.0-cp312-linux_x86_64.whl",
          label: "Python wheel",
          content_type: "application/octet-stream",
          size: 123456,
          state: "uploaded",
          download_count: 42,
          browser_download_url:
            "https://github.com/vllm-project/vllm/releases/download/v0.34.0/vllm-0.34.0-cp312-linux_x86_64.whl",
        },
      ],
    });

    assert.equal(vllm.releaseId, 447739190);
    assert.equal(vllm.tagName, "v0.34.0");
    assert.equal(vllm.prerelease, false);
    assert.equal(vllm.draft, false);
    assert.deepEqual(vllm.sourcePublishedAt, {
      precision: "instant",
      value: "2026-11-16T23:22:00Z",
    });
    assert.equal(
      vllm.body,
      "## Highlights\n\n- Feature A\n\n## New Contributors\n* @alice made their first contribution",
    );
    assert.equal(vllm.assets.length, 1);
    assert.equal(vllm.assets[0]?.name, "vllm-0.34.0-cp312-linux_x86_64.whl");

    // Link-only or empty maintainer notes must be preserved verbatim.
    const emptyNote = normalizeGitHubRelease({
      id: 440983764,
      tag_name: "v0.40.17",
      name: null,
      prerelease: true,
      draft: false,
      published_at: "2026-11-10T22:25:00Z",
      html_url: "https://github.com/ollama/ollama/releases/tag/v0.40.17",
      body: null,
      assets: [],
    });
    assert.equal(emptyNote.title, "v0.40.17");
    assert.equal(emptyNote.name, null);
    assert.equal(emptyNote.prerelease, true);
    assert.equal(emptyNote.body, "");

    const linkOnly = normalizeGitHubRelease({
      id: 440983765,
      tag_name: "v0.40.18",
      name: "v0.40.18",
      prerelease: false,
      draft: false,
      published_at: "2026-11-11T01:00:00Z",
      html_url: "https://github.com/ollama/ollama/releases/tag/v0.40.18",
      body: "https://github.com/ollama/ollama/compare/v0.40.17...v0.40.18",
      assets: [],
    });
    assert.equal(
      linkOnly.body,
      "https://github.com/ollama/ollama/compare/v0.40.17...v0.40.18",
    );
  });

  void it("parses GitHub releases Atom feed URLs and requests release objects and pages with custom base URL, auth, 404, and Retry-After handling", async () => {
    assert.deepEqual(
      parseGitHubReleasesFeedUrl(
        "https://github.com/vllm-project/vllm/releases.atom",
      ),
      {
        owner: "vllm-project",
        repo: "vllm",
        repository: "vllm-project/vllm",
        apiBaseUrl: "https://api.github.com",
      },
    );
    assert.equal(
      parseGitHubReleasesFeedUrl("https://simonwillison.net/atom/everything/"),
      undefined,
    );

    const requests: { url: string; authorization: string | undefined }[] = [];
    let rateLimitHits = 0;

    const server: Server = createServer((req, res) => {
      const requestUrl = req.url ?? "/";
      requests.push({
        url: requestUrl,
        authorization: req.headers.authorization,
      });

      if (
        requestUrl === "/api/repos/sgl-project/sglang/releases/tags/v0.5.23"
      ) {
        if (rateLimitHits === 0) {
          rateLimitHits += 1;
          res.writeHead(429, {
            "content-type": "application/json",
            "retry-after": "0",
          });
          res.end(JSON.stringify({ message: "rate limit" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: 432026534,
            tag_name: "v0.5.23",
            name: "Release v0.5.23",
            prerelease: false,
            draft: false,
            published_at: "2026-11-02T22:14:10Z",
            html_url:
              "https://github.com/sgl-project/sglang/releases/tag/v0.5.23",
            body: "## Highlights\n\n| Model | Status |\n| --- | --- |\n| Qwen3 | Supported |",
            assets: [],
          }),
        );
        return;
      }

      if (
        requestUrl ===
        "/api/repos/sgl-project/sglang/releases/tags/router-v0.1.0"
      ) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "Not Found" }));
        return;
      }

      if (
        requestUrl === "/api/repos/vllm-project/vllm/releases?per_page=2&page=2"
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify([
            {
              id: 447739190,
              tag_name: "v0.34.0",
              name: "v0.34.0",
              prerelease: false,
              draft: false,
              published_at: "2026-11-16T23:22:00Z",
              html_url:
                "https://github.com/vllm-project/vllm/releases/tag/v0.34.0",
              body: "Release notes",
              assets: [],
            },
          ]),
        );
        return;
      }

      if (requestUrl === "/api/repos/vllm-project/vllm/releases/tags/broken") {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "Internal error" }));
        return;
      }

      res.writeHead(404);
      res.end();
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Expected TCP address.");
    }
    const apiBaseUrl = `http://127.0.0.1:${address.port}/api`;
    const controller = new AbortController();

    try {
      const found = await fetchGitHubReleaseByTag({
        owner: "sgl-project",
        repo: "sglang",
        tagName: "v0.5.23",
        apiBaseUrl,
        authorization: "Bearer secret-token",
        signal: controller.signal,
      });
      assert.equal(found.status, "ok");
      assert.equal(found.release.releaseId, 432026534);
      assert.ok(found.release.body.includes("| Model | Status |"));
      assert.equal(requests[0]?.authorization, "Bearer secret-token");
      assert.equal(rateLimitHits, 1);

      const missing = await fetchGitHubReleaseByTag({
        owner: "sgl-project",
        repo: "sglang",
        tagName: "router-v0.1.0",
        apiBaseUrl,
        signal: controller.signal,
      });
      assert.equal(missing.status, "not_found");
      assert.equal(missing.statusCode, 404);

      const page = await fetchGitHubReleasesPage({
        owner: "vllm-project",
        repo: "vllm",
        perPage: 2,
        page: 2,
        apiBaseUrl,
        signal: controller.signal,
      });
      assert.equal(page.length, 1);
      assert.equal(page[0]?.releaseId, 447739190);

      await assert.rejects(
        () =>
          fetchGitHubReleaseByTag({
            owner: "vllm-project",
            repo: "vllm",
            tagName: "broken",
            apiBaseUrl,
            signal: controller.signal,
          }),
        (error: unknown) => {
          assert.ok(error instanceof GitHubReleaseApiError);
          assert.equal(error.statusCode, 500);
          assert.equal(error.repository, "vllm-project/vllm");
          assert.equal(error.tagName, "broken");
          return true;
        },
      );
    } finally {
      server.close();
    }
  });
});
