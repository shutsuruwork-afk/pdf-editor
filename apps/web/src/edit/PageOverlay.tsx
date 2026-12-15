// ページの上に重ねる編集の層：行の上でのポインターの操作、キャレットと選択（行をまたぐ）の表示、キーボードと IME の入力。
// 文字はページの画（pdf.js が描いたもの）そのもので、ここには置かない（打った直後だけ、描き直しが届くまで、
// 編集した行を描いて見せる：echo.ts）。入力は、キャレットの位置に置いた見えない
// textarea で受ける（IME の候補の窓がキャレットのそばに出る。変換中の文字列は、その textarea を見せて表示する）。
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { EditableLine, Vector } from "@pdf-editor/core";
import type { PageGeometry } from "../view/PdfView";
import { drawEcho, paintEcho, planColorWarmup, warmErase } from "./echo";
import { timed } from "../perf";
import { PageView, type SessionClient } from "./client";
import { ordered } from "./lines";

/** 行の枠から、これだけ離れたところまでを行の上とみなす（CSS px） */
const REACH = 5;
/** 続けて押したとみなす間隔（ms）と距離（CSS px） */
const MULTI_CLICK_MS = 450;
const MULTI_CLICK_DISTANCE = 5;

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

// 変換中文字の持ち主は、紙面をクリックした先ではなく、変換が始まった入力欄。
// 別のページの編集層からでも、同じ文書の変換が決着するまで移動を待てるようにする。
const nativeInputs = new WeakMap<SessionClient, {
  input: HTMLTextAreaElement;
  move?: { page: number; pointer: number; run: () => void };
}>();

interface Props {
  session: SessionClient;
  page: number;
  geometry: PageGeometry;
}

