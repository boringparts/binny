import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  computeSubstantiveHash,
  isDynamicBadgeUrl,
  normalizeMediaUrlForSubstantiveHash,
  prepareGitHubMarkdown,
  rewriteGitHubMarkdownMediaUrls,
  stripDynamicBadgeMarkup,
} from "../src/markdown-media.ts";
import {
  buildCommitTitle,
  buildDocumentTitle,
  buildReleaseTitle,
  buildRepoTitle,
} from "../src/titles.ts";

void describe("GitHub repository-scoped titles", () => {
  void it("builds deduplicated release titles", () => {
    const cases: readonly {
      readonly tag: string;
      readonly name: string | null;
      readonly expected: string;
    }[] = [
      {
        tag: "v0.8.0",
        name: null,
        expected: "vllm-project/vllm v0.8.0",
      },
      {
        tag: "v0.8.0",
        name: "v0.8.0",
        expected: "vllm-project/vllm v0.8.0",
      },
      {
        tag: "v0.8.0",
        name: "vLLM v0.8.0",
        expected: "vllm-project/vllm v0.8.0",
      },
      {
        tag: "v0.8.0",
        name: "vllm-project/vllm v0.8.0: V1 Engine",
        expected: "vllm-project/vllm v0.8.0: V1 Engine",
      },
      {
        tag: "v0.6.2",
        name: "0.6.2 - Gemma 3 Support",
        expected: "ollama/ollama v0.6.2: Gemma 3 Support",
      },
      {
        tag: "v0.4.4",
        name: "Zero-Overhead Scheduler",
        expected: "sgl-project/sglang v0.4.4: Zero-Overhead Scheduler",
      },
      {
        tag: "v0.5.23",
        name: "Release v0.5.23",
        expected: "sgl-project/sglang v0.5.23",
      },
    ];
    for (const entry of cases) {
      assert.equal(
        buildReleaseTitle({
          repository:
            entry.tag === "v0.6.2"
              ? "ollama/ollama"
              : entry.tag === "v0.4.4" || entry.tag === "v0.5.23"
                ? "sgl-project/sglang"
                : "vllm-project/vllm",
          repo:
            entry.tag === "v0.6.2"
              ? "ollama"
              : entry.tag === "v0.4.4" || entry.tag === "v0.5.23"
                ? "sglang"
                : "vllm",
          tagName: entry.tag,
          releaseName: entry.name,
        }),
        entry.expected,
      );
    }
  });

  void it("builds deduplicated repository titles", () => {
    assert.equal(
      buildRepoTitle({
        repository: "deepseek-ai/DeepSeek-V3",
        repo: "DeepSeek-V3",
        description: null,
      }),
      "deepseek-ai/DeepSeek-V3",
    );
    assert.equal(
      buildRepoTitle({
        repository: "deepseek-ai/DeepSeek-V3",
        repo: "DeepSeek-V3",
        description: "DeepSeek-V3: Strong MoE model",
      }),
      "deepseek-ai/DeepSeek-V3: Strong MoE model",
    );
    assert.equal(
      buildRepoTitle({
        repository: "deepseek-ai/DeepSeek-V3",
        repo: "DeepSeek-V3",
        description: "deepseek-ai/DeepSeek-V3 — Strong MoE model",
      }),
      "deepseek-ai/DeepSeek-V3: Strong MoE model",
    );
    assert.equal(
      buildRepoTitle({
        repository: "deepseek-ai/DeepSeek-V3",
        repo: "DeepSeek-V3",
        description: "DeepSeek-V3",
      }),
      "deepseek-ai/DeepSeek-V3",
    );
  });

  void it("builds commit and document titles with repository context", () => {
    assert.equal(
      buildCommitTitle({
        repository: "ggml-org/llama.cpp",
        sha: "A1B2C3D4E5F6A7B8",
        message: "cuda : optimize flash attn\n\nDetails",
      }),
      "ggml-org/llama.cpp@a1b2c3d: cuda : optimize flash attn",
    );
    assert.equal(
      buildCommitTitle({
        repository: "ggml-org/llama.cpp",
        sha: "a1b2c3d4",
        message: "",
      }),
      "ggml-org/llama.cpp@a1b2c3d: (no commit message)",
    );
    assert.equal(
      buildDocumentTitle({
        repository: "vllm-project/vllm",
        path: "docs/design/arch.md",
      }),
      "vllm-project/vllm (docs/design/arch.md)",
    );
  });
});

