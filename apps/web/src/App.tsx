import { Opening } from "./opening";
import { OpenPassword, type UnlockResult } from "./OpenPassword";
import { flushSync } from "react-dom";
import { PaperSearch, SearchLight, searchId, type Light, type PageFind } from "./desk/Search";
import { usePaperMarks } from "./desk/Markup";
import { SelectionTransfer, LocalPaperReview } from "./edit/SelectionTransfer";
import { samePosition } from "./edit/lines";
import { Icon } from "./studio/Icon";
import { useDocumentSave } from "./useDocumentSave";
import "./desk/desk.css";
import { useMathCopy } from "./math/useMathCopy";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Entrance, StudioDoor } from "./studio/Door";
import type { StudioInput } from "./studio/protocol";
import { DocWorker, type SessionClient } from "./edit/client";
import { PageOverlay } from "./edit/PageOverlay";
import type { DocInfo } from "./edit/protocol";
import type { Selection, Snapshot } from "./edit/session";
import { plainCopyName, rerouteFor, type Reroute } from "./reroute";
import { canChooseDestination, canPickFile, pickFile, SaveTargets, type SaveHandle } from "./save";
import { PdfView, type PageBox, type PageGeometry, type PaperZoom, type ShownDocument } from "./view/PdfView";
import { PaperFeed, type PaperResult as View } from "./view/paper-feed";
import { PageRail, useCurrentPage, useWide } from "./shell/PageRail";

