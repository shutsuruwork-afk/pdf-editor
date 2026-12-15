import { useMathCopy } from "./math/useMathCopy";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Entrance, StudioDoor } from "./studio/Door";
import type { StudioInput } from "./studio/protocol";
import { DocWorker, type SessionClient } from "./edit/client";
import { PageOverlay } from "./edit/PageOverlay";
import type { DocInfo } from "./edit/protocol";
import type { Snapshot } from "./edit/session";

/** 署名のある文書を編集しようとしたときに確かめること（edit/session.ts の signature） */
const SIGNATURE_ASK = "この文書には電子署名か時刻印があります。編集して保存すると、署名は検証できなくなります。元のファイルには上書きせず、別の名前で保存します。";
import { rerouteFor, saveTarget, signedSaveTarget, type Reroute } from "./reroute";
import { canChooseDestination, canPickFile, pickFile, saveFile, type SaveHandle } from "./save";
import { PdfView, type PageGeometry, type ShownDocument } from "./view/PdfView";
import { PageRail, useCurrentPage, useWide } from "./shell/PageRail";

// 文書は、画面の流れでは持たない：読み込み・解析・編集・書き出しは worker（edit/worker.ts。画面を固まらせない）
type Loaded = { name: string; size: number } & ({ info: DocInfo; worker: DocWorker } | { error: string });
/** 読めて、中身まで見られる状態になった文書と、そのとき使ったパスワード。id は開くたびに変わる */
/** 開いたファイルそのもの（保存で上書きする先）。上書きできる形で開けなかったら null */
type Source = SaveHandle | null;
type Opened = { worker: DocWorker; info: DocInfo; password: string; id: number; source: Source };
let opens = 0;

