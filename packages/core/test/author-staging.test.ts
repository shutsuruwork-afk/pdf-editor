import { describe, expect, it } from "vitest";
import { AuthorSession, PdfDocument, hasAuthorSource, type AuthorBatch, type AuthorResult } from "../src";
import { proofFace } from "./helpers/author";

const fonts = { body: proofFace() };
const swatch = () => Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAACAAAAAYCAYAAACbU/80AAAANUlEQVR42mMUeWD3n4ECcMKiajIl+pkYBhiMOmDUAaMOGHXAqANGHTDqgFEHjDpg1AGjDgAA8GkEbjN6XjcAAAAASUVORK5CYII=", "base64"));
const value = <T>(r: AuthorResult<T>) => {
  if (!r.ok) throw Error(r.issue.message);
  return r.value;
};
const blank = () => value(AuthorSession.create({ blocks: [] }, { fonts }));
const addPicture = (s: AuthorSession): AuthorBatch => ({
  base: s.revision, ops: [{ op: "insert", block: { kind: "image", asset: "lake", alt: "Lake", width: 96 } }],
});

describe("the local document studio", () => {
  it("routes editable and distribution PDFs differently and never trusts the hint", () => {
    const s = blank();
    expect(hasAuthorSource(PdfDocument.load(s.save()))).toBe(true);
    expect(hasAuthorSource(PdfDocument.load(value(s.publish())))).toBe(false);
    const changed = Uint8Array.from([...s.save(), 10]);
    expect(hasAuthorSource(PdfDocument.load(changed))).toBe(true);
    expect(AuthorSession.open(changed, { fonts }).ok).toBe(false);
  });

  it("stages local images without changing the source, IDs, or previous undo steps", () => {
    const original = blank();
    value(original.apply({ base: original.revision, ops: [{ op: "insert", block: {kind:"paragraph", text:"Text"} }] }));
    const old = original.save();
    const image = swatch();
    const work = value(original.withImages(original.revision, { lake: image }));
    image.fill(0);
    expect(work.save()).toEqual(old);
    const req = addPicture(work);
    const preview = value(work.preview(req));
    const proposed = value(work.previewModel(req));
    expect(proposed.blocks[1]?.kind).toBe("image");
    proposed.blocks.length = 0;
    expect(value(work.previewModel(req)).blocks.length).toBe(2);
    expect(original.preview(req).ok).toBe(false);
    expect(value(work.apply(req)).pdf).toEqual(preview.pdf);
    expect(value(AuthorSession.open(work.save(), { fonts })).model()).toEqual(work.model());
    expect(original.save()).toEqual(old);
    value(work.undo(work.revision));
    expect(work.model()).toEqual(original.model());
    value(work.undo(work.revision));
    expect(work.model().blocks).toHaveLength(0);
    value(work.redo(work.revision));
    value(work.redo(work.revision));
    expect(value(work.verify()).layout.parts[1]?.kind).toBe("image");
    expect(original.model().blocks).toHaveLength(1);
  });

  it("rejects stale and invalid assets; a cancelled preview cannot access its image", () => {
    const s = blank();
    expect(s.withImages("stale", {lake:swatch()})).toMatchObject({ok:false,issue:{code:"stale"}});
    expect(s.withImages(s.revision, {lake:new Uint8Array()})).toMatchObject({ok:false});
    const temp = value(s.withImages(s.revision, {lake:swatch()}));
    expect(temp.preview(addPicture(temp)).ok).toBe(true);
    expect(s.apply(addPicture(s)).ok).toBe(false);
    value(temp.apply(addPicture(temp)));
    value(temp.undo(temp.revision));
    expect(temp.withImages(temp.revision, {lake:swatch()})).toMatchObject({ok:false,issue:{code:"duplicate"}});
    expect(s.canUndo).toBe(false);
  });
});
