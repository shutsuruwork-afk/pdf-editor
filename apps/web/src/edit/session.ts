// 編集の状態：どの行のどこにキャレット（選択）があるか、取り消しの履歴、利用者への知らせ。
// 文字の書き換えそのもの（どの命令をどう書き直すか・段落をどう組み直すか）は core の DocumentEditor が行う。
// ここは操作を編集に結ぶだけ。
import { DocumentEditor, EditError, FillError, captionOf, checkSignatures, type FieldValue, type FillRefusal, type FormField, type FormReading, docMdpLevel, isSigned, PLAIN_MARGIN, PageEditor, PdfError, textSpacePath, type EditResult, type EditableLine, type LineLock, type PageText, type PdfDocument, type Position, type ReflowProblem, offsetOf, positionAt, type SimilarFit, type SimilarFontFile, type SimilarSamples, type SimilarSignature, type Vector, bestFit } from "@pdf-editor/core";
import { fillRefused } from "./fill-refusals";
import { exactColor } from "./color";
import { changedPart, findIn, matchesOf, lineEndHyphens, lineKey, lineQuad, lineString, ordered, plainMap, plainText, samePosition } from "./lines";
import { navDrag, navLine, navMove, navParagraph, navPress, navToEdge, wordEdge, type Nav } from "./navigate";

// 行の形・選択の小さな関数は lines.ts（画面の流れでも使う）
export { lineKey, lineQuad, ordered };
import similarFonts from "./similar-fonts.json";
import { timed } from "../perf";

// Type 3 にも同梱書体から字形を足せる。パソコンで探す書体名（wantedFonts）の有無とは別。
function hasType3(page: PageEditor | null, line: number): boolean {
  return page?.lines[line]?.line.chars.some((i) => !!page.text.chars[i]?.font.type3) ?? false;
}

/**
 * 選択。anchor（動かない側）・focus（キャレットのある側）は、行と、その行の要素の境目の番号（同じならキャレット）。
 * 行をまたいでよい（同じページの中）。行の終わり（行の切れ目の前）と次の行の始まり（切れ目の後ろ）は、別の位置
 */
export interface Selection {
  readonly page: number;
  readonly anchor: Position;
  readonly focus: Position;
}

/** 切り取りで、もうクリップボードに置いた字と、その版・選択。違う版や別の選択を消さないために送る */
export interface CutSource {
  readonly revision: number;
  readonly selection: Selection;
  readonly text: string;
}

/** 字のない所のキャレット（字のない行は文書に書けないので、行のモデルにはない。点で描く） */
export interface Ghost {
  readonly page: number;
  /** キャレットの上端と下端（ユーザー空間） */
  readonly top: Vector;
  readonly bottom: Vector;
}

export interface Notice {
  readonly text: string;
  /** 同じ文面でも、出すたびに変わる番号 */
  readonly id: number;
  /** 小さく知らせるもの（できたことの説明。できなかったことの知らせは undefined） */
  readonly tone?: "info";
}

/**
 * 即時の映し：編集したばかりの行。画面のページの画（pdf.js）は描き直しが届くまで前の版のままなので、そのあいだ、
 * ページの画の写しに、編集の順に「前の字を消す・後ろへ送ったかたまりを移す」を当て、今の版の変わった行の字形を
 * 上に描いて見せる（echo.ts・PageOverlay）。ページの画がどの版まで届いていても合うように、行と操作に版を持つ。
 */
export interface Echo {
  readonly page: number;
  /** 続けて編集し始める前の版。ページの画がこれより古いあいだは、映さない（画と、ここに持つ行の形が合わない） */
  readonly since: number;
  /**
   * 今の版の行のうち、続けて編集している間に形の変わったもの（lineKey）と、今の形になった版：ページの画がその版より
   * 古ければ、字形を描く。ここにない行は、始める前からページの画にある（かたまりごと移っただけの行も）
   */
  readonly fresh: ReadonlyMap<string, number>;
  /**
   * 編集で変わった・なくなった行の、前の字（画から消すもの）。born はその形になった版、revision はその形でなくなった版：
   * ページの画が、その間の版のときにだけ消す。glyphs は字形の輪郭（ユーザー空間。lineGlyphs。字形の分からない字が
   * あれば null）で、quad は行の枠（ユーザー空間の4点、字の大きさの分だけ広げたもの）。字形があれば字形だけを消し
   * （すぐそばの罫線や図を消さない）、なければ枠ごと消す
   */
  readonly covers: readonly EchoCover[];
  /**
   * 編集で後ろへ送ったかたまり（EditResult.moved）と、その編集でなった版：その編集の前の位置の矩形（ユーザー空間の
   * 4点）の中の画を、by だけ移す。矩形の中に見えるものは、すべて同じだけ動いている
   */
  readonly moves: readonly EchoMove[];
  /**
   * 編集で、字と一緒に動いた見える飾り（下線・取り消し線・地の色。EditResult.decorated）と、その編集でなった版：
   * その編集の前の範囲（from）を周りの色で埋め、後の範囲（to）を飾りの色で塗る。同じ所に残る部分は、入れない。
   * 同じ編集の飾りは、描いた順（下から上）
   */
  readonly marks: readonly EchoMark[];
}

export interface EchoMark {
  readonly revision: number;
  /** ユーザー空間の四角（4点） */
  readonly from: readonly (readonly Vector[])[];
  /** from の四角ごとの、周りの色だけが見える所（core の DecoratedShape.paper）：その画素の色で、前の範囲を埋める */
  readonly paper: readonly (readonly Vector[])[];
  readonly to: readonly (readonly Vector[])[];
  readonly color: { readonly space: string; readonly values: readonly number[] };
  /** 段落の字より後に描かれている（字の上に重なる） */
  readonly over: boolean;
  /** 線で描いている（塗りでない） */
  readonly line: boolean;
}

export interface EchoCover {
  readonly born: number;
  readonly revision: number;
  readonly quad: readonly Vector[];
  readonly glyphs: readonly (readonly number[])[] | null;
}

export interface EchoMove {
  readonly revision: number;
  readonly quad: readonly Vector[];
  readonly by: Vector;
  /**
   * 伸ばした・縮めた図形（表の欄・枠）の下の部分を含むかたまり（core の MovedBlock.stretch）：伸ばしたなら、動いた跡に、
   * from の帯（送る前のページの画の中の四角）を横切る1行が続く。縮めたなら、かたまりの先にあった画が続く
   */
  readonly stretch?: { readonly longer: boolean; readonly from: readonly (readonly [Vector, Vector, Vector, Vector])[] | null };
}

/** これより多くの行を消すことになったら、映さずに描き直しを待つ（打つたびの手間が、行の数だけ増える） */
const MAX_COVERS = 256;

export interface Snapshot {
  /** 文書の版（変わるたびに増える） */
  readonly revision: number;
  /**
   * 文書の中身が同じ版：取り消し・やり直しで前の中身にそっくり戻ったら、その中身が初めて表れた版（ほかは revision と
   * 同じ）。同じ値の版は、書き直したバイト列が（ID の後ろ半分のほか）同じで、同じ紙面に描ける（画面が、前に描いた
   * ページの画をすぐ見せるのに使う）
   */
  readonly content: number;
  /**
   * 取り消す・やり直すと戻る中身の版（content）。戻る中身を前に見せたことがなければ（戻せない・中身が分からない）null。
   * 画面は、取り消す前に、その中身で前に描いた画を見せる（worker の答えが違えば、すぐ外す）
   */
  readonly undoContent: number | null;
  readonly redoContent: number | null;
  /**
   * 画面の流れが、取り消し・やり直しの答えを待たずに見せている、戻る先の中身の版（undoContent・redoContent）。worker の
   * 送る状態にはない
   */
  readonly foreseen?: number;
  readonly selection: Selection | null;
  readonly ghost: Ghost | null;
  readonly notice: Notice | null;
  /** 作成者が本文のコピーを禁じた。変えてよいかどうかとは別。 */
  readonly copyRestricted?: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  /** 保存していない変更があるか */
  readonly dirty: boolean;
  /** 即時の映し（取り消し・やり直しのあとは null：描き直しを待つ） */
  readonly echo: Echo | null;
  /**
   * 画面の流れが、worker の答えを待たずに映している打鍵の数（predict.ts。映しと選択は予測のもの）。worker の送る
   * 状態にはない
   */
  readonly predicted?: number;
  /**
   * 電子署名か時刻印のある文書（なければ undefined）。直して保存すると、署名は検証できなくなる（docs/decisions.md 2026-12-15）。
   * locked：署名した人が変更を禁じた（表示のみ）。asking：編集しようとしたので、署名が無効になると確かめるのを待っている。
   * accepted：確かめて、編集を始めた（保存は元のファイルに上書きせず、別名にする）
   */
  readonly signature?: { readonly locked: boolean; readonly asking: boolean; readonly accepted: boolean; readonly for?: string };
  /** つないだ AI の提案（反映を待つ直し。文書には書いていない）。なければ undefined */
  readonly proposals?: readonly Proposal[];
  /**
   * 開いたときに確かめた署名・時刻印の状態（core の checkSignatures）。broken：署名のあとでファイルが書き換えられて
   * いる。added：署名した版のあとに追記がある（署名した版は保たれている）
   */
  readonly signatureCheck?: "broken" | "added";
  /**
   * 文書の記入欄（core の readForm。版ごとに1つの配列：同じ版なら同じもの）。欄がなければ undefined。紙面に、欄を押して
   * 入れる口を置くのに使う（PageOverlay）
   */
  readonly form?: readonly FormField[];
}

/**
 * つないだ AI の提案の1か所：page（0 から）の字の find の occurrence 番目を replace に。at は今の文書で当たる所（行の境目）。
 * 前の提案を当てた後でないと見つからない・字の途中なら null
 */
export type Proposal = TextProposal | FieldProposal;

export interface TextProposal {
  readonly kind: "text";
  readonly id: number;
  /** 同じ依頼の提案は同じ番号（まとめて反映・捨てる） */
  readonly request: number;
  /** 提案した AI の名乗った名前 */
  readonly by: string;
  readonly page: number;
  readonly find: string;
  readonly replace: string;
  readonly occurrence?: number;
  /** find と replace の、頭と終わりの同じ字の数（見せる・印を付けるのは、その間の変わる所。lines.ts の changedPart） */
  readonly head: number;
  readonly tail: number;
  /** 今の文書で、変わる所の当たる所（行の境目）。字だけを足す直しは from と to が同じ */
  readonly at: { readonly from: Position; readonly to: Position } | null;
}

/**
 * つないだ AI の提案の1か所：記入欄 field に value を入れる。at は今の文書の欄の最初の場所（ページ 0 から・矩形。ユーザー
 * 空間）。欄がなくなった・入れられなくなったら null。shown・was は、一覧に見せる入れる値と今の値（文字列にしたもの）
 */
export interface FieldProposal {
  readonly kind: "field";
  readonly id: number;
  readonly request: number;
  readonly by: string;
  readonly field: string;
  readonly value: FieldValue;
  readonly label: string | null;
  readonly shown: string;
  readonly was: string;
  readonly at: { readonly page: number; readonly rect: readonly [number, number, number, number] } | null;
}

/** AI の直しの1か所：ページの字の置き換えか、記入欄に値を入れること（tab-bridge.tsx の tab_edit・tab_fill） */
export type AiChange = { readonly page: number; readonly find: string; readonly replace: string; readonly occurrence?: number } | { readonly field: string; readonly value: FieldValue };
/**
 * 部品の名前で指す直し：ページ page（0 から）の part 番目（0 から。pageParts の並び）の段落の中の find（なければ段落の文の
 * 全体。頭と終わりの空白は残す）を replace に。名前は版ごと（resolveParts）
 */
