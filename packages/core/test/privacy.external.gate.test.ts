// 自分の再読だけに頼らない。実際に編集した後、通常の書き直しでも残る文字を独立に読む。
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { expect, test } from "vitest";
import { DocumentEditor, PdfDocument, lineText, rewriteAfterRemoval } from "../src";
import { enc, PdfBuilder } from "./helpers/build";

function specimen(): Uint8Array {
  const b = new PdfBuilder()
    .obj(1, "<< /Type /Catalog /Pages 2 0 R /Metadata 6 0 R /Outlines 7 0 R /StructTreeRoot 9 0 R >>")
    .obj(2, "<< /Type /Pages /Count 1 /Kids [3 0 R] >>")
    .obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Resources << /Font << /F 4 0 R >> >> " +
      "/Contents 5 0 R /Thumb 12 0 R /Annots [13 0 R] /StructParents 0 >>")
    .obj(4, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>")
    .stream(5, "", enc("BT /F 12 Tf 10 110 Td (Before Secret-Zephyr After) Tj ET\n" +
      "BT /F 10 Tf 10 44 Td /Span << /ActualText (Secret-Zephyr) /MCID 0 >> BDC " +
      "3 Tr [(Secret-) 0 (Zephyr)] TJ EMC 0 Tr (Anchor) Tj ET\n" +
      "0.15 0.4 0.7 rg 20 24 150 5 re f"))
    .stream(6, "/Type /Metadata /Subtype /XML", enc(
      '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
      '<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title><rdf:Alt>' +
      '<rdf:li xml:lang="x-default">Secret-Zephyr</rdf:li></rdf:Alt></dc:title></rdf:Description></rdf:RDF></x:xmpmeta>'))
    .obj(7, "<< /Type /Outlines /First 8 0 R /Last 8 0 R /Count 1 >>")
    .obj(8, "<< /Title (Secret-Zephyr) /Parent 7 0 R /Dest [3 0 R /Fit] >>")
    .obj(9, "<< /Type /StructTreeRoot /K [10 0 R] /ParentTree << /Nums [0 [10 0 R]] >> >>")
    .obj(10, "<< /Type /StructElem /P 9 0 R /Pg 3 0 R /S /Span /K 0 /Alt (Secret-Zephyr) >>")
    .obj(11, "<< /Author (KeepMe) /Subject (Secret-Zephyr) >>")
    .stream(12, "/Type /XObject /Subtype /Image /Width 1 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceGray", enc("X"))
    .obj(13, "<< /Type /Annot /Subtype /Text /Rect [260 0 280 15] /P 3 0 R /F 2 /Contents (Secret-Zephyr) >>");
  b.xrefTable("<< /Size 14 /Root 1 0 R /Info 11 0 R >>");
  return b.bytes();
}

async function read(bytes: Uint8Array, password: string) {
  const task = getDocument({ data: bytes.slice(), password, verbosity: 0 });
  try {
    const pdf = await task.promise;
    const page = await pdf.getPage(1);
    const text = (await page.getTextContent()).items.map(t => "str" in t ? t.str : "").join("");
    const { info, metadata } = await pdf.getMetadata();
    const marks = await pdf.getOutline();
    return { text, info: JSON.stringify(info), xmp: metadata?.getRaw(), marks: JSON.stringify(marks) };
  } finally {
    await task.destroy();
  }
}

test.each(["plain", "aes-256", "aes-256-cleartext-metadata"])("保存後の検査：qpdf・pdf.js・poppler で見た文字と画（%s）", async mode => {
  const encrypted = mode !== "plain";
  const cleartext = mode === "aes-256-cleartext-metadata";
  const dir = mkdtempSync(join(tmpdir(), "pdf-editor-privacy-"));
  try {
    const file = (name: string, bytes: Uint8Array) => {
      const path = join(dir, name + ".pdf");
      writeFileSync(path, bytes);
      return path;
    };
    const doc = PdfDocument.load(specimen());
    const editor = new DocumentEditor(doc);
    const page = editor.page(0);
    const line = page.lines.findIndex(l => lineText(l) === "Before Secret-Zephyr After");
    const from = { line, index: 7 };
    const to = { line, index: 20 };
    const text = page.textBetween(from, to);
    expect(text).toBe("Secret-Zephyr");
    expect(page.edit(from, to, "New")).toMatchObject({ changed: true, rejected: [] });
    const ordinary = file("ordinary", doc.rewrite());
    const password = encrypted ? "fixture" : "";
    let input = ordinary;
    if (encrypted) {
      input = join(dir, "encrypted.pdf");
      execFileSync("qpdf", ["--object-streams=generate", "--encrypt", password, "owner-test", "256",
        ...(cleartext ? ["--cleartext-metadata"] : []), "--", ordinary, input]);
    }
    const bytes = new Uint8Array(readFileSync(input));
    const before = await read(bytes, password);
    const out = rewriteAfterRemoval(PdfDocument.load(bytes, { password }), [{ page: 0, text }], { password });
    if (out.status !== "text-checked") throw new Error(JSON.stringify(out.audit));
    expect(out.removed.map(r => r.area).sort()).toEqual([
      "annotation", "info", "marked-content", "metadata", "outline", "structure", "text", "thumbnail",
    ]);
    const saved = PdfDocument.load(out.bytes, { password });
    expect(saved.isEncrypted).toBe(encrypted);
    if (encrypted) {
      expect(PdfDocument.load(out.bytes).needsPassword).toBe(true);
      expect(saved.security?.encryptMetadata).toBe(!cleartext);
    }
    const output = file("removed", out.bytes);
    const after = await read(out.bytes, password);
    for (const key of ["text", "info", "xmp", "marks"] as const) {
      expect(before[key]).toContain(text);
      expect(after[key]).not.toContain(text);
    }
    expect(after.text).toContain("Before New After");
    expect(after.text).toContain("Anchor");
    expect(after.info).toContain("KeepMe");
    const qpdf = (path: string) => {
      const auth = "--password=" + password;
      execFileSync("qpdf", [auth, "--check", path]); // 警告も失敗
      return execFileSync("qpdf", [auth, "--decrypt", "--qdf", "--object-streams=disable", path, "-"]).toString("latin1");
    };
    expect(qpdf(input)).toContain(text);
    const qdf = qpdf(output);
    expect(qdf).not.toContain(text);
    expect(qdf).not.toContain("/Thumb");
    expect(qdf).toContain("/Dest");
    expect(qdf).toContain("/MCID");
    const pw = password ? ["-upw", password] : [];
    const extract = (path: string) => execFileSync("pdftotext", [...pw, path, "-"]).toString();
    expect(extract(input)).toContain(text);
    expect(extract(output)).not.toContain(text);
    for (const scale of ["72", "144", "300"]) {
      const render = (path: string) => execFileSync("pdftoppm", [...pw, "-r", scale, "-singlefile", path], { maxBuffer: 8 << 20 });
      const a = render(input);
      expect(a.length).toBeGreaterThan(10000);
      expect(a.equals(render(output))).toBe(true);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