// 文書は、画面の流れでは持たない：読み込み・解析・編集・書き出しは worker（edit/worker.ts。画面を固まらせない）
type Loaded = { name: string; size: number } & ({ info: DocInfo; worker: DocWorker } | { error: string });
/** 読めて、中身まで見られる状態になった文書と、そのとき使ったパスワード。id は開くたびに変わる */
/** 開いたファイルそのもの（保存で上書きする先）。上書きできる形で開けなかったら null */
type Source = SaveHandle | null;
type Opened = { takeInitial?: () => Promise<View> | undefined; worker: DocWorker; info: DocInfo; password: string; id: number; source: SaveTargets };
type PendingOpen = { ticket: number; worker: DocWorker; file: File; source: SaveTargets; reroute?: Reroute };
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
  const opening = useMemo(() => new Opening(), []);
  useEffect(() => () => opening.cancel(), [opening]);
  const source = useRef<SaveTargets|null>(null);
  /** 今の文書の worker（別のファイルを開いたら止める） */
  const current = useRef<DocWorker | null>(null);
  // 新しいPDFを確かめる間、今の文書と履歴はそのまま持つ。
  const candidate = useRef<DocWorker | null>(null);
  const [locked, setLocked] = useState<PendingOpen | null>(null);
  function nextRequest(): number {
    const ticket = ++request.current;
    const obsolete = candidate.current;
    candidate.current = null;
    setLocked(null);
    obsolete?.terminate();
    return ticket;
  }

  function commitOpen(next: PendingOpen, info: DocInfo, password = ""): boolean {
    const { worker, ticket, file, source: targets, reroute } = next;
    if (ticket !== request.current || candidate.current !== worker) return false;
    const old = current.current;
    // 確認するのは切り替えが決まる瞬間。読む間に加えた編集も捨てない。
    if ((dirty.current || old?.unsaved) && !window.confirm("保存していない変更があります。変更を捨てて、別のファイルを開きますか？")) return false;

    candidate.current = null;
    setLocked(null);
    current.current = worker;
    old?.terminate();
    dirty.current = false;
    source.current = targets;
    setPassword("");
    setWrongPassword(false);
    setOpened(null);
    inputs.current.set(worker, file);
    if (reroute !== undefined) plain.current.add(worker);
    setRerouted(reroute ?? null);
    setFile({ name: file.name, size: file.size, info, worker });
    if (!info.needsPassword && !info.securityError) {
      // 編集画面を組み立てる間に先に紙を頼む。原稿やパスワードの先回りはしない。
      const takeInitial = !info.authorSource && !info.isEncrypted ? requestFirst(worker) : undefined;
      setOpened({ worker, info, password, id: ++opens, source: targets, takeInitial });
    }
    return true;
  }

  async function unlockCandidate(next: PendingOpen, password: string): Promise<UnlockResult> {
    const stillHere = () => next.ticket === request.current && candidate.current === next.worker;
    if (!stillHere()) return "settled";
    const result = await next.worker.unlock(password).catch(() => null);
    if (!stillHere()) return "settled";
    if (!result) return "unavailable";
    if (!result.ok || result.info.needsPassword) return "wrong";
    if (result.info.securityError) return "unavailable";
    if (!commitOpen(next, result.info, password) && stillHere()) nextRequest();
    return "settled";
  }

  /**
   * reroute: 作成画面が開き直せなかった理由。あれば、印があっても通常の編集画面で開き、元のファイルを保存先にしない。
   * prepared: 白紙など、先に用意した worker と中身。二つは別の意味で、同じ引数に重ねない（統合前の手引き）。
   */
  async function load(f: File, handle: Source, options: { reroute?: Reroute; prepared?: { worker: DocWorker; data: Uint8Array } } = {}) {
    const { reroute, prepared } = options;
    if (reroute) handle = null;
    const ticket = nextRequest();
    // 開くと決まってから文書の解析と並行して表示用モジュールを読む。
    // ファイルやパスワードは渡さない。読み込みの成否は PdfView が扱う。
    if (!prepared) void import("./view/pdfjs").catch(() => {});
    let worker: DocWorker | undefined;
    let waitingForPassword = false;
    try {
      // ファイルはブラウザ内だけで読む。読み込みが失敗しても、今の
      // セッションや同じファイルを守る保存先の照合は壊さない。
      const data = prepared?.data ?? new Uint8Array(await f.arrayBuffer());
      const targets = await SaveTargets.open(handle, data.buffer as ArrayBuffer);
      if (ticket !== request.current) return;
      worker = prepared?.worker ?? opening.take();
      candidate.current = worker;
      const info = await worker.load(data);
      if (ticket !== request.current) return;
      if (current.current && info.securityError) {
        window.alert("この PDF は開けません。対応していない暗号の方式です（" + info.securityError + "）。開いているPDFはそのままです。");
        return;
      }
      const next = { ticket, worker, file: f, source: targets, reroute };
      const liveEditor = opened?.worker === current.current && (!opened.info.authorSource || plain.current.has(opened.worker)) && !studio;
      if (info.needsPassword && liveEditor) {
        waitingForPassword = true;
        setLocked(next);
        return;
      }
      commitOpen(next, info);
    } catch (err) {
      if (ticket !== request.current) return;
      const error = err instanceof Error ? err.message : String(err);
      if (current.current) window.alert("読み込みに失敗しました。" + error + " 開いているPDFはそのままです。");
      else setFile({ name: f.name, size: f.size, error });
    } finally {
      if (!waitingForPassword && worker && candidate.current === worker) {
        candidate.current = null;
        worker.terminate();
      }
    }
  }

  async function blank() {
    void import("./view/pdfjs").catch(() => {});
    const ticket=nextRequest();
    const worker=new DocWorker();
    try {
      const data=await worker.blank();
      if(ticket!==request.current)return;
      await load(new File([data as Uint8Array<ArrayBuffer>],"無題.pdf",{type:"application/pdf"}),null,{prepared:{worker,data}});
    } finally {
      if(current.current!==worker)worker.terminate();
    }
  }

  /** ファイルを選ぶ：できれば、保存でそのファイルに上書きできる形で */
  async function choose() {
    if (!canPickFile()) {
      opening.prepare(input.current);
      input.current?.click();
      return;
    }
    const prev = request.current;
    const release = opening.prepare();
    try {
      const picked = await pickFile();
      if (picked && request.current===prev) await load(picked.file, picked.handle);
    } catch (error) {
      if (request.current!==prev) return;
      if (error instanceof DOMException && (error.name === "SecurityError" || error.name === "NotAllowedError")) {
        // 選択の窓をホストが断ったら、通常のファイル入力に切り替える（空のワーカーも入力側に付け替える）。
        opening.prepare(input.current);
        input.current?.click();
        return;
      }
      window.alert("ファイルを読めませんでした。もう一度選んでください。");
    } finally { release(); }
  }

  async function openFile(f: File) {
    // ドロップでも、ファイルそのものを読むのと空のワーカーを起こすのを重ねる。
    const release = opening.release ?? opening.prepare();
    try { await load(f, null); } finally { release(); }
  }

  function onChange(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    // 同じファイルを選び直しても、もう一度 change が起きるように
    e.target.value = "";
    if (f) void openFile(f);
    else opening.cancel();
  }

  async function onUnlock(e: React.FormEvent) {
    e.preventDefault();
    if (!file || !("info" in file)) return;
    const ticket=request.current;
    const result=await file.worker.unlock(password).catch(()=>null);
    if(ticket!==request.current||!source.current||!result)return;
    const {ok,info}=result;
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
    if (fromFile) void load(fromFile, null, { reroute: rerouteFor(issue) });
  };
  if (studio || fromFile) return <StudioDoor input={studio ?? { kind:"pdf", file:fromFile! }}
    refused={studio ? undefined : refused}
    onClose={() => { nextRequest(); current.current?.terminate(); current.current=null; setStudio(null); setOpened(null); setFile(null); }} />;
  if (!file) return <Entrance start={next => {
    nextRequest();
    current.current?.terminate();
    current.current=null;
    setStudio(next);
  }} blank={blank} choose={() => void choose()} drop={f => void openFile(f)}
    picker={<input ref={input} type="file" accept="application/pdf" onChange={onChange} hidden />} />;

  /** 最初の画面へ戻る（保存していない変更があれば確かめる） */
  function back() {
    if ((dirty.current||current.current?.unsaved) && !window.confirm("保存していない変更があります。変更を捨てて、最初の画面へ戻りますか？")) return;
    dirty.current = false;
    nextRequest();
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
      <Workspace key={opened.id} takeInitial={opened.takeInitial} worker={opened.worker} info={opened.info} password={opened.password} name={file.name} source={opened.source}
        rerouted={rerouted}
        passwordPrompt={locked && <OpenPassword key={locked.ticket} name={locked.file.name}
          unlock={value => unlockCandidate(locked, value)} cancel={nextRequest} />}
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
          <button type="button" aria-label="ファイルを選ぶ" onClick={() => void choose()}>別の PDF</button>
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

const IDLE: Snapshot = { revision: 0, selection: null, ghost: null, notice: null, canUndo: false, canRedo: false, dirty: false, echo: null };
const noSubscription = () => () => {};
const idle = () => IDLE;

/** 画面に描くバイト列：保存と同じ、前の版を残さない書き直し（見えているもの＝保存されるもの）。worker が書き出す */
async function render(worker: DocWorker): Promise<View> {
  try {
    return await worker.render();
  } catch (err) {
    worker.firstReader.close();
    // 書き出せない文書（カタログがないなど）は、描くものもない
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

// 初版のバイト列への参照を、受け渡した後の履歴や別の文書に持ち越さない。
function requestFirst(worker: DocWorker) {
  let pending: Promise<View> | undefined = render(worker);
  return () => {
    const first = pending;
    pending = undefined;
    return first;
  };
}

/** 開いた文書の表示と編集 */
function Workspace({ takeInitial, worker, info, password, name, source, rerouted, passwordPrompt, onDirty, onBack, onChoose, picker }: {
  takeInitial?: Opened["takeInitial"];
  passwordPrompt?: React.ReactNode;
  worker: DocWorker; info: DocInfo; password: string; name: string; source: SaveTargets; onDirty: (dirty: boolean) => void;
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
  // 最初の版は編集の準備を待たずに開く。以降は確定した編集の知らせから直接、描き直す。
  const [error, setError] = useState<string | null>(null);
  const [onScreen, setOnScreen] = useState<ShownDocument | null>(null);
  const feed = useMemo(() => new PaperFeed(failure => {
    // 表示できない版で、古い縮小図や検索の移動先を使い続けない。
    if (failure !== null) setOnScreen(null);
    setError(failure);
  }), [worker]);
  useEffect(() => {
    let stopped = false;
    void (takeInitial?.() ?? render(worker)).then(result => { if (!stopped) feed.accept(result, 0); });
    return () => { stopped = true; };
  }, [worker, feed, takeInitial]);

  const initialSimilar = useRef(similar);
  const readOnly = !!rerouted?.readOnly;
  useEffect(() => {
    // 見るだけのときは、編集を始めない（保存も取り消しもない）
    if (readOnly) return;
    let cancelled = false;
    worker.start(initialSimilar.current).then(
      (s) => {
        if (cancelled) return;
        setSession(s);
        // 最初の紙を描く間に、押した位置の字を引けるようにする。編集の許可と
        // 書体の準備を終えた通常のセッションだけ。PageOverlay と同じ写しを使う。
        if (info.pages?.length) s.page(0);
      },
      (err: unknown) => {
        if (!cancelled) setUnavailable(err instanceof Error ? err.message : String(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [worker, readOnly, info.pages]);

  const snap = useSyncExternalStore(session?.subscribe ?? noSubscription, session?.getSnapshot ?? idle);
  const pages = useMemo(() => info.pages ?? [], [info]);

  useEffect(() => session ? feed.follow(session, () => render(worker)) : undefined, [worker, feed, session]);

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

  // 保存先：開いたファイル（上書き）。別名で保存したら、そのファイル。作成画面が断ったPDFは、保存先なしで開いた
  // （load が handle を渡さない）ので最初の保存は別名で、元とは別の名前を勧める
  const saveName = rerouted ? plainCopyName(name) : name;
  const {save,feedback,disabled:saveDisabled}=useDocumentSave(worker,session,snap,source,saveName);

  const [panel,setPanel] = useState<"search"|"pages"|null>(null);
  const [light,setLight] = useState<Light|null>(null);
  const [zoom,setZoom] = useState<PaperZoom>("auto");
  const workspace = useRef<HTMLDivElement>(null);
  const searchButton=useRef<HTMLButtonElement>(null);
  const pagesButton=useRef<HTMLButtonElement>(null);
  const zoomPanel=useRef<HTMLDetailsElement>(null);
  const search=useCallback(()=>{
    flushSync(()=>setPanel("search"));
    const field=document.getElementById(searchId) as HTMLInputElement|null;
    field?.focus({preventScroll:true});field?.select();
  },[]);
  const closeSearch=useCallback(()=>{
    setPanel(null);
    searchButton.current?.focus({preventScroll:true});
  },[]);
  const closePages=useCallback(()=>{
    setPanel(null);
    pagesButton.current?.focus({preventScroll:true});
  },[]);
  const [replacement,setReplacement]=useState<{anchor:{revision:number;selection:Selection;text:string};text:string}>();
  const selectFound=useCallback(async(match:PageFind)=>{
    const {revision,hit,query}=match;
    const r=await worker.ask<{selection?:Selection;boxes:PageBox[];writable:boolean}>(id=>({type:"findLocation",id,hit,query,revision,select:true}));
    const current=session?.getSnapshot();
    if(!r.selection||!r.writable||current?.revision!==revision)throw new Error("選んだ文字を確かめられません。検索し直してください。");
    return {revision,selection:r.selection,text:query};
  },[worker,session]);
  const doReplace=useCallback(async(match:PageFind,text:string)=>{
    const anchor=await selectFound(match);
    setReplacement({anchor,text});
  },[selectFound]);
  const localAnchor=replacement?.anchor;
  const localHere=!!localAnchor && snap.revision===localAnchor.revision && !!snap.selection &&
    localAnchor.selection.page===snap.selection.page && samePosition(localAnchor.selection.anchor,snap.selection.anchor) &&
    samePosition(localAnchor.selection.focus,snap.selection.focus);
  useEffect(()=>{if(replacement&&!localHere)setReplacement(undefined);},[replacement,localHere]);

  // 文書全体のキー：保存、取り消し、やり直し（ほかの入力欄にフォーカスがあるときの取り消しは、その欄のもの）
  useEffect(() => {
    if (!session) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode===229) return;
      const command=(e.ctrlKey||e.metaKey)&&!e.altKey;
      const key=e.key.toLowerCase();
      if (document.querySelector("dialog.selection-transfer[open]")) {
        if(command&&key==="s")e.preventDefault();
        return;
      }
      if(key==="escape"&&panel){e.preventDefault();(panel==="pages"?closePages:closeSearch)();return;}
      if(!command)return;
      if(key==="f"){e.preventDefault();search();return;}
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
  }, [session,save,search,panel,closePages,closeSearch]);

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
  const marks=usePaperMarks({worker,password,revision:snap.revision,disabled:!session||!!math||!!replacement||!!snap.readOnly});
  const stamp=marks.active?marks.layer:null;
  const highlighted=light?.revision===snap.revision?light:null;
  const overlay=useCallback((page:number,geometry:PageGeometry)=>session?(
    <><PageOverlay session={session} page={page} geometry={geometry}/>
      {highlighted?.page===page&&geometry.rendered===highlighted.revision&&
        <SearchLight boxes={highlighted.boxes} geometry={geometry}/>}
      {stamp?stamp(page,geometry):math?.(page,geometry)}</>
  ):null,[session,math,stamp,highlighted]);
  // 道具を押しても、入力のフォーカス（キャレット）を奪わない
  const keepFocus = (e: React.MouseEvent) => e.preventDefault();

  // 左のページ一覧と、今読んでいるページ
  const wide = useWide();
  const page = useCurrentPage(pages.length, onScreen);
  const jumpOnPaper=onScreen?.jump;
  const jump=useCallback((n:number,target?:PageBox)=>jumpOnPaper?.(n,target),[jumpOnPaper]);
  const paperMain=useRef<HTMLElement>(null);
  const paperAction=useRef({serial:0,x:0,y:0,left:0});
  const moved=useCallback(()=>{ paperAction.current.serial++; },[]);
  const readPaperAction=useCallback(()=>{
    const action=paperAction.current;
    const {scrollX:x,scrollY:y}=window,left=paperMain.current?.scrollLeft??0;
    // Count movement, not a scroll event which might have been posted before
    // the search request. Read again at activation and before jumping.
    if(action.x!==x||action.y!==y||action.left!==left){
      action.x=x;action.y=y;action.left=left;action.serial++;
    }
    return action.serial;
  },[]);
  useEffect(() => {
    window.addEventListener("scroll",readPaperAction,{passive:true});
    return () => window.removeEventListener("scroll",readPaperAction);
  },[readPaperAction]);
  const go=useCallback((n:number)=>{
    moved();
    jump(n);
    if(!wide)closePages();
  },[jump,wide,closePages,moved]);
  useEffect(()=>{
    if(wide||!panel)return;
    const el=workspace.current?.querySelector<HTMLElement>(panel==="pages"?".page-rail":".desk-search-pane");
    if(!el)return;
    const usable=()=>[...el.querySelectorAll<HTMLElement>("button:not(:disabled),input:not(:disabled),summary")].filter(node=>node.tabIndex>=0&&node.getClientRects().length);
    if(!el.contains(document.activeElement))usable()[0]?.focus({preventScroll:true});
    const trap=(e:KeyboardEvent)=>{
      if(e.key!=="Tab"||document.querySelector("dialog[open]"))return;
      const nodes=usable(),pos=nodes.indexOf(document.activeElement as HTMLElement);
      if(nodes.length&&(pos<0||e.shiftKey&&pos===0||!e.shiftKey&&pos===nodes.length-1)){
        e.preventDefault();nodes[e.shiftKey?nodes.length-1:0]!.focus();
      }
    };
    document.addEventListener("keydown",trap,true);
    return ()=>document.removeEventListener("keydown",trap,true);
  },[panel,wide,onScreen?.pages.length]);

  const state = readOnly
    ? "見るだけで開いています（新しい版のエディタで作られたPDF）"
    : unavailable
    ? `文字を読む準備ができなかったため、編集できません（${unavailable}）`
    : !session
      ? "編集の準備をしています…"
      : snap.dirty
        ? snap.downloadedRevision===snap.revision
          ? "ダウンロードを開始しました。保存先を確認してください"
          : "保存していない変更があります"
        : snap.readOnly ? (snap.readOnly.reason==="signature"?"電子署名を保護しています":snap.readOnly.message) : name==="無題.pdf"&&snap.revision===0 ? "書き足しから文字や図を入れられます" : "文字をクリックすると、その行を書き換えられます";

  return (
    <div className="app desk">
      {passwordPrompt}
      <header className="topbar toolbar" role="toolbar" aria-label="編集">
        <div className="topbar-file">
          <button type="button" className="quiet" onMouseDown={keepFocus} onClick={onBack} title="最初の画面へ戻る" aria-label="最初の画面へ戻る">←</button>
          <span className="file-name">{name}</span>
          {snap.dirty && <span className="unsaved" title="保存していない変更があります" aria-hidden="true" />}
        </div>
        <div className="topbar-tools">
          {!wide&&<button ref={pagesButton} type="button" onMouseDown={keepFocus} aria-expanded={panel==="pages"}
            onClick={()=>panel==="pages"?closePages():setPanel("pages")} aria-label="ページ"><Icon name="pages"/></button>}
          <button ref={searchButton} type="button" className="desk-find-open" aria-controls="desk-search-panel" aria-expanded={panel==="search"}
            aria-label="検索" onClick={search} disabled={!session}><Icon name="search"/><span className="desk-caption">検索</span></button>
          <button type="button" onMouseDown={keepFocus} onClick={() => session?.undo()} disabled={!snap.canUndo} aria-label="元に戻す" title="元に戻す（Ctrl+Z）">
            <Icon name="undo"/><span className="desk-caption">元に戻す</span>
          </button>
          <button type="button" onMouseDown={keepFocus} onClick={() => session?.redo()} disabled={!snap.canRedo} aria-label="やり直す" title="やり直す（Ctrl+Y）">
            <Icon name="redo"/><span className="desk-caption">やり直す</span>
          </button>
          <details className="desk-zoom" ref={zoomPanel}>
            <summary aria-label="表示倍率" title="表示倍率"><Icon name="focus"/><span className="desk-caption">{zoom==="auto"?"表示":zoom==="width"?"幅":Math.round(zoom*100)+"%"}</span></summary>
            <div className="desk-zoom-choices">
              {([["auto","標準"],["width","ページ幅に合わせる"],[1,"実寸 100%"],[1.25,"125%"],[1.5,"150%"],[2,"200%"]] as const).map(([value,label])=>
                <button key={value} type="button" aria-pressed={zoom===value} onClick={()=>{
                  setZoom(value);
                  if(zoomPanel.current)zoomPanel.current.open=false;
                  zoomPanel.current?.querySelector("summary")?.focus();
                }}>{label}</button>)}
            </div>
          </details>
          {tools}
          {marks.controls}
          <SelectionTransfer worker={worker} session={session} password={password} snapshot={snap}/>
        </div>
        <div className="topbar-end">
          <button type="button" className="quiet desk-other" onMouseDown={keepFocus} onClick={onChoose} aria-label="ファイルを選ぶ">
            別の PDF
          </button>
          {picker}
          {canChooseDestination() && (
            <button type="button" onMouseDown={keepFocus} onClick={() => void save(true)} aria-label="別名で保存" disabled={saveDisabled}>
              <span className="desk-caption">別名で保存</span><Icon name="export"/>
            </button>
          )}
          <button type="button" className="primary" onMouseDown={keepFocus} onClick={() => void save()} disabled={saveDisabled} title="保存（Ctrl+S）">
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
        {marks.guidance}
        {notice && (
          <p className={notice.tone === "info" ? "notice info" : "notice"} role="status">
            {notice.text}
          </p>
        )}
      </header>
      <div ref={workspace} className="workspace" onPointerDown={e=>{
        // Blank margins and empty rail space are paper surroundings, not controls.
        if(!(e.target as Element).closest("[data-overlay],button,a,input,textarea,summary,label"))session?.clear();
      }}>
        {(!wide&&panel)&&<button type="button" className="desk-scrim" tabIndex={-1} aria-label="パネルを閉じる"
          onClick={panel==="pages"?closePages:closeSearch}/>}
        {(wide||panel==="pages")&&pages.length>0&&<PageRail doc={onScreen} current={page} onGo={go}
          busy={onScreen?.revision!==snap.revision || !!snap.predicted}/>}
        <PaperSearch pageCount={pages.length} jump={jump} paperAction={readPaperAction} ready={!!session&&!!onScreen}
          worker={worker} revision={snap.revision} wide={wide} open={panel==="search"} close={closeSearch}
          onLight={setLight} replace={doReplace} select={selectFound}/>
        <main ref={paperMain} data-revision={snap.revision} onPointerDownCapture={moved} onScroll={readPaperAction}>
          {error !== null ? (
            <p role="alert">この文書は書き出せないため、表示できません：{error}</p>
          ) : (
            <PdfView feed={feed} firstReader={worker.firstReader} password={password} pages={pages} overlay={session ? overlay : undefined}
              focus={snap.selection?.page ?? snap.ghost?.page ?? null} onDocument={setOnScreen} zoom={zoom} />
          )}
        </main>
      </div>
      {feedback}
      {marks.review}
      {replacement&&localHere&&<LocalPaperReview worker={worker} password={password} anchor={replacement.anchor}
        text={replacement.text} close={()=>setReplacement(undefined)}/>}
      <StatusLine>
        <span className={snap.dirty ? "state dirty" : "state"}>{state}</span>
        {info.recovered && <span className="note">壊れていた目次を組み立て直して開きました</span>}
        {info.isEncrypted && <span className="note">暗号を解いて開いています</span>}
        {pages.length > 0 && <span className="page-count">{page + 1} / {pages.length} ページ</span>}
        <label className="option" onMouseDown={keepFocus}>
          <input type="checkbox" checked={similar} onChange={(e) => setSimilar(e.target.checked)} />
          書体にない字を似た書体で補う
        </label>
      </StatusLine>
    </div>
  );
}