export type AiPartChange = { readonly page: number; readonly part: number; readonly find?: string; readonly occurrence?: number; readonly replace: string };

/** 欄の値を、人と AI に見せる文字にする（チェック：✓・空。ラジオ・選択：表示名） */
export function fieldText(f: FormField, value: FormField["value"] | FieldValue = f.value): string {
  if (typeof value === "boolean") return value ? "✓" : "";
  const label = (v: string) => f.options?.find((o) => o.value === v)?.label ?? v;
  if (Array.isArray(value)) return value.map(label).join(", ");
  return value === null ? "" : label(value as string);
}

/** 記入欄に入れた結果（EditSession.fill） */
export type FillOutcome =
  | { readonly status: "filled" | "same"; readonly field: FormField }
  | { readonly status: "refused"; readonly reason: FillRefusal; readonly detail?: string }
  /**
   * 署名のある文書：人が確かめるのを待つ（確かめたら入れる）・前の復旧用コピーを消せなかった・欄の書体にない字を補う
   * 書体を取り寄せてから入れる（sent。入れたか断ったかは、busy が済んでから版と知らせで）
   */
  | { readonly status: "held" | "recovery" | "sent" };

/**
 * 1つの直しで、組み直しが何をしたか（core の EditResult から、AI が次の手を決めるのに要るものだけ）：段落に足した行の数・
 * 後ろに続くものを下へ送った長さ（pt）・似た書体で形を合わせて補った字・ほかから字形を取り寄せた字・一緒に動かした飾りの数・
 * 動かしきれずに元の所に残した飾りの数
 */
export interface EditEffect {
  readonly linesAdded?: number;
  readonly pushedDown?: number;
  readonly similarGlyphs?: string;
  readonly suppliedGlyphs?: string;
  readonly decorationsMoved?: number;
  readonly decorationsLeft?: number;
  /** 記入欄：入れた値のうち、欄に収まらず紙面に描かれない字（値には入っている。下にはみ出た行・幅からはみ出た字） */
  readonly hiddenText?: string;
}

/** ページの段落ごとの最初と最後の行（読む順）：部品（pageParts）の並びと名前の番号 */
function paragraphLines(page: PageEditor): (readonly [number, number])[] {
  return page.paragraphs.map((rows) => [Math.min(...rows), Math.max(...rows)] as const).sort((a, b) => a[0] - b[0]);
}

function effectOf(r: EditResult): EditEffect | null {
  const similar = [...new Set((r.similar ?? []).map((u) => u.char))].join("");
  const supplied = (r.supplied ?? []).filter((c) => !similar.includes(c)).join("");
  const e: EditEffect = {
    ...((r.added ?? 0) > 0 && { linesAdded: r.added }),
    ...((r.sent ?? 0) > 0.01 && { pushedDown: Math.round(r.sent! * 10) / 10 }),
    ...(similar && { similarGlyphs: similar }),
    ...(supplied && { suppliedGlyphs: supplied }),
    ...((r.decorated?.length ?? 0) > 0 && { decorationsMoved: r.decorated!.length }),
    ...((r.left ?? 0) > 0 && { decorationsLeft: r.left }),
  };
  return Object.keys(e).length > 0 ? e : null;
}

/** 提案の行方：まだ帳面にある・人が反映した・人が捨てた・AI が取り下げた */
export type ProposalState = "pending" | "applied" | "dropped" | "withdrawn";

/** 署名した人が変更を禁じた文書（DocMDP の段階 1） */
export const SIGNATURE_LOCKED = "署名した人が変更を禁じているため、表示のみです。";
/** 署名のあとで書き換えられた文書 */
export const SIGNATURE_BROKEN = "この文書は、電子署名（または時刻印）のあとで書き換えられています。署名はもう有効ではありません。";
/** 署名した版のあとに追記がある文書 */
export const SIGNATURE_ADDED = "この文書には、署名のあとに追記があります。署名した時点の版は保たれています。";

/** 字のない所のキャレットで、次に打つ字をどこへ入れるか */
type Pending =
  /** 段落の終わりに続く空の段落（改行で作った）：anchor（最後の字の終わり）に、その数の改行を付けて入れる */
  | { readonly kind: "open"; readonly page: number; readonly anchor: Position; readonly open: number }
  /** 字をすべて消した段落：消したことを取り消して、消した範囲（from 〜 to）を置き換える */
  | { readonly kind: "emptied"; readonly page: number; readonly from: Position; readonly to: Position };

interface Step {
  readonly before: Selection | null;
  readonly after: Selection | null;
  readonly ghost: Ghost | null;
  readonly pending: Pending | null;
}

const LOCKED: Record<LineLock, string> = {
  annotation: "注釈やフォームの欄の文字は、まだ編集できません。",
  invisible: "見えない文字（スキャンした画像に重ねた文字認識の層など）は編集できません。",
  direction: "1字ずつ置いて並べた文字（縦に積んだ横書きの字など）は、まだ編集できません。",
  bidi: "右から左に書く文字（アラビア文字・ヘブライ文字など）は、まだ編集できません。",
  metrics: "この文字は、書体の字幅が文書から分からない（書かれていないか、字の並べ方と合っていない）ため、編集できません。",
  container: "この行は文書の中の複数の部品にまたがっているため、まだ編集できません。",
  damaged: "この部分はデータが壊れていて読み方が確かでないため、編集できません（書き換えると、ほかの閲覧ソフトでの見え方が変わるおそれがあります）。",
  incomplete: "このページは文字が多く、最後まで読めなかったため、編集できません。",
  restricted: "この文書は、作成者が変更を禁止しているため編集できません。",
  license: "この行の書体は、ライセンスで編集が禁じられているため、直せません。",
};

/** 段落として組み直せない理由（行の中の文字は、行を伸び縮みさせて書き換えられる） */
const REFUSED: Record<Exclude<ReflowProblem, "decor">, string> = {
  locked: "この段落には編集できない行があるため",
  container: "この段落は文書の中の複数の部品にまたがっているため",
  direction: "この段落は行の向きがそろっていないため",
  clip: "この段落は行ごとに切り抜いて描かれているため",
  size: "字の大きさの違う段落（見出し・柱と本文など）どうしはつなげないため",
};
/** 字に付いた書き込み（外観を作り直せない注釈）を、字と一緒に動かせない（EditResult.refused の "decor"） */
const DECOR = "文字に付いた書き込み（下線などの注釈）を、文字と一緒に動かせないため、編集しませんでした。";

const CANNOT = "この箇所は、ほかを変えずに書き換えることができないため、編集しませんでした。";
/** 後ろに続くものを、送りきれない理由（足した行が、下のものに重なるとき） */
const HELD: Record<NonNullable<EditResult["held"]>, string> = {
  page: "後ろに続くものを、ページの下の端より先へは送れません",
  container: "後ろに続くものを、伸ばせない囲み（曲線の枠・画像）や切り抜きの外へは送れません",
  pinned: "ページ番号や柱など、どのページにも同じ所にあるものは動かしません",
  held: "下にあるものが隣の段とつながっている（送ると、隣の段の行と1つの行に並ぶ）ため、送れません",
  annotation: "段落から下の行にまたがる注釈（蛍光ペンなど）や、動かせない種類の注釈があるため、送れません",
  fixed: "段落の脇から下へ続く、伸ばせない図（斜めの線・曲線）や、位置を変えられない図があるため、送れません",
  unwritable: "この文書の文字の描き方では、後ろに続く行を送れません",
};
/** 入れた字が、行を囲む枠（切り抜き）の外へ出て紙面に見えない（EditResult.refused の "hidden"） */
const HIDDEN = "この行は決まった枠の中だけに描かれる作りで、入れた文字が枠の外に出て紙面に見えなくなるため、編集しませんでした（見えない文字が保存されないように）。";
/**
 * 断った編集の知らせ（EditResult.refused）。"room" は、行が増えて、足した行が収まらない：下のものに重なる（後ろを
 * 送りきれない理由を添える）か、ページの外に出る。収まらない編集は、文書を変えずに断る（ユーザーの決定：
 * docs/decisions.md の「収まらない編集は断る」）。ほかは、段落として組み直せない理由
 */
const refused = (result: EditResult): string => {
  if (result.refused === "hidden") return HIDDEN;
  if (result.refused === "decor") return DECOR;
  if (result.refused !== "room") return `${REFUSED[result.refused as Exclude<ReflowProblem, "decor">]}、改行や行をまたぐ編集はできません（行の中の文字は書き換えられます）。`;
  if (result.overlap) return `行が増えると、下にある文字や図に重なるため、編集しませんでした${result.held ? `（${HELD[result.held]}）` : ""}。`;
  return "行が増えると、ページの外にはみ出すため、編集しませんでした。";
};

/** 字に付いた飾りを、字と一緒に動かしきれなかったときの知らせ（EditResult.left） */
const LEFT = "文字に付いた下線や書き込みのうち、文字と一緒に動かせないものがありました（元の位置に残るか、続いた文字の一部だけに付きます）。";


/** 行の中ほどの点（ユーザー空間） */
function lineCenter(line: EditableLine): Vector {
  return PageEditor.point(line, (line.stops[0]! + line.stops[line.stops.length - 1]!) / 2, line.baseline - (line.ascent - line.descent) / 2);
}

/** 点 p が、四角形 quad（順に並んだ4点）の中にあるか */
function insideQuad(quad: readonly Vector[], p: Vector): boolean {
  let sign = 0;
  for (let i = 0; i < quad.length; i++) {
    const [a, b] = [quad[i]!, quad[(i + 1) % quad.length]!];
    const cross = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
    if (cross === 0) continue;
    if (sign !== 0 && Math.sign(cross) !== sign) return false;
    sign = Math.sign(cross);
  }
  return true;
}

/** 行の位置が同じとみなす差（ユーザー空間）。読み直した数の最後の桁の違いより十分に大きく、行の間隔より十分に小さい */
const SAME_PLACE = 0.01;

/**
 * 行の字形の輪郭（ユーザー空間。輪郭ごとに [x0, y0, 種類, …] の数の並び：種類 1 は線で x y、2 は3次の曲線で x1 y1 x2 y2 x y）。
 * 見えない字は含めない。字形の分からない字があれば null
 */
export function lineGlyphs(text: PageText, line: EditableLine): number[][] | null {
  const out: number[][] = [];
  for (const element of line.elements) {
    if (element.kind !== "cell") continue;
    for (const i of element.chars) {
      const ch = text.chars[i]!;
      if (ch.hidden || ch.renderMode === 3 || ch.renderMode === 7) continue;
      const path = textSpacePath(ch.font, ch.glyph, "glyf");
      if (!path) {
        if (ch.text.trim() === "") continue;
        return null;
      }
      const [a, b, c, d, e, f] = ch.matrix;
      const at = (x: number, y: number) => [a * x + c * y + e, b * x + d * y + f];
      let contour: number[] | null = null;
      for (const s of path) {
        if (s.op === "move") {
          contour = [...at(s.x, s.y)];
          out.push(contour);
        } else if (contour && s.op === "line") contour.push(1, ...at(s.x, s.y));
        else if (contour && s.op === "curve") contour.push(2, ...at(s.x1, s.y1), ...at(s.x2, s.y2), ...at(s.x, s.y));
      }
    }
  }
  return out;
}


const same = samePosition;
const caretAt = (page: number, at: Position): Selection => ({ page, anchor: at, focus: at });

/** 復旧用コピーを消せなかった（編集は戻した） */
class RecoveryCommitFailure extends Error {}

