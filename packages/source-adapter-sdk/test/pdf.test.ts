import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { extractPdfText, hasPdfHeader } from "../src/index.ts";

function buildMinimalPdf(pageTexts: readonly string[]): Uint8Array {
  const objects: string[] = [];
  const pageObjectIds: number[] = [];
  const basePageObjectId = 4;

  for (let index = 0; index < pageTexts.length; index += 1) {
    const pageId = basePageObjectId + index * 2;
    pageObjectIds.push(pageId);
  }

  // 1: Catalog, 2: Pages, 3: Helvetica Font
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

void describe("PDF header validation and text extraction", () => {
  void it("detects %PDF- magic header and rejects HTML or arbitrary bytes", () => {
    assert.equal(hasPdfHeader(new TextEncoder().encode("%PDF-1.7\n")), true);
    assert.equal(
      hasPdfHeader(new TextEncoder().encode("<!DOCTYPE html><html></html>")),
      false,
    );
    assert.equal(hasPdfHeader(new Uint8Array([0x25, 0x50, 0x44])), false);
    assert.equal(hasPdfHeader(new Uint8Array()), false);
  });

  void it("extracts multi-page text from a valid PDF", async () => {
    const pdfBytes = buildMinimalPdf([
      "First page abstract",
      "Second page conclusion",
    ]);

    const extracted = await extractPdfText(pdfBytes);

    assert.equal(extracted.pageCount, 2);
    assert.equal(extracted.pages.length, 2);
    assert.match(extracted.pages[0] ?? "", /First page abstract/u);
    assert.match(extracted.pages[1] ?? "", /Second page conclusion/u);
    assert.match(extracted.text, /First page abstract/u);
    assert.match(extracted.text, /Second page conclusion/u);
  });

  void it("throws clear English errors for HTML challenge pages and corrupted PDF bytes", async () => {
    const htmlChallenge = new TextEncoder().encode(
      "<!DOCTYPE html><html><title>Just a moment...</title></html>",
    );
    await assert.rejects(
      () => extractPdfText(htmlChallenge),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /HTML|PDF/u);
        return true;
      },
    );

    const corruptedPdf = new TextEncoder().encode(
      "%PDF-1.4\n1 0 obj\n<< /corrupted >>\n",
    );
    await assert.rejects(
      () => extractPdfText(corruptedPdf),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /PDF/u);
        return true;
      },
    );

    const zeroPagePdf = buildMinimalPdf([]);
    await assert.rejects(
      () => extractPdfText(zeroPagePdf),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /page|PDF/iu);
        return true;
      },
    );
  });
});
