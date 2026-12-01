// Canonical arXiv paper acquisition, parsing, and archive-item builders shared across bins.
import { Buffer } from "node:buffer";

import type {
  ArchiveResourceMetadata,
  ArchiveResourceReference,
  JsonObject,
  ManualRunAbortCause,
  SourceTime,
} from "@binny/contracts";
import {
  parse,
  parseFragment,
  serialize,
  type DefaultTreeAdapterMap,
} from "parse5";
import { z } from "zod";

import {
  classifyAbortCause,
  isActionCancelledReason,
} from "./abort-diagnostics.ts";
import {
  cleanContent,
  validateMediaResponse,
  type CleanContentMediaCandidate,
  type CleanContentResult,
} from "./content-cleaner.ts";
import {
  archiveResourceManifest,
  searchSummaryField,
  type SourceAdapterArchiveSubmission,
  type SourceAdapterContext,
} from "./index.ts";
import { extractPdfText, hasPdfHeader } from "./pdf.ts";
import { isSourceAccessBudgetExceededError } from "./source-access-budget.ts";
import { sourceTimeFrom } from "./source-time.ts";

type HtmlNode = DefaultTreeAdapterMap["childNode"];
type HtmlElement = DefaultTreeAdapterMap["element"];

const defaultArxivBaseUrl = "https://arxiv.org";
const defaultPdfTimeoutMs = 60_000;
const defaultMaxPdfBytes = 32 * 1024 * 1024;
const defaultHtmlTimeoutMs = 30_000;
const defaultMaxHtmlBytes = 16 * 1024 * 1024;
const defaultMediaTimeoutMs = 30_000;
const defaultMaxMediaBytes = 32 * 1024 * 1024;

export const arxivPaperExtensionsShape = {
  arxivId: searchSummaryField(
    z
      .string()
      .min(1)
      .describe(
        "Canonical base arXiv identifier without version suffix (for example, 2611.26663).",
      ),
  ),
  paperVersion: searchSummaryField(
    z
      .string()
      .min(1)
      .describe("Archived arXiv paper version tag (for example, v1 or v2)."),
  ),
  paperVersionNumber: z
    .int()
    .positive()
    .describe("Numeric arXiv paper version archived by this revision."),
  primaryCategory: searchSummaryField(
    z
      .string()
      .min(1)
      .describe(
        "Primary arXiv subject category for the paper (for example, cs.AI).",
      ),
  ),
  categories: searchSummaryField(
    z
      .array(z.string().min(1))
      .describe("All arXiv subject categories assigned to the paper."),
  ),
  authors: searchSummaryField(
    z
      .array(z.string().min(1))
      .describe("Ordered author names listed on the arXiv abstract page."),
  ),
  abstractText: z
    .string()
    .describe("Paper abstract extracted from the arXiv abstract page."),
  announcedDate: searchSummaryField(
    z
      .string()
      .nullable()
      .describe(
        "Announcement calendar date (YYYY-MM-DD in feed timezone) when discovered via arXiv RSS, or null otherwise.",
      ),
  ),
  submittedAt: searchSummaryField(
    z
      .string()
      .min(1)
      .describe(
        "Initial v1 submission timestamp (UTC ISO-8601) from the arXiv submission history.",
      ),
  ),
  versionSubmittedAt: searchSummaryField(
    z
      .string()
      .min(1)
      .describe(
        "Submission timestamp (UTC ISO-8601) of the archived paper version from the arXiv submission history.",
      ),
  ),
  fullTextFormat: searchSummaryField(
    z
      .enum(["html", "pdf"])
      .describe("Primary full-text format extracted for the archived body."),
  ),
  fullTextUrl: z
    .url()
    .describe(
      "Canonical versioned arXiv URL from which the archived full text was fetched.",
    ),
  pdfUrl: z
    .url()
    .nullable()
    .describe(
      "Canonical versioned arXiv PDF URL attached to this revision, or null when no PDF was available.",
    ),
  pdfPageCount: searchSummaryField(
    z
      .int()
      .positive()
      .nullable()
      .describe(
        "Total page count extracted from the versioned PDF, or null when no PDF was parsed.",
      ),
  ),
  doi: z
    .string()
    .nullable()
    .describe("Publisher DOI associated with the paper when present, or null."),
  comments: z
    .string()
    .nullable()
    .describe("Author comments line from the arXiv abstract page, or null."),
} as const;

export const arxivPaperExtensionsSchema = z
  .object(arxivPaperExtensionsShape)
  .strict();

export type ArxivPaperExtensions = z.output<typeof arxivPaperExtensionsSchema>;

export interface ParsedArxivId {
  readonly baseId: string;
  readonly version: number | undefined;
  readonly versionTag: string | undefined;
  readonly versionedId: string | undefined;
}

const modernArxivPattern = /^(\d{4}\.\d{4,5})(?:v([1-9]\d*))?(?:\.pdf)?$/iu;
const legacyArxivPattern =
  /^([a-z-]+(?:\.[a-z-]+)?\/\d{7})(?:v([1-9]\d*))?(?:\.pdf)?$/iu;

/**
 * Normalizes modern, legacy, prefixed, or URL-based arXiv identifiers into
 * canonical base ID and optional integer version.
 */
export function parseArxivId(input: string): ParsedArxivId | null {
  let candidate = input.trim();
  if (candidate.length === 0) return null;

  if (/^https?:\/\//iu.test(candidate)) {
    try {
      const parsed = new URL(candidate);
      const pathname = parsed.pathname.replace(/\/+$/u, "");
      const pathMatch = /^\/(?:abs|html|pdf|src|e-print)\/(.+)$/iu.exec(
        pathname,
      );
      if (pathMatch?.[1] !== undefined) {
        candidate = decodeURIComponent(pathMatch[1]);
      } else {
        return null;
      }
    } catch {
      return null;
    }
  }

  candidate = candidate
    .replace(/^oai:arXiv\.org:/iu, "")
    .replace(/^arXiv:/iu, "")
    .replace(/\/+$/u, "");

  const match =
    modernArxivPattern.exec(candidate) ?? legacyArxivPattern.exec(candidate);
  if (!match || match[1] === undefined) {
    return null;
  }

  const baseId = match[1];
  const rawVersion = match[2];
  const version = rawVersion === undefined ? undefined : Number(rawVersion);
  const versionTag = version === undefined ? undefined : `v${String(version)}`;
  const versionedId =
    versionTag === undefined ? undefined : `${baseId}${versionTag}`;

  return {
    baseId,
    version,
    versionTag,
    versionedId,
  };
}

export interface ArxivSubmissionEntry {
  readonly version: number;
  readonly versionTag: string;
  readonly submittedAt: SourceTime;
  readonly rawTimestamp: string;
}

export interface ParsedArxivAbs {
  readonly baseId: string;
  readonly title: string;
  readonly authors: readonly string[];
  readonly abstractText: string;
  readonly primaryCategory: string;
  readonly categories: readonly string[];
  readonly submissions: readonly ArxivSubmissionEntry[];
  readonly targetVersion: number;
  readonly versionTag: string;
  readonly submittedAt: SourceTime;
  readonly versionSubmittedAt: SourceTime;
  readonly announcedDate: string | null;
  readonly htmlUrl: string | null;
  readonly pdfUrl: string | null;
  readonly doi: string | null;
  readonly comments: string | null;
}

function isElement(node: HtmlNode): node is HtmlElement {
  return "tagName" in node;
}

function getAttr(element: HtmlElement, name: string): string | undefined {
  return element.attrs.find(
    (attr) => attr.name.toLowerCase() === name.toLowerCase(),
  )?.value;
}

function getClasses(element: HtmlElement): string[] {
  return (getAttr(element, "class") ?? "")
    .split(/\s+/u)
    .filter((entry) => entry.length > 0);
}