export class EditSession {
  readonly editor: DocumentEditor;
  private snapshot: Snapshot;
  private readonly listeners = new Set<() => void>();
  private readonly done: Step[] = [];
  private readonly undone: Step[] = [];
  private notices = 0;
  /** パソコンのフォントを探した書体の名前（同じ名前で何度も探さない） */
  private readonly asked = new Set<string>();
  /**
   * 書体にない字を、同梱の似た書体から形を合わせて補うか（ユーザーが切れる。既定は補う）。この文書で初めて補ったときだけ、
   * 小さく知らせる（toldSimilar）。
   * 同じ書体（文書の中・パソコン）があれば、そちらが先
   */
  similar = true;
  /**
   * 似た書体の合わせ方を、別の流れで求める（core の fitSimilar。worker.ts が手伝いの worker を渡す）。なければ、
   * 書体にない字の1字目で合わせる（従来どおり）
   */
  fitAhead: ((samples: SimilarSamples, fonts: readonly SimilarFontFile[]) => Promise<SimilarFit | null | undefined>) | null = null;
  /** 読み込んだ同梱の書体の id */
  private readonly loaded = new Set<string>();
  /** 読み込んだ同梱の書体の土台のファイル（id ごと。別の流れで合わせるのに渡す） */
  private readonly bases = new Map<string, SimilarFontFile>();
  /** 別の流れで合わせている頼み（同じ頼みを2度出さない） */
  private readonly fitting = new Set<string>();
  /** この文書で、似た書体で補ったことを知らせた（知らせるのは、文書ごとに初めの1回だけ：ユーザーの判断 2026-12-15） */
  private toldSimilar = false;
  /** 最後の編集の、注意（設計の三つの重さの「認めれば通る」。今は字に付いた飾りを動かしきれなかったこと）。なければ null */
  private caution: string | null = null;
  /** 最後の編集で、組み直しが何をしたか（AI に返す。設計 §6「どの答えにも差分と注意を」） */
  private effect: EditEffect | null = null;
  /**
   * 続けて打っている・消している途中：次の同じ操作が、この選択（前の操作の結果そのもの）から始まるなら、
   * 取り消しの同じ単位にまとめる。語の区切り（空白のあとの字）で改める。
   */
  private run: { kind: "type" | "erase"; at: Selection; space: boolean } | null = null;
  /** 字のない所にキャレットがある（snapshot.ghost に描いている）とき、次に打つ字の入れ方 */
  private pending: Pending | null = null;
  /** 署名が無効になると確かめるのを待っている操作（確かめたら、そのまま行う） */
  private held: (() => void) | null = null;
  /** 署名の中身の一致を確かめた（verifySignatures） */
  private verified = false;
  /**
   * 書体にない字で断られた編集の、字形を取り寄せて、やり直す（か、入れられないと知らせる）まで。その間に次の操作を
   * 行うと、やり直す前に版が進み、打った字が消える：worker は、その間に届いた操作を、これが済んでから届いた順に行う
   */
  private supplying: Promise<void> | null = null;

  /** 字形を取り寄せている途中なら、やり直し（知らせ）までを待つもの */
  get busy(): Promise<void> | null {
    return this.supplying;
  }

  constructor(readonly doc: PdfDocument) {
    this.editor = new DocumentEditor(doc);
    // 目録の JSON は、書体ごとに持つ字が違う（和文の書体だけがかなを持つ）：字ごとの値の表として渡す
    this.editor.setSimilarIndex(similarFonts.fonts as readonly SimilarSignature[]);
    // 変更を禁じた文書・編集を禁じた書体を含む文書は、開いたときに知らせる（字を押してから知るのでなく）。書体の
    // ときは、その書体の字の行だけを直せない（ユーザーの判断。docs/decisions.md 2026-12-08）
    const font = this.editor.license;
    // 署名・時刻印のある文書は、編集しようとしたときに確かめる（決め方は core の isSigned。書き足し・個人情報の消去・
    // 作成機能と同じ規則）。署名した時点のバイト列のままかは、開いたあとで確かめる（verifySignatures。ファイル全体の
    // 要約値を計算するので、最初の表示を待たせない）
    const signature = isSigned(doc) ? { locked: docMdpLevel(doc) === 1, asking: false, accepted: false } : undefined;
    const notice = !doc.mayModify
      ? this.say(LOCKED.restricted)
      : signature?.locked
      ? this.say(SIGNATURE_LOCKED)
      : font
        ? this.say(`この文書には、ライセンスで編集を禁じた書体（${font.name || "名前のない書体"}）があります。その書体の字の行は直せません。`, "info")
        : null;
    this.savedPoint = this.editor.contentPoint;
    this.snapshot = { revision: 0, content: this.contentOf(), ...this.formOf(), ...this.restores(), selection: null, ghost: null, notice, canUndo: false, canRedo: false, dirty: false, echo: null, ...(!doc.mayCopy && { copyRestricted: true }), ...(signature ? { signature } : {}) };
  }

  /**
   * 文書の中身の印（core の contentPoint。取り消し・やり直しで戻ると同じもの）ごとの、その中身が初めて表れた版。履歴は
   * core に一つ：ここは点に版を添えるだけ（取り消しの単位を持たない）
   */
  private readonly contents = new WeakMap<object, number>();

  /** 開いた・保存したときの中身の印（core の contentPoint）。分からなければ null */
  private savedPoint: object | null = null;

  /**
   * 取り消し・やり直しの後に、保存していない変更があるか：中身が、開いた・保存したときの中身そのままに戻っていれば、ない
   * （AI が依頼をすべて取り消した後に、別のファイルを開ける。分からなければ、ある）
   */
  private unsavedAfterUndo(): boolean {
    const point = this.editor.contentPoint;
    return !(point && point === this.savedPoint);
  }

  /** 今の文書の中身が初めて表れた版（Snapshot.content）。中身の印がなければ（記録が履歴の点のままか分からない）今の版 */
  private contentOf(): number {
    const revision = this.editor.revision;
    const point = this.editor.contentPoint;
    if (!point) return revision;
    const known = this.contents.get(point);
    if (known === undefined) this.contents.set(point, revision);
    return known ?? revision;
  }

  /** 取り消す・やり直すと戻る中身の版（戻ると contentOf が返すもの。その中身をまだ見せていなければ null） */
  private restores(): Pick<Snapshot, "undoContent" | "redoContent"> {
    const of = (point: object | null) => (point ? (this.contents.get(point) ?? null) : null);
    return { undoContent: of(this.editor.undoPoint), redoContent: of(this.editor.redoPoint) };
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): Snapshot => this.snapshot;

  private set(change: Partial<Snapshot>): void {
    // 版が変わったのに映しを渡さない変更（取り消しなど）は、映しを消す
    const echo = "echo" in change ? change.echo! : this.editor.revision === this.snapshot.revision ? this.snapshot.echo : null;
    // 中身は、版が変わったときだけ求め直す（版が同じなら、文書は変わっていない）
    const same = this.editor.revision === this.snapshot.revision;
    const content = same ? this.snapshot.content : this.contentOf();
    // 記入欄も、版が変わったときだけ読み直す（欄のない文書は、1度読んだら読まない）
    const form = same || this.formless ? { form: this.snapshot.form } : this.formOf();
    this.snapshot = { ...this.snapshot, ...change, echo, revision: this.editor.revision, content, ...form, ...this.restores(), canUndo: this.editor.canUndo, canRedo: this.editor.canRedo };
    // 版が変わったら、提案の当たる所を求め直す（提案がなければ何もしない）
    if (this.proposals.length > 0 && this.locatedAt !== this.editor.revision && !("proposals" in change)) return this.relocate();
    for (const l of this.listeners) l();
    const at = this.snapshot.selection?.page ?? this.snapshot.ghost?.page;
    if (at !== undefined) this.warm(at);
  }

  /** 前後のページを先に読んである（読んでいる）ページ */
  private warmed = -1;

  /**
   * キャレットを置いたページの前後2ページを、手の空いたときに先に読んでおく：行が増えて後ろを送るとき、core は
   * 柱・ページ番号を見分けるのに前後のページの行を読む（PageEditor.pinned）。打ってから読むと、最初の1回だけ
   * 待たせる。1ページずつ、手の空くのを待って読む（まとめて読むと、その間に打った字が待つ）
   */
  private warm(page: number): void {
    if (this.warmed === page) return;
    this.warmed = page;
    const around = [-1, 1, -2, 2].map((k) => page + k);
    const next = () => {
      const index = around.shift();
      if (index === undefined || this.warmed !== page) return;
      this.editor.marksOf(index);
      idle(next);
    };
    idle(next);
  }

  /** キャレット・選択を置く（字のない所のキャレットは、やめる） */
  private show(selection: Selection | null, notice: Notice | null = null): void {
    this.pending = null;
    this.set({ selection, ghost: null, notice });
  }

  private say(text: string, tone?: "info"): Notice {
    return { text, id: ++this.notices, ...(tone ? { tone } : {}) };
  }

  /**
   * 編集の後の知らせ：字に付いた飾りを動かしきれなかったことと、似た書体で補った字（小さく）。補った字は、この文書で
   * 初めて補ったときだけ知らせ、切り替えの場所を添える（ユーザーの判断。docs/decisions.md 2026-12-15）
   */
  private told(result: EditResult): Notice | null {
    const used = this.toldSimilar ? [] : (result.similar ?? []);
    if (used.length > 0) this.toldSimilar = true;
    const full = (result.left ?? 0) > 0 ? LEFT : "";
    this.caution = full || null;
    this.effect = effectOf(result);
    if (full) return this.say(used.length > 0 ? `${full}${similarNotice(used)}` : full);
    return used.length > 0 ? this.say(similarNotice(used), "info") : null;
  }

  /**
   * 書体にない字で断られた編集を、字形を取り寄せてやり直す：まず、パソコンに入っている同じ書体を探す。なければ、
   * 同梱の似た書体から補う（similar は、今の編集が、似た書体を許して行ったものか）。here は、やり直してよいか
   * （キャレットが、断られたときのまま）。retry は、もう一度行う（似た書体を許すか）。できなければ知らせる
   */
  private supply(result: EditResult, similar: boolean, type3: boolean, here: () => boolean, retry: (similar: boolean) => void): void {
    const revision = this.editor.revision;
    const again = (allowSimilar: boolean) => {
      if (this.editor.revision === revision && here()) retry(allowSimilar);
    };
    const give = () => {
      if (here()) this.set({ notice: this.say(missing(result.rejected, this.similar)) });
    };
    if (!similar) {
      const names = (result.wantedFonts ?? []).filter((n) => !this.asked.has(n));
      if (names.length > 0 && hasLocalFonts()) {
        // 取り寄せのあいだに受けた入力は、まだ文書にない：前のコピーは先に消す
        if (!this.recoveryMutation()) return;
        for (const n of names) this.asked.add(n);
        return this.wait(
          this.addLocalFonts(names).then(
            (added) => (added > 0 ? again(false) : this.similar ? again(true) : give()),
            () => (this.similar ? again(true) : give()),
          ),
        );
      }
      // なければ、似た書体から
      if (this.similar && (result.wantedFonts || type3)) return retry(true);
      return give();
    }
    // 似た書体：候補の書体をまだ読んでいなければ、読んでからもう一度
    const ids = (result.wantedSimilar ?? []).filter((id) => !this.loaded.has(id));
    if (ids.length > 0) {
      if (!this.recoveryMutation()) return;
      return this.wait(
        this.loadSimilar(ids).then(
          (ok) => (ok ? again(true) : give()),
          () => give(),
        ),
      );
    }
    give();
  }

  /** 取り寄せて、やり直す（知らせる）までを busy にする。やり直しがまた取り寄せ始めたら、そちらを待つ */
  private wait(work: Promise<void>): void {
    const done: Promise<void> = work.finally(() => {
      if (this.supplying === done) this.supplying = null;
    });
    this.supplying = done;
  }

  /** ページの字と行。読めないページは null */
  page(index: number): PageEditor | null {
    try {
      return this.editor.page(index);
    } catch (e) {
      if (e instanceof PdfError) return null;
      throw e;
    }
  }

