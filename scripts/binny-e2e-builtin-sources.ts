import { Buffer } from "node:buffer";

export type BuiltinSourceResponse = {
  readonly status?: number;
  readonly mediaType: string;
  readonly body: string | Buffer;
  readonly etag?: string;
  readonly lastModified?: string;
};

function escapePdfLiteral(text: string): string {
  return text
    .replaceAll("\\", "\\\\")
    .replaceAll("(", "\\(")
    .replaceAll(")", "\\)");
}

/**
 * Generates a minimal single-page valid PDF-1.4 buffer with accurate xref byte
 * offsets so `hasPdfHeader` and `unpdf`'s `extractPdfText` succeed cleanly.
 */
export function createMinimalPdf(
  title: string,
  lines: readonly string[],
): Buffer {
  const allLines = [title, ...lines];
  const ops = ["BT", "/F1 12 Tf", "72 720 Td"];
  for (let i = 0; i < allLines.length; i += 1) {
    if (i > 0) ops.push("0 -18 Td");
    ops.push(`(${escapePdfLiteral(allLines[i]!)}) Tj`);
  }
  ops.push("ET");
  const contentStream = ops.join("\n") + "\n";

  const header = "%PDF-1.4\n";
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /MediaBox [0 0 612 792] /Contents 5 0 R >>\nendobj\n",
    "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    `5 0 obj\n<< /Length ${String(Buffer.byteLength(contentStream, "ascii"))} >>\nstream\n${contentStream}endstream\nendobj\n`,
  ];

  const chunks: string[] = [header];
  const offsets: number[] = [0];
  let byteOffset = Buffer.byteLength(header, "ascii");
  for (const obj of objects) {
    offsets.push(byteOffset);
    chunks.push(obj);
    byteOffset += Buffer.byteLength(obj, "ascii");
  }

  const xrefStart = byteOffset;
  chunks.push(`xref\n0 ${String(offsets.length)}\n`);
  chunks.push("0000000000 65535 f \n");
  for (let i = 1; i < offsets.length; i += 1) {
    chunks.push(`${String(offsets[i]!).padStart(10, "0")} 00000 n \n`);
  }
  chunks.push(
    `trailer\n<< /Size ${String(offsets.length)} /Root 1 0 R >>\nstartxref\n${String(xrefStart)}\n%%EOF\n`,
  );

  return Buffer.from(chunks.join(""), "ascii");
}

function xml(body: string, etag?: string): BuiltinSourceResponse {
  return {
    mediaType: "application/xml; charset=utf-8",
    body,
    ...(etag === undefined ? {} : { etag }),
  };
}

function json(body: unknown, etag?: string): BuiltinSourceResponse {
  return {
    mediaType: "application/json; charset=utf-8",
    body: JSON.stringify(body),
    ...(etag === undefined ? {} : { etag }),
  };
}

function html(body: string): BuiltinSourceResponse {
  return {
    mediaType: "text/html; charset=utf-8",
    body,
  };
}

function pdf(title: string, lines: readonly string[]): BuiltinSourceResponse {
  return {
    mediaType: "application/pdf",
    body: createMinimalPdf(title, lines),
  };
}

function png(): BuiltinSourceResponse {
  return {
    mediaType: "image/png",
    body: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/gQAAAABJRU5ErkJggg==",
      "base64",
    ),
  };
}

function base64(value: string): string {
  return Buffer.from(value, "utf8").toString("base64");
}

const githubOrg = "example-org";
const githubRepository = "example-org/example-repo";
const githubNewRepository = "example-org/new-repo";
const releaseRepository = "vllm-project/vllm";
const baselineCommitSha = "1111111111111111111111111111111111111111";
const newCommitSha = "2222222222222222222222222222222222222222";

/**
 * Origin that resolves to the same controlled fixture container under a second
 * hostname. Media from this origin must never receive the GitHub authorization
 * header because it is not a configured API or raw origin.
 */
const externalMediaOrigin = "http://external-media.test:8081";

