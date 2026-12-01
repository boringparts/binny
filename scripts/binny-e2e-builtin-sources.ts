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
 * Resolves controlled fixture HTTP responses for the 12 lightweight built-in
 * adapters (`ithome`, `36kr`, `cnbeta`, `sina-tech`, `cnbc-tech`, `meta`,
 * `arxiv`, `github-releases`, `sec-edgar`, `bis`, `eu-ai-act`, `cisa-kev`).
 */
export function builtinSourceResponse(
  pathname: string,
  version: 1 | 2,
  origin: string,
  crossBinVersion: 1 | 2 = 1,
): BuiltinSourceResponse | undefined {
  // 1. ITHome
  if (pathname === "/ithome/rss.xml") {
    const extraItems =
      version === 2
        ? `<item>
        <guid isPermaLink="false">urn:ithome:1031142</guid>
        <title>ITHome Full RSS Article 1031142</title>
        <link>${origin}/ithome/1031142.htm</link>
        <pubDate>Mon, 09 Nov 2026 08:15:00 +0800</pubDate>
        <author>ITHome Feed Author</author>
        <category>AI</category>
        <description>Full RSS summary lead for 1031142.</description>
        <content:encoded><![CDATA[<p>ITHome full-text RSS content paragraph one for 1031142 without truncation.</p><p>ITHome full-text RSS content paragraph two confirming zero detail page fetches are needed.</p>]]></content:encoded>
      </item>
      <item>
        <guid isPermaLink="false">urn:ithome:1031143</guid>
        <title>ITHome Truncated Article 1031143</title>
        <link>${origin}/ithome/1031143.htm</link>
        <pubDate>Mon, 09 Nov 2026 09:30:00 +0800</pubDate>
        <category>Hardware</category>
        <description>ITHome truncated preview text...阅读全文</description>
      </item>`
        : "";
    return xml(
      `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>ITHome E2E Feed</title>
    <link>${origin}/ithome/rss.xml</link>
    <item>
      <guid isPermaLink="false">urn:ithome:1031141</guid>
      <title>ITHome Baseline Article 1031141</title>
      <link>${origin}/ithome/1031141.htm</link>
      <pubDate>Sun, 08 Nov 2026 08:00:00 +0800</pubDate>
      <description>ITHome baseline RSS description.</description>
      <content:encoded><![CDATA[<p>ITHome baseline article paragraph one.</p><p>ITHome baseline article paragraph two.</p>]]></content:encoded>
    </item>
    ${extraItems}
  </channel>
</rss>`,
      `"ithome-${String(version)}"`,
    );
  }
  if (pathname === "/ithome/1031141.htm") {
    return html(`<!doctype html><html lang="zh-CN"><head>
      <link rel="canonical" href="${origin}/ithome/1031141.htm" />
      <title>ITHome Baseline Article 1031141 - IT之家</title>
    </head><body>
      <h1>ITHome Baseline Article 1031141</h1>
      <span id="pubtime_baidu">2026-11-08 08:00:00</span>
      <span id="author_baidu">作者：ITHome Baseline Author</span>
      <div id="paragraph">
        <p>ITHome baseline article paragraph one.</p>
        <p>ITHome baseline article paragraph two.</p>
      </div>
    </body></html>`);
  }
  if (pathname === "/ithome/1031143.htm") {
    return html(`<!doctype html><html lang="zh-CN"><head>
      <link rel="canonical" href="${origin}/ithome/1031143.htm" />
      <title>ITHome Truncated Article 1031143 - IT之家</title>
    </head><body>
      <h1>ITHome Truncated Article 1031143</h1>
      <span id="pubtime_baidu">2026-11-09 09:30:00</span>
      <span id="author_baidu">作者：ITHome Detail Author</span>
      <div id="paragraph">
        <p>ITHome detail backfill paragraph one for article 1031143.</p>
        <p>ITHome detail backfill paragraph two confirming HTML fallback extraction.</p>
      </div>
    </body></html>`);
  }

  // 2. 36Kr (canonical URLs require /newsflashes/<digits> and /p/<digits>)
  if (pathname === "/36kr/feed-newsflash") {
    const extraItem =
      version === 2
        ? `<item>
        <title>36Kr Newsflash 3001002</title>
        <link>${origin}/newsflashes/3001002?f=rss</link>
        <guid>${origin}/newsflashes/3001002</guid>
        <pubDate>Mon, 09 Nov 2026 09:15:00 +0800</pubDate>
        <description>36Kr newsflash RSS snippet 3001002.</description>
      </item>`
        : "";
    return xml(
      `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0">
  <channel>
    <title>36Kr Newsflash E2E</title>
    <link>${origin}/36kr/feed-newsflash</link>
    <item>
      <title>36Kr Baseline Newsflash 3001001</title>
      <link>${origin}/newsflashes/3001001?f=rss</link>
      <guid>${origin}/newsflashes/3001001</guid>
      <pubDate>Sun, 08 Nov 2026 09:00:00 +0800</pubDate>
      <description>36Kr baseline newsflash RSS snippet 3001001.</description>
    </item>
    ${extraItem}
  </channel>
</rss>`,
      `"36kr-nf-${String(version)}"`,
    );
  }
  if (
    pathname === "/newsflashes/3001001" ||
    pathname === "/newsflashes/3001002"
  ) {
    const id = pathname.split("/").pop()!;
    const timeText =
      id === "3001001" ? "2026-11-08 09:00:00" : "2026-11-09 09:15:00";
    return html(`<!doctype html><html lang="zh-CN"><head>
      <title>36Kr Newsflash ${id}</title>
    </head><body>
      <main class="newsflash-detail">
        <h1>36Kr Newsflash ${id}</h1>
        <time>${timeText}</time>
        <pre class="pre-item-des">36Kr fast newsflash full text for ${id} delivered cleanly in version ${String(version)}.</pre>
        <a href="https://example.com/kr-origin-${id}">原文链接</a>
      </main>
    </body></html>`);
  }
  if (pathname === "/36kr/technology") {
    const extraCard =
      version === 2
        ? `<article><a href="/p/3002002">36Kr Tech Article 3002002</a></article>`
        : "";
    return html(`<!doctype html><html lang="zh-CN"><body>
      <main>
        <div class="information-flow-list">
          <article><a href="/p/3002001">36Kr Baseline Tech Article 3002001</a></article>
          ${extraCard}
        </div>
      </main>
    </body></html>`);
  }
  if (pathname === "/p/3002001" || pathname === "/p/3002002") {
    const id = pathname.split("/").pop()!;
    const timeText =
      id === "3002001" ? "2026-11-08 10:00:00" : "2026-11-09 10:20:00";
    return html(`<!doctype html><html lang="zh-CN"><head>
      <title>36Kr Tech Article ${id}</title>
    </head><body>
      <main>
        <h1>36Kr Tech Article ${id}</h1>
        <div class="article-m-info">
          <span class="article-author">36Kr Reporter</span>
          <time>${timeText}</time>
        </div>
        <div class="articleDetailContent">
          <p>36Kr technology long-form article ${id} first substantial paragraph.</p>
          <p>Second substantial paragraph with trailing notice 来源：36氪。</p>
        </div>
      </main>
    </body></html>`);
  }

  // 3. cnBeta
  if (pathname === "/cnbeta/backend.php") {
    const extraItem =
      version === 2
        ? `<item>
        <guid isPermaLink="false">urn:cnbeta:1587631</guid>
        <title>cnBeta Tech Article 1587631</title>
        <link>${origin}/cnbeta/articles/tech/1587631.htm</link>
        <pubDate>Mon, 09 Nov 2026 11:00:00 +0800</pubDate>
        <category>Tech</category>
        <description>Short cnBeta RSS description 1587631.</description>
      </item>`
        : "";
    return xml(
      `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0">
  <channel>
    <title>cnBeta E2E RSS</title>
    <link>${origin}/cnbeta/backend.php</link>
    <item>
      <guid isPermaLink="false">urn:cnbeta:1587630</guid>
      <title>cnBeta Baseline Article 1587630</title>
      <link>${origin}/cnbeta/articles/tech/1587630.htm</link>
      <pubDate>Sun, 08 Nov 2026 11:00:00 +0800</pubDate>
      <category>Tech</category>
      <description>Short cnBeta RSS baseline description 1587630.</description>
    </item>
    ${extraItem}
  </channel>
</rss>`,
      `"cnbeta-${String(version)}"`,
    );
  }
  if (
    pathname === "/cnbeta/articles/tech/1587630.htm" ||
    pathname === "/cnbeta/articles/tech/1587631.htm"
  ) {
    const id = pathname.endsWith("1587630.htm") ? "1587630" : "1587631";
    const isoTime =
      id === "1587630"
        ? "2026-11-08T11:00:00+08:00"
        : "2026-11-09T11:00:00+08:00";
    return html(`<!doctype html><html lang="zh-CN"><head>
      <link rel="canonical" href="${origin}/cnbeta/articles/tech/${id}.htm" />
      <meta property="article:published_time" content="${isoTime}" />
      <title>cnBeta Article ${id} - cnBeta</title>
    </head><body>
      <h1>cnBeta Tech Article ${id}</h1>
      <div class="meta">
        <span>${isoTime.slice(0, 10)} 11:00</span>
        <span class="source">稿源：cnBeta E2E</span>
      </div>
      <div class="article-summary"><p>Lead summary paragraph for cnBeta article ${id}.</p></div>
      <div id="artibody">
        <p>cnBeta substantial body paragraph one for article ${id}.</p>
        <p>cnBeta substantial body paragraph two with independent detail HTML extraction.</p>
      </div>
    </body></html>`);
  }

  // 4. Sina Tech
  if (pathname === "/sina-tech/roll") {
    const extraLi =
      version === 2
        ? `<li><span class="c_tit">人工智能</span><a href="${origin}/sina-tech/doc-iniz1002.shtml">Sina Tech Article 1002</a><span class="c_time">2026-11-09 12:30:00</span></li>`
        : "";
    return html(`<!doctype html><html lang="zh-CN"><body>
      <main>
        <div id="d_list">
          <ul>
            <li><span class="c_tit">科技</span><a href="${origin}/sina-tech/doc-iniz1001.shtml">Sina Baseline Article 1001</a><span class="c_time">2026-11-08 08:00:00</span></li>
            ${extraLi}
          </ul>
        </div>
      </main>
    </body></html>`);
  }
  if (
    pathname === "/sina-tech/doc-iniz1001.shtml" ||
    pathname === "/sina-tech/doc-iniz1002.shtml"
  ) {
    const isFirst = pathname.endsWith("1001.shtml");
    const publishId = isFirst ? "niz1001" : "niz1002";
    const isoTime = isFirst
      ? "2026-11-08T08:00:00+08:00"
      : "2026-11-09T12:30:00+08:00";
    const displayTime = isFirst
      ? "2026年11月08日 08:00"
      : "2026年11月09日 12:30";
    return html(`<!doctype html><html lang="zh-CN"><head>
      <meta name="publishid" content="${publishId}" />
      <meta property="article:published_time" content="${isoTime}" />
      <meta name="author" content="Sina Tech Desk" />
      <link rel="canonical" href="${origin}${pathname}" />
      <title>Sina Tech Article ${isFirst ? "1001" : "1002"}_新浪科技</title>
    </head><body>
      <h1>Sina Tech Article ${isFirst ? "1001" : "1002"}</h1>
      <div class="date-source">
        <span class="date">${displayTime}</span>
        <span class="source">新浪科技</span>
      </div>
      <div id="artibody">
        <p>Sina Tech substantial body paragraph one for ${publishId}.</p>
        <p>Sina Tech substantial body paragraph two without recommendation noise.</p>
      </div>
    </body></html>`);
  }

  // 5. CNBC Tech
  if (pathname === "/cnbc-tech/rss.xml") {
    const extraItem =
      version === 2
        ? `<item>
        <guid isPermaLink="false">108001002</guid>
        <title>CNBC Tech Free Story 108001002</title>
        <link>${origin}/cnbc-tech/2026/11/09/free-tech-story.html</link>
        <pubDate>Mon, 09 Nov 2026 16:00:00 GMT</pubDate>
        <description>Short CNBC RSS summary lead for free tech story 108001002.</description>
      </item>`
        : "";
    return xml(
      `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0">
  <channel>
    <title>CNBC Technology E2E</title>
    <link>${origin}/cnbc-tech/rss.xml</link>
    <item>
      <guid isPermaLink="false">108001001</guid>
      <title>CNBC Tech Baseline Story 108001001</title>
      <link>${origin}/cnbc-tech/2026/11/08/baseline.html</link>
      <pubDate>Sun, 08 Nov 2026 14:00:00 GMT</pubDate>
      <description>Short CNBC RSS baseline lead 108001001.</description>
    </item>
    ${extraItem}
  </channel>
</rss>`,
      `"cnbc-${String(version)}"`,
    );
  }
  if (
    pathname === "/cnbc-tech/2026/11/08/baseline.html" ||
    pathname === "/cnbc-tech/2026/11/09/free-tech-story.html"
  ) {
    const isBaseline = pathname.endsWith("baseline.html");
    const guid = isBaseline ? "108001001" : "108001002";
    const headline = isBaseline
      ? "CNBC Tech Baseline Story 108001001"
      : "CNBC Tech Free Story 108001002";
    const datePublished = isBaseline
      ? "2026-11-08T14:00:00Z"
      : "2026-11-09T14:00:00Z";
    const dateModified = isBaseline
      ? "2026-11-08T15:00:00Z"
      : "2026-11-09T16:00:00Z";
    return html(`<!doctype html><html lang="en"><head>
      <link rel="canonical" href="${origin}${pathname}" />
      <script type="application/ld+json">${JSON.stringify({
        "@type": "NewsArticle",
        headline,
        url: `${origin}${pathname}`,
        datePublished,
        dateModified,
        isAccessibleForFree: true,
        inLanguage: "en-US",
        author: [{ name: "CNBC Tech Desk" }],
        articleSection: "Technology",
      })}</script>
      <title>${headline} - CNBC</title>
    </head><body>
      <main>
        <h1>${headline}</h1>
        <div class="ArticleBody-articleBody">
          <p>First substantial paragraph of the CNBC Technology article ${guid}, containing full reporting well beyond the short RSS lead summary.</p>
          <p>Second substantial paragraph confirming free public access metadata and clean extraction without subscription gates.</p>
        </div>
      </main>
    </body></html>`);
  }

  // 6. Meta
  if (pathname === "/meta/news/feed/") {
    const extraItem =
      version === 2
        ? `<item>
        <guid isPermaLink="false">meta-news-2</guid>
        <title>Meta Newsroom AI Update 2</title>
        <link>${origin}/meta/news/2026/11/llama-news/</link>
        <pubDate>Mon, 09 Nov 2026 10:00:00 GMT</pubDate>
        <category>Artificial Intelligence</category>
        <content:encoded><![CDATA[<p>Meta Newsroom RSS full content paragraph one for update 2.</p><p>Meta Newsroom RSS full content paragraph two with model deployment details.</p>]]></content:encoded>
      </item>`
        : "";
    return xml(
      `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>Meta Newsroom AI Tag</title>
    <link>${origin}/meta/news/feed/</link>
    <item>
      <guid isPermaLink="false">meta-news-1</guid>
      <title>Meta Newsroom Baseline 1</title>
      <link>${origin}/meta/news/2026/11/baseline-news/</link>
      <pubDate>Sun, 08 Nov 2026 10:00:00 GMT</pubDate>
      <category>Artificial Intelligence</category>
      <content:encoded><![CDATA[<p>Meta Newsroom baseline paragraph one.</p><p>Meta Newsroom baseline paragraph two.</p>]]></content:encoded>
    </item>
    ${extraItem}
  </channel>
</rss>`,
      `"meta-news-${String(version)}"`,
    );
  }
  if (pathname === "/meta/ai/blog/") {
    const extraArticle =
      version === 2
        ? `<article>
        <h2><a href="/meta/ai/blog/llama-eval/">Meta AI Blog Eval Post</a></h2>
        <time datetime="2026-11-09">Nov 9, 2026</time>
      </article>`
        : "";
    return html(`<!doctype html><html lang="en-US"><body>
      <main>
        <article>
          <h2><a href="/meta/ai/blog/baseline-post/">Meta AI Baseline Post</a></h2>
          <time datetime="2026-11-08">Nov 8, 2026</time>
        </article>
        ${extraArticle}
      </main>
    </body></html>`);
  }
  if (
    pathname === "/meta/ai/blog/baseline-post/" ||
    pathname === "/meta/ai/blog/llama-eval/"
  ) {
    const isBaseline = pathname.endsWith("baseline-post/");
    const title = isBaseline
      ? "Meta AI Baseline Post"
      : "Meta AI Blog Eval Post";
    const pubDate = isBaseline ? "2026-11-08" : "2026-11-09";
    return html(`<!doctype html><html lang="en-US"><head>
      <link rel="canonical" href="${origin}${pathname}" />
      <meta property="article:published_time" content="${pubDate}" />
      <meta property="article:tag" content="Research, Evaluation" />
      <title>${title} | Meta AI</title>
    </head><body>
      <main>
        <article>
          <h1>${title}</h1>
          <time datetime="${pubDate}">${pubDate}</time>
          <p>First substantial paragraph of ${title} with technical architecture notes.</p>
          <p>Second substantial paragraph detailing reproducible benchmark evaluation results.</p>
        </article>
      </main>
    </body></html>`);
  }

  // 7. arXiv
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
  if (pathname === "/arxiv/cross-bin/rss.xml") {
    return xml(
      `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0">
  <channel>
    <title>arXiv Cross-Bin E2E</title>
    <link>${origin}/arxiv/cross-bin/rss.xml</link>
    <pubDate>Mon, 09 Nov 2026 00:00:00 GMT</pubDate>
    <item>
      <title>Cross-Bin Shared Paper 2611.00777</title>
      <link>${origin}/abs/2611.00777</link>
      <guid isPermaLink="false">oai:arXiv.org:2611.00777v${String(crossBinVersion)}</guid>
      <category>cs.AI</category>
      <description>Cross-bin arXiv paper 2611.00777.</description>
    </item>
  </channel>
</rss>`,
    );
  }
  if (
    pathname === "/huggingface/api/daily_papers" ||
    pathname === "/huggingface/api/papers/2611.00777"
  ) {
    const paperItem = {
      paper: {
        id: "2611.00777",
        title:
          crossBinVersion === 2
            ? "Cross-Bin Shared Paper 2611.00777 Revised"
            : "Cross-Bin Shared Paper 2611.00777",
        summary: "Shared arXiv paper discovered via Hugging Face Daily Papers.",
        authors: [{ name: "Alice Researcher" }, { name: "Bob Scientist" }],
        publishedAt: "2026-11-09T08:00:00.000Z",
      },
      publishedAt: "2026-11-09T09:00:00.000Z",
      submittedOnDailyAt: "2026-11-09T09:30:00.000Z",
      upvotes: 42,
      numComments: 3,
      discussionId: "disc-2611-00777",
      submittedBy: { fullname: "Daily Curator" },
    };
    return json(pathname.endsWith("/2611.00777") ? paperItem : [paperItem]);
  }
  if (pathname === "/huggingface/papers/2611.00777") {
    return html(
      `<!doctype html><html lang="en"><head><title>Cross-Bin Shared Paper 2611.00777</title></head><body><main><h1>Cross-Bin Shared Paper 2611.00777</h1><a href="${origin}/abs/2611.00777">arXiv</a></main></body></html>`,
    );
  }
  if (
    pathname === "/abs/2611.00123" ||
    pathname === "/abs/2611.00123v1" ||
    pathname === "/abs/2611.00456" ||
    pathname === "/abs/2611.00456v1" ||
    pathname === "/abs/2611.00456v2" ||
    pathname === "/abs/2611.00777" ||
    pathname === "/abs/2611.00777v1" ||
    pathname === "/abs/2611.00777v2"
  ) {
    const isBaseline = pathname.includes("2611.00123");
    const isCrossBin = pathname.includes("2611.00777");
    const baseId = isBaseline
      ? "2611.00123"
      : isCrossBin
        ? "2611.00777"
        : "2611.00456";
    const isV2 = isCrossBin
      ? pathname.endsWith("v2") ||
        (pathname === "/abs/2611.00777" && crossBinVersion === 2)
      : pathname.endsWith("v2");
    const verTag = isV2 ? "v2" : "v1";
    const title = isBaseline
      ? "Baseline arXiv Paper 2611.00123"
      : isCrossBin
        ? isV2
          ? "Cross-Bin Shared Paper 2611.00777 Revised"
          : "Cross-Bin Shared Paper 2611.00777"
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
    pathname === "/html/2611.00456v2" ||
    pathname === "/html/2611.00777v1" ||
    pathname === "/html/2611.00777v2"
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
    pathname === "/pdf/2611.00456v2" ||
    pathname === "/pdf/2611.00777v1" ||
    pathname === "/pdf/2611.00777v2"
  ) {
    const idVer = pathname.slice("/pdf/".length);
    return pdf(`Synthetic arXiv Paper ${idVer}`, [
      "Authors: Alice Researcher, Bob Scientist",
      `Extracted companion PDF text for ${idVer}.`,
    ]);
  }

  // 8. GitHub Releases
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

  // 9. SEC EDGAR
  if (pathname === "/sec-edgar/atom/s1.xml") {
    const extraEntry =
      version === 2
        ? `<entry>
        <id>urn:tag:sec.gov,2008:accession-number=0001193125-26-000102</id>
        <title>S-1 - Example AI Corp (0001800001) (Filer)</title>
        <link href="${origin}/Archives/edgar/data/1800001/000119312526000102/0001193125-26-000102-index.htm"/>
        <category term="S-1"/>
        <updated>2026-11-09T15:00:00-05:00</updated>
        <summary type="html">&lt;b&gt;Filed:&lt;/b&gt; 2026-11-09 &lt;b&gt;AccNo:&lt;/b&gt; 0001193125-26-000102</summary>
      </entry>`
        : "";
    return xml(`<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>urn:sec:edgar:s1</id>
  <title>SEC EDGAR S-1 Filings</title>
  <updated>2026-11-09T15:00:00-05:00</updated>
  <entry>
    <id>urn:tag:sec.gov,2008:accession-number=0001193125-26-000101</id>
    <title>S-1 - Baseline Offering Corp (0001800001) (Filer)</title>
    <link href="${origin}/Archives/edgar/data/1800001/000119312526000101/0001193125-26-000101-index.htm"/>
    <category term="S-1"/>
    <updated>2026-11-08T15:00:00-05:00</updated>
    <summary type="html">&lt;b&gt;Filed:&lt;/b&gt; 2026-11-08 &lt;b&gt;AccNo:&lt;/b&gt; 0001193125-26-000101</summary>
  </entry>
  ${extraEntry}
</feed>`);
  }
  if (pathname === "/submissions/CIK0001045810.json") {
    const accessions =
      version === 2
        ? ["0001045810-26-000202", "0001045810-26-000201"]
        : ["0001045810-26-000201"];
    const forms = version === 2 ? ["8-K", "8-K"] : ["8-K"];
    const filingDates =
      version === 2 ? ["2026-11-09", "2026-11-08"] : ["2026-11-08"];
    const reportDates =
      version === 2 ? ["2026-11-09", "2026-11-08"] : ["2026-11-08"];
    const acceptanceDateTimes =
      version === 2
        ? ["2026-11-09T16:30:05.000Z", "2026-11-08T16:00:00.000Z"]
        : ["2026-11-08T16:00:00.000Z"];
    const primaryDocuments =
      version === 2
        ? ["nvda8k20261109.htm", "nvda8k20261108.htm"]
        : ["nvda8k20261108.htm"];
    return json({
      cik: "1045810",
      name: "NVIDIA CORP",
      filings: {
        recent: {
          accessionNumber: accessions,
          form: forms,
          filingDate: filingDates,
          reportDate: reportDates,
          acceptanceDateTime: acceptanceDateTimes,
          primaryDocument: primaryDocuments,
        },
        files: [],
      },
    });
  }
  if (
    pathname ===
      "/Archives/edgar/data/1800001/000119312526000101/0001193125-26-000101-index.htm" ||
    pathname ===
      "/Archives/edgar/data/1800001/000119312526000102/0001193125-26-000102-index.htm"
  ) {
    const isSecond = pathname.includes("000102");
    const acc = isSecond ? "0001193125-26-000102" : "0001193125-26-000101";
    const compact = acc.replaceAll("-", "");
    const issuer = isSecond ? "Example AI Corp" : "Baseline Offering Corp";
    const filingDate = isSecond ? "2026-11-09" : "2026-11-08";
    return html(`<!doctype html><html><body>
      <div id="formName"><strong>S-1</strong> - Registration Statement</div>
      <div id="secNum">SEC Accession No. ${acc}</div>
      <div class="companyName">${issuer} (Filer) CIK: 0001800001</div>
      <div class="formGrouping">
        <div class="infoHead">Filing Date</div><div class="info">${filingDate}</div>
        <div class="infoHead">Accepted</div><div class="info">${filingDate} 15:00:00</div>
      </div>
      <table class="tableFile" summary="Document Format Files">
        <tr><th>Seq</th><th>Description</th><th>Document</th><th>Type</th><th>Size</th></tr>
        <tr><td>1</td><td>FORM S-1</td><td><a href="/Archives/edgar/data/1800001/${compact}/s1.htm">s1.htm</a></td><td>S-1</td><td>1200</td></tr>
      </table>
    </body></html>`);
  }
  if (
    pathname === "/Archives/edgar/data/1800001/000119312526000101/s1.htm" ||
    pathname === "/Archives/edgar/data/1800001/000119312526000102/s1.htm"
  ) {
    return html(
      `<!doctype html><html><body><h1>Form S-1 Registration Statement</h1><p>Substantial S-1 prospectus disclosure text for SEC EDGAR acceptance verification.</p></body></html>`,
    );
  }
  if (
    pathname ===
      "/Archives/edgar/data/1045810/000104581026000201/0001045810-26-000201-index.htm" ||
    pathname ===
      "/Archives/edgar/data/1045810/000104581026000202/0001045810-26-000202-index.htm"
  ) {
    const isSecond = pathname.includes("000202");
    const acc = isSecond ? "0001045810-26-000202" : "0001045810-26-000201";
    const compact = acc.replaceAll("-", "");
    const filingDate = isSecond ? "2026-11-09" : "2026-11-08";
    const primaryDoc = isSecond ? "nvda8k20261109.htm" : "nvda8k20261108.htm";
    return html(`<!doctype html><html><body>
      <div id="formName"><strong>8-K</strong> - Current report</div>
      <div id="secNum">SEC Accession No. ${acc}</div>
      <div class="companyName">NVIDIA CORP (Filer) CIK: 0001045810</div>
      <div class="formGrouping">
        <div class="infoHead">Filing Date</div><div class="info">${filingDate}</div>
        <div class="infoHead">Accepted</div><div class="info">${filingDate} 16:30:05</div>
        <div class="infoHead">Period of Report</div><div class="info">${filingDate}</div>
      </div>
      <table class="tableFile" summary="Document Format Files">
        <tr><th>Seq</th><th>Description</th><th>Document</th><th>Type</th><th>Size</th></tr>
        <tr><td>1</td><td>CURRENT REPORT</td><td><a href="/Archives/edgar/data/1045810/${compact}/${primaryDoc}">${primaryDoc}</a></td><td>8-K</td><td>2048</td></tr>
        <tr><td>2</td><td>PRESS RELEASE</td><td><a href="/Archives/edgar/data/1045810/${compact}/ex991.htm">ex991.htm</a></td><td>EX-99.1</td><td>1536</td></tr>
        <tr><td>3</td><td>XBRL RENDERING</td><td><a href="/Archives/edgar/data/1045810/${compact}/R2.htm">R2.htm</a></td><td>XML</td><td>512</td></tr>
      </table>
    </body></html>`);
  }
  if (
    pathname ===
      "/Archives/edgar/data/1045810/000104581026000201/nvda8k20261108.htm" ||
    pathname ===
      "/Archives/edgar/data/1045810/000104581026000202/nvda8k20261109.htm"
  ) {
    return html(
      `<!doctype html><html><body><h1>NVIDIA CORP Form 8-K</h1><p>Item 2.02 Results of Operations and Financial Condition substantial filing body text.</p></body></html>`,
    );
  }
  if (
    pathname === "/Archives/edgar/data/1045810/000104581026000201/ex991.htm" ||
    pathname === "/Archives/edgar/data/1045810/000104581026000202/ex991.htm" ||
    pathname === "/Archives/edgar/data/1045810/000104581026000304/ex991.htm"
  ) {
    return html(
      `<!doctype html><html><body><h1>Exhibit 99.1 Press Release</h1><p>NVIDIA substantive Exhibit 99.1 earnings press release archived with cascade relation.</p></body></html>`,
    );
  }
  if (
    pathname ===
    "/Archives/edgar/data/1045810/000104581026000303/0001045810-26-000303-index.htm"
  ) {
    const acc = "0001045810-26-000303";
    const compact = acc.replaceAll("-", "");
    return html(`<!doctype html><html><body>
      <div id="formName"><strong>8-K</strong> - Current report</div>
      <div id="secNum">SEC Accession No. ${acc}</div>
      <div class="companyName">NVIDIA CORP (Filer) CIK: 0001045810</div>
      <div class="formGrouping">
        <div class="infoHead">Filing Date</div><div class="info">2026-11-10</div>
        <div class="infoHead">Accepted</div><div class="info">2026-11-10 16:30:05</div>
        <div class="infoHead">Period of Report</div><div class="info">2026-11-10</div>
      </div>
      <table class="tableFile" summary="Document Format Files">
        <tr><th>Seq</th><th>Description</th><th>Document</th><th>Type</th><th>Size</th></tr>
        <tr><td>1</td><td>CURRENT REPORT</td><td><a href="/Archives/edgar/data/1045810/${compact}/nvda8k20261110.htm">nvda8k20261110.htm</a></td><td>8-K</td><td>2048</td></tr>
      </table>
    </body></html>`);
  }
  if (
    pathname ===
    "/Archives/edgar/data/1045810/000104581026000303/nvda8k20261110.htm"
  ) {
    return html(
      `<!doctype html><html><body><h1>NVIDIA CORP Healthy Failure-Check 8-K</h1><p>Healthy concurrent filing text for SEC EDGAR partial failure test.</p></body></html>`,
    );
  }
  if (
    pathname ===
    "/Archives/edgar/data/1045810/000104581026000304/0001045810-26-000304-index.htm"
  ) {
    const acc = "0001045810-26-000304";
    const compact = acc.replaceAll("-", "");
    return html(`<!doctype html><html><body>
      <div id="formName"><strong>8-K</strong> - Current report</div>
      <div id="secNum">SEC Accession No. ${acc}</div>
      <div class="companyName">NVIDIA CORP (Filer) CIK: 0001045810</div>
      <div class="formGrouping">
        <div class="infoHead">Filing Date</div><div class="info">2026-11-11</div>
        <div class="infoHead">Accepted</div><div class="info">2026-11-11 16:30:05</div>
        <div class="infoHead">Period of Report</div><div class="info">2026-11-11</div>
      </div>
      <table class="tableFile" summary="Document Format Files">
        <tr><th>Seq</th><th>Description</th><th>Document</th><th>Type</th><th>Size</th></tr>
        <tr><td>1</td><td>CURRENT REPORT</td><td><a href="/Archives/edgar/data/1045810/${compact}/nvda8k20261111.htm">nvda8k20261111.htm</a></td><td>8-K</td><td>2048</td></tr>
        <tr><td>2</td><td>PRESS RELEASE</td><td><a href="/Archives/edgar/data/1045810/${compact}/ex991.htm">ex991.htm</a></td><td>EX-99.1</td><td>1536</td></tr>
        <tr><td>3</td><td>CFO COMMENTARY</td><td><a href="/Archives/edgar/data/1045810/${compact}/ex992.htm">ex992.htm</a></td><td>EX-99.2</td><td>1024</td></tr>
      </table>
    </body></html>`);
  }
  if (
    pathname ===
    "/Archives/edgar/data/1045810/000104581026000304/nvda8k20261111.htm"
  ) {
    return html(
      `<!doctype html><html><body><h1>NVIDIA CORP Partial Exhibit 8-K</h1><p>Primary 8-K filing whose EX-99.2 exhibit returns 404 while EX-99.1 stays archived.</p></body></html>`,
    );
  }

  // 10. BIS
  const frDocBaseline = {
    document_number: "2026-00700",
    title: "Baseline BIS Export Notice 2026-00700",
    type: "Notice",
    action: "Notice.",
    publication_date: "2026-11-08",
    effective_on: null,
    comments_close_on: null,
    signing_date: "2026-11-06",
    dates: "Published November 8, 2026.",
    citation: "91 FR 700",
    docket_ids: ["BIS-2026-0001"],
    rin: "0694-AA01",
    cfr_references: [{ title: 15, part: 734 }],
    html_url: `${origin}/documents/2026/11/08/2026-00700/baseline-notice`,
    json_url: `${origin}/api/v1/documents/2026-00700.json`,
    full_text_xml_url: `${origin}/bis/fr/xml/2026-00700.xml`,
    pdf_url: `${origin}/bis/fr/pdf/2026-00700.pdf`,
  };
  const frDocUpdate = {
    document_number: "2026-00789",
    title: "Advanced Computing Export Controls Final Rule",
    type: "Rule",
    action: "Final rule.",
    publication_date: "2026-11-09",
    effective_on: "2026-12-01",
    comments_close_on: "2026-12-15",
    signing_date: "2026-11-08",
    dates: "Effective December 1, 2026. Comments due December 15, 2026.",
    citation: "91 FR 789",
    docket_ids: ["BIS-2026-0078"],
    rin: "0694-AJ00",
    cfr_references: [{ title: 15, part: 774 }],
    html_url: `${origin}/documents/2026/11/09/2026-00789/export-controls`,
    json_url: `${origin}/api/v1/documents/2026-00789.json`,
    full_text_xml_url: `${origin}/bis/fr/xml/2026-00789.xml`,
    pdf_url: `${origin}/bis/fr/pdf/2026-00789.pdf`,
  };
  if (pathname === "/api/v1/documents.json") {
    return json(
      {
        results: version === 2 ? [frDocUpdate, frDocBaseline] : [frDocBaseline],
        next_page_url: null,
      },
      `"bis-fr-${String(version)}"`,
    );
  }
  if (pathname === "/api/v1/documents/2026-00700.json") {
    return json(frDocBaseline);
  }
  if (pathname === "/api/v1/documents/2026-00789.json") {
    return json(frDocUpdate);
  }
  if (
    pathname === "/bis/fr/xml/2026-00700.xml" ||
    pathname === "/bis/fr/xml/2026-00789.xml"
  ) {
    const docNum = pathname.includes("2026-00789")
      ? "2026-00789"
      : "2026-00700";
    return xml(`<?xml version="1.0" encoding="UTF-8"?>
<RULE>
  <PREAMB>
    <AGENCY>Bureau of Industry and Security</AGENCY>
    <SUBJECT>Federal Register Document ${docNum}</SUBJECT>
  </PREAMB>
  <SUPLINF>
    <HD SOURCE="HED">Supplementary Information</HD>
    <P>Substantial Federal Register official rule text for BIS document ${docNum} parsed directly from structured XML.</P>
  </SUPLINF>
</RULE>`);
  }
  if (
    pathname === "/bis/fr/pdf/2026-00700.pdf" ||
    pathname === "/bis/fr/pdf/2026-00789.pdf"
  ) {
    const docNum = pathname.includes("2026-00789")
      ? "2026-00789"
      : "2026-00700";
    return pdf(`Federal Register ${docNum}`, [
      "Bureau of Industry and Security",
      `Official Federal Register PDF text for ${docNum}.`,
    ]);
  }
  if (pathname === "/bis/news-updates") {
    const extraRow =
      version === 2
        ? `<article class="views-row">
        <h2><a href="/bis/press-release/ai-export-update">BIS Announces AI Export Controls Rule</a></h2>
        <time datetime="2026-11-09">November 9, 2026</time>
      </article>`
        : "";
    return html(`<!doctype html><html lang="en"><body>
      <main>
        <div class="view-content">
          <article class="views-row">
            <h2><a href="/bis/press-release/baseline-notice">BIS Baseline Notice</a></h2>
            <time datetime="2026-11-08">November 8, 2026</time>
          </article>
          ${extraRow}
        </div>
      </main>
    </body></html>`);
  }
  if (
    pathname === "/bis/press-release/baseline-notice" ||
    pathname === "/bis/press-release/ai-export-update"
  ) {
    const isUpdate = pathname.endsWith("ai-export-update");
    const docCitation = isUpdate
      ? `<p>This BIS announcement cites Federal Register Document 2026-00789 (<a href="${origin}/documents/2026/11/09/2026-00789/export-controls">91 FR 789</a>) and attaches the <a href="/bis/press-release/ai-export-update.pdf">Official Fact Sheet PDF</a>.</p>`
      : `<p>Baseline press release substantial content.</p>`;
    const pubDate = isUpdate ? "2026-11-09" : "2026-11-08";
    return html(`<!doctype html><html lang="en"><head>
      <link rel="canonical" href="${origin}${pathname}" />
      <meta property="article:published_time" content="${pubDate}" />
      <title>${isUpdate ? "BIS Announces AI Export Controls Rule" : "BIS Baseline Notice"} | Bureau of Industry and Security</title>
    </head><body>
      <main>
        <article>
          <h1>${isUpdate ? "BIS Announces AI Export Controls Rule" : "BIS Baseline Notice"}</h1>
          <p>FOR IMMEDIATE RELEASE - November ${isUpdate ? "9" : "8"}, 2026</p>
          ${docCitation}
        </article>
      </main>
    </body></html>`);
  }
  if (pathname === "/bis/press-release/ai-export-update.pdf") {
    return pdf("BIS AI Export Controls Fact Sheet", [
      "Bureau of Industry and Security Press Release Attachment.",
      "References Federal Register Document 2026-00789.",
    ]);
  }

  // 11. EU AI Act
  if (pathname === "/eu-ai-act/en/rss.xml") {
    const extraItem =
      version === 2
        ? `<item>
        <guid isPermaLink="false">eu-ai-act-news-2</guid>
        <title>AI Act enforcement guidelines published</title>
        <link>${origin}/eu-ai-act/en/news/ai-office-update</link>
        <pubDate>Mon, 09 Nov 2026 10:00:00 GMT</pubDate>
        <category>AI Act</category>
        <description>AI Office publishes enforcement guidelines under Regulation (EU) 2024/1689.</description>
      </item>`
        : "";
    return xml(
      `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0">
  <channel>
    <title>European Commission Digital Strategy</title>
    <link>${origin}/eu-ai-act/en/rss.xml</link>
    <language>en</language>
    <item>
      <guid isPermaLink="false">eu-ai-act-news-1</guid>
      <title>EU AI Act baseline milestone</title>
      <link>${origin}/eu-ai-act/en/news/baseline-ai-act</link>
      <pubDate>Sun, 08 Nov 2026 10:00:00 GMT</pubDate>
      <category>AI Act</category>
      <description>Baseline Artificial Intelligence Act update.</description>
    </item>
    <item>
      <guid isPermaLink="false">eu-non-ai-act</guid>
      <title>Submarine cables connectivity funding</title>
      <link>${origin}/eu-ai-act/en/news/submarine-cables</link>
      <pubDate>Sun, 08 Nov 2026 09:00:00 GMT</pubDate>
      <category>Connectivity</category>
      <description>Unrelated broadband connectivity story filtered out by AI Act scope.</description>
    </item>
    ${extraItem}
  </channel>
</rss>`,
      `"eu-ai-act-${String(version)}"`,
    );
  }
  if (
    pathname === "/eu-ai-act/en/news/baseline-ai-act" ||
    pathname === "/eu-ai-act/en/news/ai-office-update"
  ) {
    const isUpdate = pathname.endsWith("ai-office-update");
    const pubDate = isUpdate ? "2026-11-09" : "2026-11-08";
    const title = isUpdate
      ? "AI Act enforcement guidelines published"
      : "EU AI Act baseline milestone";
    const linkedPr = isUpdate
      ? `<p>The European Commission published press release <a href="${origin}/eu-ai-act/presscorner/detail/en/ip_26_1714">IP/26/1714</a> and legal act <a href="https://eur-lex.europa.eu/eli/reg/2024/1689/oj">Regulation (EU) 2024/1689</a>.</p>`
      : "";
    return html(`<!doctype html><html lang="en"><head>
      <link rel="canonical" href="${origin}${pathname}" />
      <meta property="article:published_time" content="${pubDate}" />
      <title>${title} | Shaping Europe's digital future</title>
    </head><body>
      <main>
        <div class="ecl-editor">
          <h1>${title}</h1>
          <p>These provisions take effect on 2 August 2026 for general-purpose AI governance under the Artificial Intelligence Act.</p>
          ${linkedPr}
        </div>
      </main>
    </body></html>`);
  }
  if (pathname === "/eu-ai-act/presscorner/detail/en/ip_26_1714") {
    return html(`<!doctype html><html lang="en"><body>
      <ec-presscorner>Loading...</ec-presscorner>
      <a href="${origin}/eu-ai-act/presscorner/api/files/document/print/en/ip_26_1714/IP_26_1714_EN.pdf">Download official PDF</a>
    </body></html>`);
  }
  if (
    pathname ===
    "/eu-ai-act/presscorner/api/files/document/print/en/ip_26_1714/IP_26_1714_EN.pdf"
  ) {
    return pdf("Commission advances AI Act enforcement framework", [
      "European Commission",
      "Brussels, 9 November 2026",
      "IP/26/1714",
      "Substantial official Commission press release PDF body on AI Act enforcement.",
    ]);
  }

  // 12. CISA KEV
  if (pathname === "/cisa-kev/kev.json") {
    const v1Vulns = [
      {
        cveID: "CVE-2026-0001",
        vendorProject: "ExampleVendor",
        product: "EdgeGateway",
        vulnerabilityName: "EdgeGateway Authentication Bypass",
        dateAdded: "2026-11-08",
        shortDescription: "Improper authentication allows remote access.",
        requiredAction: "Apply vendor patch immediately.",
        dueDate: "2026-11-29",
        knownRansomwareCampaignUse: "Unknown",
        notes: "https://example.org/advisories/cve-2026-0001",
        cwes: ["CWE-287"],
      },
      {
        cveID: "CVE-2026-0002",
        vendorProject: "LegacySoft",
        product: "RouterOS",
        vulnerabilityName: "RouterOS Buffer Overflow",
        dateAdded: "2026-11-08",
        shortDescription: "Stack overflow in management interface.",
        requiredAction: "Mitigate per vendor instructions.",
        dueDate: "2026-11-29",
        knownRansomwareCampaignUse: "Unknown",
        notes: "https://example.org/advisories/cve-2026-0002",
        cwes: ["CWE-121"],
      },
    ];
    const v2Vulns = [
      {
        cveID: "CVE-2026-0001",
        vendorProject: "ExampleVendor",
        product: "EdgeGateway",
        vulnerabilityName: "EdgeGateway Authentication Bypass",
        dateAdded: "2026-11-08",
        shortDescription:
          "Updated advisory: improper token validation allows remote admin access.",
        requiredAction: "Upgrade to firmware 4.2.1 immediately.",
        dueDate: "2026-11-22",
        knownRansomwareCampaignUse: "Known",
        notes: "https://example.org/advisories/cve-2026-0001",
        cwes: ["CWE-287"],
      },
      {
        cveID: "CVE-2026-0003",
        vendorProject: "CloudCore",
        product: "Controller",
        vulnerabilityName: "CloudCore Remote Code Execution",
        dateAdded: "2026-11-09",
        shortDescription: "Deserialization vulnerability allows remote RCE.",
        requiredAction: "Apply emergency security update.",
        dueDate: "2026-11-30",
        knownRansomwareCampaignUse: "Known",
        notes: "https://example.org/advisories/cve-2026-0003",
        cwes: ["CWE-502"],
      },
    ];
    const vulnerabilities = version === 2 ? v2Vulns : v1Vulns;
    return json(
      {
        title: "CISA Catalog of Known Exploited Vulnerabilities",
        catalogVersion: version === 2 ? "2026.11.09" : "2026.11.08",
        dateReleased:
          version === 2
            ? "2026-11-09T12:00:00.000Z"
            : "2026-11-08T12:00:00.000Z",
        count: vulnerabilities.length,
        vulnerabilities,
      },
      `"kev-v${String(version)}"`,
    );
  }

  return undefined;
}