  /** 点（ユーザー空間）にある行。reach は行の枠からの許す距離 */
  hit(page: number, point: Vector, reach: number): { line: number; index: number; locked: LineLock | null } | null {
    const p = this.page(page);
    const at = p?.locate(point, reach);
    if (!p || !at) return null;
    return { ...at, locked: p.lines[at.line]!.locked };
  }

  /** キャレット・選択を動かした結果を置く（navigate.ts。画面の流れも、同じ計算で先に見せる） */
  private navigate(nav: Nav): void {
    if (!nav) return;
    if (nav.kind === "set") return this.set({ selection: nav.selection });
    this.show(nav.selection, nav.locked ? this.say(LOCKED[nav.locked]) : null);
  }

  /** 押した：キャレットを置く（extend は選択を伸ばす、word は語、paragraph は段落を選ぶ） */
  press(page: number, point: Vector, reach: number, mode: "caret" | "extend" | "word" | "paragraph"): void {
    this.navigate(navPress(this.page(page), page, point, reach, mode, this.snapshot.selection));
  }

  /** 押したまま動かした：選択を、ポインターにいちばん近い行の、いちばん近い境目まで伸ばす */
  drag(page: number, point: Vector): void {
    this.navigate(navDrag(this.snapshot.selection?.page === page ? this.page(page) : null, page, point, this.snapshot.selection));
  }

  clear(): void {
    if (this.snapshot.selection || this.snapshot.ghost || this.snapshot.notice) this.show(null);
  }

  notify(text: string): void {
    this.set({ notice: this.say(text) });
  }

  /**
   * キャレットを、文の中で1つ（unit が word なら語の境目まで）動かす。行の端からは、読む順で隣の行の端へ
   * （行の切れ目も、境目の1つ）
   */
  move(step: 1 | -1, extend: boolean, unit: "element" | "word" = "element"): void {
    const sel = this.snapshot.selection;
    this.navigate(navMove(sel && this.page(sel.page), sel, step, extend, unit));
  }

  /** キャレットを、行の始まり・終わりへ */
  moveToEdge(edge: "start" | "end", extend: boolean): void {
    const sel = this.snapshot.selection;
    this.navigate(navToEdge(sel && this.page(sel.page), sel, edge, extend));
  }

  /** キャレットを、隣の行（step が 1 なら次、-1 なら前）へ。選択を伸ばしていて隣の行がなければ、行の端へ */
  moveLine(step: 1 | -1, extend = false): void {
    const sel = this.snapshot.selection;
    this.navigate(navLine(sel && this.page(sel.page), sel, step, extend));
  }

  /** キャレットのある段落の全体を選ぶ */
  selectParagraph(): void {
    const sel = this.snapshot.selection;
    this.navigate(navParagraph(sel && this.page(sel.page), sel));
  }

  /** 選んでいる文字列（行の切れ目は文のとおりに、段落の切れ目は改行で） */
  selectedText(): string {
    if (!this.doc.mayCopy) return "";
    const sel = this.snapshot.selection;
    const page = sel && this.valid(sel) ? this.page(sel.page) : null;
    return sel && page ? plainText(page.textBetween(...ordered(sel))) : "";
  }

  /**
   * ページの文（読む順。段落の切れ目は改行。合字は開く）。保存していない編集も入れて読む。文書が字の書き出しを
   * 禁じていれば "copy"、読めないページは "page"（タブにつないだ AI が読む：apps/web/src/tab-bridge.tsx）
   */
  pageText(index: number): string | "copy" | "page" {
    if (!this.doc.mayCopy) return "copy";
    const page = this.page(index);
    return page ? plainText(page.fullText().text) : "page";
  }

  /**
   * ページの部品（今は段落）：読む順に、段落の文（pageText と同じ読み方）・行を囲む枠（ユーザー空間の [x0, y0, x1, y1]、
   * 字の上下と少しの余白を含む）・直せない理由（行のどれかが直せなければ、人に出すのと同じ言葉で）。つないだ AI の見取り図（tab_parts）。
   * 字の書き出しを禁じた文書は "copy"、読めないページは "page"
   */
  pageParts(index: number): { version: number; parts: { text: string; box: [number, number, number, number]; locked?: LineLock; why?: string }[] } | "copy" | "page" {
    if (!this.doc.mayCopy) return "copy";
    const page = this.page(index);
    if (!page) return "page";
    const { text, starts } = page.fullText();
    const parts = paragraphLines(page).map(([first, last]) => {
        const box: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
        let locked: LineLock | undefined;
        for (let i = first; i <= last; i++) {
          const line = page.lines[i]!;
          locked ??= line.locked ?? undefined;
          for (const [x, y] of lineQuad(line)) {
            box[0] = Math.min(box[0], x);
            box[1] = Math.min(box[1], y);
            box[2] = Math.max(box[2], x);
            box[3] = Math.max(box[3], y);
          }
        }
        const from = offsetOf(page, starts, { line: first, index: 0 });
        const to = offsetOf(page, starts, { line: last, index: page.lines[last]!.elements.length });
        return { text: plainText(text.slice(from, to)), box, ...(locked && { locked, why: LOCKED[locked] }) };
      });
    // 名前（何番目の段落か）は、この版の中だけ（resolveParts は版で確かめる）
    return { version: this.snapshot.revision, parts };
  }

  /**
   * 部品の名前で指す直しを、版 version の文の当たり（ページの文の何番目の find か）に直す。名前は版の中だけ：版が今と
   * 違えば "stale"。直す順は、ページごとに後ろから（前の直しで、後の直しの当たる所がずれない）：order は、その順の
   * 元の番号。同じ所に重なる直しは "overlap"。当たらなければ "part"（段落がない）・"missing"・"ambiguous"（段落の中で）
   */
  resolveParts(version: number, edits: readonly (AiChange | AiPartChange)[]): { edits: AiChange[]; order: number[] } | { refused: { index: number; code: string; count?: number } } {
    if (version !== this.snapshot.revision) return { refused: { index: 0, code: "stale" } };
    const placed: { edit: AiChange; index: number; page: number; from: number; to: number }[] = [];
    const ranges = new Map<number, ReturnType<typeof this.paragraphRanges>>();
    for (const [index, e] of edits.entries()) {
      // 名前で指す直しと、文で探す直し・記入は1回に混ぜない（直す順が違う）
      if (!("part" in e)) return { refused: { index, code: "mixed" } };
      if (!ranges.has(e.page)) ranges.set(e.page, this.paragraphRanges(e.page));
      const page = ranges.get(e.page)!;
      if (page === "page") return { refused: { index, code: "page" } };
      const range = page.parts[e.part];
      if (!range) return { refused: { index, code: "part" } };
      let hit: [number, number] | undefined;
      if (e.find === undefined) {
        // 段落の全体（頭と終わりの空白は残す）
        const body = page.text.slice(range[0], range[1]);
        const head = body.length - body.trimStart().length, tail = body.length - body.trimEnd().length;
        hit = [range[0] + head, Math.max(range[0] + head, range[1] - tail)];
        if (hit[0] === hit[1]) return { refused: { index, code: "missing" } };
      } else {
        const inside = matchesOf(page.text, e.find, page.soft).filter(([a, b]) => a >= range[0] && b <= range[1]);
        if (e.occurrence === undefined && inside.length > 1) return { refused: { index, code: "ambiguous", count: inside.length } };
        hit = inside[(e.occurrence ?? 1) - 1];
        if (!hit) return { refused: { index, code: "missing" } };
      }
      const find = page.text.slice(hit[0], hit[1]);
      // ページの文での何番目か（同じ字の並びは、前から数える）
      const occurrence = matchesOf(page.text, find, page.soft).findIndex(([a]) => a === hit[0]) + 1;
      if (occurrence === 0) return { refused: { index, code: "missing" } };
      placed.push({ edit: { page: e.page, find, replace: e.replace, occurrence }, index, page: e.page, from: hit[0], to: hit[1] });
    }
    for (const a of placed) for (const b of placed) if (a !== b && a.page === b.page && a.from < b.to && b.from < a.to) return { refused: { index: Math.max(a.index, b.index), code: "overlap" } };
    placed.sort((a, b) => a.page - b.page || b.from - a.from);
    return { edits: placed.map((p) => p.edit), order: placed.map((p) => p.index) };
  }

  /** ページの段落ごとの、ページの文（合字を開いた文）での範囲と、行の終わりのハイフンの位置（resolveParts） */
  private paragraphRanges(index: number): { text: string; soft: number[]; parts: [number, number][] } | "page" {
    const page = this.page(index);
    if (!page) return "page";
    const { text, starts } = page.fullText();
    const plain = plainMap(text);
    const plainAt = (raw: number) => plain.at.indexOf(raw);
    const parts = paragraphLines(page).map(([first, last]) => [plainAt(offsetOf(page, starts, { line: first, index: 0 })), plainAt(offsetOf(page, starts, { line: last, index: page.lines[last]!.elements.length }))] as [number, number]);
    return { text: plain.text, soft: lineEndHyphens(text, starts, plain.at), parts };
  }

  /**
   * つないだ AI に直接編集させてよい文書か（apps/web/src/tab-bridge.tsx）。確かめる前の署名は断り、呼んだ側が人の画面に
   * 確かめを出す（askSignatureFor）。字の書き出しを禁じた文書は、字を探して直すことも断る（読めない字を、探して当てられないように）
   */
  aiBlocked(): "copy" | "restricted" | "signature" | null {
    const s = this.snapshot.signature;
    if (!this.doc.mayModify || s?.locked) return "restricted";
    if (s && !s.accepted) return "signature";
    return this.doc.mayCopy ? null : "copy";
  }

  /**
   * つないだ AI の直接編集の1か所：ページの文（pageText と同じ読み方。合字は開いた字で探す）の find の occurrence 番目
   * （1 から。なければ、ちょうど1つあるときだけ）を replace に置き換える。人が選んで打ち替えたのと同じ入口（apply）を
   * 通る：断る判定も、字形の取り寄せも同じ。文書に書いたかは、呼んだ側が版で見る（取り寄せのあいだは busy）
   */
  aiReplace(index: number, find: string, replace: string, occurrence?: number): { status: "sent" | "same" | "page" | "missing" | "boundary" } | { status: "ambiguous"; count: number } {
    const at = this.locate(index, find, occurrence);
    if (!("from" in at)) return at;
    const clean = inputText(replace);
    if (at.text === clean) return { status: "same" };
    this.run = null;
    this.caution = null;
    this.effect = null;
    this.apply(index, { from: at.from, to: at.to, text: clean }, null);
    return { status: "sent" };
  }

  /** ページの文（合字は開いた字）の find の occurrence 番目（なければ、ちょうど1つのとき）の、行の境目と、今の字 */
  /** part：変わる所だけ（頭と終わりの同じ字を除く。そこで切れなければ、全体） */
  private locate(index: number, find: string, occurrence?: number, part?: { head: number; tail: number }): { from: Position; to: Position; text: string } | { status: "page" | "missing" | "boundary" } | { status: "ambiguous"; count: number } {
    const page = this.page(index);
    if (!page) return { status: "page" };
    const { text, starts } = page.fullText();
    const plain = plainMap(text);
    const hit = findIn(plain.text, find, occurrence, lineEndHyphens(text, starts, plain.at));
    if (!("from" in hit)) return hit;
    const cut = (x: number, y: number) => {
      const [a, b] = [plain.at[x]!, plain.at[y]!];
      const from = positionAt(page, starts, a), to = positionAt(page, starts, b);
      // 行の要素の途中（合字の途中・1つの要素の中）では切れない
      if (a < 0 || b < 0 || !from || !to || offsetOf(page, starts, from) !== a || offsetOf(page, starts, to) !== b) return null;
      return { from, to, text: text.slice(a, b) };
    };
    // 変わる所だけ（行の終わりのハイフンをまたいで当たったときは、字の数が合わないので全体）
    const narrow = part && hit.to - hit.from === find.length ? cut(hit.from + part.head, hit.to - part.tail) : null;
    return narrow ?? cut(hit.from, hit.to) ?? { status: "boundary" };
  }