export function App() {
  const [studio, setStudio] = useState<StudioInput | null>(null);
  const inputs = useRef(new WeakMap<DocWorker,File>());
  // Reading a File may finish after a different file or blank sheet is chosen.
  const request = useRef(0);
  const [file, setFile] = useState<Loaded | null>(null);
  /** 作成画面が開き直せなかった文書（の worker）。通常の編集画面で開き、理由を知らせる */
  const plain = useRef(new WeakSet<DocWorker>());
  const [rerouted, setRerouted] = useState<Reroute | null>(null);
  const [opened, setOpened] = useState<Opened | null>(null);
  const [password, setPassword] = useState("");
  const [wrongPassword, setWrongPassword] = useState(false);
  /** 保存していない変更があるか（別のファイルを開く前に確かめる） */
  const dirty = useRef(false);
  const setDirty = useCallback((d: boolean) => {
    dirty.current = d;
  }, []);

  const input = useRef<HTMLInputElement>(null);
  const source = useRef<Source>(null);
  /** 今の文書の worker（別のファイルを開いたら止める） */
  const current = useRef<DocWorker | null>(null);

  /** reroute: 作成画面が開き直せなかった理由。あれば、印があっても通常の編集画面で開く */
  async function load(f: File, handle: Source, reroute?: Reroute) {
    if (dirty.current && !window.confirm("保存していない変更があります。変更を捨てて、別のファイルを開きますか？")) return;
    // ファイルはブラウザ内だけで読む。外部には送らない。
    const ticket = ++request.current;
    let data: Uint8Array;
    try { data = new Uint8Array(await f.arrayBuffer()); }
    catch {
      if (ticket===request.current) window.alert("ファイルを読めませんでした。もう一度選んでください。");
      return;
    }
    if (ticket!==request.current) return;
    dirty.current = false;
    source.current = handle;
    setPassword("");
    setWrongPassword(false);
    setOpened(null);
    current.current?.terminate();
    const worker = new DocWorker();
    inputs.current.set(worker, f);
    if (reroute !== undefined) plain.current.add(worker);
    setRerouted(reroute ?? null);
    current.current = worker;
    try {
      const info = await worker.load(data);
      if (ticket!==request.current) return;
      setFile({ name: f.name, size: f.size, info, worker });
      if (!info.needsPassword && !info.securityError) setOpened({ worker, info, password: "", id: ++opens, source: handle });
    } catch (err) {
      if (ticket!==request.current) return;
      // 読めない文書（core の PdfError。worker が答えた理由）
      setFile({ name: f.name, size: f.size, error: err instanceof Error ? err.message : String(err) });
    }
  }

  /** ファイルを選ぶ：できれば、保存でそのファイルに上書きできる形で */
  async function choose() {
    if (!canPickFile()) {
      input.current?.click();
      return;
    }
    const prev = request.current;
    const picked = await pickFile();
    if (picked && request.current===prev) await load(picked.file, picked.handle);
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
    const { ok, info } = await file.worker.unlock(password);
    setWrongPassword(!ok);
    if (!ok) return;
    setFile({ ...file, info });
    setOpened({ worker: file.worker, info, password, id: ++opens, source: source.current });
  }

  const fromFile = file && "info" in file && file.info.authorSource && !plain.current.has(file.worker)
    ? inputs.current.get(file.worker) : undefined;
  useEffect(() => {
    if (fromFile && file && "worker" in file) file.worker.terminate();
  }, [fromFile, file]);
  // 作成画面が断ったPDF（原稿とページが一致しない・原稿の版が古い…）も、通常の編集画面でなら開ける。
  // 行き止まりにせず、理由を知らせて開く（作成画面は、合わない原稿でPDFを上書きしない）
  // 元のファイルには上書きしない（保存先を持たずに開き、保存は別名で）。あとで作成画面が開けるようになっても、
  // 元の作成PDFに戻れるように。新しい版のエディタが作ったPDFは、編集できる形で開かず、見るだけにして更新を勧める
  const refused = (issue: { code: string; message: string }) => {
    if (fromFile) void load(fromFile, null, rerouteFor(issue));
  };
  if (studio || fromFile) return <StudioDoor input={studio ?? { kind:"pdf", file:fromFile! }}
    refused={studio ? undefined : refused}
    onClose={() => { request.current++; current.current?.terminate(); current.current=null; setStudio(null); setOpened(null); setFile(null); }} />;
  if (!file) return <Entrance start={next => {
    request.current++;
    current.current?.terminate();
    current.current=null;
    setStudio(next);
  }} choose={() => void choose()} drop={f => void load(f,null)}
    picker={<input ref={input} type="file" accept="application/pdf" onChange={onChange} hidden />} />;

  /** 最初の画面へ戻る（保存していない変更があれば確かめる） */
  function back() {
    if (dirty.current && !window.confirm("保存していない変更があります。変更を捨てて、最初の画面へ戻りますか？")) return;
    dirty.current = false;
    request.current++;
    current.current?.terminate();
    current.current = null;
    source.current = null;
    setRerouted(null);
    setOpened(null);
    setFile(null);
  }

  const picker = <input ref={input} type="file" accept="application/pdf" onChange={onChange} hidden />;
  if (opened && file) {
    return (
      <Workspace key={opened.id} worker={opened.worker} info={opened.info} password={opened.password} name={file.name} source={opened.source}
        rerouted={rerouted}
        onDirty={setDirty} onBack={back} onChoose={() => void choose()} picker={picker} />
    );
  }

  // 開く前（パスワードを聞く・開けなかった）も、同じ枠に載せる
  return (
    <div className="app">
      <header className="topbar toolbar">
        <div className="topbar-file">
          <button type="button" className="quiet" onClick={back} title="最初の画面へ戻る" aria-label="最初の画面へ戻る">←</button>
          <span className="file-name">{file.name}</span>
        </div>
        <div className="topbar-end">
          <button type="button" onClick={() => void choose()}>別の PDF</button>
          {picker}
        </div>
      </header>
      <div className="workspace">
        <main className="gate-card">
          {"error" in file ? (
            <section className="card">
              <h2>この PDF を読めませんでした</h2>
              <p>読み込みに失敗：{file.error}</p>
              <p className="hint">別の PDF を選ぶか、元のファイルが壊れていないか確かめてください。</p>
            </section>
          ) : file.info.securityError ? (
            <section className="card">
              <h2>この PDF は開けません</h2>
              <p>対応していない暗号の方式です（{file.info.securityError}）。</p>
            </section>
          ) : file.info.needsPassword ? (
            <section className="card">
              <h2>パスワードが必要です</h2>
              <p className="hint">パスワードはこの端末の中だけで使い、どこにも送りません。</p>
              <form onSubmit={(e) => void onUnlock(e)}>
                <input type="password" aria-label="パスワード" value={password} autoFocus onChange={(e) => setPassword(e.target.value)} />
                <button type="submit" className="primary">開く</button>
              </form>
              {wrongPassword && <p role="alert" className="error">パスワードが違います</p>}
            </section>
          ) : null}
        </main>
      </div>
      <StatusLine />
    </div>
  );
}

