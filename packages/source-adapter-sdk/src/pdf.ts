type UnpdfExtractTextResult = {
  readonly totalPages: number;
  readonly text: string[];
};

type UnpdfModule = {
  readonly extractText: (
    data: Uint8Array,
    options?: { readonly mergePages?: boolean },
  ) => Promise<UnpdfExtractTextResult>;
};

let unpdfModulePromise: Promise<UnpdfModule> | undefined;

function loadUnpdf(): Promise<UnpdfModule> {
  // Load dynamically via non-literal specifier so downstream `skipLibCheck: false`
  // packages do not fail on unpdf's optional `@napi-rs/canvas` peer type import.
  const moduleName = "unpdf";
  unpdfModulePromise ??= import(moduleName) as Promise<UnpdfModule>;
  return unpdfModulePromise;
}

const pdfHeaderBytes = [0x25, 0x50, 0x44, 0x46, 0x2d] as const;

export type PdfTextExtraction = {
  readonly pageCount: number;
  readonly pages: readonly string[];
  readonly text: string;
};

/** Checks whether raw bytes begin with the `%PDF-` magic signature. */
export function hasPdfHeader(bytes: Uint8Array): boolean {
  if (bytes.length < pdfHeaderBytes.length) return false;
  return pdfHeaderBytes.every((byte, index) => bytes[index] === byte);
}

function looksLikeHtmlDocument(bytes: Uint8Array): boolean {
  const prefix = new TextDecoder("utf-8", { fatal: false })
    .decode(bytes.subarray(0, 512))
    .trimStart();
  return /^(?:<!doctype\s+html|<html\b|<head\b|<body\b|<script\b)/iu.test(
    prefix,
  );
}

/**
 * Validates a PDF byte payload and extracts per-page and combined plain text.
 * Rejects HTML error/challenge responses, missing `%PDF-` headers, corrupted
 * documents, and documents reporting zero readable pages.
 */
export async function extractPdfText(
  bytes: Uint8Array,
): Promise<PdfTextExtraction> {
  if (!hasPdfHeader(bytes)) {
    if (looksLikeHtmlDocument(bytes)) {
      throw new Error(
        "Expected PDF content with a %PDF- header, but received an HTML page instead.",
      );
    }
    throw new Error("Invalid PDF content: missing %PDF- magic header.");
  }

  let extracted: UnpdfExtractTextResult;
  try {
    const { extractText } = await loadUnpdf();
    // Copy the input view so PDF.js cannot detach or mutate a caller-owned buffer.
    extracted = await extractText(new Uint8Array(bytes), { mergePages: false });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to parse PDF document: ${message}`, {
      cause: error,
    });
  }

  if (
    !Number.isInteger(extracted.totalPages) ||
    extracted.totalPages <= 0 ||
    extracted.text.length === 0
  ) {
    throw new Error("PDF document contains no pages (pageCount <= 0).");
  }

  const pages = extracted.text.map((page) => page.trim());
  const text = pages.filter((page) => page.length > 0).join("\n\n");

  return {
    pageCount: extracted.totalPages,
    pages,
    text,
  };
}