  /** AI の提案（反映を待つ直し）。文書には書かない。反映は aiReplace と同じ入口（worker の aiEdit） */
  private proposals: (Omit<TextProposal, "at"> | Pick<FieldProposal, "kind" | "id" | "request" | "by" | "field" | "value">)[] = [];
  private proposalId = 0;
  private proposalRequest = 0;
  /** 提案の当たる所を、この版で求めた（版が変わったら求め直す） */
  private locatedAt = -1;
  /** 帳面から外した提案の行方（AI が tab_status で知る。番号だけなので、文書を閉じるまで持っても小さい） */
  private settled = new Map<number, ProposalState>();

  /**
   * 記入の提案を確かめる前に、欄の書体にない字を補う書体（の部分）を読んでおく（読まないと、その書体に字があるかを
   * 確かめられない：propose が、どの書体にもない字を載せてしまう）。読めなければ、そのまま（確かめで断る）
   */
  async readyFills(edits: readonly AiChange[]): Promise<void> {
    if (!this.similar) return;
    for (let round = 0; round < 3; round++) {
      const wanted = new Set<string>();
      for (const e of edits) {
        if (!("field" in e)) continue;
        try {
          this.editor.fill(e.field, e.value, () => false, FORM_FALLBACK);
        } catch (x) {
          if (!(x instanceof FillError)) throw x;
          for (const k of x.wanted ?? []) if (!this.loaded.has(k)) wanted.add(k);
        }
      }
      if (wanted.size === 0 || !(await this.loadSimilar([...wanted]).catch(() => false))) return;
    }
  }

  /**
   * つないだ AI の1回の依頼を、提案として帳面に載せる（docs/tab-bridge.md）。文書は変えない。続く直しは、前の直しを
   * 当てた後の字で探す（直接編集と同じ）：字だけで確かめ、見つからない・いくつもあるなら、どれも載せない
   */
  propose(by: string, edits: readonly AiChange[]): { request: number; ids: number[] } | { refused: { index: number; code: string; count?: number } } {
    // ページごとの、前の直しを当てた後の文と、その行の終わりのハイフンの位置
    const texts = new Map<number, { text: string; soft: number[] }>();
    for (const [index, e] of edits.entries()) {
      if ("field" in e) {
        // 入れられるかを、文書を変えずに確かめる（入れたときと同じ判定）
        const r = this.checkFill(e.field, e.value);
        if (r) return { refused: { index, code: r } };
        continue;
      }
      const page = this.page(e.page);
      if (!page) return { refused: { index, code: "page" } };
      const { text, soft } = texts.get(e.page) ?? (() => {
        const full = page.fullText(), plain = plainMap(full.text);
        return { text: plain.text, soft: lineEndHyphens(full.text, full.starts, plain.at) };
      })();
      const hit = findIn(text, e.find, e.occurrence, soft);
      if (!("from" in hit)) return { refused: { index, code: hit.status, ...("count" in hit && { count: hit.count }) } };
      const put = inputText(e.replace);
      const delta = put.length - (hit.to - hit.from);
      texts.set(e.page, {
        text: text.slice(0, hit.from) + put + text.slice(hit.to),
        soft: soft.filter((s) => s < hit.from || s >= hit.to).map((s) => (s >= hit.to ? s + delta : s)),
      });
    }
    const request = ++this.proposalRequest;
    const ids = edits.map((e) => {
      const id = ++this.proposalId;
      if ("field" in e) {
        this.proposals.push({ kind: "field", id, request, by, field: e.field, value: e.value });
        return id;
      }
      const replace = inputText(e.replace);
      this.proposals.push({ kind: "text", id, request, by, page: e.page, find: e.find, replace, ...changedPart(e.find, replace), ...(e.occurrence !== undefined && { occurrence: e.occurrence }) });
      return id;
    });
    this.relocate(true);
    return { request, ids };
  }

  /** 提案を帳面から外す（why：反映した・人が捨てた・AI が取り下げた） */
  dropProposals(ids: readonly number[], why: Exclude<ProposalState, "pending">): void {
    const gone = new Set(ids);
    const left = this.proposals.filter((p) => !gone.has(p.id));
    if (left.length === this.proposals.length) return;
    for (const p of this.proposals) if (gone.has(p.id)) this.settled.set(p.id, why);
    this.proposals = left;
    this.relocate(true);
  }

  /** 提案の行方（並んだ順。知らない番号は dropped：開き直した文書の提案など） */
  proposalStates(ids: readonly number[]): ProposalState[] {
    const pending = new Set(this.proposals.map((p) => p.id));
    return ids.map((id) => (pending.has(id) ? "pending" : (this.settled.get(id) ?? "dropped")));
  }

  /** 提案の直し（並んだ順）。反映は、これを aiEdit に渡す */
  proposalEdits(ids: readonly number[]): (AiChange & { id: number })[] {
    const wanted = new Set(ids);
    return this.proposals.filter((p) => wanted.has(p.id)).map((p) =>
      p.kind === "field" ? { id: p.id, field: p.field, value: p.value } : { id: p.id, page: p.page, find: p.find, replace: p.replace, ...(p.occurrence !== undefined && { occurrence: p.occurrence }) },
    );
  }

  /** 依頼 request の提案のうち、まだ帳面にあるもの */
  pendingOf(request: number): number[] {
    return this.proposals.filter((p) => p.request === request).map((p) => p.id);
  }

  /** 提案の当たる所を、今の文書で求め直して見せる（版が変わったときと、帳面が変わったときだけ） */
  private relocate(changed = false): void {
    if (!changed && (this.proposals.length === 0 || this.locatedAt === this.editor.revision)) return;
    this.locatedAt = this.editor.revision;
    const fields = this.proposals.some((p) => p.kind === "field") ? new Map(this.form().fields.map((f) => [f.name, f])) : null;
    const proposals = this.proposals.map((p): Proposal => {
      if (p.kind === "field") {
        const f = fields!.get(p.field);
        const w = f?.widgets.find((x) => x.page !== null);
        const at = f && !f.refusal && w ? { page: w.page!, rect: w.rect } : null;
        return { ...p, label: f?.label ?? null, shown: f ? fieldText(f, p.value) : String(p.value), was: f ? fieldText(f) : "", at };
      }
      const at = this.locate(p.page, p.find, p.occurrence, p);
      return { ...p, at: "from" in at ? { from: at.from, to: at.to } : null };
    });
    this.set({ proposals: proposals.length ? proposals : undefined });
  }

  /** 同じ依頼の続けての直しを、前の直しと1つの取り消しの単位にする（1回の依頼は、1回で取り消せる） */
  aiJoin(): void {
    if (!this.editor.joinLast()) return;
    const last = this.done.pop()!;
    const first = this.done.pop()!;
    this.done.push({ ...last, before: first.before });
    this.set({});
  }

  /** 最後の直しで、組み直しが何をしたか（字を入れ替えただけなら null） */
  aiEffect(): EditEffect | null {
    return this.effect;
  }

  /** 最後の直しの注意（直接編集でも、注意の要る直しは提案に回す：docs/tab-bridge.md） */
  aiCaution(): string | null {
    return this.caution;
  }

  /**
   * 最後の直し（まだ前の直しとまとめていない1つ）を、やり直しにも残さずに戻す（注意の要る直しを提案に回すとき）。
   * dirty：戻した後の、保存していない変更があるか（依頼の前のまま）
   */
  aiRetract(dirty: boolean): boolean {
    if (!this.editor.canUndo || !this.recoveryMutation()) return false;
    this.editor.discardLast();
    this.done.pop();
    this.run = null;
    this.pending = null;
    this.caution = null;
    this.set({ selection: null, ghost: null, notice: null, dirty });
    return true;
  }

  /** 依頼を終えた：人の次の入力が、AI の直した所に入らないように、キャレットと選択を消す */
  aiFinish(): void {
    this.run = null;
    this.pending = null;
    this.set({ selection: null, ghost: null });
  }

  /** AI の直しを取り消す：版 revision のあとに、人も AI も何も直していないときだけ */
  aiUndo(revision: number): boolean {
    if (this.editor.revision !== revision || !this.editor.canUndo) return false;
    const steps = this.done.length;
    this.undo();
    return this.done.length < steps;
  }

  /** 文書の記入欄（core の readForm。保存していない記入も入れて読む）。同じ版では読み直さない */
  form(): FormReading {
    if (this.formRead?.revision !== this.editor.revision) this.formRead = { revision: this.editor.revision, form: this.editor.form() };
    return this.formRead.form;
  }
  private formRead: { readonly revision: number; readonly form: FormReading } | null = null;

  /**
   * 記入欄の一覧（form の欄に、印刷された見出し caption を添える：/TU のない欄を見分けるため。core の captionOf）。page
   * （0 から）を渡せば、そのページに場所のある欄だけ。見出しは、欄のあるページの字を読んで求める。字の書き出しを禁じた
   * 文書は "copy"（欄の値も文書の字）
   */
  fields(page?: number): (FormField & { readonly caption: string | null })[] | "copy" {
    if (!this.doc.mayCopy) return "copy";
    const all = this.form().fields;
    const list = page === undefined ? all : all.filter((f) => f.widgets.some((w) => w.page === page));
    const rects = new Map<number, (readonly [number, number, number, number])[]>();
    for (const f of all) for (const w of f.widgets) if (w.page !== null) rects.set(w.page, [...(rects.get(w.page) ?? []), w.rect]);
    return list.map((f) => {
      const w = f.widgets.find((x) => x.page !== null && (page === undefined || x.page === page));
      const editor = w ? this.page(w.page!) : null;
      return { ...f, caption: w && editor ? captionOf(editor.layout.lines, w.rect, rects.get(w.page!), f.kind === "checkbox" || f.kind === "radio") : null };
    });
  }

  /** 欄のない文書（編集では欄は増えない：読み直さない） */
  private formless = false;
  private formOf(): { form: readonly FormField[] | undefined } {
    const fields = this.form().fields;
    if (fields.length === 0) this.formless = true;
    return { form: fields.length ? fields : undefined };
  }

  /** 記入欄に value を入れられるか（文書は変えない）。入れられれば null、だめなら理由 */
  private checkFill(name: string, value: FieldValue): FillRefusal | null {
    try {
      this.editor.fill(name, value, () => false, this.similar ? FORM_FALLBACK : []);
      return null;
    } catch (e) {
      // 補う書体をまだ読んでいないだけなら、入れられるとみる（提案の前に readyFills で読む。反映するときにも取り寄せる）
      if (e instanceof FillError) return e.reason === "font" && e.wanted?.length ? null : e.reason;
      throw e;
    }
  }

