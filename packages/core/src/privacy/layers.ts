// §9.3.6、§9.4.3、§11.6。見えないことを、白い字・重なり・画面の外という推測で決めない。
// 字の形で切り抜く命令や、後から表示できるレイヤー、Type 3 の字形プログラムは別扱い。
import type { TextChar, PageText } from "../text/extract";
import type { RemovalLocation } from "./report";
import type { Scan } from "./graph";

export interface Changes {
  readonly omit: Set<number>;
  readonly sites: RemovalLocation[];
}

type Role = "invisible" | "transparent" | "visible" | "optional" | "clipping" | "uncertain-text";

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
  const positions = new Map<number, number>();
  let offset = 0;
  for (let i = start; i < end; i++) {
    positions.set(offset, i);
    offset += chars[i]!.text.length;
  }
  positions.set(offset, end);
  const indices: number[] = [];
  for (let at = joined.indexOf(text); at !== -1; at = joined.indexOf(text, at + text.length)) {
    const next = at + text.length;
    const a = positions.get(at);
    const b = positions.get(next);
    if (a === undefined || b === undefined || (at > 0 && !/\s/u.test(joined[at - 1]!)) ||
        (next < joined.length && !/\s/u.test(joined[next]!))) return null;
    for (let i = a; i < b; i++) indices.push(i);
  }
  return indices;
}

/** 同じ実行・行・役割の字を、Tj や TJ 内の文字列の境界を越えて調べる。 */
export function layers(scan: Scan, page: number, text: PageText, changes: Changes[]): void {
  const { chars, executions } = text;
  const { report, terms } = scan;
  const detected = new Set<number>();
  for (let first = 0; first < chars.length;) {
    const initial = chars[first]!;
    const { execution, segment } = initial.run;
    const mode = role(initial);
    let end = first + 1;
    while (end < chars.length) {
      const c = chars[end]!;
      if (c.run.execution !== execution || c.run.segment !== segment || role(c) !== mode) break;
      end++;
    }
    const executionInfo = executions[execution]!;
    const area = executionInfo.fromAnnotation ? "appearance" : "text";
    const site: RemovalLocation = { area, page, object: executionInfo.form?.num ?? scan.pages[page]!.ref?.num };
    const group = chars.slice(first, end);
    const uncertain = group.some(c => !c.text || c.text.includes("\ufffd") || c.font.problems.length > 0);
    if (uncertain) report.add("uncertain-text", site);
    const joined = group.map(c => c.text).join("");
    for (const { target, kind } of terms.matches(joined)) {
      detected.add(target);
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
        const indices = kind === "variant" ? null : wholeWords(chars, first, end, joined, terms.entriesByIndex.get(target)!);
        if (indices?.length) {
          const change = changes[execution]!;
          for (const i of indices) change.omit.add(i);
          change.sites.push(at);
        } else report.add(kind === "variant" ? "variant" : "partial", at);
      }
    }
    first = end;
  }
  // 別の行や実行をまたぐものは、描画順だけでは同じ語か決められない。黙って無視しない。
  for (const { target } of terms.matches(chars.map(c => c.text).join(""))) {
    if (!detected.has(target)) report.add("uncertain-text", { area: "text", page, target });
  }
}