function textContent(node: HtmlNode): string {
  if (!isElement(node)) {
    return node.nodeName === "#text" ? node.value : "";
  }
  return node.childNodes.map(textContent).join("");
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function collectElements(
  root: HtmlNode,
  predicate: (element: HtmlElement) => boolean,
  results: HtmlElement[] = [],
): HtmlElement[] {
  if (isElement(root)) {
    if (predicate(root)) {
      results.push(root);
    }
    for (const child of root.childNodes) {
      collectElements(child, predicate, results);
    }
  } else if ("childNodes" in root && Array.isArray(root.childNodes)) {
    for (const child of root.childNodes as HtmlNode[]) {
      collectElements(child, predicate, results);
    }
  }
  return results;
}

function collectElementsFromDocument(
  root:
    | DefaultTreeAdapterMap["document"]
    | DefaultTreeAdapterMap["documentFragment"],
  predicate: (element: HtmlElement) => boolean,
): HtmlElement[] {
  const results: HtmlElement[] = [];
  for (const child of root.childNodes) {
    collectElements(child, predicate, results);
  }
  return results;
}

function metaContent(
  root: DefaultTreeAdapterMap["document"],
  name: string,
): string[] {
  return collectElementsFromDocument(
    root,
    (el) =>
      el.tagName === "meta" &&
      (getAttr(el, "name")?.toLowerCase() === name.toLowerCase() ||
        getAttr(el, "property")?.toLowerCase() === name.toLowerCase()),
  )
    .map((el) => getAttr(el, "content")?.trim() ?? "")
    .filter((value) => value.length > 0);
}

function normalizeCitationOnlineDate(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const match = /^(\d{4})[/-](\d{2})[/-](\d{2})$/u.exec(raw.trim());
  if (
    !match ||
    match[1] === undefined ||
    match[2] === undefined ||
    match[3] === undefined
  ) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const candidate = new Date(Date.UTC(year, month - 1, day));
  if (
    candidate.getUTCFullYear() !== year ||
    candidate.getUTCMonth() !== month - 1 ||
    candidate.getUTCDate() !== day
  ) {
    return null;
  }
  return `${match[1]}-${match[2]}-${match[3]}`;
}

function stripDescriptorText(
  element: HtmlElement,
  prefixPattern: RegExp,
): string {
  const pieces: string[] = [];
  for (const child of element.childNodes) {
    if (isElement(child) && getClasses(child).includes("descriptor")) {
      continue;
    }
    pieces.push(textContent(child));
  }
  return normalizeWhitespace(pieces.join(" "))
    .replace(prefixPattern, "")
    .trim();
}

function extractCategoriesFromSubjectText(
  subjectCell: HtmlElement | undefined,
  fallbackCategories: readonly string[],
): {
  readonly primaryCategory: string;
  readonly categories: readonly string[];
} {
  const categories: string[] = [];
  const pushUnique = (cat: string): void => {
    const trimmed = cat.trim();
    if (trimmed.length > 0 && !categories.includes(trimmed)) {
      categories.push(trimmed);
    }
  };

  let primaryCategory: string | undefined;
  if (subjectCell !== undefined) {
    const primarySpan = collectElements(subjectCell, (el) =>
      getClasses(el).includes("primary-subject"),
    )[0];
    if (primarySpan !== undefined) {
      const spanText = normalizeWhitespace(textContent(primarySpan));
      const codeMatch = /\(([a-zA-Z-]+(?:\.[a-zA-Z-]+)?)\)/u.exec(spanText);
      if (codeMatch?.[1] !== undefined) {
        primaryCategory = codeMatch[1];
        pushUnique(primaryCategory);
      }
    }

    const fullText = normalizeWhitespace(textContent(subjectCell));
    for (const match of fullText.matchAll(
      /\(([a-zA-Z-]+(?:\.[a-zA-Z-]+)?)\)/gu,
    )) {
      if (match[1] !== undefined) {
        pushUnique(match[1]);
      }
    }
    if (categories.length === 0) {
      for (const token of fullText.split(/[;,]/u)) {
        const trimmed = token.trim();
        if (/^[a-z-]+(?:\.[a-z-]+)?$/iu.test(trimmed)) {
          pushUnique(trimmed);
        }
      }
    }
  }

  if (categories.length === 0) {
    for (const fallback of fallbackCategories) {
      pushUnique(fallback);
    }
  }

  if (primaryCategory === undefined && categories[0] !== undefined) {
    primaryCategory = categories[0];
  }

  return {
    primaryCategory: primaryCategory ?? "unknown",
    categories,
  };
}

function parseSubmissionHistory(
  document: DefaultTreeAdapterMap["document"],
): ArxivSubmissionEntry[] {
  const historyEl = collectElementsFromDocument(document, (el) =>
    getClasses(el).includes("submission-history"),
  )[0];
  if (historyEl === undefined) return [];

  const normalized = normalizeWhitespace(textContent(historyEl));
  const entries = new Map<number, ArxivSubmissionEntry>();
  const pattern =
    /\[v(\d+)\]\s*([A-Za-z]{3},\s*\d{1,2}\s+[A-Za-z]{3}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+(?:UTC|GMT|[+-]\d{4})|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))/giu;

  for (const match of normalized.matchAll(pattern)) {
    const version = Number(match[1]);
    const rawTimestamp = match[2]?.trim();
    if (!Number.isInteger(version) || version <= 0 || !rawTimestamp) {
      continue;
    }
    const parsedTime = sourceTimeFrom(rawTimestamp);
    if (parsedTime === null || parsedTime.precision !== "instant") {
      continue;
    }
    entries.set(version, {
      version,
      versionTag: `v${String(version)}`,
      submittedAt: parsedTime,
      rawTimestamp,
    });
  }

  return [...entries.values()].sort((a, b) => a.version - b.version);
}

/**
 * Parses an arXiv `/abs/<id>` HTML document into title, authors, abstract,
 * categories, versioned full-text URLs, and submission timestamps.
 */
