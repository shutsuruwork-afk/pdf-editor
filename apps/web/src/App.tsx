import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { DocWorker, type SessionClient } from "./edit/client";
import { PageOverlay } from "./edit/PageOverlay";
import type { DocInfo } from "./edit/protocol";
import type { Snapshot } from "./edit/session";
import { canChooseDestination, canPickFile, pickFile, SaveTargets, type SaveHandle } from "./save";
import { useDocumentSave } from "./useDocumentSave";
import { PdfView, type PageGeometry } from "./view/PdfView";

// 文書は、画面の流れでは持たない：読み込み・解析・編集・書き出しは worker（edit/worker.ts。画面を固まらせない）
type Loaded = { name: string; size: number } & ({ info: DocInfo; worker: DocWorker; source: SaveTargets } | { error: string });
/** 開いたファイルそのもの（保存で上書きする先）。上書きできる形で開けなかったら null */
type Source = SaveHandle | null;
/** 読めて、中身まで見られる文書とその保存先。id は開くたびに変わる。 */
type Opened = { worker: DocWorker; info: DocInfo; password: string; id: number; source: SaveTargets };
let opens = 0;

export function App() {
  const [file, setFile] = useState<Loaded | null>(null);
  const [opened, setOpened] = useState<Opened | null>(null);
  const [password, setPassword] = useState("");
  const [wrongPassword, setWrongPassword] = useState(false);

  const input = useRef<HTMLInputElement>(null);
  const loading = useRef(0);
  const unlocking = useRef(0);
  /** 今の文書の worker（別のファイルを開いたら止める） */
  const current = useRef<DocWorker | null>(null);

  async function load(f: File, handle: Source, request = ++loading.current) {
    let data: ArrayBuffer;
    let source: SaveTargets;
    try {
      data = await f.arrayBuffer();
      source = await SaveTargets.open(handle, data);
    } catch {
      if (loading.current === request) window.alert("このファイルを読み込めませんでした。");
      return;
    }
    // 同じ名前の別の文書や、先に読み始めて遅れて届いたファイルの状態を取り違えない。
    if (loading.current !== request) return;
    const unsaved = current.current?.unsaved || document.querySelector(".edit-input.composing");
    if (unsaved && !window.confirm("保存していない変更があります。変更を捨てて、別のファイルを開きますか？")) return;
    setPassword("");
    setWrongPassword(false);
    setOpened(null);
    setFile(null);
    current.current?.terminate();
    const worker = new DocWorker();
    current.current = worker;
    try {
      const info = await worker.load(new Uint8Array(data));
      if (current.current !== worker) return;
      setFile({ name: f.name, size: f.size, info, worker, source });
      if (!info.needsPassword && !info.securityError) setOpened({ worker, info, password: "", id: ++opens, source });
    } catch (err) {
      if (current.current !== worker) return;
      setFile({ name: f.name, size: f.size, error: err instanceof Error ? err.message : String(err) });
    }
  }

  /** ファイルを選ぶ：できれば、保存でそのファイルに上書きできる形で */
  async function choose() {
    if (!canPickFile()) {
      input.current?.click();
      return;
    }
    const request = ++loading.current;
    try {
      const picked = await pickFile();
      if (picked && request === loading.current) await load(picked.file, picked.handle, request);
    } catch {
      if (request === loading.current) window.alert("このファイルを読み込めませんでした。");
    }
  }

  function onChange(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    // 同じファイルを選び直しても、もう一度 change が起きるように
    e.target.value = "";
    if (f) void load(f, null);
  }

  async function onUnlock(e: React.FormEvent) {
    e.preventDefault();
    if (!file || !("info" in file)) return;
    const attempt = ++unlocking.current;
    const result = await file.worker.unlock(password).catch(() => null);
    if (file.worker !== current.current || attempt !== unlocking.current) return;
    if (!result) return setWrongPassword(true);
    const { ok, info } = result;
    setWrongPassword(!ok);
    if (!ok) return;
    setFile({ ...file, info });
    setOpened({ worker: file.worker, info, password, id: ++opens, source: file.source });
  }

  return (
    <div className="app">
      <header>
        <h1>pdf-editor</h1>
        <button type="button" onClick={() => void choose()}>
          ファイルを選ぶ
        </button>
        <input ref={input} type="file" accept="application/pdf" onChange={onChange} hidden />
        {file && (
          <dl>
            <dt>ファイル</dt>
            <dd>
              {file.name}（{file.size.toLocaleString()} バイト）
            </dd>
            {"error" in file ? (
              <>
                <dt>読み込み</dt>
                <dd>失敗：{file.error}</dd>
              </>
            ) : (
              <>
                <dt>PDF のバージョン</dt>
                <dd>{file.info.version ?? "（ヘッダーなし）"}</dd>
                <dt>ページ数</dt>
                <dd>{file.info.pages?.length ?? "（読めません）"}</dd>
                {file.info.recovered && <dd>※ 目次（xref）が壊れていたため、ファイル全体から組み立て直しました</dd>}
                {file.info.isEncrypted && (
                  <>
                    <dt>暗号化</dt>
                    <dd>
                      {file.info.securityError
                        ? `対応していない方式です（${file.info.securityError}）`
                        : file.info.needsPassword
                          ? "パスワードが必要です"
                          : `解除済み（R${file.info.security?.revisionNumber}${file.info.security?.isOwner ? "・所有者" : ""}）`}
                    </dd>
                    {file.info.needsPassword && (
                      <dd>
                        <form onSubmit={(e) => void onUnlock(e)}>
                          <input
                            type="password"
                            aria-label="パスワード"
                            value={password}
                            onChange={(e) => setPassword(e.target.value)}
                          />
                          <button type="submit">開く</button>
                          {wrongPassword && <span role="alert">　パスワードが違います</span>}
                        </form>
                      </dd>
                    )}
                  </>
                )}
              </>
            )}
          </dl>
        )}
      </header>
      {opened && file ? (
        <Workspace key={opened.id} worker={opened.worker} info={opened.info} password={opened.password} name={file.name} source={opened.source} />
      ) : (
        <main />
      )}
      <footer>
        ページの描画に pdf.js（
        <a href={`${import.meta.env.BASE_URL}pdfjs/LICENSE`}>Apache License 2.0</a>）を使っています。
      </footer>
    </div>
  );
}

