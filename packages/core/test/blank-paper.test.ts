import {expect,it} from "vitest";
import {PdfDocument,DocumentEditor,createBlankPdf,AuthorSession} from "../src";

it("opens white paper as a regular page, with no private draft or old history",()=>{
  const bytes=createBlankPdf();
  const pdf=PdfDocument.load(bytes);
  expect(pdf.getPages()).toHaveLength(1);
  expect(pdf.getPages()[0]!.ref?.num).toBe(3);
  expect(pdf.catalog?.get("PieceInfo")).toBeUndefined();
  const edit=new DocumentEditor(pdf);
  expect(edit.page(0).fullText().text).toBe("");
  expect(edit.canUndo).toBe(false);
  expect(PdfDocument.load(pdf.rewrite()).getPages()).toHaveLength(1);
  expect(PdfDocument.load(createBlankPdf({width:792,height:612})).getPages()).toHaveLength(1);
  expect(()=>createBlankPdf({width:NaN,height:800})).toThrow(RangeError);
  expect(()=>createBlankPdf({width:600,height:20000})).toThrow(RangeError);
});

it("still reopens the separate, structured export with exact source proof",()=>{
  const out=AuthorSession.create({blocks:[]});
  expect(out.ok).toBe(true);
  if(!out.ok)throw Error(out.issue.message);
  const fixed=out.value.save();
  const reopen=AuthorSession.open(fixed);
  expect(reopen.ok).toBe(true);
  if(!reopen.ok)throw Error(reopen.issue.message);
  expect(reopen.value.save()).toEqual(fixed);
  expect(reopen.value.model().blocks).toEqual([]);
  expect(PdfDocument.load(fixed).catalog?.get("PieceInfo")).toBeDefined();
});