export function parseArxivAbsHtml(
  html: string,
  options: {
    readonly baseId: string;
    readonly arxivBaseUrl?: string | undefined;
    readonly requestedVersion?: number | undefined;
    readonly fallbackCategories?: readonly string[] | undefined;
  },
): ParsedArxivAbs {
  const baseOrigin = (options.arxivBaseUrl ?? defaultArxivBaseUrl).replace(
    /\/+$/u,
    "",
  );
  const document = parse(html);

  const titleEl = collectElementsFromDocument(
    document,
    (el) => el.tagName === "h1" && getClasses(el).includes("title"),
  )[0];
  const titleFromHeading =
    titleEl === undefined ? "" : stripDescriptorText(titleEl, /^Title:\s*/iu);
  const title =
    titleFromHeading ||
    metaContent(document, "citation_title")[0] ||
    metaContent(document, "og:title")[0] ||
    "";

  if (title.length === 0) {
    throw new Error(
      `arXiv abstract page for ${options.baseId} is missing a paper title.`,
    );
  }

  const authorsContainer = collectElementsFromDocument(document, (el) =>
    getClasses(el).includes("authors"),
  )[0];
  let authors: string[] = [];
  if (authorsContainer !== undefined) {
    const anchorAuthors = collectElements(
      authorsContainer,
      (el) => el.tagName === "a",
    )
      .map((el) => normalizeWhitespace(textContent(el)))
      .filter((name) => name.length > 0);
    if (anchorAuthors.length > 0) {
      authors = anchorAuthors;
    } else {
      const rawAuthors = stripDescriptorText(
        authorsContainer,
        /^Authors:\s*/iu,
      );
      authors = rawAuthors
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
    }
  }
  if (authors.length === 0) {
    authors = metaContent(document, "citation_author");
  }

  const abstractEl = collectElementsFromDocument(document, (el) =>
    getClasses(el).includes("abstract"),
  )[0];
  const abstractText =
    (abstractEl === undefined
      ? ""
      : stripDescriptorText(abstractEl, /^Abstract:\s*/iu)) ||
    metaContent(document, "citation_abstract")[0] ||
    metaContent(document, "og:description")[0] ||
    "";

  const subjectCell = collectElementsFromDocument(
    document,
    (el) => el.tagName === "td" && getClasses(el).includes("subjects"),
  )[0];
  const { primaryCategory, categories } = extractCategoriesFromSubjectText(
    subjectCell,
    options.fallbackCategories ?? [],
  );

  const commentsCell = collectElementsFromDocument(
    document,
    (el) => el.tagName === "td" && getClasses(el).includes("comments"),
  )[0];
  const commentsText =
    commentsCell === undefined
      ? ""
      : normalizeWhitespace(textContent(commentsCell));
  const comments = commentsText.length > 0 ? commentsText : null;

  const doiCell = collectElementsFromDocument(
    document,
    (el) => el.tagName === "td" && getClasses(el).includes("doi"),
  )[0];
  const doiText =
    doiCell === undefined
      ? (metaContent(document, "citation_doi")[0] ?? "")
      : normalizeWhitespace(textContent(doiCell));
  const doi = doiText.length > 0 ? doiText : null;

  const submissions = parseSubmissionHistory(document);
  const fullTextLinks = collectElementsFromDocument(
    document,
    (el) => el.tagName === "a" && getAttr(el, "href") !== undefined,
  )
    .map((el) => getAttr(el, "href")!)
    .filter((href) => /\/(?:html|pdf)\//iu.test(href));

  let detectedLatestVersion = submissions.at(-1)?.version;
  if (detectedLatestVersion === undefined) {
    for (const href of fullTextLinks) {
      const parsedHref = parseArxivId(
        href.startsWith("http")
          ? href
          : `${baseOrigin}${href.startsWith("/") ? "" : "/"}${href}`,
      );
      if (
        parsedHref?.baseId === options.baseId &&
        parsedHref.version !== undefined
      ) {
        if (
          detectedLatestVersion === undefined ||
          parsedHref.version > detectedLatestVersion
        ) {
          detectedLatestVersion = parsedHref.version;
        }
      }
    }
  }

  const targetVersion = options.requestedVersion ?? detectedLatestVersion ?? 1;
  const versionTag = `v${String(targetVersion)}`;

  const v1Submission =
    submissions.find((entry) => entry.version === 1) ?? submissions[0];
  const targetSubmission =
    submissions.find((entry) => entry.version === targetVersion) ??
    submissions.at(-1);

  if (v1Submission === undefined || targetSubmission === undefined) {
    throw new Error(
      `arXiv abstract page for ${options.baseId} is missing valid submission history timestamps.`,
    );
  }

  const resolveLinkUrl = (rawHref: string): string => {
    try {
      const resolved = new URL(rawHref, `${baseOrigin}/abs/${options.baseId}`);
      return `${baseOrigin}${resolved.pathname}${resolved.search}`;
    } catch {
      return rawHref;
    }
  };

  let htmlUrl: string | null = null;
  let pdfUrl: string | null = null;
  for (const rawHref of fullTextLinks) {
    const resolvedUrl = resolveLinkUrl(rawHref);
    const parsedLink = parseArxivId(resolvedUrl);
    if (parsedLink?.baseId !== options.baseId) continue;

    if (/\/html\//iu.test(resolvedUrl)) {
      if (
        parsedLink.version === targetVersion ||
        parsedLink.version === undefined ||
        options.requestedVersion !== undefined
      ) {
        htmlUrl = `${baseOrigin}/html/${options.baseId}${versionTag}`;
      }
    }
    if (/\/pdf\//iu.test(resolvedUrl)) {
      if (
        parsedLink.version === targetVersion ||
        parsedLink.version === undefined ||
        options.requestedVersion !== undefined
      ) {
        pdfUrl = `${baseOrigin}/pdf/${options.baseId}${versionTag}`;
      }
    }
  }

  if (pdfUrl === null) {
    const citationPdf = metaContent(document, "citation_pdf_url")[0];
    if (citationPdf !== undefined) {
      pdfUrl = `${baseOrigin}/pdf/${options.baseId}${versionTag}`;
    }
  }

  const announcedDate = normalizeCitationOnlineDate(
    metaContent(document, "citation_online_date")[0],
  );

  return {
    baseId: options.baseId,
    title,
    authors,
    abstractText,
    primaryCategory,
    categories,
    submissions,
    targetVersion,
    versionTag,
    submittedAt: v1Submission.submittedAt,
    versionSubmittedAt: targetSubmission.submittedAt,
    announcedDate,
    htmlUrl,
    pdfUrl,
    doi,
    comments,
  };
}

function makeTextNode(
  value: string,
  parentNode: HtmlElement,
): DefaultTreeAdapterMap["textNode"] {
  return {
    nodeName: "#text",
    value,
    parentNode,
  };
}

function extractMathTex(mathEl: HtmlElement): string | undefined {
  const altText = getAttr(mathEl, "alttext")?.trim();
  if (altText !== undefined && altText.length > 0) {
    return altText;
  }
  const annotation = collectElements(
    mathEl,
    (el) =>
      el.tagName === "annotation" &&
      getAttr(el, "encoding")?.toLowerCase() === "application/x-tex",
  )[0];
  if (annotation !== undefined) {
    const tex = normalizeWhitespace(textContent(annotation));
    if (tex.length > 0) return tex;
  }
  return undefined;
}

function transformArxivHtmlAst(node: HtmlNode, inBlockEquation = false): void {
  if (!isElement(node)) return;

  for (let index = 0; index < node.childNodes.length; index += 1) {
    const child = node.childNodes[index];
    if (child === undefined || !isElement(child)) continue;

    if (child.tagName === "math") {
      const tex = extractMathTex(child);
      if (tex !== undefined) {
        const isBlock =
          inBlockEquation ||
          getAttr(child, "display")?.toLowerCase() === "block";
        const replacement = isBlock ? `\n\n$$${tex}$$\n\n` : `$${tex}$`;
        node.childNodes[index] = makeTextNode(replacement, node);
        continue;
      }
    }

    const classes = getClasses(child);
    const isEquationTable =
      child.tagName === "table" &&
      (classes.includes("ltx_equation") ||
        classes.includes("ltx_equationgroup") ||
        classes.includes("ltx_eqn_table"));

    if (isEquationTable) {
      transformArxivHtmlAst(child, true);
      // Replace LaTeXML equation layout tables with clean paragraphs so formulas
      // are not rendered as markdown data tables.
      const eqText = normalizeWhitespace(textContent(child));
      const wrapper: HtmlElement = {
        nodeName: "p",
        tagName: "p",
        namespaceURI: child.namespaceURI,
        attrs: [],
        childNodes: [],
        parentNode: node,
      };
      wrapper.childNodes.push(makeTextNode(eqText, wrapper));
      node.childNodes[index] = wrapper;
      continue;
    }

    transformArxivHtmlAst(child, inBlockEquation);
  }
}

function isArxivBoilerplateElement(element: HtmlElement): boolean {
  const classes = getClasses(element);
  if (
    classes.includes("ltx_TOC") ||
    classes.includes("ltx_page_footer") ||
    classes.includes("ltx_page_navbar") ||
    classes.includes("ar5iv-footer") ||
    classes.includes("package-alerts") ||
    classes.includes("ltx_ERROR")
  ) {
    return true;
  }
  const role = getAttr(element, "role");
  if (role === "navigation" || role === "banner" || role === "contentinfo") {
    return true;
  }
  return false;
}

const arxivRelativeUrlAttrs = new Set([
  "src",
  "poster",
  "data",
  "href",
  "data-download-href",
]);

function stripArxivRelativeIdPrefix(
  rawUrl: string,
  prefixes: readonly string[],
): string {
  const trimmed = rawUrl.trim();
  if (
    trimmed.length === 0 ||
    /^(?:\/|https?:|data:|#|mailto:|javascript:)/iu.test(trimmed)
  ) {
    return rawUrl;
  }
  let normalized = trimmed.replace(/^(?:\.\/)+/u, "");
  for (const prefix of prefixes) {
    if (normalized.startsWith(prefix)) {
      normalized = normalized.slice(prefix.length);
      break;
    }
  }
  return normalized;
}

function normalizeArxivSrcsetValue(
  srcset: string,
  prefixes: readonly string[],
): string {
  return srcset
    .split(",")
    .map((candidate) => {
      const trimmed = candidate.trim();
      if (trimmed.length === 0) return candidate;
      const spaceMatch = /^(\S+)(\s+.*)?$/u.exec(trimmed);
      if (spaceMatch?.[1] === undefined) return candidate;
      const urlPart = stripArxivRelativeIdPrefix(spaceMatch[1], prefixes);
      const descriptor = spaceMatch[2] ?? "";
      return `${urlPart}${descriptor}`;
    })
    .join(", ");
}

function normalizeArxivHtmlAssetAttributes(
  node: HtmlNode,
  prefixes: readonly string[],
): void {
  if (!isElement(node)) return;
  for (const attr of node.attrs) {
    const lowerName = attr.name.toLowerCase();
    if (arxivRelativeUrlAttrs.has(lowerName)) {
      attr.value = stripArxivRelativeIdPrefix(attr.value, prefixes);
    } else if (lowerName === "srcset") {
      attr.value = normalizeArxivSrcsetValue(attr.value, prefixes);
    }
  }
  for (const child of node.childNodes) {
    normalizeArxivHtmlAssetAttributes(child, prefixes);
  }
}

/**
 * Extracts structured full-text Markdown and image candidates from a versioned
 * arXiv LaTeXML HTML document, preserving sections, math formulas, figures,
 * tables, references, and appendices.
 */
export function extractArxivHtmlContent(
  html: string,
  options: { readonly htmlUrl: string },
): CleanContentResult {
  const document = parse(html);

  const baseEl = collectElementsFromDocument(
    document,
    (el) => el.tagName === "base" && getAttr(el, "href") !== undefined,
  )[0];
  const baseHref = baseEl === undefined ? undefined : getAttr(baseEl, "href");
  let resolvedBaseUrl = options.htmlUrl.endsWith("/")
    ? options.htmlUrl
    : `${options.htmlUrl}/`;
  if (baseHref !== undefined) {
    try {
      resolvedBaseUrl = new URL(baseHref, resolvedBaseUrl).href;
    } catch {
      // Keep default htmlUrl directory base.
    }
  }

  const rootCandidate =
    collectElementsFromDocument(
      document,
      (el) =>
        el.tagName === "article" && getClasses(el).includes("ltx_document"),
    )[0] ??
    collectElementsFromDocument(document, (el) =>
      getClasses(el).includes("ltx_page_content"),
    )[0] ??
    collectElementsFromDocument(document, (el) => el.tagName === "main")[0] ??
    collectElementsFromDocument(document, (el) => el.tagName === "body")[0];

  const fragmentHtml =
    rootCandidate === undefined ? html : serialize(rootCandidate);
  const fragment = parseFragment(fragmentHtml);

  // Live arXiv HTML without <base> often emits <img src="<id>vN/fig.png"> alongside
  // relative paths like "figures/fig1.png"; strip the redundant document-id prefix
  // before cleanContent resolves URLs against `${htmlUrl}/`.
  if (baseHref === undefined) {
    const parsedDocId = parseArxivId(options.htmlUrl);
    if (parsedDocId !== null) {
      const prefixes = [
        ...(parsedDocId.versionedId === undefined
          ? []
          : [`${parsedDocId.versionedId}/`]),
        `${parsedDocId.baseId}/`,
      ];
      for (const child of fragment.childNodes) {
        normalizeArxivHtmlAssetAttributes(child, prefixes);
      }
    }
  }

  for (const child of fragment.childNodes) {
    transformArxivHtmlAst(child, false);
  }
  const transformedHtml = serialize(fragment);

  return cleanContent(transformedHtml, {
    format: "html",
    baseUrl: resolvedBaseUrl,
    customDropElement: isArxivBoilerplateElement,
  });
}

export type ArxivFetchCallback = <T>(
  url: string,
  fn: () => Promise<T>,
) => Promise<T>;

export interface FetchAndBuildArxivPaperInput {
  readonly arxivId: string;
  readonly arxivBaseUrl?: string | undefined;
  readonly apiBaseUrl?: string | undefined;
  readonly announcedDate?: string | null | undefined;
  readonly fallbackCategories?: readonly string[] | undefined;
  readonly preferHtml?: boolean | undefined;
  readonly includePdfWithHtml?: boolean | undefined;
  readonly pdfTimeoutMs?: number | undefined;
  readonly maxPdfBytes?: number | undefined;
  readonly userAgent?: string | undefined;
  readonly withRequestAdmission?: ArxivFetchCallback | undefined;
}

export interface ParsedArxivAtomEntry {
  readonly baseId: string;
  readonly title: string | null;
  readonly abstractText: string | null;
  readonly authors: readonly string[];
  readonly primaryCategory: string | null;
  readonly categories: readonly string[];
  readonly publishedAt: SourceTime | null;
  readonly updatedAt: SourceTime | null;
  readonly doi: string | null;
  readonly comments: string | null;
}

function decodeBasicXmlEntities(value: string): string {
  return value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

function extractXmlTagText(xml: string, tagPattern: string): string | null {
  const match = new RegExp(
    `<${tagPattern}(?:\\s[^>]*)?>([\\s\\S]*?)</${tagPattern}>`,
    "iu",
  ).exec(xml);
  if (match?.[1] === undefined) return null;
  const cleaned = normalizeWhitespace(decodeBasicXmlEntities(match[1]));
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * Parses an arXiv Atom API response (`/api/query?id_list=...`) entry as a
 * structured metadata supplement for abstract pages.
 */
export function parseArxivAtomXml(
  xml: string,
  baseId: string,
): ParsedArxivAtomEntry | null {
  const entryMatches = [
    ...xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/giu),
  ];
  for (const entryMatch of entryMatches) {
    const entryXml = entryMatch[1];
    if (entryXml === undefined) continue;
    const idText = extractXmlTagText(entryXml, "id");
    const parsedEntryId = idText === null ? null : parseArxivId(idText);
    if (
      entryMatches.length > 1 &&
      parsedEntryId !== null &&
      parsedEntryId.baseId !== baseId
    ) {
      continue;
    }

    const title = extractXmlTagText(entryXml, "title");
    const abstractText = extractXmlTagText(entryXml, "summary");
    const authors: string[] = [];
    for (const authorMatch of entryXml.matchAll(
      /<author\b[^>]*>[\s\S]*?<name\b[^>]*>([\s\S]*?)<\/name>[\s\S]*?<\/author>/giu,
    )) {
      if (authorMatch[1] !== undefined) {
        const name = normalizeWhitespace(
          decodeBasicXmlEntities(authorMatch[1]),
        );
        if (name.length > 0) authors.push(name);
      }
    }

    const primaryMatch =
      /<(?:arxiv:)?primary_category\b[^>]*\bterm=["']([^"']+)["'][^>]*\/?>/iu.exec(
        entryXml,
      );
    const primaryCategory = primaryMatch?.[1]?.trim() || null;

    const categories: string[] = [];
    if (primaryCategory !== null) categories.push(primaryCategory);
    for (const catMatch of entryXml.matchAll(
      /<category\b[^>]*\bterm=["']([^"']+)["'][^>]*\/?>/giu,
    )) {
      const term = catMatch[1]?.trim();
      if (term && !categories.includes(term)) {
        categories.push(term);
      }
    }

    const publishedRaw = extractXmlTagText(entryXml, "published");
    const updatedRaw = extractXmlTagText(entryXml, "updated");
    const publishedTime = sourceTimeFrom(publishedRaw);
    const updatedTime = sourceTimeFrom(updatedRaw);
    const doi = extractXmlTagText(entryXml, "(?:arxiv:)?doi");
    const comments = extractXmlTagText(entryXml, "(?:arxiv:)?comment");

    return {
      baseId,
      title,
      abstractText,
      authors,
      primaryCategory,
      categories,
      publishedAt: publishedTime,
      updatedAt: updatedTime,
      doi,
      comments,
    };
  }
  return null;
}

export interface ArxivPaperProblem {
  readonly arxivId: string;
  readonly versionTag: string;
  readonly stage:
    | "fetching-abs"
    | "parsing-abs"
    | "fetching-html"
    | "fetching-pdf"
    | "validating-pdf"
    | "fetching-figure"
    | "uploading-resource";
  readonly code: string;
  readonly missingPart: string;
  readonly reason: string;
  readonly url: string;
  readonly httpStatus?: number | undefined;
  readonly abortCause?: ManualRunAbortCause | undefined;
}

function bufferForBlob(bytes: Uint8Array): Buffer<ArrayBuffer> {
  return Buffer.from(bytes);
}

export type FetchAndBuildArxivPaperResult =
  | {
      readonly ok: true;
      readonly baseId: string;
      readonly version: number;
      readonly versionTag: string;
      readonly title: string;
      readonly absUrl: string;
      readonly fullTextFormat: "html" | "pdf";
      readonly pdfPageCount: number | null;
      readonly resourceIds: readonly string[];
      readonly item: SourceAdapterArchiveSubmission<ArxivPaperExtensions>["items"][number];
    }
  | {
      readonly ok: false;
      readonly problem: ArxivPaperProblem;
    };

class PayloadDownloadError extends Error {
  readonly statusCode: number | undefined;
  readonly abortCause: ManualRunAbortCause | undefined;

  constructor(
    message: string,
    statusCode?: number,
    cause?: unknown,
    abortCause?: ManualRunAbortCause,
  ) {
    super(message, { cause });
    this.name = "PayloadDownloadError";
    this.statusCode = statusCode;
    this.abortCause = abortCause;
  }
}

async function downloadBoundedBytes(options: {
  readonly url: string;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly maximumBytes: number;
  readonly accept: string;
  readonly userAgent: string;
  readonly withRequestAdmission?: ArxivFetchCallback | undefined;
}): Promise<{
  readonly status: number;
  readonly bytes: Uint8Array;
  readonly mediaType: string;
  readonly finalUrl: string;
}> {
  const runFetch = async (): Promise<{
    readonly status: number;
    readonly bytes: Uint8Array;
    readonly mediaType: string;
    readonly finalUrl: string;
  }> => {
    const timeoutSignal = AbortSignal.timeout(options.timeoutMs);
    const requestSignal = AbortSignal.any([options.signal, timeoutSignal]);

    let response: Response;
    try {
      response = await fetch(options.url, {
        method: "GET",
        headers: {
          accept: options.accept,
          "user-agent": options.userAgent,
        },
        signal: requestSignal,
      });
    } catch (error) {
      const abortCause = classifyAbortCause({
        error,
        signal: options.signal,
        timeoutSignal,
      });
      if (
        abortCause === "user_cancelled" ||
        abortCause === "action_budget_exhausted"
      ) {
        throw options.signal.reason ?? error;
      }
      const message =
        abortCause === "source_request_timeout"
          ? `Request timed out after ${String(options.timeoutMs)}ms.`
          : error instanceof Error
            ? error.message
            : String(error);
      throw new PayloadDownloadError(message, undefined, error, abortCause);
    }

    if (response.status !== 200) {
      await response.body?.cancel();
      return {
        status: response.status,
        bytes: new Uint8Array(),
        mediaType:
          response.headers.get("content-type")?.split(";", 1)[0]?.trim() ??
          "application/octet-stream",
        finalUrl: response.url || options.url,
      };
    }

    if (response.body === null) {
      throw new PayloadDownloadError(
        "Response body is empty.",
        response.status,
      );
    }

    const contentLength = Number(response.headers.get("content-length"));
    if (
      Number.isFinite(contentLength) &&
      contentLength > options.maximumBytes
    ) {
      await response.body.cancel();
      throw new PayloadDownloadError(
        `Payload exceeds maximum size of ${String(Math.floor(options.maximumBytes / 1024 / 1024))} MiB.`,
        413,
      );
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await reader.read();
        } catch (error) {
          const abortCause = classifyAbortCause({
            error,
            signal: options.signal,
            timeoutSignal,
          });
          if (
            abortCause === "user_cancelled" ||
            abortCause === "action_budget_exhausted"
          ) {
            throw options.signal.reason ?? error;
          }
          const message =
            abortCause === "source_request_timeout"
              ? `Response stream timed out after ${String(options.timeoutMs)}ms.`
              : error instanceof Error
                ? error.message
                : String(error);
          throw new PayloadDownloadError(message, undefined, error, abortCause);
        }
        if (chunk.done) break;
        totalBytes += chunk.value.byteLength;
        if (totalBytes > options.maximumBytes) {
          await reader.cancel();
          throw new PayloadDownloadError(
            `Payload exceeds maximum size of ${String(Math.floor(options.maximumBytes / 1024 / 1024))} MiB.`,
            413,
          );
        }
        chunks.push(chunk.value);
      }
    } finally {
      reader.releaseLock();
    }

    const rawMediaType =
      response.headers.get("content-type")?.split(";", 1)[0]?.trim() ?? "";
    const mediaType = /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/u.test(rawMediaType)
      ? rawMediaType
      : "application/octet-stream";

    return {
      status: 200,
      bytes: new Uint8Array(
        Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))),
      ),
      mediaType,
      finalUrl: response.url || options.url,
    };
  };

  if (options.withRequestAdmission !== undefined) {
    return await options.withRequestAdmission(options.url, runFetch);
  }
  return await runFetch();
}