  /**
   * 記入欄 name に value を入れる：人が欄に入れたのと、AI の直しの同じ入口（取り消しの1つの単位・1つの版）。断る判定は
   * core（FillError の理由）。署名のある文書は、字の編集と同じく、人が確かめてから入れる
   */
  fill(name: string, value: FieldValue): FillOutcome {
    const s = this.snapshot.signature;
    if (s && !s.accepted) {
      if (s.locked) this.set({ notice: this.say(SIGNATURE_LOCKED) });
      else {
        this.held = () => void this.fill(name, value);
        const { for: _, ...rest } = s;
        this.set({ signature: { ...rest, asking: true }, notice: null });
      }
      return { status: "held" };
    }
    let mutated = true;
    let r: ReturnType<DocumentEditor["fill"]>;
    try {
      // 入れられると分かってから、前の復旧用コピーを消す（断る記入で消さない）。欄の書体にない字は、似た書体で補う
      // 切り替え（similar）が入っていれば、同梱のゴシック体の字形で書く
      r = this.editor.fill(name, value, () => (mutated = this.recoveryMutation()), this.similar ? FORM_FALLBACK : []);
    } catch (e) {
      if (!(e instanceof FillError)) throw e;
      // 補う書体（の部分）をまだ読んでいなければ、読んでからもう一度（取り寄せのあいだの操作は、その後に行う）
      const wanted = (e.wanted ?? []).filter((k) => !this.loaded.has(k));
      if (e.reason === "font" && wanted.length > 0) {
        const revision = this.editor.revision;
        const give = () => this.set({ notice: this.say(fillRefused("font", e.detail)) });
        this.wait(this.loadSimilar(wanted).then((ok) => (!ok ? give() : this.editor.revision === revision ? void this.fill(name, value) : undefined), give));
        return { status: "sent" };
      }
      this.set({ notice: this.say(fillRefused(e.reason, e.detail)) });
      return { status: "refused", reason: e.reason, ...(e.detail !== undefined && { detail: e.detail }) };
    }
    if (!mutated) return { status: "recovery" };
    if (!r.changed) return { status: "same", field: r.field };
    this.run = null;
    this.pending = null;
    this.caution = null;
    // 欄の書体にない字を、ほかの書体で書いた（AI の答えの effects に）
    // 欄に収まらず描かれない字も（AI は紙面に出たと思い込まない）
    const effect: EditEffect = { ...(r.fallback?.size && { suppliedGlyphs: [...r.fallback.keys()].join("") }), ...(r.hidden && { hiddenText: r.hidden }) };
    this.effect = Object.keys(effect).length > 0 ? effect : null;
    this.done.push({ before: this.snapshot.selection, after: null, ghost: null, pending: null });
    this.undone.length = 0;
    // 補った字は、文書ごとに初めてのときだけ小さく知らせる（字の編集の似た書体と同じ）
    const used = this.toldSimilar ? [] : [...(r.fallback ?? [])];
    if (used.length > 0) this.toldSimilar = true;
    const notice = used.length > 0 ? this.say(`${used.map(([c]) => `「${c}」`).join("")}は、欄の書体に字形がないため、${[...new Set(used.map(([, t]) => t))].join("・")}で書きました。${SIMILAR_SWITCH}`, "info") : null;
    this.set({ selection: null, ghost: null, notice, dirty: true });
    return { status: "filled", field: r.field };
  }

  /** 文字列を入れる（選択があれば置き換える）。改行は、段落の切れ目 */
  insert(text: string): void {
    if (this.heldBySignature(() => this.insert(text))) return;
    const clean = inputText(text);
    if (clean === "") return;
    const pending = this.pending;
    if (pending?.kind === "emptied") return this.refill(pending, clean);
    const single = [...clean].length === 1 && clean !== "\n";
    // 空の段落に打つ：その数の改行と一緒に、最後の字の終わりへ
    if (pending) return this.apply(pending.page, { from: pending.anchor, to: pending.anchor, text: "\n".repeat(pending.open) + clean }, single ? "type" : null);
    const sel = this.snapshot.selection;
    if (!sel) return;
    const [from, to] = ordered(sel);
    // 選んだ所を打って置き換えた字も、続けて打つ字と1つの取り消しの単位（1回で、選んでいた字に戻る）
    this.apply(sel.page, { from, to, text: clean }, single ? "type" : null);
  }

  /**
   * 選択を消す。選択がなければ、キャレットの前（step が -1）・後ろ（1）の字（unit が word なら語）を消す。行の端では
   * 行の切れ目を、段落の端では段落の切れ目を消す（隣の段落とつながる）
   */
  remove(step: 1 | -1, unit: "element" | "word" = "element", copied?: CutSource): void {
    if (this.heldBySignature(() => this.remove(step, unit, copied))) return;
    if (copied) {
      // 切り取り：クリップボードに置いた字と、その版・ページ・選択の両端が今のものと同じときだけ消す。先に貼り付けなどが
      // 進んで選択が変わっていれば、コピーだけにして紙面は消さない（隣の字に削除を当てない）
      const now = this.snapshot.selection;
      if (this.snapshot.revision !== copied.revision || !now || now.page !== copied.selection.page ||
          !same(now.anchor, copied.selection.anchor) || !same(now.focus, copied.selection.focus) ||
          !copied.text || this.selectedText() !== copied.text) {
        this.notify("選択が変わったため、コピーだけ行い、切り取りませんでした。");
        return;
      }
    }
    const pending = this.pending;
    if (pending) {
      // 空の段落で後退：空の段落を1つ減らす。なくなれば、キャレットは最後の字の終わりへ戻る
      if (pending.kind !== "open" || step > 0) return;
      if (pending.open <= 1) return this.show(caretAt(pending.page, pending.anchor));
      return this.apply(pending.page, { from: pending.anchor, to: pending.anchor, text: "\n".repeat(pending.open - 1) }, null);
    }
    const sel = this.snapshot.selection;
    const line = sel && this.page(sel.page)?.lines[sel.focus.line];
    if (!sel || !line) return;
    const [from, to] = ordered(sel);
    if (!same(from, to)) return this.apply(sel.page, { from, to, text: "" }, null);
    if (unit === "word") {
      const edge = wordEdge(line, from.index, step);
      // 行の端からの語は、まず行の切れ目（下の、1つ分を消す）
      if (edge !== from.index) return this.apply(sel.page, step < 0 ? { from: { line: from.line, index: edge }, to: from, text: "" } : { from, to: { line: from.line, index: edge }, text: "" }, null);
    }
    this.apply(sel.page, { at: from, erase: step }, unit === "element" ? "erase" : null);
  }

  /**
   * 編集を1つ行い、結果のとおりにキャレットを置く。kind：1字ずつ打った（type）・1字ずつ消した（erase）なら、
   * 続きを取り消しの1つの単位にまとめる。similar：書体にない字を、似た書体から補ってよいか（同じ書体を探した
   * あとに、もう一度呼ぶ）
   */
  /**
   * 復旧用コピー（docs/recovery.md）：文書を変える前に、前のコピーを消す（変わった後の版と食い違うコピーを残さない）。
   * 復旧を有効にした文書でだけ worker が置く。present：消すべきコピーがあるか
   */
  recoveryBarrier?: { readonly present: () => boolean; readonly invalidate: () => void };
  private recoveryMutation(): boolean {
    try {
      this.recoveryBarrier?.invalidate();
      return true;
    } catch {
      this.recoveryRefused();
      return false;
    }
  }
  private recoveryRefused(): void {
    this.set({ notice: this.say("前の復旧用コピーを消せなかったため、この変更は行っていません。") });
  }

  private apply(pageIndex: number, change: { from: Position; to: Position; text: string } | { at: Position; erase: 1 | -1 }, kind: "type" | "erase" | null, similar = false): void {
    const page = this.page(pageIndex);
    const [from, to] = "at" in change ? [change.at, change.at] : [change.from, change.to];
    const origin = page?.lines[from.line];
    if (!page || !origin || !page.lines[to.line]) return;
    const sel = this.snapshot.selection;
    const pending = this.pending;
    // 字がすべてなくなったときに、打ち直す範囲：選んで消したならその範囲、1つずつ消したなら最後の字のあった行の全体
    const whole = from.line === to.line ? { from: { line: from.line, index: 0 }, to: { line: from.line, index: origin.elements.length } } : { from, to };
    // 即時の映しのために、編集の前の行の形と枠を覚える
    const shapes = page.lines.map((l) => ({ key: lineKey(l), line: l }));
    const textBefore = page.text;
    const revisionBefore = this.editor.revision;
    let result: EditResult;
    try {
      const edit = () => timed("edit", () => ("at" in change ? page.erase(change.at, change.erase) : page.edit(from, to, change.text, similar ? { similar: true } : {})));
      const recovery = this.recoveryBarrier;
      // 何も変えない編集・断られた編集では、今のコピーを消さない。変えた編集は、前のコピーを消してから受け入れる
      result = recovery
        ? this.editor.guardedEdit(edit, () => {
            try {
              recovery.invalidate();
            } catch {
              throw new RecoveryCommitFailure();
            }
          }, recovery.present())
        : edit();
    } catch (e) {
      if (e instanceof RecoveryCommitFailure) return this.recoveryRefused();
      if (!(e instanceof EditError)) throw e;
      const locked = origin.locked ?? page.lines[to.line]!.locked;
      return this.set({ notice: this.say(locked ? LOCKED[locked] : CANNOT) });
    }
    if (result.refused) return this.set({ notice: this.say(refused(result)) });
    if (result.rejected.length > 0) {
      return this.supply(result, similar, hasType3(page, from.line), () => this.snapshot.selection === sel && this.pending === pending, (allow) => this.apply(pageIndex, change, kind, allow));
    }
    // キャレット：編集器の決めた行と境目。字のない所なら、点に描く
    const after = this.page(pageIndex);
    const at = result.position && after?.lines[result.position.line] && !after.lines[result.position.line]!.locked ? result.position : null;
    let selection: Selection | null = at ? caretAt(pageIndex, at) : null;
    let ghost: Ghost | null = null;
    let next: Pending | null = null;
    const emptied = result.changed && result.emptied === true;
    if (result.open && result.anchor) {
      // 終わりに続く空の段落：文書には書けない。次に打つ字と一緒に入れる
      selection = null;
      next = { kind: "open", page: pageIndex, anchor: result.anchor, open: result.open };
      ghost = ghostAt(pageIndex, after?.lines[result.anchor.line] ?? origin, result.caret);
    } else if (emptied) {
      // 段落の字をすべて消した：段落の始まりにキャレットを残し、続けて打てるようにする
      next = { kind: "emptied", page: pageIndex, ...whole };
      ghost = ghostAt(pageIndex, origin, result.caret);
    }
    if (!result.changed) {
      // 文書は変わらない：同じ字への置き換え、行の終わりの（あとに字がなく、文書に書けない）空白、空の段落
      if (!selection && !next) return this.set({ notice: null });
      this.pending = next;
      return this.set({ selection, ghost, notice: null });
    }
    const space = "text" in change && /^\s+$/u.test(change.text);
    const run = this.run;
    // 字をすべて消した編集は、まとめない（打ち直すときに、この編集だけを取り消す）
    const joins = kind !== null && !emptied && run !== null && run.kind === kind && run.at === sel && !(kind === "type" && run.space && !space) && this.editor.joinLast();
    const previous = joins ? this.done.pop() : undefined;
    // 取り消したときのキャレット：編集の前の選択。空の段落に打ったのなら、その手前の字の終わり
    const before = previous ? previous.before : (sel ?? (pending?.kind === "open" ? caretAt(pending.page, pending.anchor) : null));
    this.done.push({ before, after: selection, ghost, pending: next });
    this.undone.length = 0;
    this.run = kind !== null && selection ? { kind, at: selection, space } : null;
    this.pending = next;
    // 送ったものを、かたまりで言い表せない編集（ほかの段落の流れのものも動いた：EditResult.scattered）は、映さない：
    // 描き直しを待つ（映しがなければ、打つ手が止まるのを待たない）
    const echo = result.scattered ? null : timed("echo", () => this.echoed(pageIndex, revisionBefore, shapes, textBefore, after, result.moved ?? [], result.decorated ?? []));
    this.set({ selection, ghost, notice: this.told(result), dirty: true, echo });
  }

  /** ページの画（pdf.js が描いたもの）が、どの版まで届いたか（ページ → 版）。画面が知らせる */
  private readonly drawn = new Map<number, number>();

  /** ページ page の画が、版 revision のものになった（画面が、描き直しが届くたびに呼ぶ） */
  rendered(page: number, revision: number): void {
    this.drawn.set(page, revision);
  }

