import { describe, expect, it } from "vitest";
import { AuthorSession, PdfDict, PdfDocument, PdfName, PdfStream, type AuthorResult } from "../src";
import { inflate } from "../src/filters";
import { proofFace } from "./helpers/author";

const fonts = { body: proofFace() };
const image = (color: number) => Uint8Array.from(Buffer.from([
  "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAYAAAC09K7GAAAAJElEQVR4nGP8z8jB8NGd5T8DA0MDAwNDA9NHd5Z6BiTAxIAGAPPoBgTCPtd4AAAAAElFTkSuQmCC",
  "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAYAAAC09K7GAAAAJElEQVR4nGP8z8jBwLs67T8DA0MDAwNDAxPv6rR6BiTAxIAGAOhWBchpR0fkAAAAAElFTkSuQmCC",
][color]!, "base64"));
const value = <T>(r: AuthorResult<T>) => {
  if (!r.ok) throw Error(r.issue.message);
  return r.value;
};
const make = (color: number) => {
  const raw = image(color);
  const s = value(AuthorSession.create({ blocks: [
    {kind:"paragraph",id:"caption",text:"Old caption."},
    {kind:"image",id:"figure",asset:"picture",alt:"A swatch",width:84},
  ] }, {fonts,images:{picture:raw}}));
  raw.fill(0);
  return s;
};
const streams = (bytes: Uint8Array) => {
  const doc = PdfDocument.load(bytes);
  return doc.getPages().flatMap(p => {
    const res = doc.resolve(p.dict.get("Resources")) as PdfDict;
    const pictures = doc.resolve(res.get("XObject")) as PdfDict;
    return [...pictures.map.values()].map(r => {
      const raster = doc.resolve(r);
      expect(raster).toBeInstanceOf(PdfStream);
      const image = raster as PdfStream;
      const mask = doc.resolve(image.dict.get("SMask"));
      expect(mask).toBeInstanceOf(PdfStream);
      const filter = image.dict.get("Filter") as PdfName;
      expect(filter.name).toBe("FlateDecode");
      return {color:image.raw, alpha:(mask as PdfStream).raw};
    });
  });
};
const edit = (s: AuthorSession, text: string) => value(s.apply({base:s.revision,ops:[
  {op:"update",id:"caption",fields:{text}},
]}));

describe("authored PNG plane generation", () => {
  it("preserves exact color and mask planes through edits, history and original-file reopen", () => {
    const s=make(0);
    const first=streams(s.save());
    expect(first).toHaveLength(1);
    // The fully transparent RGB samples remain zeroed. Partial alpha remains intact.
    expect(Array.from(inflate(first[0]!.color).slice(0,3))).toEqual([0,0,0]);
    expect(Array.from(inflate(first[0]!.alpha).slice(0,3))).toEqual([0,255,127]);
    expect(streams(edit(s,"New caption.").pdf)).toEqual(first);
    expect(streams(value(s.undo(s.revision)).pdf)).toEqual(first);
    expect(streams(value(s.redo(s.revision)).pdf)).toEqual(first);
    const reopened=value(AuthorSession.open(s.save(),{fonts}));
    expect(reopened.model()).toEqual(s.model());
    expect(streams(edit(reopened,"One caption.").pdf)).toEqual(first);
  });

  it("does not reuse the same asset name in a different library or write removed media", () => {
    const a=make(0), b=make(1);
    const red=streams(edit(a,"A caption.").pdf), green=streams(edit(b,"B caption.").pdf);
    expect(red[0]!.color).not.toEqual(green[0]!.color);
    expect(red[0]!.alpha).toEqual(green[0]!.alpha);
    expect(streams(edit(a,"One caption.").pdf)).toEqual(red);
    const gone=value(a.apply({base:a.revision,ops:[{op:"remove",id:"figure"}]}));
    expect(streams(gone.pdf)).toEqual([]);
    expect(streams(value(a.undo(a.revision)).pdf)).toEqual(red);
  });
});
