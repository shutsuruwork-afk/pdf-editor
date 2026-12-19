// ページの上に重ねる編集の層：行の上でのポインターの操作、キャレットと選択（行をまたぐ）の表示、キーボードと IME の入力。
// 文字はページの画（pdf.js が描いたもの）そのもので、ここには置かない（打った直後だけ、描き直しが届くまで、
// 編集した行を描いて見せる：echo.ts）。入力は、キャレットの位置に置いた見えない
// textarea で受ける（IME の候補の窓がキャレットのそばに出る。変換中の文字列は、その textarea を見せて表示する）。
import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { EditableLine, FormField, Position, Vector } from "@pdf-editor/core";
import type { PageGeometry } from "../view/PdfView";
import { drawEcho, drawSheet, paintEcho, warmColors } from "./echo";
import { paintRow, prepareRow, warmRow } from "./row-ink";
import { withoutLine } from "./backdrop";
import { timed } from "../perf";
import { COPY_RESTRICTED, PageView, type SessionClient } from "./client";
import { lineString, ordered } from "./lines";
import { nativeDeletion } from "./native-deletion";
import { paperPress } from "./paper-press";
import type { Snapshot } from "./session";
import { TextLayer } from "./TextLayer";
import { FormFields } from "./FormFields";

/** 行の枠から、これだけ離れたところまでを行の上とみなす（CSS px） */
const REACH = 5;

// 変換中の字の持ち主は、紙面を押した先ではなく、変換が始まった入力欄。別のページの編集層からでも、同じ文書の
// 変換が決着するまで、押した所への移動を待てるようにする（文書ごとに1つ）。
const nativeInputs = new WeakMap<SessionClient, {
  input: HTMLTextAreaElement;
  move?: { page: number; pointer: number; run: () => void };
}>();
/** 変換中は文書を編集する別の操作で入力欄を外さない。 */
export const composingIn = (session: SessionClient): boolean => nativeInputs.has(session);

/** 手の空いたときに先に読む仕事の、1回の長さ（ms）。速い機械の値：遅い機械では数倍になっても1こま（16ms）に収まる */
const WARM_SLICE = 4;

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

interface Props {
  session: SessionClient;
  /** 元のページ（0 から。編集の単位） */
  page: number;
  /**
   * その何枚目の枠か：0 は元のページ、1 からは、収まらない分を載せた続きのページ。ページの写し（行の位置）は、縦に
   * 続く1枚の上のもの：この枠には、この枚のずれ（PageView.sheetVector）を引いた位置に、この枚に載る行だけを描く
   */
  sheet: number;
  /** この枠（文書のページ）の座標の対応と、画 */
  geometry: PageGeometry;
  /** 反映の途中、または反映した版の画がまだない。旧版の座標を入力先にしない。 */
  editingPaused?: boolean;
}

/**
 * 編集の状態のうち、1ページの層が描くのに使うもの（pageSnapshot）。ほかのページの選択・映しは null。版は、画が描かれた
 * ページか、選択・映しのあるページだけが見る（ほかのページは、版が変わっても描き直さない）。view は、そのページの写し
 * （届くと、行が変わる）
 */
interface PageSnapshot {
  readonly revision: number;
  readonly selection: Snapshot["selection"];
  readonly ghost: Snapshot["ghost"];
  readonly echo: Snapshot["echo"];
  readonly predicted: Snapshot["predicted"];
  readonly view: PageView | null;
  /** つないだ AI の提案（このページに当たる所があるときだけ。ほかのページは undefined：提案が変わっても描き直さない） */
  readonly proposals: Snapshot["proposals"];
  /** 文書の記入欄（このページに欄があるときだけ） */
  readonly form: Snapshot["form"];
}

/** 記入欄の配列（版ごとに1つ）ごとの、欄のあるページ */
const formPages = new WeakMap<readonly FormField[], ReadonlySet<number>>();
function hasFields(form: readonly FormField[] | undefined, page: number): boolean {
  if (!form) return false;
  let pages = formPages.get(form);
  if (!pages) formPages.set(form, (pages = new Set(form.flatMap((f) => (f.refusal ? [] : f.widgets.map((w) => w.page))).filter((p): p is number => p !== null))));
  return pages.has(page);
}

function pageSnapshot(session: SessionClient, page: number, visible: boolean, before: PageSnapshot | null): PageSnapshot {
  const s = session.getSnapshot();
  const selection = s.selection?.page === page ? s.selection : null;
  const ghost = s.ghost?.page === page ? s.ghost : null;
  const echo = s.echo?.page === page ? s.echo : null;
  const mine = !!(selection || ghost || echo);
  const proposals = s.proposals?.some((p) => (p.kind === "field" ? p.at?.page === page : p.page === page && p.at)) ? s.proposals : undefined;
  const form = hasFields(s.form, page) ? s.form : undefined;
  const next: PageSnapshot = { revision: visible || mine ? s.revision : -1, selection, ghost, echo, predicted: mine ? s.predicted : undefined, view: session.known(page), proposals, form };
  if (before && (Object.keys(next) as (keyof PageSnapshot)[]).every((k) => before[k] === next[k])) return before;
  return next;
}

