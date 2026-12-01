import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { describe, it } from "node:test";

import {
  defineSourceAdapter,
  defineSourceAdapterAction,
  sourceAdapterManifest,
  type SourceAdapterContext,
} from "@binny/source-adapter-sdk";
import { z } from "zod";

import {
  arxivPaperExtensionsSchema,
  arxivPaperExtensionsShape,
  extractArxivHtmlContent,
  fetchAndBuildArxivPaperItem,
  parseArxivAbsHtml,
  parseArxivId,
} from "../src/arxiv-paper.ts";

function buildMinimalPdf(pageTexts: readonly string[]): Uint8Array {
  const objects: string[] = [];
  const pageObjectIds: number[] = [];
  const basePageObjectId = 4;

  for (let index = 0; index < pageTexts.length; index += 1) {
    pageObjectIds.push(basePageObjectId + index * 2);
  }

  objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjectIds.map((id) => `${String(id)} 0 R`).join(" ")}] /Count ${String(pageTexts.length)} >>\nendobj\n`,
  );
  objects.push(
    "3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  );

  for (let index = 0; index < pageTexts.length; index += 1) {
    const pageId = basePageObjectId + index * 2;
    const contentId = pageId + 1;
    const escapedText = (pageTexts[index] ?? "")
      .replaceAll("\\", "\\\\")
      .replaceAll("(", "\\(")
      .replaceAll(")", "\\)");
    const stream = `BT\n/F1 12 Tf\n72 720 Td\n(${escapedText}) Tj\nET\n`;
    objects.push(
      `${String(pageId)} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${String(contentId)} 0 R >>\nendobj\n`,
    );
    objects.push(
      `${String(contentId)} 0 obj\n<< /Length ${String(Buffer.byteLength(stream, "utf8"))} >>\nstream\n${stream}endstream\nendobj\n`,
    );
  }

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const objectBody of objects) {
    offsets.push(Buffer.byteLength(pdf, "utf8"));
    pdf += objectBody;
  }

  const xrefOffset = Buffer.byteLength(pdf, "utf8");
  pdf += `xref\n0 ${String(offsets.length)}\n`;
  pdf += "0000000000 65535 f \n";
  for (let index = 1; index < offsets.length; index += 1) {
    pdf += `${String(offsets[index]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${String(offsets.length)} /Root 1 0 R >>\nstartxref\n${String(xrefOffset)}\n%%EOF\n`;

  return new TextEncoder().encode(pdf);
}

function createMockContext(binId: string): SourceAdapterContext {
  const controller = new AbortController();
  const resourceMap = new Map<string, string>();
  return {
    binId,
    identityId: `${binId}-identity`,
    runId: "00000000-0000-4000-8000-000000000001",
    referenceTime: "2026-11-23T06:00:00Z",
    sourceAdapterVersion: "0.1.0",
    config: {},
    signal: controller.signal,
    archive: {
      async submit() {
        throw new Error("submit should not be called directly by SDK builder");
      },
    },
    resources: {
      async upload(body, mediaType) {
        const bytes =
          body instanceof Blob
            ? new Uint8Array(await body.arrayBuffer())
            : new Uint8Array();
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        let resourceId = resourceMap.get(sha256);
        if (resourceId === undefined) {
          // Deterministic UUID-shaped ID per sha256 so cross-bin mocks mimic server deduplication.
          resourceId = `${sha256.slice(0, 8)}-${sha256.slice(8, 12)}-4${sha256.slice(13, 16)}-8${sha256.slice(17, 20)}-${sha256.slice(20, 32)}`;
          resourceMap.set(sha256, resourceId);
        }
        return {
          ok: true,
          resource: {
            resourceId,
            sha256,
            mediaType,
            size: bytes.byteLength,
          },
        };
      },
      async resolve() {
        return { items: [], resources: [], mediaByUrl: {} };
      },
    },
  };
}

void describe("arxiv-paper shared SDK module", () => {
  void it("publishes valid extension schema shape with descriptions and search summary fields", () => {
    const configSchema = z.object({}).strict();
    const dummyAction = defineSourceAdapterAction(
      configSchema,
      arxivPaperExtensionsSchema,
      {
        description: "Test action.",
        params: z.object({}).strict(),
        output: z.object({ ok: z.boolean() }).strict(),
        async execute() {
          return { ok: true };
        },
      },
    );

    const manifest = sourceAdapterManifest(
      defineSourceAdapter({
        id: "test.arxiv-paper",
        version: "0.1.0",
        environment: {
          browser: { required: false, profileReuseAfterRestart: false },
        },
        configSchema,
        extensionsSchema: arxivPaperExtensionsSchema,
        actions: { check: dummyAction, collect: dummyAction },
      }),
    );

    assert.equal(manifest.extensionsSchema.additionalProperties, false);
    const props = manifest.extensionsSchema.properties as Record<
      string,
      { readonly description?: string }
    >;
    assert.ok(props);
    for (const key of Object.keys(arxivPaperExtensionsShape)) {
      assert.equal(
        ["title", "sourcePublishedAt", "sourceModifiedAt"].includes(key),
        false,
        `Extension schema must not shadow public fact ${key}.`,
      );
      assert.ok(
        typeof props[key]?.description === "string" &&
          props[key].description.length > 0,
        `Extension ${key} must have a non-empty description.`,
      );
    }

    assert.ok(manifest.searchSummaryFields?.includes("arxivId"));
    assert.ok(manifest.searchSummaryFields?.includes("paperVersion"));
    assert.ok(manifest.searchSummaryFields?.includes("primaryCategory"));
    assert.ok(manifest.searchSummaryFields?.includes("categories"));
    assert.ok(manifest.searchSummaryFields?.includes("authors"));
    assert.ok(manifest.searchSummaryFields?.includes("announcedDate"));
    assert.ok(manifest.searchSummaryFields?.includes("submittedAt"));
    assert.ok(manifest.searchSummaryFields?.includes("versionSubmittedAt"));
    assert.ok(manifest.searchSummaryFields?.includes("fullTextFormat"));
    assert.ok(manifest.searchSummaryFields?.includes("pdfPageCount"));
  });

  void it("normalizes modern, legacy, prefixed, and URL-based arXiv identifiers", () => {
    assert.deepEqual(parseArxivId("2611.26663"), {
      baseId: "2611.26663",
      version: undefined,
      versionTag: undefined,
      versionedId: undefined,
    });
    assert.deepEqual(parseArxivId("arXiv:2611.19247v2"), {
      baseId: "2611.19247",
      version: 2,
      versionTag: "v2",
      versionedId: "2611.19247v2",
    });
    assert.deepEqual(parseArxivId("oai:arXiv.org:2611.26747"), {
      baseId: "2611.26747",
      version: undefined,
      versionTag: undefined,
      versionedId: undefined,
    });
    assert.deepEqual(parseArxivId("https://arxiv.org/pdf/2611.26671v1.pdf"), {
      baseId: "2611.26671",
      version: 1,
      versionTag: "v1",
      versionedId: "2611.26671v1",
    });
    assert.deepEqual(parseArxivId("https://arxiv.org/html/2611.19247v2/"), {
      baseId: "2611.19247",
      version: 2,
      versionTag: "v2",
      versionedId: "2611.19247v2",
    });
    assert.deepEqual(parseArxivId("hep-th/9901001v2"), {
      baseId: "hep-th/9901001",
      version: 2,
      versionTag: "v2",
      versionedId: "hep-th/9901001v2",
    });
    assert.equal(parseArxivId("not-an-arxiv-id"), null);
  });

  void it("parses arXiv abs metadata, categories, and multi-version submission history", () => {
    const absHtml = `<!DOCTYPE html>
<html>
<head>
  <meta name="citation_title" content="Fallback Title" />
  <meta name="citation_online_date" content="2026/11/19" />
  <meta name="citation_pdf_url" content="https://arxiv.org/pdf/2611.19247" />
</head>
<body>
  <div id="abs">
    <h1 class="title mathjax"><span class="descriptor">Title:</span>GameWM: World Models for Interactive Games</h1>
    <div class="authors"><span class="descriptor">Authors:</span><a href="/search/?query=Alice">Alice Zhang</a>, <a href="/search/?query=Bob">Bob Lee</a></div>
    <blockquote class="abstract mathjax"><span class="descriptor">Abstract:</span>We introduce GameWM for interactive simulation.</blockquote>
    <div class="metatable">
      <table>
        <tr>
          <td class="tablecell label">Comments:</td>
          <td class="tablecell comments mathjax">35 pages, 12 figures</td>
        </tr>
        <tr>
          <td class="tablecell label">Subjects:</td>
          <td class="tablecell subjects"><span class="primary-subject">Artificial Intelligence (cs.AI)</span>; Machine Learning (cs.LG)</td>
        </tr>
        <tr>
          <td class="tablecell label">DOI:</td>
          <td class="tablecell doi"><a href="https://doi.org/10.1234/example">10.1234/example</a></td>
        </tr>
      </table>
    </div>
    <div class="submission-history">
      <h2>Submission history</h2> From: Alice Zhang [view email]<br/>
      <b><a href="/abs/2611.19247v1">[v1]</a></b> Sat, 14 Nov 2026 08:22:46 UTC (21,000 KB)<br/>
      <b>[v2]</b> Thu, 19 Nov 2026 08:28:17 UTC (24,121 KB)<br/>
    </div>
  </div>
  <div class="full-text">
    <ul>
      <li><a href="/pdf/2611.19247v2">View PDF</a></li>
      <li><a href="/html/2611.19247v2">HTML (experimental)</a></li>
    </ul>
  </div>
</body>
</html>`;

    const parsed = parseArxivAbsHtml(absHtml, {
      baseId: "2611.19247",
      arxivBaseUrl: "https://arxiv.org",
    });

    assert.equal(parsed.title, "GameWM: World Models for Interactive Games");
    assert.deepEqual(parsed.authors, ["Alice Zhang", "Bob Lee"]);
    assert.equal(
      parsed.abstractText,
      "We introduce GameWM for interactive simulation.",
    );
    assert.equal(parsed.primaryCategory, "cs.AI");
    assert.deepEqual(parsed.categories, ["cs.AI", "cs.LG"]);
    assert.equal(parsed.comments, "35 pages, 12 figures");
    assert.equal(parsed.doi, "10.1234/example");
    assert.equal(parsed.announcedDate, "2026-11-19");
    assert.equal(parsed.targetVersion, 2);
    assert.equal(parsed.versionTag, "v2");
    assert.deepEqual(parsed.submittedAt, {
      precision: "instant",
      value: "2026-11-14T08:22:46Z",
      timeZone: "UTC",
    });
    assert.deepEqual(parsed.versionSubmittedAt, {
      precision: "instant",
      value: "2026-11-19T08:28:17Z",
      timeZone: "UTC",
    });
    assert.equal(parsed.htmlUrl, "https://arxiv.org/html/2611.19247v2");
    assert.equal(parsed.pdfUrl, "https://arxiv.org/pdf/2611.19247v2");

    const parsedV1 = parseArxivAbsHtml(absHtml, {
      baseId: "2611.19247",
      arxivBaseUrl: "https://arxiv.org",
      requestedVersion: 1,
    });
    assert.equal(parsedV1.targetVersion, 1);
    assert.equal(parsedV1.versionTag, "v1");
    assert.deepEqual(parsedV1.versionSubmittedAt, {
      precision: "instant",
      value: "2026-11-14T08:22:46Z",
      timeZone: "UTC",
    });
    assert.equal(parsedV1.htmlUrl, "https://arxiv.org/html/2611.19247v1");
    assert.equal(parsedV1.pdfUrl, "https://arxiv.org/pdf/2611.19247v1");

    const parsedDashDate = parseArxivAbsHtml(
      absHtml.replace('content="2026/11/19"', 'content="2026-11-19"'),
      {
        baseId: "2611.19247",
        arxivBaseUrl: "https://arxiv.org",
      },
    );
    assert.equal(parsedDashDate.announcedDate, "2026-11-19");

    const parsedWithoutOnlineDate = parseArxivAbsHtml(
      absHtml.replace(
        '  <meta name="citation_online_date" content="2026/11/19" />\n',
        "",
      ),
      {
        baseId: "2611.19247",
        arxivBaseUrl: "https://arxiv.org",
      },
    );
    assert.equal(parsedWithoutOnlineDate.announcedDate, null);
  });

  void it("extracts LaTeXML HTML sections, math formulas, figures, references, and appendices without TOC or footer noise", () => {
    const paperHtml = `<!DOCTYPE html>
<html>
<body>
  <nav class="ltx_TOC"><h6>Contents</h6><ul><li>1 Introduction</li></ul></nav>
  <article class="ltx_document">
    <h1 class="ltx_title ltx_title_document">Test Paper</h1>
    <section id="S1" class="ltx_section">
      <h2 class="ltx_title ltx_title_section">1 Introduction</h2>
      <p class="ltx_p">Inline energy formula <math id="S1.m1" class="ltx_Math" alttext="E = mc^2"><semantics><mrow><mi>E</mi><mo>=</mo><mi>m</mi><msup><mi>c</mi><mn>2</mn></msup></mrow><annotation encoding="application/x-tex">E = mc^2</annotation></semantics></math> appears here.</p>
      <table id="S1.E1" class="ltx_equation ltx_eqn_table">
        <tbody><tr class="ltx_equation ltx_eqn_row"><td class="ltx_eqn_cell"><math id="S1.Ex1" class="ltx_Math" alttext="L(\\theta) = \\sum_i x_i^2" display="block"><semantics><mrow><mi>L</mi></mrow><annotation encoding="application/x-tex">L(\\theta) = \\sum_i x_i^2</annotation></semantics></math></td><td class="ltx_eqn_cell ltx_eqn_eqno">(1)</td></tr></tbody>
      </table>
      <figure id="S1.F1" class="ltx_figure">
        <img src="x1.png" alt="Architecture diagram" class="ltx_graphics" />
        <figcaption class="ltx_caption">Figure 1: System architecture overview.</figcaption>
      </figure>
    </section>
    <section id="bib" class="ltx_bibliography">
      <h2 class="ltx_title ltx_title_bibliography">References</h2>
      <ul class="ltx_biblist"><li class="ltx_bib"><span class="ltx_bibblock">Vaswani et al., Attention Is All You Need, 2017.</span></li></ul>
    </section>
    <section id="A1" class="ltx_appendix">
      <h2 class="ltx_title ltx_title_appendix">Appendix A Additional Results</h2>
      <p class="ltx_p">Detailed ablation metrics in the final appendix.</p>
    </section>
  </article>
  <footer class="ltx_page_footer">Generated by LaTeXML</footer>
</body>
</html>`;

    const cleaned = extractArxivHtmlContent(paperHtml, {
      htmlUrl: "https://arxiv.org/html/2611.26671v1",
    });

    assert.match(cleaned.markdown, /1 Introduction/u);
    assert.match(cleaned.markdown, /\$E = mc\^2\$/u);
    assert.equal(cleaned.markdown.includes("Emc2"), false);
    assert.match(cleaned.markdown, /\$\$L\(\\theta\) = \\sum_i x_i\^2\$\$/u);
    assert.match(cleaned.markdown, /\(1\)/u);
    assert.match(cleaned.markdown, /System architecture overview/u);
    assert.match(cleaned.markdown, /References/u);
    assert.match(cleaned.markdown, /Vaswani et al\./u);
    assert.match(cleaned.markdown, /Appendix A Additional Results/u);
    assert.match(cleaned.markdown, /Detailed ablation metrics/u);
    assert.equal(cleaned.markdown.includes("Generated by LaTeXML"), false);
    assert.equal(cleaned.media.length, 1);
    assert.equal(
      cleaned.media[0]?.url,
      "https://arxiv.org/html/2611.26671v1/x1.png",
    );
  });

  void it("normalizes versioned <id>vN/ relative asset paths without duplicating the versioned directory", () => {
    const paperHtml = `<!DOCTYPE html>
<html>
<body>
  <article class="ltx_document">
    <h1 class="ltx_title ltx_title_document">GameWM</h1>
    <section id="S1" class="ltx_section">
      <h2 class="ltx_title ltx_title_section">1 Introduction</h2>
      <figure id="S1.F1" class="ltx_figure">
        <img src="2611.19247v2/background-timeline.png" alt="Timeline" class="ltx_graphics" />
      </figure>
      <figure id="S1.F2" class="ltx_figure">
        <img src="figures/fig1.png" alt="Figure 1" class="ltx_graphics" />
      </figure>
      <figure id="S1.F3" class="ltx_figure">
        <img src="/images/x.png" alt="Root-relative" class="ltx_graphics" />
      </figure>
    </section>
  </article>
</body>
</html>`;

    const cleaned = extractArxivHtmlContent(paperHtml, {
      htmlUrl: "https://arxiv.org/html/2611.19247v2",
    });

    assert.deepEqual(
      cleaned.media.map((item) => item.url),
      [
        "https://arxiv.org/html/2611.19247v2/background-timeline.png",
        "https://arxiv.org/html/2611.19247v2/figures/fig1.png",
        "https://arxiv.org/images/x.png",
      ],
    );

    // When <base href="..."> is present, relative <id>vN/ paths must not be stripped.
    const withBaseHtml = `<!DOCTYPE html>
<html>
<head><base href="https://arxiv.org/html/2611.19247v2/" /></head>
<body>
  <article class="ltx_document">
    <h1 class="ltx_title ltx_title_document">GameWM</h1>
    <section id="S1" class="ltx_section">
      <h2 class="ltx_title ltx_title_section">1 Introduction</h2>
      <figure id="S1.F1" class="ltx_figure">
        <img src="2611.19247v2/background-timeline.png" alt="Timeline" class="ltx_graphics" />
      </figure>
      <figure id="S1.F2" class="ltx_figure">
        <img src="/images/x.png" alt="Root-relative" class="ltx_graphics" />
      </figure>
    </section>
  </article>
</body>
</html>`;
    const withBaseCleaned = extractArxivHtmlContent(withBaseHtml, {
      htmlUrl: "https://arxiv.org/html/2611.19247v2",
    });
    assert.deepEqual(
      withBaseCleaned.media.map((item) => item.url),
      [
        "https://arxiv.org/html/2611.19247v2/2611.19247v2/background-timeline.png",
        "https://arxiv.org/images/x.png",
      ],
    );
  });

  void it("fetches PDF fallback, validates page text, attaches PDF resource, and rejects missing full text without abstract substitution", async () => {
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const pdf3Pages = buildMinimalPdf([
      "Page 1 Introduction to cs.AI benchmark.",
      "Page 2 Experimental methodology and table.",
      "Page 3 References and Appendix A statistics.",
    ]);
    const pdfMissingPageText = buildMinimalPdf(["Page 1 only has text.", ""]);

    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/abs/2611.26663") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<html><body>
          <h1 class="title"><span class="descriptor">Title:</span>Paper A PDF Only</h1>
          <div class="authors"><a href="/a">Alice</a></div>
          <blockquote class="abstract"><span class="descriptor">Abstract:</span>Abstract A only.</blockquote>
          <table><tr><td class="tablecell subjects"><span class="primary-subject">Artificial Intelligence (cs.AI)</span></td></tr></table>
          <div class="submission-history"><b>[v1]</b> Thu, 19 Nov 2026 06:58:05 UTC (1,000 KB)</div>
          <div class="full-text"><a href="/pdf/2611.26663v1">View PDF</a></div>
        </body></html>`);
        return;
      }
      if (url.pathname === "/pdf/2611.26663v1") {
        res.writeHead(200, { "content-type": "application/pdf" });
        res.end(pdf3Pages);
        return;
      }
      if (url.pathname === "/abs/2611.26671") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<html><head>
          <meta name="citation_online_date" content="2026/11/19" />
        </head><body>
          <h1 class="title"><span class="descriptor">Title:</span>Paper B HTML and PDF</h1>
          <div class="authors"><a href="/b">Bob</a></div>
          <blockquote class="abstract"><span class="descriptor">Abstract:</span>Abstract B only.</blockquote>
          <table><tr><td class="tablecell subjects"><span class="primary-subject">Machine Learning (cs.LG)</span></td></tr></table>
          <div class="submission-history"><b>[v1]</b> Thu, 19 Nov 2026 12:23:44 UTC (500 KB)</div>
          <div class="full-text"><a href="/html/2611.26671v1">HTML</a><a href="/pdf/2611.26671v1">PDF</a></div>
        </body></html>`);
        return;
      }
      if (url.pathname === "/html/2611.26671v1") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<html><body><article class="ltx_document">
          <section><h2>1 Introduction</h2><p>HTML body text with <math alttext="\\alpha + \\beta"><annotation encoding="application/x-tex">\\alpha + \\beta</annotation></math>.</p>
          <figure><img src="/html/2611.26671v1/fig1.png" alt="Figure 1" /><figcaption>Figure 1 caption.</figcaption></figure></section>
          <section class="ltx_bibliography"><h2>References</h2><p>[1] Ref.</p></section>
          <section class="ltx_appendix"><h2>Appendix A</h2><p>Appendix body.</p></section>
        </article></body></html>`);
        return;
      }
      if (url.pathname === "/html/2611.26671v1/fig1.png") {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(pngBytes);
        return;
      }
      if (url.pathname === "/pdf/2611.26671v1") {
        res.writeHead(200, { "content-type": "application/pdf" });
        res.end(pdf3Pages);
        return;
      }
      if (url.pathname === "/abs/2611.99999") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<html><body>
          <h1 class="title"><span class="descriptor">Title:</span>Paper Missing Full Text</h1>
          <div class="authors"><a href="/c">Carol</a></div>
          <blockquote class="abstract"><span class="descriptor">Abstract:</span>Only abstract is readable here.</blockquote>
          <table><tr><td class="tablecell subjects"><span class="primary-subject">Computation and Language (cs.CL)</span></td></tr></table>
          <div class="submission-history"><b>[v1]</b> Thu, 19 Nov 2026 19:43:43 UTC (100 KB)</div>
          <div class="full-text"><a href="/pdf/2611.99999v1">PDF</a></div>
        </body></html>`);
        return;
      }
      if (url.pathname === "/pdf/2611.99999v1") {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("Not found");
        return;
      }
      if (url.pathname === "/abs/2611.88888") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<html><body>
          <h1 class="title"><span class="descriptor">Title:</span>Paper Blank PDF Page</h1>
          <div class="authors"><a href="/d">Dave</a></div>
          <blockquote class="abstract"><span class="descriptor">Abstract:</span>Blank PDF page case.</blockquote>
          <table><tr><td class="tablecell subjects"><span class="primary-subject">Artificial Intelligence (cs.AI)</span></td></tr></table>
          <div class="submission-history"><b>[v1]</b> Thu, 19 Nov 2026 10:00:00 UTC (100 KB)</div>
          <div class="full-text"><a href="/pdf/2611.88888v1">PDF</a></div>
        </body></html>`);
        return;
      }
      if (url.pathname === "/pdf/2611.88888v1") {
        res.writeHead(200, { "content-type": "application/pdf" });
        res.end(pdfMissingPageText);
        return;
      }
      if (url.pathname === "/abs/2611.77777") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<html><body>
          <h1 class="title"><span class="descriptor">Title:</span>Paper Broken Figure</h1>
          <div class="authors"><a href="/e">Eve</a></div>
          <blockquote class="abstract"><span class="descriptor">Abstract:</span>Broken figure test.</blockquote>
          <table><tr><td class="tablecell subjects"><span class="primary-subject">Artificial Intelligence (cs.AI)</span></td></tr></table>
          <div class="submission-history"><b>[v1]</b> Thu, 19 Nov 2026 10:00:00 UTC (100 KB)</div>
          <div class="full-text"><a href="/html/2611.77777v1">HTML</a></div>
        </body></html>`);
        return;
      }
      if (url.pathname === "/html/2611.77777v1") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<html><body><article class="ltx_document">
          <section><h2>1 Intro</h2><p>Body paragraph with sufficient text to pass extraction checks.</p>
          <figure><img src="/html/2611.77777v1/missing-fig.png" alt="Missing figure" /></figure></section>
        </article></body></html>`);
        return;
      }
      res.writeHead(404);
      res.end("Not found");
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const baseUrl = `http://127.0.0.1:${String(address.port)}`;

      const pdfPaper = await fetchAndBuildArxivPaperItem(
        createMockContext("arxiv"),
        { arxivId: "2611.26663", arxivBaseUrl: baseUrl },
      );
      assert.equal(pdfPaper.ok, true);
      assert.deepEqual(pdfPaper.item.sourceKey, {
        namespace: "arxiv",
        key: "2611.26663",
      });
      assert.equal(pdfPaper.item.extensions.fullTextFormat, "pdf");
      assert.equal(pdfPaper.item.extensions.pdfPageCount, 3);
      assert.equal(pdfPaper.item.resources?.length, 1);
      assert.match(
        pdfPaper.item.body?.markdown ?? "",
        /Appendix A statistics/u,
      );
      assert.deepEqual(pdfPaper.item.capture.scope, {
        source: "arxiv",
        arxivId: "2611.26663",
        version: "v1",
      });

      // Cross-bin consistency check: arxiv (even with RSS announcedDate & RSS-only fallbackCategories) and huggingface produce identical item state!
      const arxivHtmlItem = await fetchAndBuildArxivPaperItem(
        createMockContext("arxiv"),
        {
          arxivId: "2611.26671",
          arxivBaseUrl: baseUrl,
          announcedDate: "2026-11-23",
          fallbackCategories: ["cs.RO", "cs.LG"],
        },
      );
      const hfHtmlItem = await fetchAndBuildArxivPaperItem(
        createMockContext("huggingface"),
        { arxivId: "2611.26671", arxivBaseUrl: baseUrl },
      );
      assert.equal(arxivHtmlItem.ok, true);
      assert.equal(hfHtmlItem.ok, true);
      assert.deepEqual(arxivHtmlItem.item, hfHtmlItem.item);
      assert.equal(arxivHtmlItem.item.extensions.announcedDate, "2026-11-19");
      assert.deepEqual(arxivHtmlItem.item.extensions.categories, ["cs.LG"]);
      assert.equal(arxivHtmlItem.item.extensions.fullTextFormat, "html");
      assert.equal(arxivHtmlItem.item.extensions.pdfPageCount, 3);
      assert.equal(pdfPaper.item.extensions.announcedDate, null);
      // Inline image + PDF attachment = 2 resources
      assert.equal(arxivHtmlItem.item.resources?.length, 2);

      // Even when caller passes announcedDate on a paper without citation_online_date, /abs/ determinism yields null
      const arxivPdfWithRssDate = await fetchAndBuildArxivPaperItem(
        createMockContext("arxiv"),
        {
          arxivId: "2611.26663",
          arxivBaseUrl: baseUrl,
          announcedDate: "2026-11-23",
          fallbackCategories: ["cs.CL"],
        },
      );
      assert.equal(arxivPdfWithRssDate.ok, true);
      assert.deepEqual(arxivPdfWithRssDate.item, pdfPaper.item);

      // When includePdfWithHtml is true and attached PDF fails, do not report complete
      const brokenAttachedPdf = await fetchAndBuildArxivPaperItem(
        createMockContext("arxiv"),
        {
          arxivId: "2611.26671",
          arxivBaseUrl: baseUrl,
          includePdfWithHtml: true,
          maxPdfBytes: 10,
        },
      );
      assert.equal(brokenAttachedPdf.ok, false);
      assert.match(brokenAttachedPdf.problem.missingPart, /PDF/iu);

      // Missing HTML & PDF must fail rather than substituting abstract.
      const missingPaper = await fetchAndBuildArxivPaperItem(
        createMockContext("arxiv"),
        { arxivId: "2611.99999", arxivBaseUrl: baseUrl },
      );
      assert.equal(missingPaper.ok, false);
      assert.equal(missingPaper.problem.arxivId, "2611.99999");
      assert.equal(missingPaper.problem.versionTag, "v1");
      assert.match(missingPaper.problem.missingPart, /PDF|HTML/iu);

      // Blank page in PDF must fail page-by-page validation.
      const blankPagePaper = await fetchAndBuildArxivPaperItem(
        createMockContext("arxiv"),
        { arxivId: "2611.88888", arxivBaseUrl: baseUrl },
      );
      assert.equal(blankPagePaper.ok, false);
      assert.match(blankPagePaper.problem.reason, /page 2/iu);

      // Broken figure image in HTML must fail rather than claiming complete paper.
      const brokenFigurePaper = await fetchAndBuildArxivPaperItem(
        createMockContext("arxiv"),
        { arxivId: "2611.77777", arxivBaseUrl: baseUrl },
      );
      assert.equal(brokenFigurePaper.ok, false);
      assert.equal(brokenFigurePaper.problem.stage, "fetching-figure");
      assert.match(brokenFigurePaper.problem.missingPart, /missing-fig\.png/u);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });
});
