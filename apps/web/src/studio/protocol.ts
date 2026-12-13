import type {
  AuthorBatch, AuthorDraft, AuthorIssue, AuthorModel, AuthorMatch, AuthorPart, AuthorPreview, AuthorRevision, TypeStyle,
} from "@pdf-editor/core";

export type StudioInput =
  | { kind: "paper"; draft: AuthorDraft; art?: Blob }
  | { kind: "pdf"; file: File }
  | { kind: "json"; file: File };

export interface Snapshot extends AuthorRevision {
  model: AuthorModel;
  pdf: Uint8Array;
  roles?: Record<string, TypeStyle>;
  canUndo: boolean;
  canRedo: boolean;
}
export interface Candidate extends AuthorPreview {
  model: AuthorModel;
  ticket: number;
}
export type Visible = Snapshot | Candidate;
export interface Job {
  start: [StudioInput, Snapshot];
  find: [{ base: string; query: string }, AuthorMatch[]];
  preview: [{ batch: AuthorBatch; attachment?: { id: string; file: File } }, Candidate];
  commit: [{ base: string; ticket: number; acknowledge: boolean }, Snapshot];
  cancel: [{ ticket: number }, void];
  history: [{ direction: "undo" | "redo"; base: string }, Snapshot];
  export: [{ base: string; publish: boolean }, Uint8Array];
  verify: [{ base: string }, AuthorRevision];
}
export type Command = {
  [K in keyof Job]: { kind: K; id: number; body: Job[K][0] }
}[keyof Job];
export type Response = { id: number } & ({ ok: false; issue: AuthorIssue } | { ok: true; result: unknown });

export function problem(message: string, code = "studio", next = "入力内容を確認してください。"): AuthorIssue {
  return { code, message, severity: "reject", next };
}

export function toIssue(error: unknown): AuthorIssue {
  if (error && typeof error === "object" && "severity" in error && "code" in error &&
      "message" in error && typeof error.message === "string" && "next" in error) return error as AuthorIssue;
  return problem("処理を完了できませんでした。", "processing", "ファイルと入力を確認し、もう一度お試しください。");
}
export function locate(parts: readonly AuthorPart[], page: number, x: number, y: number) {
  return parts.find(p => p.fragments.some(b =>
    b.page === page && x >= b.x && y >= b.y && x < b.x+b.width && y < b.y+b.height));
}