void describe("GitHub Markdown media preparation", () => {
  const config = {
    rawBaseUrl: "https://raw.example.test",
    webBaseUrl: "https://github.example.test",
  };

  void it("recognizes dynamic badge hosts and Actions workflow badge paths", () => {
    for (const url of [
      "https://img.shields.io/badge/build-passing-green",
      "https://shields.io/badge/x-y",
      "https://codecov.io/gh/acme/repo/branch/main/graph/badge.svg",
      "https://github.example.test/acme/repo/actions/workflows/ci.yml/badge.svg",
      "https://github.example.test/acme/repo/workflows/ci/badge.svg",
      "https://sonarcloud.io/api/project_badges/measure?project=acme",
      "https://star-history.com/badge.svg?repos=acme/repo",
    ]) {
      assert.equal(isDynamicBadgeUrl(url), true, url);
    }
    for (const url of [
      "https://raw.example.test/acme/repo/main/docs/arch.png",
      "https://star-history.com/blog/architecture.png",
      "https://github.example.test/acme/repo/actions/workflows/ci.yml",
    ]) {
      assert.equal(isDynamicBadgeUrl(url), false, url);
    }
  });

  void it("strips badges without media candidates while preserving meaningful text links", () => {
    const markdown = [
      "[![CI](https://img.shields.io/badge/build-passing-green)](https://ci.example.test)",
      "![coverage](https://codecov.io/gh/acme/repo/branch/main/graph/badge.svg)",
      '<a href="https://ci.example.test"><img src="https://github.example.test/acme/repo/actions/workflows/ci.yml/badge.svg" alt="Workflow"></a>',
      '<img src="https://img.shields.io/badge/license-MIT-blue">',
      "![architecture](https://raw.example.test/acme/repo/main/docs/arch.png)",
    ].join("\n\n");
    const stripped = stripDynamicBadgeMarkup(markdown);
    assert.ok(stripped.includes("[CI](https://ci.example.test)"));
    assert.ok(stripped.includes("[Workflow](https://ci.example.test)"));
    assert.ok(stripped.includes("docs/arch.png"));
    assert.equal(stripped.includes("shields.io"), false);
    assert.equal(stripped.includes("codecov.io"), false);
    assert.equal(stripped.includes("badge.svg"), false);

    const clean = prepareGitHubMarkdown({
      markdown,
      config,
      owner: "acme",
      repo: "repo",
      ref: "main",
      path: "README.md",
    });
    assert.deepEqual(
      clean.media.map((candidate) => candidate.url),
      ["https://raw.example.test/acme/repo/main/docs/arch.png"],
    );
  });

  void it("resolves relative and root-relative images and rewrites web blob links to raw URLs", () => {
    const markdown = [
      "![relative](images/arch.png)",
      "![up](../assets/logo.png)",
      "![root](/docs/root.png)",
      "![blob](https://github.example.test/acme/repo/blob/main/docs/blob.png?raw=true)",
      "![raw](https://github.example.test/acme/repo/raw/refs/heads/main/docs/raw.png)",
    ].join("\n");
    const rewritten = rewriteGitHubMarkdownMediaUrls(markdown, {
      config,
      owner: "acme",
      repo: "repo",
      ref: "main",
      path: "docs/guide.md",
    });
    const urls = [...rewritten.matchAll(/!\[[^\]]*\]\(([^)]+)\)/gu)].map(
      (match) => match[1],
    );
    assert.deepEqual(urls, [
      "https://raw.example.test/acme/repo/main/docs/images/arch.png",
      "https://raw.example.test/acme/repo/main/assets/logo.png",
      "https://raw.example.test/acme/repo/main/docs/root.png",
      "https://raw.example.test/acme/repo/main/docs/blob.png",
      "https://raw.example.test/acme/repo/main/docs/raw.png",
    ]);
  });

  void it("clamps traversal outside the repository ref root", () => {
    const rewritten = rewriteGitHubMarkdownMediaUrls(
      [
        "![escape](../../../../logo.png)",
        "![root-escape](/../../../../etc/passwd)",
        "![inside](images/arch.png)",
      ].join("\n"),
      {
        config,
        owner: "acme",
        repo: "repo",
        ref: "main",
        path: "docs/guide.md",
      },
    );
    const urls = [...rewritten.matchAll(/!\[[^\]]*\]\(([^)]+)\)/gu)].map(
      (match) => match[1],
    );
    assert.deepEqual(urls, [
      "https://raw.example.test/acme/repo/main/logo.png",
      "https://raw.example.test/acme/repo/main/etc/passwd",
      "https://raw.example.test/acme/repo/main/docs/images/arch.png",
    ]);
  });

  void it("leaves fenced code blocks untouched by badge and media rewrites", () => {
    const markdown = [
      "```md",
      "![badge](https://img.shields.io/badge/license-MIT-blue)",
      "![inside](images/inside.png)",
      "```",
      "~~~",
      '<img src="https://img.shields.io/badge/build-passing-green">',
      "![also-inside](../docs/inside.png)",
      "~~~",
      "![outside](https://img.shields.io/badge/build-passing-green)",
      "![image](images/outside.png)",
    ].join("\n");

    const stripped = stripDynamicBadgeMarkup(markdown);
    assert.ok(
      stripped.includes(
        "![badge](https://img.shields.io/badge/license-MIT-blue)",
      ),
    );
    assert.ok(
      stripped.includes(
        '<img src="https://img.shields.io/badge/build-passing-green">',
      ),
    );
    assert.equal(
      stripped.includes(
        "![outside](https://img.shields.io/badge/build-passing-green)",
      ),
      false,
    );

    const rewritten = rewriteGitHubMarkdownMediaUrls(markdown, {
      config,
      owner: "acme",
      repo: "repo",
      ref: "main",
      path: "docs/guide.md",
    });
    assert.ok(rewritten.includes("![inside](images/inside.png)"));
    assert.ok(rewritten.includes("![also-inside](../docs/inside.png)"));
    assert.ok(
      rewritten.includes(
        "![image](https://raw.example.test/acme/repo/main/docs/images/outside.png)",
      ),
    );

    const prepared = prepareGitHubMarkdown({
      markdown,
      config,
      owner: "acme",
      repo: "repo",
      ref: "main",
      path: "README.md",
    });
    assert.deepEqual(
      prepared.media.map((candidate) => candidate.url),
      ["https://raw.example.test/acme/repo/main/images/outside.png"],
    );
  });

  void it("normalizes display-only media parameters and computes stable substantive hashes", () => {
    assert.equal(
      normalizeMediaUrlForSubstantiveHash(
        "https://raw.example.test/acme/repo/main/docs/arch.png?raw=true&width=600&height=300#gh-dark-mode-only",
      ),
      "https://raw.example.test/acme/repo/main/docs/arch.png",
    );
    const first = computeSubstantiveHash({
      text: "Architecture\noverview",
      markdown: "![arch](https://raw.example.test/arch.png?raw=true)",
      mediaUrls: ["https://raw.example.test/arch.png?width=600"],
    });
    const second = computeSubstantiveHash({
      text: "  Architecture   overview ",
      markdown: "![arch](https://raw.example.test/arch.png)",
      mediaUrls: ["https://raw.example.test/arch.png"],
    });
    assert.equal(first, second);
    const changed = computeSubstantiveHash({
      text: "Architecture overview changed",
      markdown: "![arch](https://raw.example.test/arch.png)",
      mediaUrls: ["https://raw.example.test/arch.png"],
    });
    assert.notEqual(first, changed);
  });
});
