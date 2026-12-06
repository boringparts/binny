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

/**
 * Resolves controlled fixture HTTP responses for the public example bin definitions
 * (`arxiv`, `github-releases`).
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

  // 2. GitHub Releases
  if (pathname === "/github-releases/vllm-project/vllm/releases.atom") {
    const extraEntry =
      version === 2
        ? `<entry>
        <id>tag:github.com,2008:Repository/1/v0.9.1</id>
        <updated>2026-11-09T15:30:00Z</updated>
        <link rel="alternate" type="text/html" href="${origin}/github-releases/vllm-project/vllm/releases/tag/v0.9.1"/>
        <title>vLLM v0.9.1 Release</title>
        <content type="html">&lt;p&gt;vLLM v0.9.1 release notes.&lt;/p&gt;</content>
      </entry>`
        : "";
    return xml(
      `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>tag:github.com,2008:https://github.com/vllm-project/vllm/releases</id>
  <title>Release notes from vllm</title>
  <updated>2026-11-09T15:30:00Z</updated>
  <entry>
    <id>tag:github.com,2008:Repository/1/v0.9.0</id>
    <updated>2026-11-08T10:00:00Z</updated>
    <link rel="alternate" type="text/html" href="${origin}/github-releases/vllm-project/vllm/releases/tag/v0.9.0"/>
    <title>vLLM v0.9.0 Baseline</title>
    <content type="html">&lt;p&gt;vLLM v0.9.0 baseline notes.&lt;/p&gt;</content>
  </entry>
  ${extraEntry}
</feed>`,
      `"gh-atom-${String(version)}"`,
    );
  }
  const releaseV090 = {
    id: 9001001,
    tag_name: "v0.9.0",
    name: "vLLM v0.9.0 Baseline",
    body: "## Baseline\n- Baseline release notes for v0.9.0.\n",
    draft: false,
    prerelease: false,
    published_at: "2026-11-08T09:00:00Z",
    created_at: "2026-11-08T08:45:00Z",
    html_url: `${origin}/github-releases/vllm-project/vllm/releases/tag/v0.9.0`,
    author: { login: "vllm-bot" },
    assets: [],
  };
  const releaseV091 = {
    id: 9001002,
    tag_name: "v0.9.1",
    name: "vLLM v0.9.1 Release",
    body: "## Highlights\n- Kernel performance improvements in v0.9.1.\n",
    draft: false,
    prerelease: false,
    published_at: "2026-11-09T14:00:00Z",
    created_at: "2026-11-09T13:50:00Z",
    html_url: `${origin}/github-releases/vllm-project/vllm/releases/tag/v0.9.1`,
    author: { login: "vllm-bot" },
    assets: [
      {
        id: 5001,
        name: "vllm-0.9.1.whl",
        label: "Wheel",
        content_type: "application/zip",
        size: 1024,
        state: "uploaded",
        download_count: 10,
        browser_download_url: `${origin}/github-releases/assets/vllm-0.9.1.whl`,
        created_at: "2026-11-09T14:05:00Z",
        updated_at: "2026-11-09T14:05:00Z",
      },
    ],
  };
  if (pathname === "/github-releases/api/repos/vllm-project/vllm/releases") {
    return json(version === 2 ? [releaseV091, releaseV090] : [releaseV090]);
  }
  if (
    pathname ===
    "/github-releases/api/repos/vllm-project/vllm/releases/tags/v0.9.0"
  ) {
    return json(releaseV090);
  }
  if (
    pathname ===
    "/github-releases/api/repos/vllm-project/vllm/releases/tags/v0.9.1"
  ) {
    return json(releaseV091);
  }

  return undefined;
}
