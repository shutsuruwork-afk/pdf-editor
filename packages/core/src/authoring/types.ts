/** Original structure, not a guess about marks on a page. Dimensions in PDF points,
 * origin at the upper left. Unlike the underlying PDF API, page numbers here start at 1. */
export interface Paper {
  width?: number;
  height?: number;
  /** top, right, bottom, left */
  margin?: number | [number, number, number, number];
  header?: string;
  footer?: string;
  /** Upper bound, never a reason to silently crop. */
  maxPages?: number;
  /** Permit proportionally smaller type and spacing, in 1% steps (default 1). */
  minScale?: number;
}

export interface TypeStyle {
  font?: string;
  size?: number;
  /** Line height / type size. */
  leading?: number;
  /** #rrggbb */
  color?: string;
  align?: "start" | "center" | "end";
  before?: number;
  after?: number;
  padding?: number;
  fill?: string;
  accent?: string;
}
export interface AuthorBox {
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
}
export type AuthorPin = Omit<AuthorBox, "height">;
export interface Column {
  id: string;
  label: string;
  /** Relative share of the table's width. */
  weight?: number;
  align?: TypeStyle["align"];
}
export interface AuthorRow {
  id: string;
  cells: Record<string, string | number>;
}
export type AuthorBlock = {
  /** Assigned, if omitted, at insertion. A page number is never used as an ID. */
  id?: string;
  style?: string;
  /** Pin instead of flowing. A pin neither shrinks nor silently covers its neighbours. */
  at?: AuthorPin;
} & (
  | { kind: "heading"; text: string; level?: 1 | 2 | 3 }
  | { kind: "paragraph"; text: string }
  | { kind: "list"; items: string[]; ordered?: boolean }
  | { kind: "table"; columns: Column[]; rows: AuthorRow[] }
  | { kind: "equation"; latex: string }
  | { kind: "image"; asset: string; alt: string; width?: number; height?: number }
  | { kind: "shape"; shape: "rectangle" | "ellipse" | "line"; width?: number; height: number;
      fill?: string; stroke?: string; thickness?: number; label?: string }
  | { kind: "contents"; depth?: 1 | 2 | 3 }
  | { kind: "break" }
);
export interface AuthorDraft {
  title?: string;
  language?: string;
  paper?: Paper;
  styles?: Record<string, TypeStyle>;
  blocks: AuthorBlock[];
}
export type NamedBlock = AuthorBlock & { id: string };
export type AuthorModel = Omit<AuthorDraft, "blocks"> & { blocks: NamedBlock[] };
export interface AuthorAssets {
  /** Local TrueType files. "body" is the default. No path or URL goes into the document. */
  fonts?: Record<string, Uint8Array>;
  images?: Record<string, Uint8Array>;
}

export type AuthorOperation =
  | { op: "insert"; block: AuthorBlock; /** null: first; omitted: last */ after?: string | null }
  | { op: "update"; id: string; /** null removes an optional property */ fields: Record<string, unknown> }
  | { op: "move"; id: string; after: string | null }
  | { op: "remove"; id: string }
  | { op: "replace"; id?: string; find: string; with: string; all?: boolean }
  | { op: "cell"; id: string; row: string; column: string; value: string | number }
  | { op: "rows"; id: string; rows: AuthorRow[]; append?: boolean }
  | { op: "style"; name: string; fields: TypeStyle }
  | { op: "paper"; fields: { [K in keyof Paper]?: Paper[K] | null } }
  | { op: "title"; text: string | null };

export interface AuthorBatch {
  /** Exact revision read by the client, not just an edit counter. */
  base: string;
  ops: AuthorOperation[];
}
export interface AuthorOptions {
  /** Does not override rejection. Only accepts warnings such as low contrast. */
  acceptWarnings?: boolean;
}
export interface AuthorIssue {
  severity: "reject" | "warning" | "notice";
  code: string;
  message: string;
  next: string;
  id?: string;
  other?: string;
  page?: number;
  operation?: number;
  box?: AuthorBox;
}
export interface AuthorFragment extends AuthorBox {
  lines?: number;
  /** Table row IDs, excluding the repeated heading. */
  rows?: string[];
}
/** A match stays within one author field, not across neighbouring cells.
 * Coordinates are UTF-16 indices, as for text controls. */
export interface AuthorMatch {
  id: string;
  field: "text" | "hidden" | "formula" | "folio";
  key: string;
  count: number;
  offset: number;
  length: number;
  left: string;
  right: string;
}
export interface AuthorPart {
  id: string;
  kind: AuthorBlock["kind"];
  preview: string;
  fragments: AuthorFragment[];
}
export interface AuthorLayout {
  pages: number;
  sheet: { width: number; height: number; margin: [number, number, number, number] };
  scale: number;
  parts: AuthorPart[];
  /** Named fields @title, @header, @footer. Read with copyText; edit with replace. */
  fields: AuthorPart[];
  notices: AuthorIssue[];
}
export interface AuthorDiff {
  inserted: string[];
  removed: string[];
  changed: string[];
  moved: string[];
  /** Payload unchanged, but geometry or printed output changed. */
  reflowed: string[];
  /** Pages with any change in drawing instructions, including removed pages. */
  pages: number[];
  settings: string[];
}
export type AuthorResult<T> = { ok: true; value: T } | { ok: false; issue: AuthorIssue };
export interface AuthorRevision {
  source: "authored";
  revision: string;
  layout: AuthorLayout;
}
export interface AuthorPreview extends AuthorRevision {
  base: string;
  diff: AuthorDiff;
  /** A defensive copy of exactly the PDF that this operation would commit. */
  pdf: Uint8Array;
}