function rethrowControlFlowError(error: unknown, signal: AbortSignal): void {
  if (
    isActionCancelledReason(error) ||
    isSourceAccessBudgetExceededError(error) ||
    isActionCancelledReason(signal.reason) ||
    isSourceAccessBudgetExceededError(signal.reason)
  ) {
    throw signal.reason ?? error;
  }
}

async function fetchAndValidatePdf(options: {
  readonly pdfUrl: string;
  readonly context: Pick<SourceAdapterContext, "signal" | "resources">;
  readonly timeoutMs: number;
  readonly maximumBytes: number;
  readonly userAgent: string;
  readonly withRequestAdmission?: ArxivFetchCallback | undefined;
}): Promise<
  | {
      readonly ok: true;
      readonly pageCount: number;
      readonly pages: readonly string[];
      readonly text: string;
      readonly resource: ArchiveResourceMetadata;
    }
  | {
      readonly ok: false;
      readonly stage: "fetching-pdf" | "validating-pdf" | "uploading-resource";
      readonly code: string;
      readonly reason: string;
      readonly httpStatus?: number | undefined;
      readonly abortCause?: ManualRunAbortCause | undefined;
    }
> {
  let download: Awaited<ReturnType<typeof downloadBoundedBytes>>;
  try {
    download = await downloadBoundedBytes({
      url: options.pdfUrl,
      signal: options.context.signal,
      timeoutMs: options.timeoutMs,
      maximumBytes: options.maximumBytes,
      accept: "application/pdf,*/*;q=0.8",
      userAgent: options.userAgent,
      withRequestAdmission: options.withRequestAdmission,
    });
  } catch (error) {
    rethrowControlFlowError(error, options.context.signal);
    const dlError = error instanceof PayloadDownloadError ? error : undefined;
    return {
      ok: false,
      stage: "fetching-pdf",
      code: "arxiv_pdf_fetch_failed",
      reason:
        dlError?.message ??
        (error instanceof Error ? error.message : String(error)),
      httpStatus: dlError?.statusCode,
      abortCause: dlError?.abortCause,
    };
  }

  if (download.status !== 200) {
    return {
      ok: false,
      stage: "fetching-pdf",
      code: "arxiv_pdf_http_error",
      reason: `Versioned PDF endpoint returned HTTP ${String(download.status)}.`,
      httpStatus: download.status,
    };
  }

  if (!hasPdfHeader(download.bytes)) {
    return {
      ok: false,
      stage: "validating-pdf",
      code: "arxiv_pdf_invalid_header",
      reason:
        "Versioned PDF payload is missing the %PDF- magic header (received non-PDF content).",
    };
  }

  let extracted: Awaited<ReturnType<typeof extractPdfText>>;
  try {
    extracted = await extractPdfText(download.bytes);
  } catch (error) {
    return {
      ok: false,
      stage: "validating-pdf",
      code: "arxiv_pdf_parse_failed",
      reason: error instanceof Error ? error.message : String(error),
    };
  }

  const emptyPageIndex = extracted.pages.findIndex(
    (pageText) => pageText.trim().length === 0,
  );
  if (emptyPageIndex !== -1) {
    return {
      ok: false,
      stage: "validating-pdf",
      code: "arxiv_pdf_blank_page",
      reason: `Versioned PDF page ${String(emptyPageIndex + 1)} of ${String(extracted.pageCount)} has no extractable text.`,
    };
  }

  const upload = await options.context.resources.upload(
    new Blob([bufferForBlob(download.bytes)], { type: "application/pdf" }),
    "application/pdf",
  );
  if (!upload.ok) {
    return {
      ok: false,
      stage: "uploading-resource",
      code: "arxiv_pdf_upload_failed",
      reason: `Failed to upload PDF resource: ${upload.error.message}`,
    };
  }

  return {
    ok: true,
    pageCount: extracted.pageCount,
    pages: extracted.pages,
    text: extracted.text,
    resource: upload.resource,
  };
}

