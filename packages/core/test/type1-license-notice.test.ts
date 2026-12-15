import { expect, it } from "vitest";
import { PdfDict, PdfDocument, PdfRef, PdfStream, forbiddingFont, parseType1, programPermission } from "../src";
import { FontProgramCache } from "../src/font/program";
import { parseType1ForNotice } from "../src/font/type1";
import { PdfBuilder } from "./helpers/build";
import { type1Font } from "./helpers/type1";

const type1 = type1Font({ glyphs: [{ name: "A", width: 500 }] });
const latin1 = (s: Uint8Array) => Array.from(s, c => String.fromCharCode(c)).join("");
const bytes = (s: string) => Uint8Array.from(s, c => c.charCodeAt(0));
const withHeader = (header: string, form: "binary" | "hex" = "binary") =>
  bytes(latin1(type1Font({ glyphs: [{ name: "A", width: 500 }], form })).replace("/FontMatrix", header+"\n/FontMatrix"));

function verdict(font: Uint8Array, notice: boolean, recovered = false) {
  const b = new PdfBuilder();
  b.obj(1,"<< /Type /Catalog /Pages 2 0 R /LicenseProbe 3 0 R >>");
  b.obj(2,"<< /Type /Pages /Count 0 /Kids [] >>");
  b.obj(3,"<< /Type /FontDescriptor /FontName /Probe /FontFile 4 0 R >>");
  b.stream(4,"",font);
  if (recovered) b.offsets.set(4,2);
  b.xrefTable("<< /Size 5 /Root 1 0 R >>");
  const d = PdfDocument.load(b.bytes());
  const res = new FontProgramCache(d, notice).load(d.resolve(new PdfRef(3,0)) as PdfDict,[]);
  const p = res ? programPermission(res) : null;
  return { d, res, permission: p?.usage === "preview" || p?.usage === "restricted" ? p : null };
}

it("skips glyph data only for the initial notice, never for ordinary byte/code use", () => {
  for (const form of ["binary","hex"] as const) {
    for (const mark of ["", "/FontInfo 1 dict dup begin /FSType 0 def end readonly def"]) {
      const f = withHeader(mark,form);
      expect(parseType1ForNotice(f)).toBeNull();
      expect(parseType1(f).charStrings.get("A")?.length).toBeGreaterThan(4);
      const fast = verdict(f,true);
      expect(fast.res).toBeNull();
      expect(verdict(f,false).res?.format).toBe("Type1");
      expect(forbiddingFont(fast.d)).toBeNull();
    }
  }
});

it("keeps the full decision for all rights flags and suspicious clear metadata", () => {
  const cases = [
    ...[1,2,4,8,12,14,256,512,514,516,65535,65536].map(n => `/FSType ${n} def`),
    "/FSType 0 def\n/FSType 4 def", "/FSType 4 def\n/FSType 0 def", "/FSType -1 def",
    "/FSType 4 readonly def", "/FSType NaN def", "/FSType 0 def % /FSType 2 def",
  ];
  for (const header of cases) {
    const f = withHeader(header);
    expect(parseType1ForNotice(f)).not.toBeNull();
    expect(verdict(f,true).permission).toEqual(verdict(f,false).permission);
  }
  expect(verdict(withHeader("/FSType 4 def"),true).permission?.usage).toBe("preview");
  expect(verdict(withHeader("/FSType 2 def"),true).permission?.usage).toBe("restricted");
});

it("does not shortcut malformed cleartext, undeclared wrapper, or a recovered stream", () => {
  const bad = [
    bytes(latin1(type1).replace("currentfile eexec","unknown eexec")),
    bytes(latin1(type1).replace("%!PS-AdobeFont-1.0:","%! unknown")),
    bytes(latin1(type1).split("eexec")[0] + "eexec\n10"),
  ];
  for (const f of bad) {
    expect(parseType1ForNotice(f)).not.toBeNull();
    expect(verdict(f,true).permission).toEqual(verdict(f,false).permission);
  }
  const recovered = verdict(type1,true,true);
  expect(recovered.d.recovered).toBe(true);
  expect(recovered.res?.format).toBe("Type1");

  // Even a changed encrypted body cannot turn into a license decision different
  // from the full parser: both use the identical clear metadata, and actual
  // font ingestion still uses the full parser.
  const tail = latin1(type1).indexOf("eexec")+6;
  for (let i=0;i<24;i++) {
    const mutated=type1.slice();
    mutated[tail+i]=mutated[tail+i]!^255;
    expect(verdict(mutated,true).permission).toEqual(verdict(mutated,false).permission);
  }
});

it("blocks both variants' editing warning on the same embedded restricted face", () => {
  const v=verdict(withHeader("/FSType 4 def"),true);
  expect(forbiddingFont(v.d)).toEqual({ name:"Probe",permission:v.permission });
  const fromDoc=v.d.resolve(new PdfRef(4,0));
  expect(fromDoc).toBeInstanceOf(PdfStream);
});
