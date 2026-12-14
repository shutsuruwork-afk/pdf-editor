// §9.3.6、§9.4.3、§11.6。見えないことを、白い字・重なり・画面の外という推測で決めない。
// 字の形で切り抜く命令や、後から表示できるレイヤー、Type 3 の字形プログラムは別扱い。
import { bidiClass, bidiClassIndex } from "../text/bidi";
import type { TextChar, PageText } from "../text/extract";
import { occurrences, type RemovalLocation } from "./report";
import type { Scan } from "./graph";

export interface Changes {
  readonly omit: Set<number>;
  readonly sites: RemovalLocation[];
}

type Role = "invisible" | "transparent" | "visible" | "optional" | "clipping" | "uncertain-text";

// 文字の描画順と読む順とが異なる場合がある。順序の決まらない層は削除を確定しない。
const direction = new Set((["R", "AL", "RLO", "LRO", "RLE", "LRE", "RLI", "LRI", "FSI"] as const).map(bidiClassIndex));
function uncertainOrder(text: string): boolean {
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0x590 && direction.has(bidiClass(cp))) return true;
  }
  return false;
}

// 同じ TJ に入ったものが隣の欄まで飛ぶ場合がある。通常の字詰めを超える変位（小さい方の
// 字の 1/4 以上）は1語と決めない。区切ったために漏れる候補は最後の照合で拾う。
function apart(a: TextChar, b: TextChar): boolean {
  const [ux, uy, vx, vy, x, y] = a.matrix;
  const em = Math.min(Math.hypot(ux, uy), Math.hypot(vx, vy),
    Math.hypot(b.matrix[0], b.matrix[1]), Math.hypot(b.matrix[2], b.matrix[3]));
  const gap = Math.hypot(x + a.advance[0] - b.matrix[4], y + a.advance[1] - b.matrix[5]);
  return !(gap < em / 4);
}

function role(c: TextChar): Role {
  if (c.font.kind === "Type3") return "uncertain-text";
  const tr = c.renderMode;
  if (tr === 3) return "invisible";
  if (tr === 7) return "clipping";
  if (tr < 0 || tr > 7 || !Number.isInteger(tr)) return "uncertain-text";
  const transparent = (tr % 4 === 1 || c.fillAlpha === 0) && (tr % 4 === 0 || c.strokeAlpha === 0);
  if (transparent) return tr >= 4 ? "clipping" : "transparent";
  if (c.hidden) return "optional";
  return "visible";
}

/**
 * 字と文字は1対1ではない。前後が空白か端で、両端とも字の境目である一致だけを自動で扱う。
 * 合字の一部、別の語の一部、Unicode の正規化や空白の除去で初めて合う場合は知らせるだけ。
 */
function wholeWords(chars: readonly TextChar[], start: number, end: number, joined: string, text: string): number[] | null {
  // 一致を前から辿れば境目も一度ずつ通る。削除候補の文ごとに全文字分の索引を作らない。
  let index = start, offset = 0;
  const indices: number[] = [];
  for (let at = joined.indexOf(text); at !== -1; at = joined.indexOf(text, at + text.length)) {
    const next = at + text.length;
    if ((at > 0 && !/\s/u.test(joined[at - 1]!)) || (next < joined.length && !/\s/u.test(joined[next]!))) return null;
    while (index < end && offset < at) offset += chars[index++]!.text.length;
    if (offset !== at) return null;
    while (index < end && offset < next) {
      indices.push(index);
      offset += chars[index++]!.text.length;
    }
    if (offset !== next) return null;
  }
  return indices;
}

/** 同じ実行・行・役割の字を、Tj や TJ 内の文字列の境界を越えて調べる。 */
export function layers(scan: Scan, page: number, text: PageText, changes: Map<number, Changes>): void {
  const { chars, executions } = text;
  const { report, terms } = scan;
  const detected = new Map<number, number>();
  for (let first = 0; first < chars.length;) {
    const initial = chars[first]!;
    const { execution, segment } = initial.run;
    const mode = role(initial);
    let end = first + 1;
    while (end < chars.length) {
      const c = chars[end]!;
      if (c.run.execution !== execution || c.run.segment !== segment || role(c) !== mode) break;
      // 空白を文字でなく TJ の送りで置いた本文もある。離れていたら自動消去は避けるが、
      // 見える字の候補を利用者へ知らせるときは、そのために候補を落としてはならない。
      if ((mode === "invisible" || mode === "transparent") && apart(chars[end - 1]!, c)) break;
      end++;
    }
    const executionInfo = executions[execution]!;
    const area = executionInfo.fromAnnotation ? "appearance" : "text";
    const site: RemovalLocation = { area, page, object: executionInfo.form?.num ?? scan.pages[page]!.ref?.num };
    const group = chars.slice(first, end);
    const joined = group.map(c => c.text).join("");
    const uncertain = uncertainOrder(joined) ||
      group.some(c => !c.text || c.text.includes("\ufffd") || c.font.problems.length > 0);
    if (uncertain) report.add("uncertain-text", site);
    for (const { target, kind } of terms.matches(joined)) {
      const wanted = terms.entriesByIndex.get(target)!;
      detected.set(target, (detected.get(target) ?? 0) + occurrences(joined, wanted));
      const at = { ...site, target };
      if (mode === "visible" || mode === "optional") {
        report.add("visible", at);
        if (mode === "optional") report.add("unsupported", at);
      } else if (mode === "clipping" || mode === "uncertain-text") {
        report.add(mode, at);
      } else if (uncertain || executionInfo.fromAnnotation ||
          (mode === "transparent" && (scan.knockout || group.some(c => c.run.mask)))) {
        report.add("unsupported", at);
      } else {
        const indices = kind === "variant" ? null : wholeWords(chars, first, end, joined, wanted);
        if (indices?.length) {
          let change = changes.get(execution);
          if (!change) {
            change = { omit: new Set(), sites: [] };
            changes.set(execution, change);
          }
          for (const i of indices) change.omit.add(i);
          change.sites.push(at);
        } else {
          // 同じ操作列で「文」と「文中の一部」をともに消した場合。全グリフを取り除く
          // 完全一致に含まれる分は、ここにだけ残る部分一致ではない。別の一致や共有先、
          // 実際に取り除けなかった値は、元のまま個々の検査と書き直し後の再検査にかける。
          const covered = kind !== "exact" && terms.byText.has(joined) &&
            wholeWords(chars, first, end, joined, joined)?.length === group.length;
          if (!covered) report.add(kind === "variant" ? "variant" : "partial", at);
        }
      }
    }
    first = end;
  }
  // 別の行や実行をまたぐものは、描画順だけでは同じ語か決められない。黙って無視しない。
  const all = chars.map(c => c.text).join("");
  for (const { target } of terms.matches(all)) {
    const count = detected.get(target) ?? 0;
    if (!count || occurrences(all, terms.entriesByIndex.get(target)!) > count) {
      report.add("uncertain-text", { area: "text", page, target });
    }
  }
}
