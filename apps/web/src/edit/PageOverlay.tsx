// ページの上に重ねる編集の層：行の上でのポインターの操作、キャレットと選択（行をまたぐ）の表示、キーボードと IME の入力。
// 文字はページの画（pdf.js が描いたもの）そのもので、ここには置かない（打った直後だけ、描き直しが届くまで、
// 編集した行を描いて見せる：echo.ts）。入力は、キャレットの位置に置いた見えない
// textarea で受ける（IME の候補の窓がキャレットのそばに出る。変換中の文字列は、その textarea を見せて表示する）。
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { EditableLine, Vector } from "@pdf-editor/core";
import type { PageGeometry } from "../view/PdfView";
import { paintRow, prepareRow, rowInk, samePaper, type RowInk } from "./row-ink";
import { drawEcho, paintEcho, paperPreview, warmColors } from "./echo";
import { timed } from "../perf";
import { PageView, type SessionClient } from "./client";
import { lineQuad, ordered } from "./lines";
import { prepareGround } from "../view/ground";

/** 行の枠から、これだけ離れたところまでを行の上とみなす（CSS px） */
const REACH = 5;
/** 続けて押したとみなす間隔（ms）と距離（CSS px） */
const MULTI_CLICK_MS = 450;
const MULTI_CLICK_DISTANCE = 5;

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

interface Props {
  session: SessionClient;
  page: number;
  geometry: PageGeometry;
}

// この版の次をまだ描けなくても、最後に描けた確定行を、古い紙面に巻き戻さない。
// 保存可能な写しで実際に描けたものだけ。一つの紙面・倍率からは持ち出さない。
interface Painted {
  session: SessionClient;
  page: number;
  revision: number;
  ink: RowInk;
}