async function uploadHtmlMediaCandidates(options: {
  readonly candidates: readonly CleanContentMediaCandidate[];
  readonly invalidMedia: readonly string[];
  readonly context: Pick<SourceAdapterContext, "signal" | "resources">;
  readonly userAgent: string;
  readonly withRequestAdmission?: ArxivFetchCallback | undefined;
}): Promise<
  | {
      readonly ok: true;
      readonly uploaded: ReadonlyMap<string, ArchiveResourceMetadata>;
      readonly resources: readonly ArchiveResourceReference[];
    }
  | {
      readonly ok: false;
      readonly stage: "fetching-figure" | "uploading-resource";
      readonly code: string;
      readonly reason: string;
      readonly url: string;
      readonly httpStatus?: number | undefined;
      readonly abortCause?: ManualRunAbortCause | undefined;
    }
> {
  if (options.invalidMedia.length > 0) {
    return {
      ok: false,
      stage: "fetching-figure",
      code: "arxiv_figure_invalid_url",
      url: options.invalidMedia[0]!,
      reason: `Paper figure URL is not a valid HTTP/HTTPS resource: ${options.invalidMedia[0]!}`,
    };
  }

  const uploaded = new Map<string, ArchiveResourceMetadata>();
  const orderedResources: ArchiveResourceMetadata[] = [];

  for (const candidate of options.candidates) {
    let download: Awaited<ReturnType<typeof downloadBoundedBytes>>;
    try {
      download = await downloadBoundedBytes({
        url: candidate.url,
        signal: options.context.signal,
        timeoutMs: defaultMediaTimeoutMs,
        maximumBytes: defaultMaxMediaBytes,
        accept: "*/*",
        userAgent: options.userAgent,
        withRequestAdmission: options.withRequestAdmission,
      });
    } catch (error) {
      rethrowControlFlowError(error, options.context.signal);
      const dlError = error instanceof PayloadDownloadError ? error : undefined;
      return {
        ok: false,
        stage: "fetching-figure",
        code: "arxiv_figure_fetch_failed",
        url: candidate.url,
        reason:
          dlError?.message ??
          (error instanceof Error ? error.message : String(error)),
        httpStatus: dlError?.statusCode,
        abortCause: dlError?.abortCause,
      };
    }

    if (download.status !== 200) {
      return {
        ok: false,
        stage: "fetching-figure",
        code: "arxiv_figure_http_error",
        url: candidate.url,
        reason: `Paper figure resource returned HTTP ${String(download.status)}.`,
        httpStatus: download.status,
      };
    }

    let bodyPreview: string | undefined;
    const lowerMedia = download.mediaType.toLowerCase();
    if (
      lowerMedia.includes("html") ||
      lowerMedia.includes("json") ||
      lowerMedia.startsWith("text/") ||
      download.bytes.byteLength < 4096
    ) {
      bodyPreview = new TextDecoder("utf-8", { fatal: false }).decode(
        download.bytes.subarray(0, 4096),
      );
    }

    const validation = validateMediaResponse(
      candidate,
      download.mediaType,
      bodyPreview,
    );
    if (!validation.ok) {
      return {
        ok: false,
        stage: "fetching-figure",
        code: "arxiv_figure_invalid_response",
        url: candidate.url,
        reason:
          validation.reason ?? "Paper figure response is not a valid image.",
      };
    }

    const upload = await options.context.resources.upload(
      new Blob([bufferForBlob(download.bytes)], { type: download.mediaType }),
      download.mediaType,
    );
    if (!upload.ok) {
      return {
        ok: false,
        stage: "uploading-resource",
        code: "arxiv_figure_upload_failed",
        url: candidate.url,
        reason: `Failed to upload paper figure: ${upload.error.message}`,
      };
    }

    uploaded.set(candidate.url, upload.resource);
    orderedResources.push(upload.resource);
  }

  return {
    ok: true,
    uploaded,
    resources: archiveResourceManifest(orderedResources),
  };
}