function githubRepositoryPayload(input: {
  readonly origin: string;
  readonly repository: string;
  readonly name: string;
  readonly description: string;
  readonly createdAt: string;
  readonly pushedAt: string;
  readonly topics?: readonly string[];
}) {
  return {
    id: input.repository.length,
    name: input.name,
    full_name: input.repository,
    owner: { login: input.repository.split("/")[0]! },
    description: input.description,
    fork: false,
    archived: false,
    disabled: false,
    size: 128,
    stargazers_count: 12,
    forks_count: 2,
    open_issues_count: 1,
    language: "TypeScript",
    topics: [...(input.topics ?? [])],
    license: { spdx_id: "MIT" },
    homepage: null,
    default_branch: "main",
    created_at: input.createdAt,
    pushed_at: input.pushedAt,
    updated_at: input.pushedAt,
    html_url: `${input.origin}/${input.repository}`,
  };
}

function githubReadmePayload(markdown: string) {
  return {
    path: "README.md",
    content: base64(markdown),
    encoding: "base64",
    size: Buffer.byteLength(markdown, "utf8"),
  };
}

function githubReleasePayload(input: {
  readonly origin: string;
  readonly repository: string;
  readonly id: number;
  readonly tagName: string;
  readonly name: string;
  readonly body: string;
  readonly publishedAt: string;
}) {
  return {
    id: input.id,
    tag_name: input.tagName,
    name: input.name,
    body: input.body,
    draft: false,
    prerelease: false,
    published_at: input.publishedAt,
    created_at: input.publishedAt,
    html_url: `${input.origin}/${input.repository}/releases/tag/${input.tagName}`,
    author: { login: "release-bot" },
    assets: [
      {
        id: input.id + 10,
        name: `${input.repository.split("/")[1]}-${input.tagName}.whl`,
        label: "Wheel",
        content_type: "application/zip",
        size: 1024,
        download_count: 10,
        browser_download_url: `${input.origin}/${input.repository}/releases/download/${input.tagName}/artifact.whl`,
      },
    ],
  };
}

function githubCommitSummary(input: {
  readonly origin: string;
  readonly repository: string;
  readonly sha: string;
  readonly message: string;
  readonly authoredAt: string;
  readonly parents: readonly string[];
}) {
  return {
    sha: input.sha,
    html_url: `${input.origin}/${input.repository}/commit/${input.sha}`,
    parents: input.parents.map((sha) => ({ sha })),
    commit: {
      message: input.message,
      author: { name: "Fixture Author", date: input.authoredAt },
      committer: { name: "Fixture Author", date: input.authoredAt },
    },
    author: { login: "fixture-author" },
    committer: { login: "fixture-author" },
  };
}

function githubCommitDetail(input: {
  readonly origin: string;
  readonly repository: string;
  readonly sha: string;
  readonly message: string;
  readonly authoredAt: string;
  readonly parents: readonly string[];
  readonly files: readonly {
    readonly filename: string;
    readonly status: string;
    readonly additions: number;
    readonly deletions: number;
  }[];
}) {
  const additions = input.files.reduce(
    (total, file) => total + file.additions,
    0,
  );
  const deletions = input.files.reduce(
    (total, file) => total + file.deletions,
    0,
  );
  return {
    ...githubCommitSummary(input),
    stats: { additions, deletions, total: additions + deletions },
    files: input.files.map((file) => ({
      ...file,
      changes: file.additions + file.deletions,
      // Source patches must never be archived, so the fixture supplies one that
      // would be obvious if it leaked into the archive body.
      patch: "@@ -1 +1 @@\n-source\n+fixture-patch-must-not-be-archived",
    })),
  };
}

function githubContentsPayload(input: {
  readonly origin: string;
  readonly repository: string;
  readonly branch: string;
  readonly path: string;
  readonly sha: string;
  readonly markdown: string;
}) {
  return {
    type: "file",
    encoding: "base64",
    size: Buffer.byteLength(input.markdown, "utf8"),
    content: base64(input.markdown),
    path: input.path,
    sha: input.sha,
    html_url: `${input.origin}/${input.repository}/blob/${input.branch}/${input.path}`,
    download_url: null,
  };
}

/**
 * Resolves controlled fixture HTTP responses for the public example bin
 * definitions (`arxiv`, `github`). GitHub responses imitate the REST and raw
 * endpoints so the `github` definition runs its production request, media, and
 * archive paths against a local origin.
 */
