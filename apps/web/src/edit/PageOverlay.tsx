// ページの上に重ねる編集の層：行の上でのポインターの操作、キャレットと選択（行をまたぐ）の表示、キーボードと IME の入力。
// 文字はページの画（pdf.js が描いたもの）そのもので、ここには置かない（打った直後だけ、描き直しが届くまで、
// 編集した行を描いて見せる：echo.ts）。入力は、キャレットの位置に置いた見えない
// textarea で受ける（IME の候補の窓がキャレットのそばに出る。変換中の文字列は、その textarea を見せて表示する）。
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { EditableLine, Vector } from "@pdf-editor/core";
import type { PageGeometry } from "../view/PdfView";
import { drawEcho, drawSheet, paintEcho, warmColors } from "./echo";
import { timed } from "../perf";
import { PageView, type SessionClient } from "./client";
import { ordered } from "./lines";

/** 行の枠から、これだけ離れたところまでを行の上とみなす（CSS px） */
const REACH = 5;
/** 続けて押したとみなす間隔（ms）と距離（CSS px） */
const MULTI_CLICK_MS = 450;
const MULTI_CLICK_DISTANCE = 5;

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
}

export function PageOverlay({ session, page, sheet, geometry: frame }: Props) {
  const snap = useSyncExternalStore(session.subscribe, session.getSnapshot);
  // 続きのページの枠：ページの写しの位置から、この枚のずれを引く（写しが届くまでは、行に触れない）
  const tall = sheet > 0 ? session.page(page) : null;
  const ready = sheet === 0 || tall !== null;
  const [vx, vy] = tall?.sheetVector(sheet) ?? [0, 0];
  const [fa, fb, fc, fd, fe, ff] = frame.toView;
  const geometry = useMemo<PageGeometry>(
    () => (vx === 0 && vy === 0 ? frame : { ...frame, toView: [fa, fb, fc, fd, fe - (fa * vx + fc * vy), ff - (fb * vx + fd * vy)] }),
    // frame は描き直すたびに新しい：中身で比べる（canvas は、枠の今の画を返す関数：どの回のものでも同じ）
    [frame.rendered, fa, fb, fc, fd, fe, ff, vx, vy],
  );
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
  const echo = useMemo(
    () => (echoEditor && snap.echo ? timed("echo", () => drawEcho(echoEditor, snap.echo!, geometry)) : null),
    // geometry は描き直すたびに新しい：中身（a〜f と rendered）で比べる
    [echoEditor, snap.echo, geometry.rendered, a, b, c, d, e, f],
  );
  // 映しを描けなかった：編集の側に知らせる（映しがなければ、描き直しは、打つ手が止まるのを待たない）
  useEffect(() => {
    if (echoEditor && snap.echo && !echo) session.unshown(snap.revision);
  }, [session, echoEditor, snap.echo, snap.revision, echo]);
  // ページの画が届いた版を、編集の側に知らせる（次の編集の映しは、届いた画を基準に始める）
  useEffect(() => {
    if (geometry.rendered !== null) session.rendered(page, geometry.rendered, sheet);
  }, [session, page, sheet, geometry.rendered]);
  // 映しの下地：ページの画の写しに、前の字を消す・後ろへ送ったかたまりを移す、を当てたもの。描く前に用意する
  const echoCanvas = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const target = echoCanvas.current;
    const source = geometry.canvas();
    if (!target) return;
    const placed = echo && source && root.current ? timed("echo", () => paintEcho(target, source, root.current!.clientWidth, echo)) : null;
    target.style.display = placed ? "block" : "none";
    if (!placed) return;
    Object.assign(target.style, { left: `${placed.left}px`, top: `${placed.top}px`, width: `${placed.width}px`, height: `${placed.height}px` });
    // （geometry.canvas は、同じ版なら同じ画を返す）
  }, [echo]);

  const selection = snap.selection?.page === page ? snap.selection : null;
  const ghost = snap.ghost?.page === page && snap.ghost.sheet === sheet ? snap.ghost : null;
  const editor = selection || hover ? session.page(page) : null;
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
  const selected: { line: EditableLine; from: number; to: number; key: number }[] = [];
  if (selection && editor && !collapsed) {
    const [from, to] = ordered(selection);
    for (let i = from.line; i <= to.line; i++) {
      const l = editor.lines[i];
      if (!l || !here(i)) continue;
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

  // キャレットを置いた段落の行の色を、手が空いたときに先に読んでおく（最初の1字の映しを待たせない：echo.ts の warmColors）
  const paragraph = selection && line && editor ? editor.paragraphOf(selection.focus.line) : -1;
  useEffect(() => {
    if (!editor || paragraph < 0 || geometry.rendered === null) return;
    const rows = (editor.paragraphs[paragraph] ?? []).filter((i) => editor.sheetOf(i) === sheet).map((i) => editor.lines[i]!).filter(Boolean);
    const run = () => warmColors(rows, geometry);
    if (typeof requestIdleCallback === "function") {
      const id = requestIdleCallback(run, { timeout: 500 });
      return () => cancelIdleCallback(id);
    }
    const id = setTimeout(run, 50);
    return () => clearTimeout(id);
    // geometry は描き直すたびに新しい：中身（a〜f と rendered）で比べる
  }, [editor, paragraph, geometry.rendered, a, b, c, d, e, f]);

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
    if (!ready) return;
    const selects = session.press(page, pointOf(ev), REACH / unit, ev.shiftKey ? "extend" : count === 2 ? "word" : count >= 3 ? "paragraph" : "caret", sheet);
    if (selects) {
      dragging.current = count === 1;
      root.current!.setPointerCapture(ev.pointerId);
    }
  }

  function onPointerMove(ev: React.PointerEvent) {
    if (!ready) return;
    if (dragging.current) {
      const over = frameOf(ev);
      return session.drag(page, over.point, over.sheet);
    }
    const at = session.hit(page, pointOf(ev), REACH / unit, sheet);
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

  return (
    <div
      ref={root}
      // 元のページの枠は、その番号（1 から）。続きのページの枠は「番号.何枚目か」
      data-overlay={sheet === 0 ? page + 1 : `${page + 1}.${sheet}`}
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
      {echo && <canvas ref={echoCanvas} data-echo-picture="" style={{ position: "absolute", display: "none", pointerEvents: "none" }} aria-hidden="true" />}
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
