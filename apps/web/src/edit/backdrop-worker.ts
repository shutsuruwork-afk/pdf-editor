// 行の字を除いたページのバイト列を作る手伝いの worker（画面の流れが、手の空いたときに起こす）。確かめた行の字
// （row-ink.ts）の下地：字の後ろに画像・図のある行は、行の字を除いたページを pdf.js で描いた画を、帯の背景にする。
// 文書の worker の文書には触らない：見えている画を描いたバイト列（保存と同じ書き直し）を捨てる写しとして開き、core の
// 行の編集（PageEditor.replace。ほかの字・図・画像は元のまま書く）で行の字をすべて消し、足した分だけを後ろに書く
// （PdfDocument.save）。編集の答え（文書の worker）を待たせないよう、別の流れで行う。
import { DocumentEditor, PdfDocument, loadPredefined, predefinedResources, type Vector } from "@pdf-editor/core";
import { lineQuad } from "./lines";

export interface BackdropRequest {
  readonly id: number;
  readonly data: Uint8Array;
  readonly page: number;
  /** 消す行の枠（lineQuad）と要素の数：写しを開き直して読んだ行のうち、これと同じ行の字を消す */
  readonly quad: readonly Vector[];
  readonly elements: number;
}

/** bytes は、行の字を除いたページのバイト列（作れなければ null） */
export interface BackdropAnswer {
  readonly id: number;
  readonly bytes: Uint8Array | null;
}

async function without({ data, page, quad, elements }: BackdropRequest): Promise<Uint8Array | null> {
  const doc = PdfDocument.load(data);
  if (doc.isEncrypted) return null;
  // 字を読む表（CMap）：文書の worker と同じく、要るものだけ（読んだ表は覚えてある）
  await loadPredefined(predefinedResources(doc));
  const editor = new DocumentEditor(doc);
  const p = editor.page(page);
  const index = p.lines.findIndex((l) => l.elements.length === elements && lineQuad(l).every(([x, y], i) => quad[i]?.[0] === x && quad[i]?.[1] === y));
  if (index < 0) return null;
  const result = p.replace(index, { from: 0, to: elements, text: "" }, { supplement: false });
  return result.changed ? doc.save() : null;
}

self.onmessage = (e: MessageEvent<BackdropRequest>) => {
  const { id } = e.data;
  without(e.data).then(
    (bytes) => self.postMessage({ id, bytes } satisfies BackdropAnswer, bytes ? [bytes.buffer as ArrayBuffer] : []),
    () => self.postMessage({ id, bytes: null } satisfies BackdropAnswer),
  );
};