const SIMILAR_KEY = "pdf-editor.similar";

/** 即時の映しがあるときに、最後の編集から描き直しまで待つ時間（ms） */
const ECHO_WAIT = 350;

const IDLE: Snapshot = { revision: 0, selection: null, ghost: null, notice: null, canUndo: false, canRedo: false, dirty: false, echo: null };
const noSubscription = () => () => {};
const idle = () => IDLE;

type View = { data: Uint8Array; revision: number } | { error: string };

/** 画面に描くバイト列。表示用で、保存時の付属情報の検査はまだ行っていない */
async function render(worker: DocWorker): Promise<View> {
  try {
    return await worker.render();
  } catch (err) {
    // 書き出せない文書（カタログがないなど）は、描くものもない
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/** 開いた文書の表示と編集 */
function Workspace({ worker, info, password, name, source }: { worker: DocWorker; info: DocInfo; password: string; name: string; source: SaveTargets }) {
  // 編集は、字を読むための表（CJK の CMap など）を読み込んでから始める。表示は待たない
  const [session, setSession] = useState<SessionClient | null>(null);
  // 書体にない字を似た書体で補うか（既定は補う。ブラウザに覚える）
  const [similar, setSimilar] = useState(() => localStorage.getItem(SIMILAR_KEY) !== "off");
  useEffect(() => {
    if (session) session.similar = similar;
    localStorage.setItem(SIMILAR_KEY, similar ? "on" : "off");
  }, [session, similar]);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const initialSimilar = useRef(similar);
  useEffect(() => {
    let cancelled = false;
    worker.start(initialSimilar.current).then(
      (s) => {
        if (!cancelled) setSession(s);
      },
      (err: unknown) => {
        if (!cancelled) setUnavailable(err instanceof Error ? err.message : String(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [worker]);

  const snap = useSyncExternalStore(session?.subscribe ?? noSubscription, session?.getSnapshot ?? idle);
  const pages = useMemo(() => info.pages ?? [], [info]);

  // 最初の版はすぐに描く。編集のあとは、書き直しにかかる時間だけ打鍵が止まるのを待って描き直す
  // （小さな文書では毎回すぐ、大きな文書では打ち終えてから）。描くのは、届いた中でいちばん新しい版
  const [latest, setLatest] = useState<View | null>(null);
  const cost = useRef(0);
  const shown = useRef(-1);
  const show = useCallback((v: View) => {
    const revision = "error" in v ? 0 : v.revision;
    if (revision < shown.current) return;
    shown.current = revision;
    setLatest(v);
  }, []);
  useEffect(() => {
    void render(worker).then(show);
  }, [worker, show]);
  // 描き直しを待ち直すのは、版が変わったとき・映しが出た（消えた）とき・打った字の予測が増えたときだけ。映しの中身が
  // 変わっただけ（キャレットの見本が届いて、予測を当て直した）では待ち直さない：大きなページでは、見本が打鍵の答えの
  // 後に届き、そのたびに描き直しが遅れて、映しが長く残った
  const echoing = snap.echo !== null;
  const predicted = snap.predicted ?? 0;
  useEffect(() => {
    if (snap.revision === 0) return;
    const timer = setTimeout(
      () => {
        const started = performance.now();
        void render(worker).then((v) => {
          cost.current = performance.now() - started;
          show(v);
        });
      },
      // 打った字をすぐ映しているあいだは、打つ手が止まるまで描き直しを待つ（打つたびに描き直さない）
      echoing ? Math.max(ECHO_WAIT, cost.current) : Math.min(250, cost.current),
    );
    return () => clearTimeout(timer);
  }, [worker, show, snap.revision, echoing, predicted]);
  const view = latest;

  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (worker.unsaved || document.querySelector(".edit-input.composing")) e.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [worker]);

  const { save, disabled, feedback } = useDocumentSave(worker, session, snap, source, name);

  // 文書全体のキー：保存、取り消し、やり直し（ほかの入力欄にフォーカスがあるときの取り消しは、その欄のもの）
  useEffect(() => {
    if (!session) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const key = e.key.toLowerCase();
      const target = e.target as HTMLElement | null;
      const elsewhere = !!target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable) && !target.classList.contains("edit-input");
      if (key === "s") {
        e.preventDefault();
        void save(e.shiftKey);
      } else if (!elsewhere && key === "z") {
        e.preventDefault();
        if (e.shiftKey) session.redo();
        else session.undo();
      } else if (!elsewhere && key === "y") {
        e.preventDefault();
        session.redo();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [session, save]);

  // 知らせは、しばらくしたら消す
  const [dismissed, setDismissed] = useState(0);
  useEffect(() => {
    if (!snap.notice) return;
    const id = snap.notice.id;
    const timer = setTimeout(() => setDismissed(id), 8000);
    return () => clearTimeout(timer);
  }, [snap.notice]);
  const notice = snap.notice && snap.notice.id !== dismissed ? snap.notice : null;

  const overlay = useCallback((page: number, geometry: PageGeometry) => (session ? <PageOverlay session={session} page={page} geometry={geometry} /> : null), [session]);
  // 道具を押しても、入力のフォーカス（キャレット）を奪わない
  const keepFocus = (e: React.MouseEvent) => e.preventDefault();

  return (
    <main
      data-revision={snap.revision}
      onPointerDown={(e) => {
        // ページの外を押したら、選択をやめる
        if (!(e.target as Element).closest("[data-overlay], .toolbar")) session?.clear();
      }}
    >
      {!view ? null : "error" in view ? (
        <p role="alert">この文書は書き出せないため、表示できません：{view.error}</p>
      ) : (
        <>
          <div className="toolbar" role="toolbar" aria-label="編集">
            <button type="button" onMouseDown={keepFocus} onClick={() => session?.undo()} disabled={!snap.canUndo}>
              元に戻す
            </button>
            <button type="button" onMouseDown={keepFocus} onClick={() => session?.redo()} disabled={!snap.canRedo}>
              やり直す
            </button>
            <button type="button" onMouseDown={keepFocus} onClick={() => void save()} disabled={disabled}>
              保存
            </button>
            {canChooseDestination() && (
              <button type="button" onMouseDown={keepFocus} onClick={() => void save(true)} disabled={disabled}>
                別名で保存
              </button>
            )}
            <span className={snap.dirty ? "state dirty" : "state"}>
              {unavailable
                ? `文字を読む準備ができなかったため、編集できません（${unavailable}）`
                : snap.readOnly ? snap.readOnly.message
                : !session
                  ? "編集の準備をしています…"
                  : snap.dirty
                    ? "保存していない変更があります"
                    : "文字をクリックすると、その行を書き換えられます"}
            </span>
            <label className="option" onMouseDown={keepFocus}>
              <input type="checkbox" checked={similar} onChange={(e) => setSimilar(e.target.checked)} />
              書体にない字を似た書体で補う
            </label>
            {feedback}
            {notice && (
              <p className={notice.tone === "info" ? "notice info" : "notice"} role="status">
                {notice.text}
              </p>
            )}
          </div>
          <PdfView data={view.data} password={password} pages={pages} source={worker} revision={view.revision} overlay={session && (!snap.readOnly || snap.readOnly.reason === "permission") ? overlay : undefined} focus={snap.selection?.page ?? null} />
        </>
      )}
    </main>
  );
}