/** 下の状態の行：今の状態と、この端末の中だけで処理していること */
function StatusLine({ children }: { children?: React.ReactNode }) {
  return (
    <footer className="statusline">
      {children}
      <span className="local" title="ファイルはこの端末の中だけで読み書きし、どこにも送りません">この端末の中だけで処理</span>
      <span className="credit">
        描画：pdf.js（<a href={`${import.meta.env.BASE_URL}pdfjs/LICENSE`}>Apache License 2.0</a>）
      </span>
    </footer>
  );
}

const SIMILAR_KEY = "pdf-editor.similar";

/** 即時の映しがあるときに、最後の編集から描き直しまで待つ時間（ms） */
const ECHO_WAIT = 350;

const IDLE: Snapshot = { revision: 0, selection: null, ghost: null, notice: null, canUndo: false, canRedo: false, dirty: false, echo: null };
const noSubscription = () => () => {};
const idle = () => IDLE;

type View = { data: Uint8Array; revision: number } | { error: string };

/** 画面に描くバイト列：保存と同じ、前の版を残さない書き直し（見えているもの＝保存されるもの）。worker が書き出す */
async function render(worker: DocWorker): Promise<View> {
  try {
    return await worker.render();
  } catch (err) {
    // 書き出せない文書（カタログがないなど）は、描くものもない
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/** 開いた文書の表示と編集 */
function Workspace({ worker, info, password, name, source, rerouted, onDirty, onBack, onChoose, picker }: {
  worker: DocWorker; info: DocInfo; password: string; name: string; source: Source; onDirty: (dirty: boolean) => void;
  /** 作成画面で開けなかったので、ここで開いた。その理由（閉じるまで見せる）と、見るだけか */
  rerouted?: Reroute | null;
  /** 最初の画面へ戻る・別の PDF を選ぶ（どちらも、保存していない変更があれば確かめる） */
  onBack: () => void; onChoose: () => void; picker: React.ReactNode;
}) {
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
  const readOnly = !!rerouted?.readOnly;
  useEffect(() => {
    // 見るだけのときは、編集を始めない（保存も取り消しもない）
    if (readOnly) return;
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
  }, [worker, readOnly]);

  const snap = useSyncExternalStore(session?.subscribe ?? noSubscription, session?.getSnapshot ?? idle);
  const originalInput = useRef<HTMLInputElement>(null);
  const originalPick = useRef<Promise<Awaited<ReturnType<DocWorker["prepareOriginalFont"]>> | null> | null>(null);
  useEffect(() => () => { originalPick.current = null; }, [worker]);
  const canChooseOriginal = !readOnly && !!session && !!snap.selection && !snap.ghost &&
    snap.selection.anchor.line === snap.selection.focus.line && !snap.signature?.locked && !snap.signature?.asking;
  const chooseOriginal = () => {
    const input = originalInput.current, selection = session?.getSnapshot().selection;
    if (!input || !session || !selection || !canChooseOriginal) return;
    // ダイアログを開く前の文書・選択に予約する。ファイルは人が選んだものだけ、この文書の worker へ送る。
    originalPick.current = worker.prepareOriginalFont({ ...selection, revision: session.getSnapshot().revision }).catch(() => null);
    input.value = "";
    input.click();
  };
  const useOriginal = async (file: File) => {
    const pick = originalPick.current;
    if (!pick || !session) return;
    const report = (message: string) => {
      if (originalPick.current === pick) {
        originalPick.current = null;
        session.notify(message);
      }
    };
    if (file.size > 16 * 1024 * 1024) return report("16 MBを超える書体ファイルは使えません。");
    const offer = await pick;
    if (originalPick.current !== pick) return;
    if (offer?.status === "selection") return report("元の書体を指定するには、同じ書体の文字を選んでください。");
    if (offer?.status !== "ready") return report("選んでいた場所が変わりました。もう一度指定してください。");
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (originalPick.current !== pick) return;
      const result = await worker.supplyOriginalFont(offer.ticket, bytes);
      report(result.status === "applied" ? "元の書体を登録しました。編集し直すと、照合できた字の形を使えます。" :
        result.status === "stale" ? "選んでいた場所が変わりました。もう一度指定してください。" :
        "この書体は使えません。PDFを作ったときの可変TrueTypeファイルか確かめてください。");
    } catch {
      report("書体ファイルを読み込めませんでした。");
    }
  };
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
    const ready = session?.displayFor(snap.revision);
    if (ready && !echoing) {
      show(ready);
      return;
    }
    const timer = setTimeout(
      () => {
        if (ready) return show(ready);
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
  }, [worker, session, show, snap.revision, echoing, predicted]);
  const view = latest;

  useEffect(() => {
    onDirty(snap.dirty);
  }, [onDirty, snap.dirty]);
  useEffect(() => {
    if (!snap.dirty) return;
    // 保存していない変更があるまま閉じようとしたら、確かめる
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [snap.dirty]);

  // 保存先：開いたファイル（上書き）。別名で保存したら、そのファイル。作成画面が断ったPDFは、保存先なしで開くので
  // 最初の保存は別名で、元とは別の名前を勧める
  const target = saveTarget(name, source, rerouted);
  const handle = useRef<Source>(target.handle);
  const saveName = target.name;
  const [saving, setSaving] = useState(false);
  const save = useCallback(
    async (choose = false) => {
      if (!session) return;
      setSaving(true);
      try {
        const written = await worker.render();
        // 署名のある文書を直したら、署名した元のファイルには上書きしない（最初の保存は別名）
        const to = signedSaveTarget(saveName, handle.current, source, !!session.getSnapshot().signature);
        const result = await saveFile(written.data, to.name, to.handle, choose);
        if (result.status === "cancelled") return;
        handle.current = result.handle;
        session.saved(written.revision);
        session.notify(result.status === "downloaded" ? `「${to.name}」としてダウンロードしました。` : `「${result.name}」に保存しました。`);
      } catch (err) {
        session.notify(`保存できませんでした：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setSaving(false);
      }
    },
    [worker, saveName, session],
  );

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
        void save();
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
  const [rerouteSeen, setRerouteSeen] = useState(false);

  const { tools, overlay: math } = useMathCopy(worker, session, snap);
  const overlay = useCallback((page: number, geometry: PageGeometry) => (session ? (
    <><PageOverlay session={session} page={page} geometry={geometry} />{math?.(page, geometry)}</>
  ) : null), [session, math]);
  // 道具を押しても、入力のフォーカス（キャレット）を奪わない
  const keepFocus = (e: React.MouseEvent) => e.preventDefault();

  // 左のページ一覧と、今読んでいるページ
  const wide = useWide();
  const [onScreen, setOnScreen] = useState<ShownDocument | null>(null);
  const page = useCurrentPage(pages.length, onScreen);
  const go = useCallback((n: number) => {
    document.querySelector(`main [data-page="${n + 1}"]`)?.scrollIntoView({ block: "start" });
  }, []);

  const state = readOnly
    ? "見るだけで開いています（新しい版のエディタで作られたPDF）"
    : unavailable
    ? `文字を読む準備ができなかったため、編集できません（${unavailable}）`
    : !session
      ? "編集の準備をしています…"
      : snap.signature?.locked
        ? "署名した人が変更を禁じているため、表示のみです"
      : snap.signatureCheck === "broken" && !snap.dirty
        ? "署名のあとで書き換えられた文書です（署名は有効ではありません）"
      : snap.dirty
        ? "保存していない変更があります"
        : "文字をクリックすると、その行を書き換えられます";

  return (
    <div className="app">
      <header className="topbar toolbar" role="toolbar" aria-label="編集">
        <div className="topbar-file">
          <button type="button" className="quiet" onMouseDown={keepFocus} onClick={onBack} title="最初の画面へ戻る" aria-label="最初の画面へ戻る">←</button>
          <span className="file-name">{name}</span>
          {snap.dirty && <span className="unsaved" title="保存していない変更があります" aria-hidden="true" />}
        </div>
        <div className="topbar-tools">
          <button type="button" onMouseDown={keepFocus} onClick={() => session?.undo()} disabled={!snap.canUndo} title="元に戻す（Ctrl+Z）">
            元に戻す
          </button>
          <button type="button" onMouseDown={keepFocus} onClick={() => session?.redo()} disabled={!snap.canRedo} title="やり直す（Ctrl+Y）">
            やり直す
          </button>
          {tools}
        </div>
        <div className="topbar-end">
          <button type="button" className="quiet" onMouseDown={keepFocus} onClick={onChoose}>
            別の PDF
          </button>
          {picker}
          {canChooseDestination() && (
            <button type="button" onMouseDown={keepFocus} onClick={() => void save(true)} disabled={!session || saving}>
              別名で保存
            </button>
          )}
          <button type="button" className="primary" onMouseDown={keepFocus} onClick={() => void save()} disabled={!session || saving} title="保存（Ctrl+S）">
            保存
          </button>
        </div>
        {rerouted && !rerouteSeen && (
          <p className="notice rerouted" role="status">
            {rerouted.readOnly
              ? <>新しい版のエディタで作られたPDFのため、見るだけで開きました。直すには、エディタを新しくしてください。</>
              : <>作成画面では開けなかったため、通常の編集画面で開きました。元のファイルには上書きせず、保存は別の名前で行います。理由：{rerouted.message}</>}
            <button type="button" className="quiet" onMouseDown={keepFocus} onClick={() => setRerouteSeen(true)}>閉じる</button>
          </p>
        )}
        {snap.signature?.asking && session && (
          <div className="notice signature" role="alertdialog" aria-label="電子署名の確認">
            <p>{SIGNATURE_ASK}</p>
            <button type="button" className="primary" onMouseDown={keepFocus} onClick={() => session.acceptSignature()}>確認して編集する</button>
            <button type="button" className="quiet" onMouseDown={keepFocus} onClick={() => session.declineSignature()}>やめる</button>
          </div>
        )}
        {notice && (
          <p className={notice.tone === "info" ? "notice info" : "notice"} role="status">
            {notice.text}
          </p>
        )}
      </header>
      <div className="workspace">
        {wide && pages.length > 0 && <PageRail doc={onScreen} current={page} onGo={go} />}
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
            <PdfView data={view.data} password={password} pages={pages} source={worker} revision={view.revision} overlay={session ? overlay : undefined}
              focus={snap.selection?.page ?? null} onDocument={setOnScreen} />
          )}
        </main>
      </div>
      <StatusLine>
        <span className={snap.dirty ? "state dirty" : "state"}>{state}</span>
        {info.recovered && <span className="note">壊れていた目次を組み立て直して開きました</span>}
        {info.isEncrypted && <span className="note">暗号を解いて開いています</span>}
        {pages.length > 0 && <span className="page-count">{page + 1} / {pages.length} ページ</span>}
        <label className="option" onMouseDown={keepFocus}>
          <input type="checkbox" checked={similar} onChange={(e) => setSimilar(e.target.checked)} />
          書体にない字を似た書体で補う
        </label>
        {canChooseOriginal && <button type="button" className="original-font" onMouseDown={keepFocus} onClick={chooseOriginal}
          title="PDFを作ったときの可変TrueType（.ttf）ファイルを指定">元の書体を指定</button>}
        <input ref={originalInput} type="file" accept=".ttf,font/ttf" hidden aria-label="元のTrueType書体ファイル"
          onChange={e => { const file = e.currentTarget.files?.[0]; if (file) void useOriginal(file); }} />
      </StatusLine>
    </div>
  );
}