function buildPdfMarkdown(options: {
  readonly title: string;
  readonly versionTag: string;
  readonly pdfResource: ArchiveResourceMetadata;
  readonly pages: readonly string[];
}): { readonly markdown: string; readonly text: string } {
  const sections: string[] = [
    `# ${options.title}`,
    `[Versioned PDF (${options.versionTag})](binny://resource/${options.pdfResource.resourceId})`,
  ];
  for (const [index, pageText] of options.pages.entries()) {
    sections.push(`## Page ${String(index + 1)}\n\n${pageText}`);
  }
  return {
    markdown: sections.join("\n\n"),
    text: options.pages.join("\n\n"),
  };
}

/**
 * Fetches an arXiv paper (`abs`, versioned HTML and/or versioned PDF),
 * validates full-text readability, uploads media and PDF attachment resources,
 * and constructs a bin-independent archive item submission.
 */
export async function fetchAndBuildArxivPaperItem(
  context: Pick<SourceAdapterContext, "signal" | "resources">,
  input: FetchAndBuildArxivPaperInput,
): Promise<FetchAndBuildArxivPaperResult> {
  const parsedId = parseArxivId(input.arxivId);
  if (parsedId === null) {
    return {
      ok: false,
      problem: {
        arxivId: input.arxivId,
        versionTag: "unknown",
        stage: "parsing-abs",
        code: "arxiv_invalid_id",
        missingPart: "canonical arXiv identifier",
        reason: `Invalid arXiv identifier: ${input.arxivId}`,
        url: input.arxivId,
      },
    };
  }

  const baseOrigin = (input.arxivBaseUrl ?? defaultArxivBaseUrl).replace(
    /\/+$/u,
    "",
  );
  const userAgent = input.userAgent ?? "Binny ArxivAdapter/1.0";
  const absRequestUrl =
    parsedId.versionedId !== undefined
      ? `${baseOrigin}/abs/${parsedId.versionedId}`
      : `${baseOrigin}/abs/${parsedId.baseId}`;
  const canonicalAbsUrl = `${baseOrigin}/abs/${parsedId.baseId}`;

  let absDownload: Awaited<ReturnType<typeof downloadBoundedBytes>>;
  try {
    absDownload = await downloadBoundedBytes({
      url: absRequestUrl,
      signal: context.signal,
      timeoutMs: defaultHtmlTimeoutMs,
      maximumBytes: defaultMaxHtmlBytes,
      accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
      userAgent,
      withRequestAdmission: input.withRequestAdmission,
    });
  } catch (error) {
    rethrowControlFlowError(error, context.signal);
    const dlError = error instanceof PayloadDownloadError ? error : undefined;
    return {
      ok: false,
      problem: {
        arxivId: parsedId.baseId,
        versionTag: parsedId.versionTag ?? "latest",
        stage: "fetching-abs",
        code: "arxiv_abs_fetch_failed",
        missingPart: "abstract page",
        reason:
          dlError?.message ??
          (error instanceof Error ? error.message : String(error)),
        url: absRequestUrl,
        httpStatus: dlError?.statusCode,
        abortCause: dlError?.abortCause,
      },
    };
  }

  if (absDownload.status !== 200) {
    return {
      ok: false,
      problem: {
        arxivId: parsedId.baseId,
        versionTag: parsedId.versionTag ?? "latest",
        stage: "fetching-abs",
        code: "arxiv_abs_http_error",
        missingPart: "abstract page",
        reason: `Abstract page returned HTTP ${String(absDownload.status)}.`,
        url: absRequestUrl,
        httpStatus: absDownload.status,
      },
    };
  }

  const absHtml = new TextDecoder("utf-8").decode(absDownload.bytes);
  let parsedAbs: ParsedArxivAbs;
  try {
    parsedAbs = parseArxivAbsHtml(absHtml, {
      baseId: parsedId.baseId,
      arxivBaseUrl: baseOrigin,
      requestedVersion: parsedId.version,
      fallbackCategories: input.fallbackCategories,
    });
  } catch (error) {
    if (input.apiBaseUrl !== undefined) {
      try {
        const apiOrigin = input.apiBaseUrl.replace(/\/+$/u, "");
        const apiUrl = `${apiOrigin}/api/query?id_list=${encodeURIComponent(parsedId.baseId)}`;
        const apiDownload = await downloadBoundedBytes({
          url: apiUrl,
          signal: context.signal,
          timeoutMs: defaultHtmlTimeoutMs,
          maximumBytes: defaultMaxHtmlBytes,
          accept:
            "application/atom+xml,application/xml,text/xml;q=0.9,*/*;q=0.8",
          userAgent,
          withRequestAdmission: input.withRequestAdmission,
        });
        if (apiDownload.status === 200) {
          const atomEntry = parseArxivAtomXml(
            new TextDecoder("utf-8").decode(apiDownload.bytes),
            parsedId.baseId,
          );
          if (
            atomEntry !== null &&
            atomEntry.publishedAt !== null &&
            atomEntry.title !== null
          ) {
            const targetVersion = parsedId.version ?? 1;
            const versionTag = `v${String(targetVersion)}`;
            parsedAbs = {
              baseId: parsedId.baseId,
              title: atomEntry.title,
              authors: atomEntry.authors,
              abstractText: atomEntry.abstractText ?? "",
              primaryCategory:
                atomEntry.primaryCategory ??
                atomEntry.categories[0] ??
                input.fallbackCategories?.[0] ??
                "unknown",
              categories:
                atomEntry.categories.length > 0
                  ? atomEntry.categories
                  : [...(input.fallbackCategories ?? [])],
              submissions: [
                {
                  version: 1,
                  versionTag: "v1",
                  submittedAt: atomEntry.publishedAt,
                  rawTimestamp: atomEntry.publishedAt.value,
                },
              ],
              targetVersion,
              versionTag,
              submittedAt: atomEntry.publishedAt,
              versionSubmittedAt:
                targetVersion > 1
                  ? (atomEntry.updatedAt ?? atomEntry.publishedAt)
                  : atomEntry.publishedAt,
              announcedDate: null,
              htmlUrl: `${baseOrigin}/html/${parsedId.baseId}${versionTag}`,
              pdfUrl: `${baseOrigin}/pdf/${parsedId.baseId}${versionTag}`,
              doi: atomEntry.doi,
              comments: atomEntry.comments,
            };
          } else {
            throw error;
          }
        } else {
          throw error;
        }
      } catch (apiError) {
        rethrowControlFlowError(apiError, context.signal);
        return {
          ok: false,
          problem: {
            arxivId: parsedId.baseId,
            versionTag: parsedId.versionTag ?? "latest",
            stage: "parsing-abs",
            code: "arxiv_abs_parse_failed",
            missingPart: "abstract metadata or submission history",
            reason: error instanceof Error ? error.message : String(error),
            url: absRequestUrl,
          },
        };
      }
    } else {
      return {
        ok: false,
        problem: {
          arxivId: parsedId.baseId,
          versionTag: parsedId.versionTag ?? "latest",
          stage: "parsing-abs",
          code: "arxiv_abs_parse_failed",
          missingPart: "abstract metadata or submission history",
          reason: error instanceof Error ? error.message : String(error),
          url: absRequestUrl,
        },
      };
    }
  }

  const preferHtml = input.preferHtml ?? true;
  const includePdfWithHtml = input.includePdfWithHtml ?? true;
  const pdfTimeoutMs = input.pdfTimeoutMs ?? defaultPdfTimeoutMs;
  const maxPdfBytes = input.maxPdfBytes ?? defaultMaxPdfBytes;
  const candidateHtmlUrl =
    parsedAbs.htmlUrl ??
    `${baseOrigin}/html/${parsedAbs.baseId}${parsedAbs.versionTag}`;
  const candidatePdfUrl =
    parsedAbs.pdfUrl ??
    `${baseOrigin}/pdf/${parsedAbs.baseId}${parsedAbs.versionTag}`;

  let htmlFailureReason: string | undefined;
  let htmlFigureProblem: ArxivPaperProblem | undefined;

  if (preferHtml && parsedAbs.htmlUrl !== null) {
    try {
      const htmlDownload = await downloadBoundedBytes({
        url: candidateHtmlUrl,
        signal: context.signal,
        timeoutMs: defaultHtmlTimeoutMs,
        maximumBytes: defaultMaxHtmlBytes,
        accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
        userAgent,
        withRequestAdmission: input.withRequestAdmission,
      });

      if (htmlDownload.status === 200) {
        const htmlContent = new TextDecoder("utf-8").decode(htmlDownload.bytes);
        const cleaned = extractArxivHtmlContent(htmlContent, {
          htmlUrl: candidateHtmlUrl,
        });

        if (cleaned.text.trim().length > 0 && cleaned.hasSubstantialContent) {
          const mediaUpload = await uploadHtmlMediaCandidates({
            candidates: cleaned.media,
            invalidMedia: cleaned.invalidMedia,
            context,
            userAgent,
            withRequestAdmission: input.withRequestAdmission,
          });

          if (!mediaUpload.ok) {
            htmlFigureProblem = {
              arxivId: parsedAbs.baseId,
              versionTag: parsedAbs.versionTag,
              stage: mediaUpload.stage,
              code: mediaUpload.code,
              missingPart: `figure resource (${mediaUpload.url})`,
              reason: mediaUpload.reason,
              url: mediaUpload.url,
              httpStatus: mediaUpload.httpStatus,
              abortCause: mediaUpload.abortCause,
            };
          } else {
            const rendered = cleaned.renderArchiveBody(mediaUpload.uploaded);
            let pdfResource: ArchiveResourceMetadata | undefined;
            let pdfPageCount: number | null = null;
            let attachedPdfUrl: string | null = null;

            if (includePdfWithHtml && parsedAbs.pdfUrl !== null) {
              const pdfAttempt = await fetchAndValidatePdf({
                pdfUrl: candidatePdfUrl,
                context,
                timeoutMs: pdfTimeoutMs,
                maximumBytes: maxPdfBytes,
                userAgent,
                withRequestAdmission: input.withRequestAdmission,
              });
              if (!pdfAttempt.ok) {
                return {
                  ok: false,
                  problem: {
                    arxivId: parsedAbs.baseId,
                    versionTag: parsedAbs.versionTag,
                    stage: pdfAttempt.stage,
                    code: pdfAttempt.code,
                    missingPart: `versioned PDF (${candidatePdfUrl})`,
                    reason: `HTML succeeded, but attached PDF failed: ${pdfAttempt.reason}`,
                    url: candidatePdfUrl,
                    httpStatus: pdfAttempt.httpStatus,
                    abortCause: pdfAttempt.abortCause,
                  },
                };
              }
              pdfResource = pdfAttempt.resource;
              pdfPageCount = pdfAttempt.pageCount;
              attachedPdfUrl = candidatePdfUrl;
            }

            const resourceIds = [
              ...mediaUpload.resources.map((ref) => ref.resourceId),
              ...(pdfResource === undefined ? [] : [pdfResource.resourceId]),
            ];
            const resources: ArchiveResourceReference[] = [
              ...new Set(resourceIds),
            ].map((resourceId) => ({ resourceId }));

            const markdown =
              pdfResource === undefined
                ? rendered.markdown
                : `${rendered.markdown}\n\n[Versioned PDF (${parsedAbs.versionTag})](binny://resource/${pdfResource.resourceId})`;
            const text = cleaned.text;
            const searchText = [parsedAbs.title, text]
              .filter((part) => part.trim().length > 0)
              .join("\n");

            const captureScope: JsonObject = {
              source: "arxiv",
              arxivId: parsedAbs.baseId,
              version: parsedAbs.versionTag,
            };

            const extensions: ArxivPaperExtensions = {
              arxivId: parsedAbs.baseId,
              paperVersion: parsedAbs.versionTag,
              paperVersionNumber: parsedAbs.targetVersion,
              primaryCategory: parsedAbs.primaryCategory,
              categories: [...parsedAbs.categories],
              authors: [...parsedAbs.authors],
              abstractText: parsedAbs.abstractText,
              announcedDate: parsedAbs.announcedDate ?? null,
              submittedAt: parsedAbs.submittedAt.value,
              versionSubmittedAt: parsedAbs.versionSubmittedAt.value,
              fullTextFormat: "html",
              fullTextUrl: candidateHtmlUrl,
              pdfUrl: attachedPdfUrl,
              pdfPageCount,
              doi: parsedAbs.doi,
              comments: parsedAbs.comments,
            };

            return {
              ok: true,
              baseId: parsedAbs.baseId,
              version: parsedAbs.targetVersion,
              versionTag: parsedAbs.versionTag,
              title: parsedAbs.title,
              absUrl: canonicalAbsUrl,
              fullTextFormat: "html",
              pdfPageCount,
              resourceIds: resources.map((ref) => ref.resourceId),
              item: {
                sourceKey: { namespace: "arxiv", key: parsedAbs.baseId },
                sourceRef: canonicalAbsUrl,
                title: parsedAbs.title,
                sourcePublishedAt: parsedAbs.submittedAt,
                sourceModifiedAt:
                  parsedAbs.targetVersion > 1
                    ? parsedAbs.versionSubmittedAt
                    : null,
                extensions,
                body: { markdown, text, searchText },
                ...(resources.length === 0 ? {} : { resources }),
                capture: {
                  scope: captureScope,
                  completeness: "complete",
                  missing: [],
                },
              },
            };
          }
        } else {
          htmlFailureReason =
            "Versioned HTML page did not contain substantial paper body text.";
        }
      } else {
        htmlFailureReason = `Versioned HTML endpoint returned HTTP ${String(htmlDownload.status)}.`;
      }
    } catch (error) {
      rethrowControlFlowError(error, context.signal);
      htmlFailureReason =
        error instanceof Error ? error.message : String(error);
    }
  }

  if (htmlFigureProblem !== undefined) {
    return { ok: false, problem: htmlFigureProblem };
  }

  const pdfResult = await fetchAndValidatePdf({
    pdfUrl: candidatePdfUrl,
    context,
    timeoutMs: pdfTimeoutMs,
    maximumBytes: maxPdfBytes,
    userAgent,
    withRequestAdmission: input.withRequestAdmission,
  });

  if (!pdfResult.ok) {
    const missingParts = [
      ...(parsedAbs.htmlUrl !== null || htmlFailureReason !== undefined
        ? [`versioned HTML (${candidateHtmlUrl})`]
        : []),
      `versioned PDF (${candidatePdfUrl})`,
    ];
    const combinedReason = [
      htmlFailureReason === undefined
        ? undefined
        : `HTML: ${htmlFailureReason}`,
      `PDF: ${pdfResult.reason}`,
    ]
      .filter((entry): entry is string => entry !== undefined)
      .join(" | ");

    return {
      ok: false,
      problem: {
        arxivId: parsedAbs.baseId,
        versionTag: parsedAbs.versionTag,
        stage: pdfResult.stage,
        code: pdfResult.code,
        missingPart: missingParts.join(" and "),
        reason: combinedReason,
        url: candidatePdfUrl,
        httpStatus: pdfResult.httpStatus,
        abortCause: pdfResult.abortCause,
      },
    };
  }

  const pdfBody = buildPdfMarkdown({
    title: parsedAbs.title,
    versionTag: parsedAbs.versionTag,
    pdfResource: pdfResult.resource,
    pages: pdfResult.pages,
  });
  const searchText = [parsedAbs.title, pdfBody.text]
    .filter((part) => part.trim().length > 0)
    .join("\n");

  const captureScope: JsonObject = {
    source: "arxiv",
    arxivId: parsedAbs.baseId,
    version: parsedAbs.versionTag,
  };

  const extensions: ArxivPaperExtensions = {
    arxivId: parsedAbs.baseId,
    paperVersion: parsedAbs.versionTag,
    paperVersionNumber: parsedAbs.targetVersion,
    primaryCategory: parsedAbs.primaryCategory,
    categories: [...parsedAbs.categories],
    authors: [...parsedAbs.authors],
    abstractText: parsedAbs.abstractText,
    announcedDate: parsedAbs.announcedDate ?? null,
    submittedAt: parsedAbs.submittedAt.value,
    versionSubmittedAt: parsedAbs.versionSubmittedAt.value,
    fullTextFormat: "pdf",
    fullTextUrl: candidatePdfUrl,
    pdfUrl: candidatePdfUrl,
    pdfPageCount: pdfResult.pageCount,
    doi: parsedAbs.doi,
    comments: parsedAbs.comments,
  };

  return {
    ok: true,
    baseId: parsedAbs.baseId,
    version: parsedAbs.targetVersion,
    versionTag: parsedAbs.versionTag,
    title: parsedAbs.title,
    absUrl: canonicalAbsUrl,
    fullTextFormat: "pdf",
    pdfPageCount: pdfResult.pageCount,
    resourceIds: [pdfResult.resource.resourceId],
    item: {
      sourceKey: { namespace: "arxiv", key: parsedAbs.baseId },
      sourceRef: canonicalAbsUrl,
      title: parsedAbs.title,
      sourcePublishedAt: parsedAbs.submittedAt,
      sourceModifiedAt:
        parsedAbs.targetVersion > 1 ? parsedAbs.versionSubmittedAt : null,
      extensions,
      body: {
        markdown: pdfBody.markdown,
        text: pdfBody.text,
        searchText,
      },
      resources: [{ resourceId: pdfResult.resource.resourceId }],
      capture: {
        scope: captureScope,
        completeness: "complete",
        missing: [],
      },
    },
  };
}
