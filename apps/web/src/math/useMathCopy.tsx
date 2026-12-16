import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import type { MathCaution, MathCopy, MathFailure, MathSelection } from "@pdf-editor/core";
import { COPY_RESTRICTED, type DocWorker, type SessionClient } from "../edit/client";
import { samePosition } from "../edit/lines";
import type { Snapshot } from "../edit/session";
import type { PageGeometry } from "../view/PdfView";
import { Area, SelectedArea } from "./Area";
import "./copy.css";

const advice: Record<MathCaution, string> = {
  edge: "枠の端にかかった字や線、または式の続きがないか確認してください。",
  structure: "横線の意味や添字の付き方に別の読み方があります。",
  character: "書体から確かに読めない字や重ねて描いた字があります。",
  columns: "行や列の区切り・括弧の意味を確認してください。",
  pair: "括弧内の上下二つの項は、列ベクトルと二項係数の両方に読めます。",
  notation: "単語か変数の積かなど、数式だけとは判断できない箇所があります。",
  graphics: "文字として読めない画像や図形があります。記号が抜けていないか確認してください。",
  hidden: "表示されない文字は含めていません。",
};
const failures: Record<MathFailure, string> = {
  permission: COPY_RESTRICTED,
  selection: "編集中のため範囲を確認できません。表示が落ち着いてから選び直してください。",
  empty: "読める文字がありません。画像だけの数式には対応していません。",
  prose: "数式以外の文が含まれているようです。式だけを囲んでください。",
  unreadable: "記号の一部を読み取れません。字を省いた式には変換しませんでした。",
  incomplete: "括弧や横線の続きが読めません。式の全体が入るように囲んでください。",
  overlap: "重なった文字や画像があり、見えている字を区別できません。",
  complex: "複雑な範囲です。小さな式に分けて選んでください。",
  structure: "添字・分数・行や列の関係を決められません。式を一つずつ囲んでください。",
};

function selectionKey(s: Snapshot): string {
  const a = s.selection;
  return a ? [a.page, a.anchor.line, a.anchor.index, a.focus.line, a.focus.index].join(":") : "";
}

interface Request {
  revision: number;
  key: string;
  page: number;
  range: MathSelection;
  above: boolean;
}

const keepFocus = (e: MouseEvent) => e.preventDefault();
const composing = () => !!document.querySelector(".edit-input.composing");

function Preview({ answer, above, valid, close, area }: {
  answer: MathCopy | undefined;
  above: boolean;
  valid: () => boolean;
  close: () => void;
  area: () => void;
}) {
  const code = useRef<HTMLTextAreaElement>(null);
  const [status, setStatus] = useState<"idle" | "copying" | "done" | "manual">("idle");
  const copy = async () => {
    if (!answer || answer.status === "unavailable" || !valid()) return;
    // 明示的なクリックの中で書く。読み取りの待機中にクリップボードの中身を変えない。
    setStatus("copying");
    try {
      await navigator.clipboard.writeText(answer.latex);
      if (valid()) setStatus("done");
    } catch {
      if (!valid()) return;
      code.current?.focus({ preventScroll: true });
      code.current?.select();
      setStatus("manual");
    }
  };
  return (
    <section role="region" aria-label="数式の読み取り" className={"formula-panel" + (above ? " above" : "")}>
      <strong>数式を LaTeX に</strong>
      {!answer ? <p role="status">選んだ範囲を読み取っています…</p> : answer.status === "unavailable" ? (
        <p className="formula-warning" role="alert">{failures[answer.reason]}</p>
      ) : (
        <>
          <p className="formula-detail">紙面から読み取った候補で、元のソースではありません。数式モードで使ってください。</p>
          <textarea ref={code} className="formula-code" aria-label="LaTeX の候補" readOnly spellCheck={false} dir="ltr"
            value={answer.latex} rows={Math.min(5, Math.ceil(answer.latex.length / 44))} />
          {/\\(?:begin|operatorname|mathbb|mathfrak|boldsymbol|i{2,3}nt|lvert|rvert|lVert|rVert|rtimes|ltimes|therefore|because|iff)/.test(answer.latex) &&
            <p className="formula-detail">この候補には amsmath・amssymb の記法を含みます。</p>}
          {answer.cautions.length > 0 && (
            <p className="formula-warning" role="alert">
              {answer.spots.length > 0 && "点線の箇所を確認してください。 "}
              {answer.cautions.map((c) => advice[c]).join(" ")}
            </p>
          )}
          {status === "manual" && <p role="status">クリップボードに書き込めません。上の候補を選んで、端末のコピーを使ってください。</p>}
          {status === "done" && <p role="status">LaTeX をコピーしました。</p>}
        </>
      )}
      <div className="formula-actions">
        {answer && answer.status !== "unavailable" &&
          <button type="button" className="formula-copy" disabled={status === "copying"} onMouseDown={keepFocus} onClick={() => void copy()}>
            LaTeX としてコピー
          </button>}
        {(!answer || answer.status !== "unavailable" || answer.reason !== "permission") &&
          <button type="button" onClick={area}>囲み直す</button>}
        <button type="button" onMouseDown={keepFocus} onClick={close}>閉じる</button>
      </div>
    </section>
  );
}

