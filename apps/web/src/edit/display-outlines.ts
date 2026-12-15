// Preview only. When the PDF itself has no outlines, the PDF.js viewer
// paints these standard faces from bundled assets. Use those very programs
// for the temporary echo only. Never hand them to the editor or its encoders.
import {
  OutlineTable, parseCff, parseSfnt, trueTypeGlyphOfName,
  type FontGlyph, type PdfFont,
} from "@pdf-editor/core";
import type { TypingPalette } from "./protocol";

// pdfjs-dist 6.5 standard_fonts, disableFontFace=true, no system fonts.
// This is a closed list: no resource URL is derived from the input file.
const assets = new Map([
  ["Helvetica", "LiberationSans-Regular.ttf"], ["Helvetica-Bold", "LiberationSans-Bold.ttf"],
  ["Helvetica-Oblique", "LiberationSans-Italic.ttf"], ["Helvetica-BoldOblique", "LiberationSans-BoldItalic.ttf"],
  ["Times-Roman", "FoxitSerif.pfb"], ["Times-Bold", "FoxitSerifBold.pfb"],
  ["Times-Italic", "FoxitSerifItalic.pfb"], ["Times-BoldItalic", "FoxitSerifBoldItalic.pfb"],
  ["Courier", "FoxitFixed.pfb"], ["Courier-Bold", "FoxitFixedBold.pfb"],
  ["Courier-Oblique", "FoxitFixedItalic.pfb"], ["Courier-BoldOblique", "FoxitFixedBoldItalic.pfb"],
]);

async function bundled(asset: string) {
  const url = new URL(import.meta.env.BASE_URL + "pdfjs/standard_fonts/" + asset, location.href);
  if (url.origin !== location.origin) throw Error("font origin");
  const response = await fetch(url, { redirect: "error" });
  if (!response.ok) throw Error("font unavailable");
  return new Uint8Array(await response.arrayBuffer());
}

function program(asset: string, data: Uint8Array) {
  if (asset.endsWith(".ttf")) {
    const sfnt = parseSfnt(data);
    return (name: (g: FontGlyph) => string) => ({ trueType: { sfnt, glyph: (g: FontGlyph) => {
      const n = name(g);
      return n ? trueTypeGlyphOfName(sfnt, n) : 0;
    } } });
  }
  // The Foxit assets are raw CFF programs despite the .pfb suffix.
  const cff = parseCff(data);
  const gids = new Map(cff.glyphNames?.map((n, i) => [n, i]));
  return (name: (g: FontGlyph) => string) => ({ cff: { cff, glyph: (g: FontGlyph) => gids.get(name(g)) ?? 0 } });
}

export class DisplayOutlines extends OutlineTable {
  private readonly checked = new WeakSet<PdfFont>();
  private readonly faces = new Map<string, Promise<ReturnType<typeof program>>>();
  private readonly display = new WeakMap<PdfFont, PdfFont>();
  private readonly standard = new Set<number>();

  constructor(private readonly load = bundled) { super(); }

  /** Start while reading the visible page. Never delay input or a real render. */
  prepare(font: PdfFont): Promise<void> | undefined {
    if (!font.standardGlyphName || this.checked.has(font)) return;
    this.checked.add(font);
    return this.prepareOne(font, font.standardGlyphName).catch(() => { /* The real PDF renderer is the fallback. */ });
  }

  private async prepareOne(font: PdfFont, glyphName: NonNullable<PdfFont["standardGlyphName"]>) {
    const asset = assets.get(font.name);
    if (!asset) return;
    let ready = this.faces.get(asset);
    if (!ready) {
      ready = this.load(asset).then(data => program(asset, data));
      this.faces.set(asset, ready);
    }
    const face = await ready;
    // Without WinAnsi, the TrueType fallback and StandardEncoding can disagree
    // at 39/96 (curled vs straight). Do not paint an approximate quotation mark.
    const printable = (g: FontGlyph) => g.code >= 32 && g.code <= 126 &&
      (!asset.endsWith(".ttf") || g.unicode === String.fromCharCode(g.code));
    const name = (g: FontGlyph) => printable(g) ? glyphName(g) ?? "" : "";
    this.display.set(font, { ...font, ...face(name) });
  }

  readonly forDisplay = (font: PdfFont): PdfFont => this.display.get(font) ?? font;

  override id(font: PdfFont, glyph: FontGlyph): number {
    const shown = this.forDisplay(font);
    const id = super.id(shown, glyph);
    if (shown !== font && id >= 0) this.standard.add(id);
    return id;
  }

  /** Recognizing a display face does not make other characters writable. */
  restrict(palette: TypingPalette | null): TypingPalette | null {
    return palette?.chars.some(([, g]) => this.standard.has(g.outline))
      ? { ...palette, inlineOnly: true, exactOnly: true } : palette;
  }
}