  /**
   * 版 revision の映しを、画面が描けなかった（確かには描けない：背景が一色でない・字形の分からない書体…）。映しを
   * やめる：描き直しは、映しがなければ、打つ手が止まるのを待たない
   */
  unshown(revision: number): void {
    if (this.snapshot.echo && this.snapshot.revision === revision) this.set({ echo: null });
  }

  /**
   * 編集の後の即時の映し：続けて編集している間、編集ごとの操作（前の字を消す・かたまりを移す）と、形の変わった行を
   * 重ねて持つ。
   * - 編集の前の行と後の行を、同じ文で、同じ所（後ろへ送ったかたまりの中の行は、送った先）にあるもので対にする。
   *   対になった行は、ページの画の中でそのまま（か、かたまりごと移って）残る。位置は数で比べる（丸めた文字列で
   *   比べると、丸めの境目の行が「変わった」ことになり、移した画の上に字形を重ねて描いてしまう）
   * - 対にならなかった前の行は消し（covers）、後の行は字形を描く（fresh）
   * - 字と一緒に動いた飾り（decorated）は、前の範囲を消して、後の範囲を塗る（marks）。確かに描けるのは、core が
   *   「周りに、ほかに見えるものの境目がない、不透明な一色」（plain）と言い、前の範囲を埋める色を読める所（paper）を
   *   返したものだけ：ほかは、映さずに描き直しを待つ。そのまま残る行に、消す・塗る範囲が掛かるなら、その行も、
   *   消して描き直す（画の中の字が欠けない）
   * - ページの画が届いた版より前の操作は、もう要らない：忘れる
   */
  private echoed(page: number, before: number, shapes: readonly { key: string; line: EditableLine }[], textBefore: PageText, after: PageEditor | null, moved: NonNullable<EditResult["moved"]>, decorated: NonNullable<EditResult["decorated"]>): Echo | null {
    if (decorated.some((x) => !x.plain || exactColor(x.color) === null)) return null;
    // 飾りの、変わった部分（同じ所に残る部分は、画のまま）
    const quadKey = (q: readonly Vector[]) => q.map((p) => `${p[0].toFixed(4)},${p[1].toFixed(4)}`).join(" ");
    const changes = decorated.map((x) => {
      const [was, now] = [new Set(x.from.map(quadKey)), new Set(x.to.map(quadKey))];
      const gone = x.from.map((q, i) => ({ q, paper: x.paper[i] ?? null })).filter(({ q }) => !now.has(quadKey(q)));
      return { from: gone.map(({ q }) => q), paper: gone.map(({ paper }) => paper), to: x.to.filter((q) => !was.has(quadKey(q))), color: x.color, over: x.over, line: x.line };
    });
    // 前の範囲を埋める色を、読める所がない（字のインクが詰まっている・字形の分からない書体）：確かには描けない
    if (changes.some((x) => x.paper.some((p) => p === null))) return null;
    /**
     * 行 line の字の枠に、四角 quads のどれかが掛かる。画面は、四角を、画素の外側へ広げて消す・塗る：その分
     * （PLAIN_MARGIN の内）だけ近くても、掛かるとみなす
     */
    const touches = (line: EditableLine, quads: readonly (readonly Vector[])[]) =>
      quads.some((q) => {
        const s = q.map((p) => p[0] * line.direction[0] + p[1] * line.direction[1]);
        const t = q.map((p) => p[0] * line.normal[0] + p[1] * line.normal[1]);
        return (
          Math.min(Math.max(...s), line.stops[line.stops.length - 1]!) - Math.max(Math.min(...s), line.stops[0]!) > -PLAIN_MARGIN &&
          Math.min(Math.max(...t), line.baseline + line.descent) - Math.max(Math.min(...t), line.baseline - line.ascent) > -PLAIN_MARGIN
        );
      });
    const [wiped, painted] = [changes.flatMap((x) => x.from), changes.flatMap((x) => x.to)];
    const revision = this.editor.revision;
    const drawn = this.drawn.get(page) ?? -1;
    const shown = this.snapshot.echo?.page === page ? this.snapshot.echo : null;
    const since = shown?.since ?? before;
    const lines = after?.lines ?? [];
    const byText = new Map<string, number[]>();
    lines.forEach((l, j) => {
      const text = lineString(l);
      byText.set(text, [...(byText.get(text) ?? []), j]);
    });
    const taken = new Set<number>();
    const fresh = new Map<string, number>();
    const covers = (shown?.covers ?? []).filter((c) => c.revision > drawn);
    for (const x of shapes) {
      const by = moved.find((m) => insideQuad(m.quad, lineCenter(x.line)))?.by ?? [0, 0];
      const along = by[0] * x.line.direction[0] + by[1] * x.line.direction[1];
      const across = by[0] * x.line.normal[0] + by[1] * x.line.normal[1];
      const [from, to] = [x.line.stops[0]!, x.line.stops[x.line.stops.length - 1]!];
      const j = (byText.get(lineString(x.line)) ?? []).find((j) => {
        const l = lines[j]!;
        return (
          !taken.has(j) &&
          Math.abs(l.baseline - (x.line.baseline + across)) < SAME_PLACE &&
          Math.abs(l.stops[0]! - (from + along)) < SAME_PLACE &&
          Math.abs(l.stops[l.stops.length - 1]! - (to + along)) < SAME_PLACE
        );
      });
      const born = shown?.fresh.get(x.key);
      if (j !== undefined) {
        taken.add(j);
        if (!touches(x.line, wiped) && !touches(lines[j]!, painted)) {
          // そのまま残る行：形の変わった版を引き継ぐ（ページの画に届いていれば、忘れる）
          if (born !== undefined && born > drawn) fresh.set(lineKey(lines[j]!), born);
          continue;
        }
        // 画の中の字に、消す・塗る飾りが掛かる：字が欠けないよう、この行も、消して描き直す（下で covers に入れる。
        // 前の編集で形の変わった行でも：その版の画が先に届けば、字は画の中にある）。かたまりごと送る行は、描き直しを
        // 待つ
        if (by[0] !== 0 || by[1] !== 0) return null;
        fresh.set(lineKey(lines[j]!), revision);
      }
      covers.push({ born: born ?? since, revision, quad: lineQuad(x.line), glyphs: lineGlyphs(textBefore, x.line) });
    }
    if (covers.length > MAX_COVERS) return null;
    lines.forEach((l, j) => {
      if (!taken.has(j)) fresh.set(lineKey(l), revision);
    });
    const moves = [...(shown?.moves ?? []).filter((m) => m.revision > drawn), ...moved.map((m) => ({ revision, quad: m.quad, by: m.by, ...(m.stretch ? { stretch: m.stretch } : {}) }))];
    const marks = [...(shown?.marks ?? []).filter((m) => m.revision > drawn), ...changes.filter((x) => x.from.length + x.to.length > 0).map((x) => ({ revision, ...x, paper: x.paper.map((p) => p!) }))];
    return { page, since, fresh, covers, moves, marks };
  }

  /** 字をすべて消した段落に、打ち直す：消したことを取り消して、消した範囲を置き換える */
  private refill(pending: Pending & { kind: "emptied" }, text: string, similar = false): void {
    this.run = null;
    const step = this.done[this.done.length - 1];
    if (step && !this.recoveryMutation()) return;
    if (!step || !this.editor.undo()) return this.show(null);
    const page = this.page(pending.page);
    let result: EditResult | null = null;
    try {
      result = page ? page.edit(pending.from, pending.to, text, similar ? { similar: true } : {}) : null;
    } catch (e) {
      if (!(e instanceof EditError)) throw e;
    }
    if (!result || result.refused || result.rejected.length > 0) {
      // 入れられなかった：消したままに戻す。書体にない字なら、字形を取り寄せて、もう一度
      const type3 = hasType3(page, pending.from.line);
      this.editor.redo();
      if (result && !result.refused) return this.supply(result, similar, type3, () => this.pending === pending, (allow) => this.refill(pending, text, allow));
      return this.set({ notice: this.say(!result ? CANNOT : refused(result)) });
    }
    this.done.pop();
    const after = this.page(pending.page);
    const at = result.position && after?.lines[result.position.line] && !after.lines[result.position.line]!.locked ? result.position : null;
    const selection = at ? caretAt(pending.page, at) : null;
    if (!result.changed) {
      // 消す前と同じ文字列：消したことを取り消しただけ
      this.undone.push(step);
      return this.show(selection);
    }
    let ghost: Ghost | null = null;
    let next: Pending | null = null;
    if (result.open && result.anchor && after) {
      next = { kind: "open", page: pending.page, anchor: result.anchor, open: result.open };
      ghost = ghostAt(pending.page, after.lines[result.anchor.line]!, result.caret);
    }
    this.done.push({ before: step.before, after: next ? null : selection, ghost, pending: next });
    this.undone.length = 0;
    this.pending = next;
    this.set({ selection: next ? null : selection, ghost, notice: this.told(result), dirty: true });
  }

  /**
   * 署名のある文書を、確かめる前に変えようとした：変えずに確かめを求める（変更を禁じた文書なら、そう知らせる）。
   * 確かめたら（acceptSignature）、その操作を行う
   */
  private heldBySignature(op: () => void): boolean {
    const s = this.snapshot.signature;
    if (!s || s.accepted) return false;
    // キャレットも選択もなければ、何も変わらない
    if (!this.snapshot.selection && !this.pending) return false;
    if (s.locked) {
      this.set({ notice: this.say(SIGNATURE_LOCKED) });
      return true;
    }
    this.held = op;
    const { for: _, ...rest } = s;
    this.set({ signature: { ...rest, asking: true }, notice: null });
    return true;
  }

  /**
   * つないだ AI（by）か、AI の提案を反映しようとした人が、確かめる前の署名のある文書を直そうとした：人の画面に、同じ
   * 確かめを出す（AI の名前を添えて）。頼みはそのまま断る（確かめた後に、AI がもう一度頼む。人が押さない限り通らない）
   */
  askSignatureFor(by?: string): void {
    const s = this.snapshot.signature;
    if (!s || s.locked || s.accepted) return;
    this.held = null;
    const { for: _, ...rest } = s;
    this.set({ signature: { ...rest, asking: true, ...(by !== undefined && { for: by }) }, notice: null });
  }

  /** 署名が無効になると確かめた：編集を始め、待っていた操作を行う */
  acceptSignature(): void {
    const s = this.snapshot.signature;
    if (!s || s.locked || s.accepted) return;
    const { for: _, ...rest } = s;
    this.set({ signature: { ...rest, asking: false, accepted: true } });
    const op = this.held;
    this.held = null;
    op?.();
  }

  /**
   * 署名・時刻印が、署名した時点のバイト列のままかを確かめる（core の checkSignatures。開いた直後に一度）。書き換え
   * られていれば知らせる（ユーザーの判断。docs/decisions.md 2026-12-15）。署名がすべて書き換えで無効なら、もう守る
   * ものはない：確かめずに直せ、保存も別名にしない（確かめを待っている操作があれば、そのまま行う）
   */
  verifySignatures(): void {
    const s = this.snapshot.signature;
    if (!s || this.verified) return;
    this.verified = true;
    const checks = checkSignatures(this.doc);
    const broken = checks.some((c) => c.state === "broken");
    const live = checks.length === 0 || checks.some((c) => c.state !== "broken");
    if (broken) {
      if (!live) {
        const { signature: _, ...rest } = this.snapshot;
        this.snapshot = rest;
      }
      this.set({ signatureCheck: "broken", notice: this.say(SIGNATURE_BROKEN) });
      if (!live) {
        const op = this.held;
        this.held = null;
        op?.();
      }
    } else if (checks.some((c) => c.state === "added")) {
      this.set({ signatureCheck: "added", ...(this.snapshot.notice ? {} : { notice: this.say(SIGNATURE_ADDED, "info") }) });
    }
  }

