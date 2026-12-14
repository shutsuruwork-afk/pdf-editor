import type { AddedImage, AddedText, PageAddition } from "../add/types";
import type { LineLock } from "../edit/line";
import type { Box } from "../text/extract";

export type OrdinaryMark =
  | Exclude<PageAddition, AddedImage|AddedText>
  | (Omit<AddedImage,"bytes"> & {asset:string})
  | (Omit<AddedText,"font"> & {font:string});

/** 1-based page numbers. All UTF-16 ranges refer to one pre-edit reading. */
export type OrdinaryOperation =
  | { op:"replace"; id:string; find:string; with:string; occurrence?:number; all?:boolean }
  | { op:"erase"; id:string; at:number; direction:"backward"|"forward"; expect:string }
  | { op:"splice"; id:string; from:number; to:number; expect:string; text:string }
  | { op:"add"; id:string; item:OrdinaryMark };

export interface OrdinaryOptions {
  /** Explicit whole document OR a list, never an implicit first page. */
  pages: "all" | readonly number[];
  password?: string;
  fonts?: Readonly<Record<string,Uint8Array>>;
  images?: Readonly<Record<string,Uint8Array>>;
  similar?: boolean;
}
export interface OrdinaryRow {
  start:number; end:number; paragraph:number;
  bounds:Box; locked:LineLock|null; masked:boolean;
}

export interface OrdinaryPage {
  id:string; page:number; bounds:Box; text:string; rows:OrdinaryRow[];
}
export interface OrdinaryNotice {
  code:"invisible"|"supplement"|"similar"|"reflow"|"review-removal"|"hidden-cleaned"|"spacing"|"annotation-overlap"|"coverage";
  severity:"info"|"warning"; page?:number;
}

export type OrdinaryIssue =
  | "source"|"scope"|"limit"|"input"|"locked"|"permission"|"signed"|"authored"|"damaged"
  | "ambiguous"|"missing"|"overlap"|"boundary"|"mismatch"|"glyph"|"room"|"unchanged"
  | "license"|"line"|"asset"|"addition"|"shared"|"audit"|"evidence"|"stale"|"proposal"|"warning"|"history";

export class OrdinaryError extends Error {
  readonly code:OrdinaryIssue;
  readonly operation?:number;
  constructor(code:OrdinaryIssue,operation?:number) {
    super(code); this.code=code; this.operation=operation;
  }
}
export function requirePdf(condition:unknown,code:OrdinaryIssue="input"): asserts condition {
  if (!condition) throw new OrdinaryError(code);
}

export interface OrdinaryPreview {
  base:string; target:string; pages:number[];
  notices:OrdinaryNotice[]; edits:number; additions:number;
  /** Local-only counts: no text, keys, names or references outside the grant. */
  audit?:{status:"text-checked"|"review";removed:number;visible:number;hidden:number;unverified:number;reasons:string[]};
  /** Local output for review, not a declaration that every renderer agrees. */
  bytes:Uint8Array;
}