export function PageOverlay({ session, page, geometry }: Props) {
  const snap = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const bindInput = useCallback((el: HTMLTextAreaElement | null) => {
    const previous = input.current;
    if (previous && el !== previous && nativeInputs.get(session)?.input === previous) nativeInputs.delete(session);
    input.current = el;
  }, [session]);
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
    if (geometry.rendered !== null) session.rendered(page, geometry.rendered);
  }, [session, page, geometry.rendered]);
  // 映しの下地：ページの画の写しに、前の字を消す・後ろへ送ったかたまりを移す、を当てたもの。描く前に用意する
  const echoCanvas = useRef<HTMLCanvasElement>(null);
  const lastWidth = useRef<number | undefined>(undefined);
  // 入力位置がほかのページに移った後にも、映しは紙が届くまでここに残る。
  useLayoutEffect(() => echo ? geometry.withPaper?.() : undefined, [echo, geometry.withPaper]);
  useLayoutEffect(() => {
    const stable = lastWidth.current !== undefined && lastWidth.current === geometry.cssWidth;
    lastWidth.current = geometry.cssWidth;
    const target = echoCanvas.current;
    const source = geometry.canvas();
    if (!target) return;
    // 画と層は同じ枠いっぱい。大きさを変えた回だけ、新しい枠をここで測る。
    const placed = echo && source && root.current ? timed("echo", () =>
      paintEcho(target, source, stable && echo.paperWidth > 0 ? echo.paperWidth : root.current!.clientWidth, echo)) : null;
    target.style.display = placed ? "block" : "none";
    if (!placed) return;
    Object.assign(target.style, { left: `${placed.left}px`, top: `${placed.top}px`, width: `${placed.width}px`, height: `${placed.height}px` });
    // （geometry.canvas は、同じ版なら同じ画を返す）
  }, [echo, geometry.cssWidth]);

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
    if (visible && geometry.rendered === snap.revision) session.page(page);
  }, [session, page, visible, geometry.rendered, snap.revision]);

  // キャレットを置いた段落の行の色を、手が空いたときに先に読んでおく（最初の1字の映しを待たせない：echo.ts の planColorWarmup）
  const paragraph = selection && editor ? editor.paragraphOf(selection.focus.line) : -1;
  useEffect(() => {
    if (!editor || paragraph < 0 || geometry.rendered === null) return;
    const front = selection?.focus.line;
    const rows = [...(editor.paragraphs[paragraph] ?? [])].sort((a,b)=>Number(b===front)-Number(a===front))
      .map(i=>editor.lines[i]!).filter(Boolean);
    let step:(()=>boolean)|undefined,id=0;
    const idle = typeof requestIdleCallback === "function";
    const schedule = (first=false) => {
      id = idle ? requestIdleCallback(run,{timeout:500}) : window.setTimeout(run,first?50:16);
    };
    const run = (deadline?:IdleDeadline) => {
      const start = performance.now();
      step ??= planColorWarmup(rows,geometry);
      // 段落の全行を一度に走査すると、新しいクリックや打鍵を待たせる。
      // 残り時間が少ないときも1行で止まり、次の入力と描画を先に通す。
      let more:boolean;
      do {more=step();} while (more&&performance.now()-start<6&&(!deadline||deadline.timeRemaining()>2));
      if (more) schedule();
      else if (front !== undefined && geometry.rendered === snap.revision && !snap.predicted &&
        deadline && deadline.timeRemaining() > 6) warmErase(editor, front, geometry);
    };
    schedule(true);
    return ()=>{if(idle)cancelIdleCallback(id);else clearTimeout(id);};
    // geometry は描き直すたびに新しい：中身（a〜f と rendered）で比べる
  }, [editor, paragraph, geometry.rendered, snap.revision, snap.predicted, selection?.focus.line, a, b, c, d, e, f]);

  // 入力を受ける textarea に、キャレットがある間はフォーカスを置く
  useEffect(() => {
    if (active && document.activeElement !== input.current) input.current?.focus({ preventScroll: true });
  }, [active, snap.selection, snap.ghost]);

  // 版が変わったら、ホバーしていた行はもう同じ行とは限らない
  useEffect(() => {
    setHover(null);
  }, [snap.revision]);

  // キャレットが画面の外に出たら、見えるところまで動かす（打っている・キーで動かしているとき）
  const caretKey = caret ? `${caret.top[0].toFixed(1)},${caret.top[1].toFixed(1)},${caret.bottom[1].toFixed(1)}` : "";
  useEffect(() => {
    if (!caretKey || dragging.current || !focused) return;
    // A burst can move the caret several times in one frame. Place only
    // the final one, before painting that frame, without synchronous
    // reflow in each input event.
    const frame = requestAnimationFrame(() => {
      if (!dragging.current && document.activeElement === input.current)
        input.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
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
    const point = pointOf(ev);
    const reach = REACH / unit;
    const mode = ev.shiftKey ? "extend" : count === 2 ? "word" : count >= 3 ? "paragraph" : "caret";
    const native = nativeInputs.get(session);
    if (native?.input.isConnected && native.input === document.activeElement) {
      // DOM の入力欄をこのポインターで外すと、別の位置で確定したり、変換自体が消えたりする。
      // 紙面上の位置として記録する。確定後はすでに離されたポインターを捕まえない。
      ev.preventDefault();
      dragging.current = false;
      native.move = {
        page, pointer: ev.pointerId,
        run: () => { if (root.current?.isConnected) session.press(page, point, reach, mode); },
      };
      return;
    }
    const selects = session.press(page, point, reach, mode);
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
      data-overlay={page + 1}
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
      {echo && <canvas ref={echoCanvas} data-echo-picture="" style={{ position: "absolute", display: "none", pointerEvents: "none" }} aria-hidden="true" />}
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
          ref={bindInput}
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
          onCompositionStart={(ev) => {
            nativeInputs.set(session, {input: ev.currentTarget});
            setComposing(true);
          }}
          onCompositionEnd={(ev) => {
            const native = nativeInputs.get(session);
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
          onBlur={(ev) => {
            if (nativeInputs.get(session)?.input === ev.currentTarget) nativeInputs.delete(session);
            setFocused(false);
            setComposing(false);
          }}
        />
      )}
    </div>
  );
}