  /** 確かめずにやめた：待っていた操作は行わない */
  declineSignature(): void {
    const s = this.snapshot.signature;
    this.held = null;
    if (s?.asking) {
      const { for: _, ...rest } = s;
      this.set({ signature: { ...rest, asking: false } });
    }
  }

  undo(): void {
    if (this.editor.canUndo && !this.recoveryMutation()) return;
    this.run = null;
    if (!this.editor.undo()) return;
    const step = this.done.pop();
    if (step) this.undone.push(step);
    this.pending = null;
    this.set({ selection: this.valid(step?.before ?? null), ghost: null, notice: null, dirty: this.unsavedAfterUndo() });
  }

  redo(): void {
    if (this.editor.canRedo && !this.recoveryMutation()) return;
    this.run = null;
    if (!this.editor.redo()) return;
    const step = this.undone.pop();
    if (step) this.done.push(step);
    this.pending = step?.pending ?? null;
    this.set({ selection: this.valid(step?.after ?? null), ghost: step?.ghost ?? null, notice: null, dirty: this.unsavedAfterUndo() });
  }

  /** 版 revision を保存した（そのあとに編集していれば、まだ保存していない変更がある） */
  saved(revision: number): void {
    // 保存できたら、復旧用コピーは要らない
    if (this.editor.revision === revision && this.recoveryMutation()) {
      this.savedPoint = this.editor.contentPoint;
      this.set({ dirty: false });
    }
  }

  /**
   * パソコンに入っているフォント（Local Font Access。最初の1回はブラウザが許可を求める）のうち、名前が書体の名前と
   * 合うものを読み、字形の取り寄せ元に加える。使えるフォントの数を返す。同じ書体かどうか（版）は、core が確かめる。
   */
  private async addLocalFonts(names: readonly string[]): Promise<number> {
    const query = (globalThis as { queryLocalFonts?: (options?: { postscriptNames?: string[] }) => Promise<LocalFont[]> }).queryLocalFonts;
    if (!query) return 0;
    let fonts = await query.call(globalThis, { postscriptNames: [...names] });
    if (fonts.length === 0) {
      // PostScript の名前が書体の名前と違う（空白・記号を落としたなど）：すべてのフォントの名前で比べる
      const wanted = new Set(names.map(normalize));
      fonts = (await query.call(globalThis)).filter((f) => [f.postscriptName, f.fullName, f.family].some((n) => wanted.has(normalize(n))));
    }
    let added = 0;
    for (const f of fonts.slice(0, 16)) added += this.editor.addFontSource(new Uint8Array(await (await f.blob()).arrayBuffer()));
    return added;
  }

  /** 先読みで読みに行った似た書体（読めなくても、2度は読みに行かない）と、先読みを確かめたキャレットの行 */
  private readonly readingAhead = new Set<string>();
  private aheadAt = "";

  /**
   * キャレットの行の書体に似た書体の候補（同梱の書体の土台）を、先に読んでおく（DocumentEditor.similarWantedAt）。書体に
   * ない字の1字目で、候補を読みに行く（数百 KB）のを待たせない。読み込みは待たずに返る（流れを止めない）。似た書体で
   * 補わないときは読まない。文書は変えない
   */
  readAhead(): void {
    const sel = this.snapshot.selection;
    if (!this.similar || !sel) return;
    const at = `${sel.page} ${sel.focus.line}`;
    if (at === this.aheadAt) return;
    this.aheadAt = at;
    const { page, focus } = sel;
    // 手伝いの流れがあれば、候補を読みながら、届いた候補から手本に合わせておく（書体にない字の1字目で、候補を
    // 合わせるのを待たせない）
    if (this.fitAhead && this.fitSoon(page, focus.line)) return;
    const ids = this.editor.similarWantedAt(page, focus.line).filter((id) => !this.loaded.has(id) && !this.readingAhead.has(id));
    if (ids.length === 0) return;
    for (const id of ids) this.readingAhead.add(id);
    this.loadSimilar(ids).catch(() => {});
  }

  /**
   * ページ page の行 line の書体に似た書体の候補を読み、届いたものから別の流れで手本に合わせ、すべて合わせたら、
   * 最もよく合うもの（core の bestFit。まとめて合わせたのと同じ）を編集器に覚えさせる（DocumentEditor.similarJobAt）。
   * 合わせる頼みがなければ（もう合わせてある・補えない行）false
   */
  private fitSoon(page: number, line: number): boolean {
    const fit = this.fitAhead;
    const job = fit ? this.editor.similarJobAt(page, line) : null;
    if (!fit || !job) return false;
    const key = `${job.fontRef.num} ${job.fontRef.gen} ${job.script}\n${job.key}`;
    if (this.fitting.has(key)) return true;
    this.fitting.add(key);
    const each = job.ids.map((id) =>
      this.loadOne(id).then((ok) => {
        const file = this.bases.get(id);
        return ok && file ? fit(job.samples, [file]) : undefined;
      }),
    );
    Promise.all(each)
      .then((fits) => {
        if (fits.every((f) => f !== undefined)) this.editor.rememberSimilarFit(job, bestFit(fits));
      })
      .catch(() => {})
      .finally(() => this.fitting.delete(key));
    return true;
  }

  /** 同梱の似た書体を読み、編集器に渡す（src/edit/similar-fonts.json の id。配信先の fonts/ 以下）。どれか読めれば true */
  private async loadSimilar(ids: readonly string[]): Promise<boolean> {
    const done = await Promise.all(ids.map((key) => this.loadOne(key)));
    return done.some(Boolean);
  }

  /** 読んでいる途中の似た書体（先読みと、打った字の取り寄せが、同じ書体を2度読まない） */
  private readonly loading = new Map<string, Promise<boolean>>();

  /** 似た書体 key（id は土台、"<id>#<番号>" は部分）を1つ読み、編集器に渡す。渡せた（もう渡してあった）なら true */
  private loadOne(key: string): Promise<boolean> {
    if (this.loaded.has(key)) return Promise.resolve(true);
    const known = this.loading.get(key);
    if (known) return known;
    const work = (async () => {
      // 書体は土台と部分に分けて配ってある（vite.config.ts）：id は土台、"<id>#<番号>" はその書体の部分（core が頼む）
      const manifest = await this.similarParts();
      const hash = key.lastIndexOf("#");
      const [id, part] = hash < 0 ? [key, null] : [key.slice(0, hash), Number(key.slice(hash + 1))];
      const entry = similarFonts.fonts.find((f) => f.id === id);
      const where = manifest?.fonts[id];
      if (!entry || !where) return false;
      const res = await fetch(`${import.meta.env.BASE_URL}fonts/${where.dir}/${part === null ? "base" : part}.ttf`);
      if (!res.ok) return false;
      const data = new Uint8Array(await res.arrayBuffer());
      if (!(part === null ? this.editor.addSimilarFont(id, entry.name, data, where.parts) : this.editor.addSimilarPart(id, part, data))) return false;
      if (part === null) this.bases.set(id, { id, name: entry.name, data, parts: where.parts });
      this.loaded.add(key);
      return true;
    })().finally(() => this.loading.delete(key));
    this.loading.set(key, work);
    return work;
  }

  /** 同梱の書体の、置き場と部分の一覧（fonts/parts.json。1度だけ読む） */
  private partsList: Promise<{ readonly fonts: Readonly<Record<string, { readonly dir: string; readonly parts: readonly number[] }>> } | null> | null = null;
  private similarParts() {
    this.partsList ??= fetch(`${import.meta.env.BASE_URL}fonts/parts.json`).then(
      (res) => (res.ok ? res.json() : null),
      () => null,
    );
    return this.partsList;
  }

  /** 選択が、今のページの行に当たるか（当たらなければ null） */
  private valid(sel: Selection | null): Selection | null {
    const page = sel && this.page(sel.page);
    if (!sel || !page) return null;
    for (const at of [sel.anchor, sel.focus]) {
      const line = page.lines[at.line];
      if (!line || line.locked || at.index > line.elements.length) return null;
    }
    return sel;
  }
}

/** 点 at（ベースラインの上）に立つキャレット。高さと向きは、行 line のもの */
function ghostAt(page: number, line: EditableLine, at: Vector): Ghost {
  const s = at[0] * line.direction[0] + at[1] * line.direction[1];
  const t = at[0] * line.normal[0] + at[1] * line.normal[1];
  return { page, top: PageEditor.point(line, s, t - line.ascent), bottom: PageEditor.point(line, s, t + line.descent) };
}

/** Local Font Access のフォント（使う分だけ） */
interface LocalFont {
  readonly postscriptName: string;
  readonly fullName: string;
  readonly family: string;
  blob(): Promise<Blob>;
}

/** 手の空いたときに呼ぶ（requestIdleCallback。なければ、少し後で） */
function idle(run: () => void): void {
  const request = (globalThis as { requestIdleCallback?: (run: () => void, options?: { timeout: number }) => number }).requestIdleCallback;
  if (request) request.call(globalThis, run, { timeout: 2000 });
  else setTimeout(run, 200);
}

const hasLocalFonts = () => typeof (globalThis as { queryLocalFonts?: unknown }).queryLocalFonts === "function";
/** 名前の比べ方：英数字だけ、小文字で */
const normalize = (name: string) => name.replace(/[^A-Za-z0-9]/g, "").toLowerCase();

/** 似た書体で補った知らせに添える、切り替えの場所（知らせは文書ごとに1回だけなので、そのときに伝える） */
/** 記入欄の書体にない字を書く同梱の書体（先のものから。かな・漢字・欧字のあるゴシック体） */
const FORM_FALLBACK = ["bizudgothic/BIZUDGothic-Regular.ttf"];
const SIMILAR_SWITCH = "下の「書体にない字を似た書体で補う」で切り替えられます。";

/**
 * 似た書体で補った知らせ。手本の字との形の違いが大きいとき（16/1000 em 以上：コーパスで本物との違いが平均 25/1000 em）は、
 * 形が違って見えうることも書く。アクセントだけを似た書体から取った字（é の e は元の書体）は、そう書く
 */
function similarNotice(used: readonly { readonly char: string; readonly typeface: string; readonly difference: number; readonly accentOnly?: boolean }[]): string {
  const chars = (list: typeof used) => list.map((u) => `「${u.char}」`).join("");
  const typefaces = (list: typeof used) => [...new Set(list.map((u) => u.typeface))].join("・");
  const whole = used.filter((u) => !u.accentOnly);
  const accent = used.filter((u) => u.accentOnly);
  const rough = whole.some((u) => u.difference >= 0.016);
  return [
    whole.length > 0 ? `${chars(whole)}は、この書体に字形がないため、似た書体（${typefaces(whole)}）の形を合わせて補いました。${rough ? "形が少し違って見えることがあります。" : ""}` : "",
    accent.length > 0 ? `${chars(accent)}は、この書体にアクセントの字形がないため、似た書体（${typefaces(accent)}）のアクセントを形を合わせて付けました。` : "",
    SIMILAR_SWITCH,
  ].join("");
}

function missing(chars: readonly string[], similar: boolean): string {
  const shown = chars.slice(0, 8).map((c) => `「${c}」`).join("");
  const why = similar ? "同じ書体のフォントが文書の中にもこのパソコンにも見つからず、似た書体にもその字がありませんでした" : "同じ書体のフォントが、文書の中にもこのパソコンにも見つかりませんでした";
  return `この行の書体には${shown}${chars.length > 8 ? "など" : ""}の字形がないため、入力できません（${why}）。`;
}

/** 入れる文字列：改行は段落の切れ目（\n）に、タブなどは空白に（人が打つ・貼る・AI が直す、どれも同じ） */
function inputText(text: string): string {
  return text.replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(/[\t\v\f]/g, " ");
}