export function builtinSourceResponse(
  pathname: string,
  version: 1 | 2,
  origin: string,
): BuiltinSourceResponse | undefined {
  // 1. arXiv
  if (pathname === "/arxiv/rss/cs.AI") {
    const extraItem =
      version === 2
        ? `<item>
        <title>Synthetic arXiv Paper 2611.00456</title>
        <link>${origin}/abs/2611.00456</link>
        <guid isPermaLink="false">oai:arXiv.org:2611.00456v1</guid>
        <category>cs.AI</category>
        <category>cs.LG</category>
        <description>Synthetic arXiv abstract for 2611.00456.</description>
      </item>`
        : "";
    return xml(
      `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0">
  <channel>
    <title>arXiv cs.AI E2E</title>
    <link>${origin}/arxiv/rss/cs.AI</link>
    <pubDate>Mon, 09 Nov 2026 00:00:00 GMT</pubDate>
    <item>
      <title>Baseline arXiv Paper 2611.00123</title>
      <link>${origin}/abs/2611.00123</link>
      <guid isPermaLink="false">oai:arXiv.org:2611.00123v1</guid>
      <category>cs.AI</category>
      <description>Baseline arXiv abstract for 2611.00123.</description>
    </item>
    ${extraItem}
  </channel>
</rss>`,
      `"arxiv-${String(version)}"`,
    );
  }
  if (
    pathname === "/abs/2611.00123" ||
    pathname === "/abs/2611.00123v1" ||
    pathname === "/abs/2611.00456" ||
    pathname === "/abs/2611.00456v1" ||
    pathname === "/abs/2611.00456v2"
  ) {
    const isBaseline = pathname.includes("2611.00123");
    const baseId = isBaseline ? "2611.00123" : "2611.00456";
    const isV2 = pathname.endsWith("v2");
    const verTag = isV2 ? "v2" : "v1";
    const title = isBaseline
      ? "Baseline arXiv Paper 2611.00123"
      : isV2
        ? "Synthetic arXiv Paper 2611.00456 Revised"
        : "Synthetic arXiv Paper 2611.00456";
    const historyHtml = isV2
      ? "[v1] Mon, 09 Nov 2026 08:00:00 UTC (120 KB)<br/>[v2] Tue, 10 Nov 2026 10:00:00 UTC (124 KB)"
      : "[v1] Mon, 09 Nov 2026 08:00:00 UTC (120 KB)";
    return html(`<!doctype html><html lang="en"><head>
      <meta name="citation_online_date" content="2026/11/09" />
      <title>[${baseId}] ${title}</title>
    </head><body>
      <h1 class="title"><span>Title:</span>${title}</h1>
      <div class="authors"><a href="#">Alice Researcher</a>, <a href="#">Bob Scientist</a></div>
      <blockquote class="abstract"><span>Abstract:</span>Synthetic arXiv paper ${baseId} version ${verTag} examining structured inference.</blockquote>
      <table><tr><td class="subjects"><span class="primary-subject">Artificial Intelligence (cs.AI)</span>; Machine Learning (cs.LG)</td></tr></table>
      <div class="submission-history">${historyHtml}</div>
      <a href="/html/${baseId}${verTag}">HTML</a>
      <a href="/pdf/${baseId}${verTag}">PDF</a>
    </body></html>`);
  }
  if (
    pathname === "/html/2611.00123v1" ||
    pathname === "/html/2611.00456v1" ||
    pathname === "/html/2611.00456v2"
  ) {
    const idVer = pathname.slice("/html/".length);
    return html(`<!doctype html><html lang="en"><body>
      <article class="ltx_document">
        <h1>Synthetic arXiv Paper ${idVer}</h1>
        <section>
          <h2>1 Introduction</h2>
          <p>Substantial full-text LaTeXML content for ${idVer} comparing structured representations across benchmarks.</p>
          <p>Section two provides clean empirical measurements archived as full HTML alongside the companion PDF.</p>
        </section>
      </article>
    </body></html>`);
  }
  if (
    pathname === "/pdf/2611.00123v1" ||
    pathname === "/pdf/2611.00456v1" ||
    pathname === "/pdf/2611.00456v2"
  ) {
    const idVer = pathname.slice("/pdf/".length);
    return pdf(`Synthetic arXiv Paper ${idVer}`, [
      "Authors: Alice Researcher, Bob Scientist",
      `Extracted companion PDF text for ${idVer}.`,
    ]);
  }

  // 2. GitHub REST fixture used by the `github` bin definition.
  if (pathname === "/github/api/rate_limit") {
    return json({
      resources: {
        core: { limit: 5000, remaining: 4999, reset: 1_763_000_000 },
      },
    });
  }
  if (pathname === `/github/api/orgs/${githubOrg}`) {
    return json({ login: githubOrg, type: "Organization" });
  }
  if (pathname === `/github/api/orgs/${githubOrg}/repos`) {
    const repository = githubRepositoryPayload({
      origin,
      repository: githubRepository,
      name: "example-repo",
      description: "Controlled acceptance repository",
      createdAt: "2026-11-20T10:00:00Z",
      pushedAt: "2026-11-12T10:00:00Z",
      topics: ["acceptance", "fixture"],
    });
    if (version === 2) {
      return json([
        githubRepositoryPayload({
          origin,
          repository: githubNewRepository,
          name: "new-repo",
          description: "Newly published repository",
          createdAt: "2026-11-25T10:00:00Z",
          pushedAt: "2026-11-26T10:00:00Z",
        }),
        repository,
      ]);
    }
    return json([repository]);
  }
  if (pathname === `/github/api/repos/${githubRepository}`) {
    return json(
      githubRepositoryPayload({
        origin,
        repository: githubRepository,
        name: "example-repo",
        description: "Controlled acceptance repository",
        createdAt: "2026-11-20T10:00:00Z",
        pushedAt: "2026-11-12T10:00:00Z",
        topics: ["acceptance", "fixture"],
      }),
    );
  }
  if (pathname === `/github/api/repos/${githubNewRepository}`) {
    return json(
      githubRepositoryPayload({
        origin,
        repository: githubNewRepository,
        name: "new-repo",
        description: "Newly published repository",
        createdAt: "2026-11-25T10:00:00Z",
        pushedAt: "2026-11-26T10:00:00Z",
      }),
    );
  }
  if (pathname === `/github/api/repos/${githubRepository}/readme`) {
    return json(
      githubReadmePayload(`# Example Repo

![Architecture](assets/architecture.png)
![Banner](${origin}/${githubRepository}/blob/main/images/banner.png)
[![CI](${origin}/${githubRepository}/actions/workflows/ci.yml/badge.svg)](${origin}/${githubRepository}/actions)
![License](https://img.shields.io/badge/license-MIT-blue)
![External logo](${externalMediaOrigin}/external/logo.png)

The controlled acceptance repository README.
`),
    );
  }
  if (pathname === `/github/api/repos/${githubNewRepository}/readme`) {
    return json(
      githubReadmePayload(`# New Repo

![Diagram](assets/diagram.png)
![CI](${origin}/${githubNewRepository}/actions/workflows/ci.yml/badge.svg)

The first public repository published by the fixture organization.
`),
    );
  }
  if (pathname === `/github/api/repos/${releaseRepository}`) {
    return json(
      githubRepositoryPayload({
        origin,
        repository: releaseRepository,
        name: "vllm",
        description: "High-throughput inference engine",
        createdAt: "2023-02-01T10:00:00Z",
        pushedAt: "2026-11-09T15:30:00Z",
      }),
    );
  }
  if (pathname === `/github/api/repos/${releaseRepository}/releases`) {
    const baseline = githubReleasePayload({
      origin,
      repository: releaseRepository,
      id: 9001001,
      tagName: "v0.9.0",
      name: "v0.9.0",
      body: "## Baseline\n\n- Baseline release notes for v0.9.0.\n",
      publishedAt: "2026-11-08T09:00:00Z",
    });
    if (version === 1) return json([baseline]);
    return json([
      githubReleasePayload({
        origin,
        repository: releaseRepository,
        id: 9001002,
        tagName: "v0.9.1",
        name: "Kernel and scheduling improvements",
        body: `## Kernel improvements

- Faster attention kernels and scheduling.

![Benchmark](charts/benchmark.png)
![Release CI](${origin}/${releaseRepository}/actions/workflows/release.yml/badge.svg)
`,
        publishedAt: "2026-11-09T14:00:00Z",
      }),
      baseline,
    ]);
  }
  if (
    pathname === `/github/api/repos/${releaseRepository}/releases/tags/v0.9.0`
  ) {
    return json(
      githubReleasePayload({
        origin,
        repository: releaseRepository,
        id: 9001001,
        tagName: "v0.9.0",
        name: "v0.9.0",
        body: "## Baseline\n\n- Baseline release notes for v0.9.0.\n",
        publishedAt: "2026-11-08T09:00:00Z",
      }),
    );
  }
  if (
    pathname === `/github/api/repos/${releaseRepository}/releases/tags/v0.9.1`
  ) {
    return json(
      githubReleasePayload({
        origin,
        repository: releaseRepository,
        id: 9001002,
        tagName: "v0.9.1",
        name: "Kernel and scheduling improvements",
        body: `## Kernel improvements

- Faster attention kernels and scheduling.

![Benchmark](charts/benchmark.png)
![Release CI](${origin}/${releaseRepository}/actions/workflows/release.yml/badge.svg)
`,
        publishedAt: "2026-11-09T14:00:00Z",
      }),
    );
  }
  if (pathname === `/github/api/repos/${githubRepository}/commits`) {
    const baseline = githubCommitSummary({
      origin,
      repository: githubRepository,
      sha: baselineCommitSha,
      message:
        "Initial archive pipeline\n\nAdds the baseline archive pipeline.",
      authoredAt: "2026-11-01T10:00:00Z",
      parents: [],
    });
    if (version === 1) return json([baseline]);
    return json([
      githubCommitSummary({
        origin,
        repository: githubRepository,
        sha: newCommitSha,
        message: "Add benchmark table to the archive guide",
        authoredAt: "2026-11-12T10:00:00Z",
        parents: [baselineCommitSha],
      }),
      baseline,
    ]);
  }
  if (
    pathname ===
    `/github/api/repos/${githubRepository}/commits/${baselineCommitSha}`
  ) {
    return json(
      githubCommitDetail({
        origin,
        repository: githubRepository,
        sha: baselineCommitSha,
        message:
          "Initial archive pipeline\n\nAdds the baseline archive pipeline.",
        authoredAt: "2026-11-01T10:00:00Z",
        parents: [],
        files: [
          {
            filename: "src/pipeline.ts",
            status: "added",
            additions: 42,
            deletions: 0,
          },
        ],
      }),
    );
  }
  if (
    pathname === `/github/api/repos/${githubRepository}/commits/${newCommitSha}`
  ) {
    return json(
      githubCommitDetail({
        origin,
        repository: githubRepository,
        sha: newCommitSha,
        message: "Add benchmark table to the archive guide",
        authoredAt: "2026-11-12T10:00:00Z",
        parents: [baselineCommitSha],
        files: [
          {
            filename: "docs/guide.md",
            status: "modified",
            additions: 4,
            deletions: 1,
          },
        ],
      }),
    );
  }
  if (
    pathname === `/github/api/repos/${githubRepository}/contents/docs/guide.md`
  ) {
    const baseline = `# Example Guide

![Architecture](images/guide.png)
![Docs CI](${origin}/${githubRepository}/actions/workflows/docs.yml/badge.svg)
![External logo](${externalMediaOrigin}/external/logo.png)

The baseline guide explains the archive pipeline.
`;
    const revised = `# Example Guide

![Architecture](images/guide.png)
![Docs CI](${origin}/${githubRepository}/actions/workflows/docs.yml/badge.svg)
![External logo](${externalMediaOrigin}/external/logo.png)

The baseline guide explains the archive pipeline.

The revised guide adds incremental synchronization details and a benchmark table.
`;
    return json(
      githubContentsPayload({
        origin,
        repository: githubRepository,
        branch: "main",
        path: "docs/guide.md",
        sha: version === 1 ? "doc-blob-v1" : "doc-blob-v2",
        markdown: version === 1 ? baseline : revised,
      }),
    );
  }
  // 3. GitHub raw and fixture media responses.
  const githubMediaPaths = new Set([
    `/github/raw/${githubRepository}/main/assets/architecture.png`,
    `/github/raw/${githubRepository}/main/images/banner.png`,
    `/github/raw/${githubRepository}/main/docs/images/guide.png`,
    `/github/raw/${githubNewRepository}/main/assets/diagram.png`,
    `/github/raw/${releaseRepository}/v0.9.1/charts/benchmark.png`,
    "/external/logo.png",
  ]);
  if (githubMediaPaths.has(pathname)) return png();

  // Dynamic badge paths are served only so a stray download would be visible in
  // the fixture request log; archive media handling must strip them beforehand.
  if (
    pathname === `/${githubRepository}/actions/workflows/ci.yml/badge.svg` ||
    pathname === `/${githubRepository}/actions/workflows/docs.yml/badge.svg` ||
    pathname === `/${githubNewRepository}/actions/workflows/ci.yml/badge.svg` ||
    pathname === `/${releaseRepository}/actions/workflows/release.yml/badge.svg`
  ) {
    return png();
  }

  return undefined;
}
