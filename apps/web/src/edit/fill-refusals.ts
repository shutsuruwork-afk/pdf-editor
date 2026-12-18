// 記入欄に入れられない理由（core の FillRefusal）を言う言葉：人への知らせ（EditSession.fill）と、AI への答え（tab-bridge.tsx。
// AI には次の手を足す）が同じ文で言う。画面の流れでも読むので、core の重い部分を引き込まない（型だけ）
import type { FillRefusal } from "@pdf-editor/core";

export const FILL_REFUSED: Record<FillRefusal, string> = {
  missing: "その欄は見つかりませんでした。",
  readonly: "この欄は読み取り専用です。",
  "signature-field": "署名欄には、ここでは入れられません。",
  button: "押しボタンには値がありません。",
  permission: "この文書の権限では、欄への記入が許されていません。",
  xfa: "この書式は動的な XFA フォームのため、欄に入れても表示が変わりません。",
  value: "この欄には、その形の値は入れられません。",
  option: "選べる値にありません。",
  length: "欄の字数の上限を超えています。",
  lines: "1行の欄には改行を入れられません。",
  font: "欄の書体で書けない字があります。",
  appearance: "この欄の見た目を作れませんでした。",
};

/** 人への知らせ：書けない字は、その字を添える */
export function fillRefused(reason: FillRefusal, detail?: string): string {
  return reason === "font" && detail ? `欄の書体で書けない字があります：「${detail}」` : FILL_REFUSED[reason];
}