export function PageOverlay({ session, page, geometry }: Props) {
  const snap = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const [hover, setHover] = useState<{ line: number; locked: boolean } | null>(null);
  const [composing, setComposing] = useState(false);
  const [focused, setFocused] = useState(false);
  const clicks = useRef({ time: 0, x: 0, y: 0, count: 0 });
  const dragging = useRef(false);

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

  // 即時の映し（描き直しが届くまで、編集した行を描いて見せる。打った字の予測も：predict.ts）
  const echoEditor = snap.echo?.page === page && geometry.rendered !== null && (geometry.rendered < snap.revision || !!snap.predicted) ? session.page(page) : null;
  // 取り消し等で映しがないときは、ほかの行がない、または全部の描き方が変わらないことも確かめる。
  // 前の版のバイト列や履歴上の位置には頼らず、届いた新しい写しそのものを使う。
  const selectedLine = snap.selection?.focus.line ?? -1;
  const history = !snap.echo && !snap.predicted && snap.selection?.page === page && geometry.rendered !== null &&
    snap.revision === geometry.rendered + 1 ? session.page(page) : null;
  // （同じ版・同じ画・同じ倍率なら、作り直さない：キャレットの点滅やポインターの動きでも、この層は描き直される）
  // 描画面が取れない版には、古い字と重なる上絵だけを出さず、表示済みの印も置かない。
  const [failedAt, fail] = useState<number | null>(null);
  const preview = useMemo(
    () => {
      if (failedAt === snap.revision) return null;
      if (echoEditor && snap.echo) return timed("echo", () => paperPreview(drawEcho(echoEditor, snap.echo!, geometry, !snap.predicted)));
      if (history && (history.surface === "single" || history.otherRows)) {
        return timed("echo", () => rowInk(history, selectedLine, null, geometry));
      }
      return null;
    },
    // geometry は描き直すたびに新しい：中身（a〜f と rendered）で比べる
    [echoEditor, history, selectedLine, snap.echo, snap.predicted, geometry.rendered, a, b, c, d, e, f, failedAt, snap.revision],
  );
  const [painted, keep] = useState<Painted | null>(null);
  const echo = preview && "steps" in preview ? preview : null;
  // 打ってから答えが届くまでは、キャレットは動かせても、字を入れられるかは未確定。
  const current = preview && "row" in preview && !snap.predicted ? preview : null;
  const retained = !current && !echo && failedAt !== snap.revision && painted && painted.session === session && painted.page === page &&
    painted.revision <= snap.revision && samePaper(painted.ink, geometry, painted.revision) ? painted : null;
  const ink = current ?? retained?.ink;
  // 映しを描けなかった：編集の側に知らせる（映しがなければ、描き直しは、打つ手が止まるのを待たない）
  useEffect(() => {
    if (echoEditor && snap.echo && !preview) session.unshown(snap.revision);
  }, [session, echoEditor, snap.echo, snap.revision, preview]);
  // ページの画が届いた版を、編集の側に知らせる（次の編集の映しは、届いた画を基準に始める）
  useEffect(() => {
    if (geometry.rendered !== null) session.rendered(page, geometry.rendered);
  }, [session, page, geometry.rendered]);
  // 映しの下地：ページの画の写しに、前の字を消す・後ろへ送ったかたまりを移す、を当てたもの。描く前に用意する
  const echoCanvas = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const target = echoCanvas.current;
    const source = geometry.canvas();
    if (!ink && painted) keep(null);
    if (!target) return;
    if (ink) {
      const ok = source === ink.source && timed("echo", () => paintRow(target, ink));
      target.style.display = ok ? "block" : "none";
      if (!ok) fail(snap.revision);
      else if (current && current !== painted?.ink) keep({ session, page, revision: snap.revision, ink: current });
      return;
    }
    const placed = echo && source && root.current ? timed("echo", () => paintEcho(target, source, root.current!.clientWidth, echo)) : null;
    target.style.display = placed ? "block" : "none";
    if (!placed) {
      if (echo && (echo.ground || echo.steps.length || echo.paint.length)) fail(snap.revision);
      return;
    }
    Object.assign(target.style, { left: `${placed.left}px`, top: `${placed.top}px`, width: `${placed.width}px`, height: `${placed.height}px` });
    // （geometry.canvas は、同じ版なら同じ画を返す）
  }, [echo, ink, current, painted, session, page, snap.revision]);

  const selection = snap.selection?.page === page ? snap.selection : null;
  const ghost = snap.ghost?.page === page ? snap.ghost : null;
  const editor = selection || hover ? session.page(page) : null;
  /** キャレットのある行 */
  const line = selection ? (editor?.lines[selection.focus.line] ?? null) : null;
  const active = !!(selection && line) || !!ghost;
  const collapsed = !selection || (selection.anchor.line === selection.focus.line && selection.anchor.index === selection.focus.index);
  /** キャレットのある段落の、ほかの行（打つと一緒に組み直される範囲） */
  const siblings = selection && line && editor ? (editor.paragraphs[editor.paragraphOf(selection.focus.line)] ?? []).filter((i) => i !== selection.focus.line) : [];
  /**
   * 選択の、行ごとの範囲（行の向きの座標）。行の後ろの切れ目まで選んでいる行は、行の終わりの少し先まで塗る
   * （切れ目だけを選んでいても、見える）
   */
  const selected: { line: EditableLine; from: number; to: number; key: number }[] = [];
  if (selection && editor && !collapsed) {
    const [from, to] = ordered(selection);
    for (let i = from.line; i <= to.line; i++) {
      const l = editor.lines[i];
      if (!l) continue;
      const a = l.stops[i === from.line ? from.index : 0]!;
      const b = l.stops[i === to.line ? to.index : l.elements.length]! + (i < to.line ? 0.25 * l.line.size : 0);
      if (a < b) selected.push({ line: l, from: a, to: b, key: i });
    }
  }

  // キャレット（上端・下端。表示の座標）
  let caret: { top: Vector; bottom: Vector } | null = null;
  if (selection && line) {
    const s = line.stops[selection.focus.index] ?? line.stops[line.stops.length - 1]!;
    caret = { top: toView(PageView.point(line, s, line.baseline - line.ascent)), bottom: toView(PageView.point(line, s, line.baseline + line.descent)) };
  } else if (ghost) caret = { top: toView(ghost.top), bottom: toView(ghost.bottom) };

  // 見えているページ（画が描かれたもの）は、字と行を先に読んでおく（worker が読む。初めてポインターを載せた・押した
  // ときに待たないように）
  const visible = geometry.rendered !== null;
  useEffect(() => {
    if (visible) session.page(page);
  }, [session, page, visible, snap.revision]);

  useLayoutEffect(() => {
    if (editor?.surface !== "pictured" || !selection || selection.focus.line !== 0 || !line || snap.predicted ||
        geometry.rendered !== snap.revision) return;
    const text = line.elements.map((_, i) => editor.cellChars(0, i)?.map((c) => c.text).join("") ?? "").join("");
    void prepareGround(geometry, text, lineQuad(line));
  }, [editor, line, geometry.rendered, a, b, c, d, e, f, snap.revision, snap.predicted, selection]);

  // 選んだ直後、まだ手が空く前に1字を打つこともある。元の一行を照合するのは
  // 空き時間と最初の打鍵の早いほうで1度。照合は編集を決めず、字の映しにしか使わない。
  const prepareInk = useMemo(() => {
    const at = selection?.focus.line;
    if (at === undefined || geometry.rendered !== snap.revision || snap.predicted ||
        (editor?.surface !== "single" && editor?.surface !== "text")) return;
    let waiting = true;
    return () => {
      if (!waiting) return;
      waiting = false;
      try {
        prepareRow(editor, at, geometry);
      } catch {
        // 表示の下調べができなくても、入力と保存の流れは止めない。
      }
    };
  }, [editor, geometry.rendered, a, b, c, d, e, f, selection?.focus.line, snap.revision, snap.predicted]);

  // キャレットは先に動く。まだ選んだ行の字が届いていないときは、元の版でその行の写しが
  // 届いた時だけ同じ照合を試す。操作を待ち合わせたり、前の版の画を次の版に使ったりはしない。
  const missingInk = useRef<{ line: number; revision: number } | null>(null);
  function prepareAtKey() {
    if (!prepareInk || !selection) return;
    const at = selection.focus.line;
    if (!editor?.cellChars(at, 0)) missingInk.current = { line: at, revision: snap.revision };
    else prepareInk();
  }
  useLayoutEffect(() => {
    const due = missingInk.current;
    if (!due) return;
    if (!prepareInk || due.line !== selection?.focus.line || due.revision !== snap.revision) missingInk.current = null;
    else if (editor?.cellChars(due.line, 0)) {
      missingInk.current = null;
      prepareInk();
    }
  }, [editor, prepareInk, selection?.focus.line, snap.revision]);

  // キャレットを置いた段落の行の色を、手が空いたときに先に読んでおく（最初の1字の映しを待たせない：echo.ts の warmColors）
  const paragraph = selection && editor ? editor.paragraphOf(selection.focus.line) : -1;
  useEffect(() => {
    if (!editor || paragraph < 0 || geometry.rendered === null) return;
    const rows = (editor.paragraphs[paragraph] ?? []).map((i) => editor.lines[i]!).filter(Boolean);
    const canvas = geometry.canvas();
    const run = () => {
      if (canvas !== geometry.canvas()) return;
      warmColors(rows, geometry);
      prepareInk?.();
    };
    if (typeof requestIdleCallback === "function") {
      const id = requestIdleCallback(run, { timeout: 500 });
      return () => cancelIdleCallback(id);
    }
    const id = setTimeout(run, 50);
    return () => clearTimeout(id);
    // geometry は描き直すたびに新しい：中身（a〜f と rendered）で比べる
  }, [editor, paragraph, geometry.rendered, a, b, c, d, e, f, prepareInk]);

  // 入力を受ける textarea に、キャレットがある間はフォーカスを置く
  useEffect(() => {
    if (active) input.current?.focus({ preventScroll: true });
  }, [active, snap.selection, snap.ghost]);

  // 版が変わったら、ホバーしていた行はもう同じ行とは限らない
  useEffect(() => {
    setHover(null);
  }, [snap.revision]);

  // キャレットが画面の外に出たら、見えるところまで動かす（打っている・キーで動かしているとき）
  const caretKey = caret ? `${caret.top[0].toFixed(1)},${caret.top[1].toFixed(1)},${caret.bottom[1].toFixed(1)}` : "";
  useEffect(() => {
    if (!caretKey || dragging.current || !focused) return;
    input.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [caretKey, focused]);

  const box = (l: EditableLine, from: number, to: number): string => {
    const top = l.baseline - l.ascent;
    const bottom = l.baseline + l.descent;
    return [PageView.point(l, from, top), PageView.point(l, to, top), PageView.point(l, to, bottom), PageView.point(l, from, bottom)]
      .map(toView)
      .map((p) => `${p[0].toFixed(2)},${p[1].toFixed(2)}`)
      .join(" ");
  };

  const hovered = hover && !dragging.current ? (editor?.lines[hover.line] ?? null) : null;

  function onPointerDown(ev: React.PointerEvent) {
    if (ev.button !== 0) return;
    const now = ev.timeStamp;
    const k = clicks.current;
    const again = now - k.time < MULTI_CLICK_MS && Math.hypot(ev.clientX - k.x, ev.clientY - k.y) < MULTI_CLICK_DISTANCE;
    clicks.current = { time: now, x: ev.clientX, y: ev.clientY, count: again ? k.count + 1 : 1 };
    const count = clicks.current.count;
    const selects = session.press(page, pointOf(ev), REACH / unit, ev.shiftKey ? "extend" : count === 2 ? "word" : count >= 3 ? "paragraph" : "caret");
    if (selects) {
      dragging.current = count === 1;
      root.current!.setPointerCapture(ev.pointerId);
    }
  }

  function onPointerMove(ev: React.PointerEvent) {
    const point = pointOf(ev);
    if (dragging.current) return session.drag(page, point);
    const at = session.hit(page, point, REACH / unit);
    setHover((h) => (at ? (h && h.line === at.line && h.locked === !!at.locked ? h : { line: at.line, locked: !!at.locked }) : null));
  }

  function onPointerUp(ev: React.PointerEvent) {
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
        if (!word && collapsed) prepareAtKey();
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
    if (text.length === 1 && collapsed) prepareAtKey();
    if (text) session.insert(text);
  }

  const height = caret ? Math.hypot(caret.bottom[0] - caret.top[0], caret.bottom[1] - caret.top[1]) : 0;
  const angle = caret ? (Math.atan2(caret.bottom[0] - caret.top[0], caret.bottom[1] - caret.top[1]) * -180) / Math.PI : 0;

  return (
    <div
      ref={root}
      data-overlay={page + 1}
      // 押してもフォーカスを奪わせない（入力の textarea に置いたままにする）
      onMouseDown={(ev) => ev.preventDefault()}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onPointerLeave={() => setHover(null)}
      // overflow は clip（hidden は、キャレットがページの外に出たとき、入力欄を見せようとしてブラウザが層ごと送り、
      // ページの画とずれる）
      style={{ position: "absolute", inset: 0, overflow: "clip", cursor: hover ? (hover.locked ? "not-allowed" : "text") : "default", userSelect: "none", WebkitUserSelect: "none" }}
    >
      {ink && (
        <div data-echo={current ? snap.revision : undefined} data-row-ink={current ? "" : undefined} data-retained-row={retained?.revision} aria-hidden="true"
          style={{ position: "absolute", pointerEvents: "none", overflow: "clip", ...ink.area }}>
          <canvas ref={echoCanvas} data-echo-picture={current ? "" : undefined} style={{ position: "absolute", left: -ink.area.left, top: -ink.area.top, width: ink.width, height: ink.height }} />
        </div>
      )}
      {echo && <canvas key={echo.ground ? "ground" : "erase"} ref={echoCanvas} data-image-ground={echo.ground ? "" : undefined} data-echo-picture="" style={{ position: "absolute", display: "none", pointerEvents: "none" }} aria-hidden="true" />}
      <svg width="100%" height="100%" style={{ position: "absolute", inset: 0, pointerEvents: "none" }} aria-hidden="true">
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
        {hovered && (!selection || hover!.line !== selection.focus.line) && (
          <polygon className={hover!.locked ? "line-hover locked" : "line-hover"} points={box(hovered, hovered.stops[0]!, hovered.stops[hovered.stops.length - 1]!)} />
        )}
        {siblings.map((i) => {
          const l = editor!.lines[i]!;
          return <polygon key={i} className="paragraph-active" data-paragraph-line="" points={box(l, l.stops[0]!, l.stops[l.stops.length - 1]!)} />;
        })}
        {selection && line && <polygon className="line-active" points={box(line, line.stops[0]!, line.stops[line.stops.length - 1]!)} />}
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
      {active && caret && (
        <textarea
          ref={input}
          className={composing ? "edit-input composing" : "edit-input"}
          aria-label="選んだ段落の文字を編集"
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
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => {
            setComposing(false);
            commit();
          }}
          onCopy={(ev) => {
            ev.preventDefault();
            ev.clipboardData.setData("text/plain", session.selectedText());
          }}
          onCut={(ev) => {
            ev.preventDefault();
            const text = session.selectedText();
            if (!text) return;
            ev.clipboardData.setData("text/plain", text);
            session.remove(1);
          }}
          onPaste={(ev) => {
            ev.preventDefault();
            session.insert(ev.clipboardData.getData("text/plain"));
          }}
          onFocus={() => setFocused(true)}
          onBlur={() => {
            setFocused(false);
            setComposing(false);
          }}
        />
      )}
    </div>
  );
}