/** 通常のコピーには割り込まない。既存の文字選択と、数式を独立に囲む操作との二つの入口。 */
export function useMathCopy(worker: DocWorker, session: SessionClient | null, snap: Snapshot) {
  const [selecting, setSelecting] = useState(false);
  const [request, setRequest] = useState<Request | null>(null);
  const [result, setResult] = useState<{ req: Request; answer: MathCopy } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const focus = useRef<HTMLElement | null>(null);
  const revision = snap.revision;
  const key = request ? selectionKey(snap) : "";
  const text = snap.selection && !samePosition(snap.selection.anchor, snap.selection.focus) ? snap.selection : null;
  const close = useCallback(() => {
    setSelecting(false);
    setRequest(null);
    setResult(null);
    if (focus.current?.isConnected) focus.current.focus({ preventScroll: true });
    else button.current?.focus({ preventScroll: true });
    focus.current = null;
  }, []);
  const select = useCallback(() => {
    if (composing()) return;
    setRequest(null);
    setResult(null);
    setSelecting(true);
    button.current?.focus({ preventScroll: true });
  }, []);
  const begin = useCallback((page: number, range: MathSelection, above: boolean) => {
    setSelecting(false);
    setResult(null);
    setRequest({ page, range, above, revision, key: selectionKey(snap) });
  }, [revision, snap]);

  const current = session && request && request.revision === revision && request.key === key && !snap.predicted ? request : null;
  useEffect(() => {
    if (!current) {
      if (request) { setRequest(null); setResult(null); }
      return;
    }
    let active = true;
    const { revision, page, range } = current;
    const accept = (answer: MathCopy) => {
      if (active) setResult({ req: current, answer });
    };
    // 選択の版と紙面の版をそろえる。更新が遅れているページを古い画のまま読み取らない。
    const shown = document.querySelector<HTMLElement>('[data-page="' + (page + 1) + '"]');
    if (!shown || shown.dataset.renderedRevision !== String(revision) || shown.dataset.state !== "rendered") {
      accept({ status: "unavailable", reason: "selection" });
      return;
    }
    worker.ask<MathCopy>((id) => ({ type: "mathCopy", id, revision, page, range })).then(accept,
      () => accept({ status: "unavailable", reason: "unreadable" }));
    return () => { active = false; };
  }, [worker, current, request]);
  useEffect(() => {
    if (!selecting && !request) return;
    const cancel = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    };
    window.addEventListener("keydown", cancel, true);
    return () => window.removeEventListener("keydown", cancel, true);
  }, [selecting, request, close]);
  const answer = current && result?.req === current ? result.answer : undefined;
  const overlay = useCallback((page: number, geometry: PageGeometry) => {
    if (!geometry.canvas() || geometry.rendered !== revision) {
      return selecting ? <div className="formula-area" aria-busy="true" style={{ cursor: "progress" }}
        onPointerDown={(ev) => ev.stopPropagation()} /> : null;
    }
    if (selecting) return <Area geometry={geometry} onFinish={(box, above) => begin(page, { kind: "box", box }, above)} />;
    if (current?.page !== page) return null;
    return (
      <>
        {current.range.kind === "box" && <SelectedArea geometry={geometry} box={current.range.box} />}
        {answer?.status === "review" && answer.spots.map((s, i) => <SelectedArea key={i} geometry={geometry} box={s.box} caution />)}
      </>
    );
  }, [selecting, begin, current, revision, answer]);
  const valid = () => {
    const now = session?.getSnapshot();
    return !!current && !!now && !now.predicted && current.revision === now.revision && current.key === selectionKey(now) && !composing();
  };

  const title = selecting ? "数式の選択をやめる" : current ? "数式の候補を閉じる" : text ? "選択範囲を LaTeX としてコピー" : "数式を選択";
  const tools = (
    <>
      <button type="button" className="formula-toggle" ref={button} title={title} aria-label={title} aria-pressed={selecting}
        disabled={!session || !!snap.predicted} onMouseDown={keepFocus}
        onClick={() => {
          if (selecting || current) { close(); return; }
          if (composing()) return;
          focus.current = document.activeElement as HTMLElement | null;
          if (text) {
            const edge = document.querySelector("[data-selection]")?.getBoundingClientRect();
            begin(text.page, { kind: "text", anchor: text.anchor, focus: text.focus }, !!edge && edge.top > window.innerHeight * 0.6);
          } else select();
        }}>
        <svg width="15" height="15" viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3 6V3h3m8 0h3v3m0 8v3h-3M6 17H3v-3M13 6H7l4 4-4 4h6" />
        </svg>
        {selecting ? "やめる" : current ? "閉じる" : text ? "LaTeX" : "数式"}
      </button>
      {selecting && <span role="status" className="formula-hint">コピーしたい数式を囲んでください。</span>}
      {current && <Preview answer={answer} above={current.above}
        close={close} valid={valid} area={select} />}
    </>
  );
  return { tools, overlay: selecting || current?.range.kind === "box" || answer?.status === "review" ? overlay : null };
}