export function PageOverlay({ session, page, sheet, geometry: frame, editingPaused = false }: Props) {
  // 自分のページに関わる状態が変わったときだけ描き直す：200ページの本で、行を押す・1字打つたびに、全ページの層を
  // 描き直していた（監査 #53）
  const visible = frame.rendered !== null;
  const sliced = useRef<PageSnapshot | null>(null);
  const getPage = useCallback(() => (sliced.current = pageSnapshot(session, page, visible, sliced.current)), [session, page, visible]);
  const snap = useSyncExternalStore(session.subscribe, getPage);
  // 続きのページの枠：ページの写しの位置（縦に続く1枚の上）から、この枚のずれを引く（写しが届くまでは、行に触れない）
  const tall = sheet > 0 ? snap.view : null;
  const ready = sheet === 0 || tall !== null;
  const [vx, vy] = tall?.sheetVector(sheet) ?? [0, 0];
  const [fa, fb, fc, fd, fe, ff] = frame.toView;
  const geometry = useMemo<PageGeometry>(
    () => (vx === 0 && vy === 0 ? frame : { ...frame, toView: [fa, fb, fc, fd, fe - (fa * vx + fc * vy), ff - (fb * vx + fd * vy)] }),
    // frame は描き直すたびに新しい：中身で比べる（canvas・shown・drawAlike は、枠の今の画を返す関数：どの回のものでも同じ）
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [frame.rendered, fa, fb, fc, fd, fe, ff, vx, vy],
  );
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  // ソフトキーボードなどは Backspace・Delete をキーの名前でなく beforeinput だけで届ける。同じ本文の削除へ渡す。
  // 変換中でも beforeinput.isComposing が false になる入力機器がある。変換の始まりと終わりをその場で覚える。
  const nativeComposing = useRef(false);
  const onNativeBeforeInput = useCallback((ev: InputEvent) => {
    const deletion = nativeDeletion(ev, nativeComposing.current);
    if (!deletion) return;
    ev.preventDefault();
    session.remove(...deletion);
  }, [session]);
  const bindInput = useCallback((el: HTMLTextAreaElement | null) => {
    const previous = input.current;
    if (previous === el) return;
    if (previous && nativeInputs.get(session)?.input === previous) nativeInputs.delete(session);
    previous?.removeEventListener("beforeinput", onNativeBeforeInput);
    nativeComposing.current = false;
    input.current = el;
    el?.addEventListener("beforeinput", onNativeBeforeInput);
  }, [onNativeBeforeInput, session]);
  const [hover, setHover] = useState<{ line: number; locked: boolean } | null>(null);
  const [composing, setComposing] = useState(false);
  const [focused, setFocused] = useState(false);
  const dragging = useRef(false);
  const editGeneration = useRef(0);
  useLayoutEffect(() => {
    if (!editingPaused) return;
    dragging.current = false;
    editGeneration.current++;
  }, [editingPaused]);

  const [a, b, c, d, e, f] = geometry.toView;
  const toView = (p: Vector): Vector => [a * p[0] + c * p[1] + e, b * p[0] + d * p[1] + f];
  const det = a * d - b * c;
  /** ユーザー空間の長さ 1 が、CSS px でいくつか */
  const unit = Math.sqrt(Math.abs(det)) || 1;
  const toUser = (x: number, y: number): Vector => [(d * (x - e) - c * (y - f)) / det, (a * (y - f) - b * (x - e)) / det];
  const pointOf = (ev: { clientX: number; clientY: number }): Vector => {
    const r = root.current!.getBoundingClientRect();
    return toUser(ev.clientX - r.left, ev.clientY - r.top);
  };
  /**
   * ポインターのある枠（このページの、何枚目か）と、その枠でのポインターの点（縦に続く1枚の上の位置）。なぞって
   * いる間、ポインターは、押した枠から、同じページの別の枚の枠へ出うる。このページの枠の上になければ、この枠
   */
  const frameOf = (ev: { clientX: number; clientY: number }): { sheet: number; point: Vector } => {
    const over = document.elementFromPoint(ev.clientX, ev.clientY)?.closest<HTMLElement>("[data-overlay]");
    const [p, k = "0"] = (over?.dataset.overlay ?? "").split(".");
    const other = Number(k);
    const view = over && Number(p) === page + 1 && other !== sheet ? session.page(page) : null;
    if (!over || !view) return { sheet, point: pointOf(ev) };
    // 同じページの枠は、どれも同じ大きさ・同じ向き：ずれだけが違う
    const r = over.getBoundingClientRect();
    const [x, y] = [ev.clientX - r.left, ev.clientY - r.top];
    const v = view.sheetVector(other);
    const [oe, of] = [fe - (fa * v[0] + fc * v[1]), ff - (fb * v[0] + fd * v[1])];
    return { sheet: other, point: [(d * (x - oe) - c * (y - of)) / det, (a * (y - of) - b * (x - oe)) / det] };
  };

  // 字だけの続きのページ（足されたばかりのページ・打っている途中のページ）：ページの画が今の版でない間は、行の字形から
  // 描いて見せる（紙の色の上に、字だけ。古い画は、隠れる）。予測の行も、ここに出る
  const liveView = sheet > 0 && (geometry.rendered === null || geometry.rendered < snap.revision || !!snap.predicted) ? tall : null;
  const plain = liveView?.sheets?.plain[sheet] === true;
  const live = useMemo(
    () => (liveView && plain ? timed("echo", () => drawSheet(liveView, sheet, geometry)) : null),
    // geometry は描き直すたびに新しい：中身（a〜f）で比べる
    [liveView, plain, sheet, fa, fb, fc, fd, fe, ff, vx, vy],
  );
  // 描けなかった（字形の分からない字…）：編集の側に知らせる（描き直しは、打つ手が止まるのを待たない）
  useEffect(() => {
    if (liveView && plain && !live && snap.echo) session.unshown(snap.revision);
  }, [session, liveView, plain, live, snap.echo, snap.revision]);
  // 即時の映し（描き直しが届くまで、編集した行を描いて見せる。打った字の予測も：predict.ts）
  const echoEditor = !live && snap.echo?.page === page && snap.echo.sheet === sheet && geometry.rendered !== null && (geometry.rendered < snap.revision || !!snap.predicted) ? session.page(page) : null;
  // （同じ版・同じ画・同じ倍率なら、作り直さない：キャレットの点滅やポインターの動きでも、この層は描き直される）
  const shown = useMemo(
    () => (echoEditor && snap.echo ? timed("echo", () => drawEcho(echoEditor, snap.echo!, geometry, !!snap.predicted)) : null),
    // geometry は描き直すたびに新しい：中身（a〜f と rendered）で比べる
    [echoEditor, snap.echo, snap.predicted, geometry.rendered, a, b, c, d, e, f],
  );
  const echo = shown && "steps" in shown ? shown : null;
  const ink = shown && "row" in shown ? shown : null;
  // 映しを描けなかった：編集の側に知らせる（映しがなければ、描き直しは、打つ手が止まるのを待たない）
  useEffect(() => {
    if (echoEditor && snap.echo && !shown) session.unshown(snap.revision);
  }, [session, echoEditor, snap.echo, snap.revision, shown]);
  // ページの画が届いた版を、編集の側に知らせる（次の編集の映しは、届いた画を基準に始める）
  useEffect(() => {
    if (geometry.rendered !== null) session.rendered(page, geometry.rendered, sheet);
  }, [session, page, sheet, geometry.rendered]);
  // 層の幅（CSS px）：大きさが変わったときに読んでおく（打った直後に読むと、映しを足したばかりの層の配置を、
  // その場で計算させる：字の多いページで数 ms）
  const width = useRef<number | null>(null);
  useLayoutEffect(() => {
    const el = root.current;
    if (!el || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(() => (width.current = el.clientWidth));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  // 映しの下地：ページの画の写しに、前の字を消す・後ろへ送ったかたまりを移す、を当てたもの。描く前に用意する
  const echoCanvas = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const target = echoCanvas.current;
    const source = geometry.canvas();
    if (!target) return;
    const placed = echo && source && root.current ? timed("echo", () => paintEcho(target, source, width.current ?? root.current!.clientWidth, echo)) : null;
    target.style.display = placed ? "block" : "none";
    if (!placed) return;
    Object.assign(target.style, { left: `${placed.left}px`, top: `${placed.top}px`, width: `${placed.width}px`, height: `${placed.height}px` });
    // （geometry.canvas は、同じ版なら同じ画を返す）
  }, [echo]);
  // 確かめた行の字：ページの画と同じ大きさの面に描き、行の帯だけを見せる（描き直しと同じ画素の格子）
  const inkCanvas = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const target = inkCanvas.current;
    if (!target || !ink) return;
    target.style.display = ink.source === geometry.canvas() && timed("echo", () => paintRow(target, ink)) ? "block" : "none";
  }, [ink]);

  // ページの字の層（読むためのもの）は、打っているあいだ（映し・打った字の予測があるあいだ）は変えず、描き直しが届いて
  // 落ち着いてから、急がない描き直し（React の useDeferredValue）で変える。打つたびに層を変えると、組み直しで多くの行が
  // 変わる段落では、打つたびの主スレッドの仕事が延びた（監査の 4-2 字を打つ：細かい字のページ 23→35ms）
  const typing = !!snap.echo || !!snap.predicted;
  const settled = useRef<PageView | null>(null);
  if (!typing || !settled.current) settled.current = visible ? snap.view : null;
  const words = useDeferredValue(settled.current);

  const selection = !editingPaused && snap.selection?.page === page ? snap.selection : null;
  const ghost = !editingPaused && snap.ghost?.page === page && snap.ghost.sheet === sheet ? snap.ghost : null;
  const editor = selection || hover || snap.proposals ? session.page(page) : null;
  /** 行（写しの番号）が、この枠に載るか */
  const here = (i: number) => (editor?.sheetOf(i) ?? 0) === sheet;
  /** キャレットのある行（この枠に載るときだけ：入力は、キャレットのある枠で受ける） */
  const line = selection && here(selection.focus.line) ? (editor?.lines[selection.focus.line] ?? null) : null;
  const active = !!(selection && line) || !!ghost;
  const collapsed = !selection || (selection.anchor.line === selection.focus.line && selection.anchor.index === selection.focus.index);
  /** キャレットのある段落の、ほかの行（打つと一緒に組み直される範囲）のうち、この枠に載るもの */
  const siblings = selection && editor?.lines[selection.focus.line] ? (editor.paragraphs[editor.paragraphOf(selection.focus.line)] ?? []).filter((i) => i !== selection.focus.line && here(i)) : [];
  /**
   * 選択の、行ごとの範囲（行の向きの座標）。行の後ろの切れ目まで選んでいる行は、行の終わりの少し先まで塗る
   * （切れ目だけを選んでいても、見える）
   */
  const spans = (from: Position, to: Position): { line: EditableLine; from: number; to: number; key: number }[] => {
    const out: { line: EditableLine; from: number; to: number; key: number }[] = [];
    for (let i = from.line; editor && i <= to.line; i++) {
      const l = editor.lines[i];
      if (!l || !here(i)) continue;
      const a = l.stops[i === from.line ? from.index : 0]!;
      const b = l.stops[i === to.line ? to.index : l.elements.length]! + (i < to.line ? 0.25 * l.line.size : 0);
      if (a < b) out.push({ line: l, from: a, to: b, key: i });
    }
    return out;
  };
  const selected = selection && !collapsed ? spans(...ordered(selection)) : [];
  /**
   * AI の提案（反映まで文書は変えない：docs/tab-bridge.md）。今の字に取り消し線、直した後の字は黄色の帯にして行の上に
   * 描く（紙面の字は動かさない。組み直した形は反映してから）
   */
  const proposed = (snap.proposals ?? []).flatMap((p) => {
    if (p.kind !== "text" || p.page !== page || !p.at || !editor) return [];
    const parts = spans(p.at.from, p.at.to);
    // 字を足すだけの直し：足す所に細い印（消す字はないので、取り消し線は引かない）
    const l = editor.lines[p.at.from.line];
    const insert = parts.length === 0;
    if (insert && l) parts.push({ line: l, from: l.stops[p.at.from.index] ?? 0, to: (l.stops[p.at.from.index] ?? 0) + 0.08 * l.line.size, key: p.at.from.line });
    const replace = p.replace.slice(p.head, p.replace.length - p.tail);
    return parts.length ? [{ id: p.id, parts, replace, insert }] : [];
  });

  /** 記入欄への提案：欄を黄色で囲み、入れる値を欄の中に（欄の高さに合わせた大きさで）描く */
  const proposedFields = (snap.proposals ?? []).flatMap((p) => {
    if (p.kind !== "field" || p.at?.page !== page) return [];
    const [x0, y0, x1, y1] = p.at.rect;
    const corners = [toView([x0, y0]), toView([x1, y0]), toView([x1, y1]), toView([x0, y1])];
    const size = Math.max(4, Math.min(12, (y1 - y0) * 0.7));
    return [{ id: p.id, points: corners.map((c) => `${c[0].toFixed(2)},${c[1].toFixed(2)}`).join(" "), at: toView([x0 + 2, y0 + (y1 - y0 - size * 0.7) / 2]), size: size * unit, shown: p.shown }];
  });

  // キャレット（上端・下端。表示の座標）
  let caret: { top: Vector; bottom: Vector } | null = null;
  if (selection && line) {
    const s = line.stops[selection.focus.index] ?? line.stops[line.stops.length - 1]!;
    caret = { top: toView(PageView.point(line, s, line.baseline - line.ascent)), bottom: toView(PageView.point(line, s, line.baseline + line.descent)) };
  } else if (ghost) caret = { top: toView(ghost.top), bottom: toView(ghost.bottom) };

  // 見えているページ（画が描かれたもの）は、字と行を先に読んでおく（worker が読む。初めてポインターを載せた・押した
  // ときに待たないように）
  useEffect(() => {
    if (visible) session.page(page);
  }, [session, page, visible, snap.revision]);

  // キャレットを置いた段落の行の色を、手が空いたときに先に読んでおく（最初の1字の映しを待たせない：echo.ts の warmColors）
  const paragraph = selection && line && editor ? editor.paragraphOf(selection.focus.line) : -1;
  // キャレットの行を、ページの画と同じ描き方で描けるかを、手が空いたときに1度確かめる（row-ink.ts：映しを描き直しと
  // 同じ画にする）。今の版の画が届いていて、予測のないときだけ（確かめるのは、届いた画の行）
  const focusLine = selection && collapsed && line ? selection.focus.line : -1;
  const proofReady = !!editor && focusLine >= 0 && geometry.rendered === snap.revision && !snap.predicted && !!editor.cellChars(focusLine, 0);
  // 字の後ろに画像・図のある行（surface が behind）は、行の字を除いたページの画（下地）を背景にして確かめる：下地の
  // バイト列は手伝いの worker（backdrop.ts）が作り、ページの画と同じ描き方で別の読み手が描く（drawAlike）。どれも手の
  // 空いたときの仕事で、打鍵が来たら（予測・新しい版で、この effect が外れる）取り下げ、次に手が空いたときにやり直す。
  // 下地は、その行の字だけが変わった版でも同じ：前に作った下地で確かめられれば、作り直さない
  const backdrop = useRef<{ key: string; canvas: HTMLCanvasElement } | null>(null);
  useEffect(() => {
    if (!proofReady || !editor || editor.surface === "obstructed") return;
    let stopped = false;
    const pending: { cancel: () => void }[] = [];
    const later = (run: () => void) => {
      if (typeof requestIdleCallback === "function") {
        const id = requestIdleCallback(run, { timeout: 500 });
        pending.push({ cancel: () => cancelIdleCallback(id) });
      } else {
        const id = setTimeout(run, 50);
        pending.push({ cancel: () => clearTimeout(id) });
      }
    };
    // 確かめられたら、映しを描く面も先に用意する（row-ink.ts の warmRow）
    const proof = (canvas: HTMLCanvasElement | null = null) => {
      const ok = timed("echo-proof", () => prepareRow(editor, focusLine, geometry, canvas));
      if (ok && inkCanvas.current) warmRow(inkCanvas.current, geometry);
      return ok;
    };
    later(() => {
      if (editor.surface !== "behind") return void proof();
      const line = editor.lines[focusLine];
      const data = geometry.shown?.();
      if (!line || !data || !geometry.drawAlike) return;
      const key = `${page} ${focusLine} ${line.baseline} ${a} ${b} ${c} ${d} ${e} ${f} ${window.devicePixelRatio}`;
      const known = backdrop.current?.key === key ? backdrop.current.canvas : null;
      if (known && proof(known)) return;
      // 続きのページの枠は、行の四角がその枚のずれの分だけ違う：下地は元のページの枠だけで作る
      if (sheet !== 0 || geometry.index === undefined) return;
      const bytes = withoutLine(data, geometry.index, line);
      pending.push(bytes);
      void bytes.promise.then((made) => {
        if (stopped || !made) return;
        const drawing = geometry.drawAlike!(made);
        pending.push(drawing);
        return drawing.promise.then((canvas) => {
          if (stopped || !canvas) return;
          later(() => {
            if (!stopped && proof(canvas)) backdrop.current = { key, canvas };
          });
        });
      });
    });
    return () => {
      stopped = true;
      for (const p of pending) p.cancel();
    };
    // geometry は描き直すたびに新しい：中身（a〜f と rendered）で比べる
  }, [proofReady, editor, focusLine, page, sheet, geometry.rendered, a, b, c, d, e, f]);
  useEffect(() => {
    if (!editor || paragraph < 0 || geometry.rendered === null) return;
    const rows = (editor.paragraphs[paragraph] ?? []).filter((i) => editor.sheetOf(i) === sheet).map((i) => editor.lines[i]!).filter(Boolean);
    // 長い段落（本の1ページが1段落など）を一度に読むと、遅い機械では1つの仕事が 50ms を越える（監査 #53）：手の空いた
    // あいだに、WARM_SLICE ms ずつ（少なくとも1行）。その間に届いた入力を待たせない
    if (typeof requestIdleCallback === "function") {
      let id = 0;
      const run = (deadline: IdleDeadline) => {
        const until = performance.now() + WARM_SLICE;
        do warmColors(rows.splice(0, 1), geometry);
        while (rows.length > 0 && deadline.timeRemaining() > 0 && performance.now() < until);
        if (rows.length > 0) id = requestIdleCallback(run, { timeout: 500 });
      };
      id = requestIdleCallback(run, { timeout: 500 });
      return () => cancelIdleCallback(id);
    }
    const id = setTimeout(() => warmColors(rows, geometry), 50);
    return () => clearTimeout(id);
    // geometry は描き直すたびに新しい：中身（a〜f と rendered）で比べる
  }, [editor, paragraph, sheet, geometry.rendered, a, b, c, d, e, f]);

  // 次の打鍵の映しを、手の空いたときに先に用意する：試しの予測（client の rehearse）を描いて捨て、消す行の字形の
  // path・行の字の path・色を覚えさせる（打ってから作ると、最初の1字の映しが、そのぶん遅れる）。見本は、キャレットを
  // 置いた後に届く：届いたら、もう一度
  useEffect(() => {
    if (!selection || geometry.rendered === null || typeof requestIdleCallback !== "function") return;
    let id = 0;
    const run = () => {
      id = 0;
      const p = session.rehearse();
      if (p?.snapshot.echo && p.view.index === page && p.snapshot.echo.sheet === sheet) drawEcho(p.view, p.snapshot.echo, geometry);
    };
    const soon = () => {
      if (!id) id = requestIdleCallback(run, { timeout: 500 });
    };
    soon();
    session.prepared.add(soon);
    return () => {
      session.prepared.delete(soon);
      if (id) cancelIdleCallback(id);
    };
    // geometry は描き直すたびに新しい：中身（a〜f と rendered）で比べる
  }, [session, page, selection, geometry.rendered, a, b, c, d, e, f]);

  // 入力を受ける textarea に、キャレットがある間はフォーカスを置く（置いてあれば呼ばない：focus は、打つたびに
  // その場で様式を計算させる）
  useEffect(() => {
    if (active && input.current && document.activeElement !== input.current) input.current.focus({ preventScroll: true });
  }, [active, snap.selection, snap.ghost]);

  // 版が変わったら、ホバーしていた行はもう同じ行とは限らない
  useEffect(() => {
    setHover(null);
  }, [snap.revision]);

  // キャレットが画面の外に出たら、見えるところまで動かす（打っている・キーで動かしているとき）
  const caretKey = caret ? `${caret.top[0].toFixed(1)},${caret.top[1].toFixed(1)},${caret.bottom[1].toFixed(1)}` : "";
  // （次のこまの描く前に：打った直後のこの場では、映しを足したばかりの層の配置を、その場で計算させる）
  useEffect(() => {
    if (!caretKey || dragging.current || !focused) return;
    const id = requestAnimationFrame(() => input.current?.scrollIntoView({ block: "nearest", inline: "nearest" }));
    return () => cancelAnimationFrame(id);
  }, [caretKey, focused]);

  const box = (l: EditableLine, from: number, to: number): string => {
    const top = l.baseline - l.ascent;
    const bottom = l.baseline + l.descent;
    return [PageView.point(l, from, top), PageView.point(l, to, top), PageView.point(l, to, bottom), PageView.point(l, from, bottom)]
      .map(toView)
      .map((p) => `${p[0].toFixed(2)},${p[1].toFixed(2)}`)
      .join(" ");
  };

  const hovered = !editingPaused && hover && !dragging.current ? (editor?.lines[hover.line] ?? null) : null;

  function onPointerDown(ev: React.PointerEvent<HTMLDivElement>) {
    if (ev.button !== 0 || root.current?.inert) return;
    const start = ev.nativeEvent;
    if (!ready) return;
    // 連打は、同じ枠の中でだけ数える（続きのページの枠は、元のページと別の紙）
    const generation = editGeneration.current;
    paperPress(ev.currentTarget, start, session, sheet === 0 ? page : page + sheet / 1000, (drag, count) => {
      if (generation === editGeneration.current) press(start, drag, count);
    });
  }

  function press(ev: PointerEvent, drag: PointerEvent | null, count: number) {
    if (!root.current?.isConnected || root.current.inert) return;
    const point = pointOf(ev);
    const reach = REACH / unit;
    const mode = ev.shiftKey ? "extend" : count === 2 ? "word" : count >= 3 ? "paragraph" : "caret";
    const native = nativeInputs.get(session);
    if (native?.input.isConnected && native.input === document.activeElement) {
      // 変換中に入力欄をこの押す操作で外すと、別の位置で確定したり、変換そのものが消えたりする。紙面の位置として
      // 覚え、変換が決着してから移る（確定の後は、もう離したポインターを捕まえない）。
      ev.preventDefault();
      dragging.current = false;
      const generation = editGeneration.current;
      native.move = {
        page, pointer: ev.pointerId,
        run: () => {
          if (generation === editGeneration.current && root.current?.isConnected && !root.current.inert) session.press(page, point, reach, mode, sheet);
        },
      };
      return;
    }
    const selects = session.press(page, point, reach, mode, sheet);
    if (ev.pointerType === "touch") {
      if (selects && count === 1 && drag) {
        const over = frameOf(drag);
        session.drag(page, over.point, over.sheet);
      }
    } else if (selects) {
      dragging.current = count === 1;
      root.current!.setPointerCapture(ev.pointerId);
    }
  }

  function onPointerMove(ev: React.PointerEvent) {
    if (ev.pointerType === "touch" || root.current?.inert) return;
    if (!ready) return;
    if (dragging.current) {
      const over = frameOf(ev);
      return session.drag(page, over.point, over.sheet);
    }
    const at = session.hit(page, pointOf(ev), REACH / unit, sheet);
    setHover((h) => (at ? (h && h.line === at.line && h.locked === !!at.locked ? h : { line: at.line, locked: !!at.locked }) : null));
  }

  function onPointerUp(ev: React.PointerEvent) {
    if (ev.pointerType === "touch") return;
    dragging.current = false;
    if (root.current!.hasPointerCapture(ev.pointerId)) root.current!.releasePointerCapture(ev.pointerId);
  }

  /** 行の向きから、矢印キーの意味を決める：行の進む向きのキーは字を動かし、行送りの向きのキーは隣の行へ */
  function arrow(key: string): { along: 1 | -1 } | { across: 1 | -1 } | null {
    if (!line) return null;
    const view = (v: Vector): Vector => [a * v[0] + c * v[1], b * v[0] + d * v[1]];
    const dir = view(line.direction);
    const normal = view(line.normal);
    const keyOf = (v: Vector) => (Math.abs(v[0]) >= Math.abs(v[1]) ? (v[0] >= 0 ? "ArrowRight" : "ArrowLeft") : v[1] >= 0 ? "ArrowDown" : "ArrowUp");
    const opposite: Record<string, string> = { ArrowRight: "ArrowLeft", ArrowLeft: "ArrowRight", ArrowDown: "ArrowUp", ArrowUp: "ArrowDown" };
    const forward = keyOf(dir);
    let next = keyOf(normal);
    // 斜めの行で2つが同じ軸になったら、行送りは残りの軸に割り当てる
    if (next === forward || next === opposite[forward]) next = forward === "ArrowRight" || forward === "ArrowLeft" ? (normal[1] >= 0 ? "ArrowDown" : "ArrowUp") : normal[0] >= 0 ? "ArrowRight" : "ArrowLeft";
    if (key === forward) return { along: 1 };
    if (key === opposite[forward]) return { along: -1 };
    if (key === next) return { across: 1 };
    if (key === opposite[next]) return { across: -1 };
    return null;
  }

  function onKeyDown(ev: React.KeyboardEvent) {
    // 変換中のキーは IME のもの
    if (ev.nativeEvent.isComposing || ev.keyCode === 229) return;
    const mod = isMac ? ev.metaKey : ev.ctrlKey;
    const word = isMac ? ev.altKey : ev.ctrlKey;
    const handled = () => ev.preventDefault();
    if (ghost && !selection) {
      // 字のない所のキャレット（字をすべて消した段落・改行で作った空の段落）：打てば入る。改行は空の段落を足し、
      // 後退は減らす（どちらも、できる所でだけ）。ほかのキーでは動かない
      if (ev.key === "Escape") handled(), session.clear();
      else if (ev.key === "Enter") handled(), session.insert("\n");
      else if (ev.key === "Backspace") handled(), session.remove(-1);
      else if (ev.key === "Delete" || ev.key.startsWith("Arrow") || ev.key === "Home" || ev.key === "End") handled();
      return;
    }
    switch (ev.key) {
      case "ArrowLeft":
      case "ArrowRight":
      case "ArrowUp":
      case "ArrowDown": {
        const to = arrow(ev.key);
        handled();
        if (!to) return;
        if ("along" in to) {
          if (isMac && ev.metaKey) session.moveToEdge(to.along > 0 ? "end" : "start", ev.shiftKey);
          else session.move(to.along, ev.shiftKey, word ? "word" : "element");
        } else session.moveLine(to.across, ev.shiftKey);
        return;
      }
      case "Home":
      case "End":
        handled();
        return session.moveToEdge(ev.key === "Home" ? "start" : "end", ev.shiftKey);
      case "Backspace":
      case "Delete":
        handled();
        return session.remove(ev.key === "Backspace" ? -1 : 1, word ? "word" : "element");
      case "Enter":
        // 改行は、段落の切れ目（キャレットから後ろが、次の行から新しい段落になる）
        handled();
        return session.insert("\n");
      case "Escape":
        handled();
        return session.clear();
      case "a":
      case "A":
        if (mod) handled(), session.selectParagraph();
        return;
    }
  }

  /** textarea に入った文字列を、文書に入れる */
  function commit() {
    const el = input.current!;
    const text = el.value;
    el.value = "";
    if (text) session.insert(text);
  }

  const height = caret ? Math.hypot(caret.bottom[0] - caret.top[0], caret.bottom[1] - caret.top[1]) : 0;
  const angle = caret ? (Math.atan2(caret.bottom[0] - caret.top[0], caret.bottom[1] - caret.top[1]) * -180) / Math.PI : 0;

  function blockedCopy(): boolean {
    if (!session.getSnapshot().copyRestricted) return false;
    session.notify(COPY_RESTRICTED);
    return true;
  }

  return (
    <>
    {editingPaused && visible && <span aria-hidden="true"
      style={{ position: "absolute", right: 8, top: 8, padding: "3px 8px", background: "var(--toolbar)", pointerEvents: "none" }}>
      紙面を更新中。更新後に編集できます。
    </span>}
    <div
      ref={root}
      inert={editingPaused}
      // 元のページの枠は、その番号（1 から）。続きのページの枠は「番号.何枚目か」
      data-overlay={sheet === 0 ? page + 1 : `${page + 1}.${sheet}`}
      // 押してもフォーカスを奪わせない（入力の textarea に置いたままにする）
      onMouseDown={(ev) => ev.preventDefault()}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={(ev) => {
        const native = nativeInputs.get(session);
        if (native?.move?.page === page && native.move.pointer === ev.pointerId) native.move = undefined;
        onPointerUp(ev);
      }}
      onPointerLeave={() => setHover(null)}
      // overflow は clip（hidden は、キャレットがページの外に出たとき、入力欄を見せようとしてブラウザが層ごと送り、
      // ページの画とずれる）
      style={{ position: "absolute", inset: 0, overflow: "clip", cursor: hover ? (hover.locked ? "not-allowed" : "text") : "default", userSelect: "none", WebkitUserSelect: "none" }}
    >
      {words && <TextLayer lines={words.lines} paragraphs={words.paragraphs} pending={words !== snap.view} page={page} sheet={sheet} sheets={words.sheets?.lines} a={a} b={b} c={c} d={d} e={e} f={f} />}
      {echo && <canvas ref={echoCanvas} data-echo-picture="" style={{ position: "absolute", display: "none", pointerEvents: "none" }} aria-hidden="true" />}
      {/* 確かめた行の映しの面は、キャレットのあるページでは映しのない間も置いておく（手の空いたときに用意した面を、
          打ったときにそのまま使う：row-ink.ts の warmRow） */}
      {(ink || selection) && (
        <div data-echo={ink ? snap.revision : undefined} data-predicted={(ink && snap.predicted) || undefined} data-row-ink={ink ? "" : undefined} aria-hidden="true"
          style={{ position: "absolute", pointerEvents: "none", overflow: "clip", ...(ink ? ink.area : { display: "none" }) }}>
          <canvas ref={inkCanvas} data-echo-picture="" style={{ position: "absolute", display: "none", ...(ink ? ink.place : {}) }} />
        </div>
      )}
      <svg width="100%" height="100%" style={{ position: "absolute", inset: 0, pointerEvents: "none" }} aria-hidden="true">
        {live && (
          // 字だけの続きのページ：紙の色で枠を覆い（古い画を隠す）、今の行の字形を描く
          <g data-echo={snap.revision} data-live="" data-predicted={snap.predicted || undefined}>
            <rect x="0" y="0" width="100%" height="100%" fill="#fff" />
            {live.map((g, i) => (
              <path key={i} d={g.d} fill={g.fill} />
            ))}
          </g>
        )}
        {echo && (
          <g data-echo={snap.revision} data-predicted={snap.predicted || undefined}>
            {echo.glyphs.map((g, i) => (
              <path key={i} d={g.d} fill={g.fill} />
            ))}
            {echo.texts.map((t, i) => (
              <text key={`text-${i}`} data-stand-in="" transform={t.transform} fill={t.fill} fontSize={100} fontFamily="serif">
                {t.text}
              </text>
            ))}
            {echo.over.map((r, i) => (
              <rect key={`over-${i}`} x={r.x} y={r.y} width={r.width} height={r.height} fill={r.fill} />
            ))}
          </g>
        )}
        {hovered && here(hover!.line) && (!selection || hover!.line !== selection.focus.line) && (
          <polygon className={hover!.locked ? "line-hover locked" : "line-hover"} points={box(hovered, hovered.stops[0]!, hovered.stops[hovered.stops.length - 1]!)} />
        )}
        {siblings.map((i) => {
          const l = editor!.lines[i]!;
          return <polygon key={i} className="paragraph-active" data-paragraph-line="" points={box(l, l.stops[0]!, l.stops[l.stops.length - 1]!)} />;
        })}
        {selection && line && <polygon className="line-active" points={box(line, line.stops[0]!, line.stops[line.stops.length - 1]!)} />}
        {proposed.map((p) => (
          <g key={p.id} data-proposal={p.id}>
            {p.parts.map((s) => {
              const y = s.line.baseline - s.line.ascent * 0.35;
              const [a, b] = [toView(PageView.point(s.line, s.from, y)), toView(PageView.point(s.line, s.to, y))];
              return (
                <g key={s.key}>
                  <polygon className="proposal-mark" points={box(s.line, s.from, s.to)} />
                  {!p.insert && <line className="proposal-strike" x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]} />}
                </g>
              );
            })}
            {p.replace && (() => {
              // 直した後の字：最初の行の頭の上に、行と同じ向きで（行の字の大きさの 0.8 倍）
              const l = p.parts[0]!.line, from = p.parts[0]!.from;
              const at = toView(PageView.point(l, from, l.baseline - l.ascent - l.line.size * 0.15));
              const ahead = toView(PageView.point(l, from + 1, l.baseline - l.ascent - l.line.size * 0.15));
              const angle = (Math.atan2(ahead[1] - at[1], ahead[0] - at[0]) * 180) / Math.PI;
              return (
                <text className="proposal-text" data-proposal-text="" x={at[0]} y={at[1]} fontSize={l.line.size * 0.8 * unit}
                  transform={angle ? `rotate(${angle.toFixed(2)} ${at[0].toFixed(2)} ${at[1].toFixed(2)})` : undefined}>
                  {p.replace.replace(/\n/g, " ⏎ ")}
                </text>
              );
            })()}
          </g>
        ))}
        {proposedFields.map((p) => (
          <g key={p.id} data-proposal={p.id} data-proposal-field="">
            <polygon className="proposal-mark" points={p.points} />
            {p.shown && (
              <text className="proposal-text" data-proposal-text="" x={p.at[0]} y={p.at[1]} fontSize={p.size}>
                {p.shown.replace(/\n/g, " ⏎ ")}
              </text>
            )}
          </g>
        ))}
        {selected.map((s) => (
          <polygon key={s.key} className="selection" data-selection="" points={box(s.line, s.from, s.to)} />
        ))}
        {caret && collapsed && !composing && (
          <line
            // 動かすたびに点滅をやり直す（動かした直後は必ず見える）
            key={`${caretKey}:${snap.revision}`}
            className={focused ? "caret blinking" : "caret"}
            data-caret=""
            x1={caret.top[0]}
            y1={caret.top[1]}
            x2={caret.bottom[0]}
            y2={caret.bottom[1]}
          />
        )}
      </svg>
      {snap.form && visible && <FormFields fields={snap.form} page={page} toView={toView} unit={unit} session={session} />}
      {active && caret && (
        <span id={`edit-where-${page}`} className="visually-hidden">{where(page, selection, line, collapsed, session)}</span>
      )}
      {active && caret && (
        <textarea
          ref={bindInput}
          className={composing ? "edit-input composing" : "edit-input"}
          aria-label="選んだ段落の文字を編集"
          aria-describedby={`edit-where-${page}`}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
          rows={1}
          style={{
            left: caret.top[0],
            top: caret.top[1],
            height: Math.max(height, 8),
            fontSize: Math.max(8, height * 0.75),
            lineHeight: `${Math.max(height, 8)}px`,
            transform: Math.abs(angle) > 0.5 ? `rotate(${angle}deg)` : undefined,
          }}
          onKeyDown={onKeyDown}
          onInput={(ev) => {
            // 変換中の文字列は、確定してから入れる
            if (!(ev.nativeEvent as InputEvent).isComposing && !composing) commit();
          }}
          onCompositionStart={(ev) => {
            nativeComposing.current = true;
            nativeInputs.set(session, { input: ev.currentTarget });
            setComposing(true);
            session.composing();
          }}
          onCompositionEnd={(ev) => {
            const native = nativeInputs.get(session);
            nativeComposing.current = false;
            setComposing(false);
            commit();
            if (native?.input === ev.currentTarget) {
              nativeInputs.delete(session);
              // 先に確定した入力を送り、入力欄に続けて届く同じイベントの処理を終えてから移す。
              queueMicrotask(() => {
                if (native.input.isConnected && native.input === document.activeElement && !nativeInputs.has(session)) native.move?.run();
              });
            }
          }}
          onCopy={(ev) => {
            ev.preventDefault();
            if (blockedCopy()) return;
            ev.clipboardData.setData("text/plain", session.selectedText());
          }}
          onCut={(ev) => {
            ev.preventDefault();
            if (blockedCopy()) return;
            const copied = session.selectedForCut();
            if (!copied) return;
            ev.clipboardData.setData("text/plain", copied.text);
            session.cutCopied(copied);
          }}
          onPaste={(ev) => {
            ev.preventDefault();
            session.insert(ev.clipboardData.getData("text/plain"));
          }}
          onFocus={() => setFocused(true)}
          onBlur={(ev) => {
            if (nativeInputs.get(session)?.input === ev.currentTarget) nativeInputs.delete(session);
            setFocused(false);
            nativeComposing.current = false;
            setComposing(false);
          }}
        />
      )}
    </div>
    </>
  );
}

/** 前後に見せる字の数 */
const AROUND = 16;

/**
 * 入力欄の説明（見えない。読み上げとブラウザを操作する AI のため）：どのページの、行のどこにキャレットがあるか（前後の字）、
 * 何を選んでいるか。入力欄そのものは空のまま（打った字を受けるだけ）なので、ここで今の場所を伝える。字の書き出しを禁じた
 * 文書では、字を出さない（場所だけ）
 */
function where(page: number, selection: Snapshot["selection"], line: EditableLine | null, collapsed: boolean, session: SessionClient): string {
  const at = `${page + 1}ページ`;
  if (!selection || !line) return `${at}、字のない所`;
  if (session.getSnapshot().copyRestricted) return `${at}、${selection.focus.line + 1}行目`;
  if (!collapsed) return `${at}、選んだ字：「${session.selectedText()}」`;
  const text = lineString(line);
  const parts = line.elements.slice(0, selection.focus.index).map((e) => (e.kind === "cell" ? e.text : " "));
  const i = parts.join("").length;
  return `${at}、キャレット：「${text.slice(Math.max(0, i - AROUND), i)}｜${text.slice(i, i + AROUND)}」`;
}
