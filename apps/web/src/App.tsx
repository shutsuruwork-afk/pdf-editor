import { RecoveryDoor, RecoveryMode } from "./Recovery";
import { useMathCopy } from "./math/useMathCopy";
import { timedAsync } from "./perf";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Entrance, StudioDoor } from "./studio/Door";
import type { StudioInput } from "./studio/protocol";
import { DocWorker, type SessionClient } from "./edit/client";
import { PageOverlay, composingIn } from "./edit/PageOverlay";
import { flushSync } from "react-dom";
import { paperPress } from "./edit/paper-press";
import type { AiEdited, DocInfo, DocPage, Rendered } from "./edit/protocol";
import type { Snapshot } from "./edit/session";

/** 署名のある文書を編集しようとしたときに確かめること（edit/session.ts の signature） */
const SIGNATURE_ASK = "この文書には電子署名か時刻印があります。編集して保存すると、署名は検証できなくなります。元のファイルには上書きせず、別の名前で保存します。";
import { rerouteFor, saveTarget, signedSaveTarget, type Reroute } from "./reroute";
import { canChooseDestination, canPickFile, pickFile, requireCurrent, saveFile, SaveTargets, type SaveHandle } from "./save";
import { PdfView, type PageGeometry, type ShownDocument } from "./view/PdfView";
import { PageRail, useCurrentPage, useWide } from "./shell/PageRail";
import { bridgeOffer, ProposalLedger, TabBridge, until, type BridgeDocument, type BridgeHost } from "./tab-bridge";
import { pageImage } from "./view/page-image";

/** 橋渡し（packages/core/scripts/tab-mcp.mjs）が配ったページなら、AI をこのタブにつなぐ鍵（ほかでは null） */
const BRIDGE = bridgeOffer();

// 文書は、画面の流れでは持たない：読み込み・解析・編集・書き出しは worker（edit/worker.ts。画面を固まらせない）
type Loaded = { name: string; size: number } & ({ info: DocInfo; worker: DocWorker } | { error: string });
/** 読めて、中身まで見られる状態になった文書と、そのとき使ったパスワード。id は開くたびに変わる */
/** 開いたファイルそのもの（保存で上書きする先）。上書きできる形で開けなかったら null */
type Source = SaveHandle | null;
type Opened = { worker: DocWorker; info: DocInfo; password: string; id: number; source: Source };
let opens = 0;

export function App() {
  const host = useRef<BridgeHost | null>(null);
  return (
    <>
      <Screen bridge={BRIDGE ? host : null} />
      {BRIDGE && <TabBridge offer={BRIDGE} host={() => host.current!} />}
    </>
  );
}

function Screen({ bridge }: { bridge: React.RefObject<BridgeHost | null> | null }) {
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

  const input = useRef<HTMLInputElement>(null);
  const source = useRef<Source>(null);
  /** 今の文書の worker（別のファイルを開いたら止める） */
  const current = useRef<DocWorker | null>(null);
  // 文書を切り替えても、同じ画面から別の保存を重ねない。
  const writing = useRef<DocWorker | null>(null);

  /** 文書を離れる前に、復旧用コピーを消す（docs/recovery.md）。消せなければ離れない */
  async function leave(): Promise<boolean> {
    const w = current.current;
    if (!w?.recoveryActive) return true;
    try {
      await w.disableRecovery();
      return true;
    } catch {
      window.alert("復旧用コピーを消せなかったため、文書を閉じていません。");
      return false;
    }
  }

  /**
   * reroute: 作成画面が開き直せなかった理由。あれば、印があっても通常の編集画面で開く。
   * 保存していない変更（答えを待つ入力も）があれば、捨ててよいかを先に確かめる。新しい PDF を読めると分かるまで、
   * 今の文書と履歴はそのまま持つ（読めなければ、今の文書のまま理由を知らせる）。
   * ai：つないだ AI が開く（人に確かめの窓を出さない。保存していない変更があれば開かずに "unsaved"）
   */
  async function load(f: File, handle: Source, reroute?: Reroute, ai = false): Promise<DocInfo | string | undefined> {
    if (current.current?.unsaved && (ai || !window.confirm("保存していない変更があります。変更を捨てて、別のファイルを開きますか？"))) {
      return ai ? "unsaved" : undefined;
    }
    if (!(await leave())) return;
    // ファイルはブラウザ内だけで読む。外部には送らない。
    const ticket = ++request.current;
    let data: Uint8Array;
    try { data = new Uint8Array(await timedAsync("file-read", () => f.arrayBuffer())); }
    catch {
      if (ticket===request.current && !ai) window.alert("ファイルを読めませんでした。もう一度選んでください。");
      return;
    }
    if (ticket!==request.current) return;
    const old = current.current;
    const worker = DocWorker.take();
    let info: DocInfo | undefined;
    let error: string | undefined;
    try {
      info = await timedAsync("doc-load", () => worker.load(data));
    } catch (err) {
      // 読めない文書（core の PdfError。worker が答えた理由）
      error = err instanceof Error ? err.message : String(err);
    }
    if (ticket!==request.current) return void worker.terminate();
    const unreadable = error ?? (info?.securityError ? `対応していない暗号の方式です（${info.securityError}）。` : undefined);
    // 今の文書を開いて直しているときだけ、そのまま残す（パスワードの画面・読めなかった画面からは、これまでどおり替える）
    if (old && opened?.worker === old && unreadable !== undefined) {
      worker.terminate();
      if (!ai) window.alert(`「${f.name}」を開けませんでした。${unreadable} 開いている PDF はそのままです。`);
      return unreadable;
    }
    source.current = handle;
    setPassword("");
    setWrongPassword(false);
    setOpened(null);
    old?.terminate();
    inputs.current.set(worker, f);
    if (reroute !== undefined) plain.current.add(worker);
    setRerouted(reroute ?? null);
    current.current = worker;
    if (!info) {
      setFile({ name: f.name, size: f.size, error: error! });
      return error;
    }
    setFile({ name: f.name, size: f.size, info, worker });
    if (!info.needsPassword && !info.securityError) setOpened({ worker, info, password: "", id: ++opens, source: handle });
    return info;
  }

  /** ファイルを選ぶ：できれば、保存でそのファイルに上書きできる形で */
  async function choose() {
    warmWorkers();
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

  // つないだ AI が開く・読む（tab-bridge.tsx）。人の確かめの窓は出さない：保存していない変更があれば開かない
  const shown = useRef<BridgeDocument | null>(null);
  if (bridge) bridge.current = {
    document: () => shown.current,
    open: async (f, handle) => {
      if (current.current?.unsaved) return "unsaved";
      if (studio) return { error: "作成画面を開いています。人に閉じてもらってください。" };
      const info = await load(f, handle, undefined, true);
      if (info === "unsaved") return "unsaved";
      if (typeof info === "string") return { error: info };
      if (!info) return { error: "開くのをやめました。" };
      if (info.securityError) return { error: `対応していない暗号の方式です（${info.securityError}）` };
      if (info.needsPassword) return { error: "パスワードが必要です。人に画面で入れてもらってください。" };
      return { opened: info };
    },
  };

  const fromFile = file && "info" in file && file.info.authorSource && !plain.current.has(file.worker)
    ? inputs.current.get(file.worker) : undefined;
  useEffect(() => {
    if (fromFile && file && "worker" in file) file.worker.terminate();
  }, [fromFile, file]);
  // 文書を選ぶ前の画面では、次に開く文書のための worker（core と pdf.js の）を、手が空いたときに起こしておく：
  // ファイルを選んだあとに、起動とスクリプトの読み込みを待たない
  const choosing = !file && !studio;
  useEffect(() => {
    if (!choosing) return;
    return whenIdle(warmWorkers);
  }, [choosing]);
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
    picker={<><input ref={input} type="file" accept="application/pdf" onChange={onChange} hidden /><RecoveryDoor /></>} />;

  /** 最初の画面へ戻る（保存していない変更があれば確かめる） */
  async function back() {
    if (current.current?.unsaved && !window.confirm("保存していない変更があります。変更を捨てて、最初の画面へ戻りますか？")) return;
    if (!(await leave())) return;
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
        writing={writing} onBack={back} onChoose={() => void choose()} picker={picker}
        bridge={bridge ? shown : null} />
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

/** 次に開く文書のための worker を先に起こす（どちらも1つだけ。開いた文書が引き取る） */
function warmWorkers(): void {
  DocWorker.warm();
  void import("./view/pdfjs").then((m) => m.warm(), () => {});
}

/** 手が空いたときに run を呼ぶ。止める関数を返す */
function whenIdle(run: () => void): () => void {
  if (typeof requestIdleCallback === "function") {
    const id = requestIdleCallback(run, { timeout: 1000 });
    return () => cancelIdleCallback(id);
  }
  const timer = setTimeout(run, 200);
  return () => clearTimeout(timer);
}

const SIMILAR_KEY = "pdf-editor.similar";
/** 似た書体で補ったことを知らせた（使い始めの1回だけ知らせる：ユーザーの判断、pdf-editor#45） */
const TOLD_SIMILAR_KEY = "pdf-editor.similar-told";

/**
 * 即時の映しがあるときに、続けて打っているとみて描き直しを待つ時間の上限（ms）。前の打鍵からこれより短い間で打ったら、
 * 続けて打っている：その間の 2 倍（上限はこれ）だけ打つ手が止まるのを待つ（打つたびに描き直さない）。これより長く
 * 止まってから打った字は、映しを画面に出したらすぐ描き直す
 */
const ECHO_WAIT = 350;
/** 映しが出てから、描き直しに替えるまでに少なくとも見せる時間（ms）。数こまで替えると、ちらつきに見える */
const ECHO_HOLD = 120;
/** 映しを画面に出したこまを待つ上限（ms）：見えていないタブでは requestAnimationFrame が来ない */
const FRAME_WAIT = 100;

const IDLE: Snapshot = { revision: 0, content: 0, undoContent: null, redoContent: null, selection: null, ghost: null, notice: null, canUndo: false, canRedo: false, dirty: false, echo: null, divided: [] };
const noSubscription = () => () => {};
const idle = () => IDLE;

type View = Rendered | { error: string };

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
function Workspace({ worker, info, password, name, source, rerouted, writing, onBack, onChoose, picker, bridge }: {
  /** つないだ AI に答える、今の文書（つないでいないページでは null） */
  bridge?: React.RefObject<BridgeDocument | null> | null;
  writing: React.RefObject<DocWorker | null>;
  worker: DocWorker; info: DocInfo; password: string; name: string; source: Source;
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
  // 最初の版を描くバイト列は、編集を始める（字を読むための表を探して読み込む。大きな文書では 0.1 秒を超える）より先に
  // 頼む：worker は届いた順に行うので、1ページ目が見えるのを、編集の用意のあとに待たせない
  useEffect(() => {
    void render(worker).then(show);
  }, [worker, show]);
  useEffect(() => {
    // 見るだけのときは、編集を始めない（保存も取り消しもない）
    if (readOnly) return;
    let cancelled = false;
    worker.start(initialSimilar.current, localStorage.getItem(TOLD_SIMILAR_KEY) !== null).then(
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
  // AI の途中のキャレットは、人が打つ先ではない。Worker へ頼むより前に入力欄を閉じ、
  // 答えのあとも、押したページがその版を描くまでは古い画を入力先にしない。
  const applying = useRef(false);
  const applyGeneration = useRef(0);
  const [approval, setApproval] = useState({ running: false, after: 0 });
  const applyAi = useCallback(async (run: () => Promise<AiEdited>): Promise<AiEdited> => {
    const base = session?.getSnapshot().revision ?? 0;
    const refused = (code: string, reason: string): AiEdited => ({ applied: 0, revision: base, refused: { index: 0, code, reason } });
    if (!session || applying.current) return refused("busy", "反映が終わってから、もう一度試してください。");
    if (composingIn(session)) return refused("composing", "文字の変換を確定してから反映してください。");
    if (document.activeElement?.matches(".form-field")) return refused("form-active", "記入欄の入力を確定してから反映してください。");
    applying.current = true;
    applyGeneration.current++;
    let revision = base;
    try {
      flushSync(() => setApproval((was) => ({ ...was, running: true })));
      const result = await run();
      revision = result.revision;
      return result;
    } finally {
      const finished = Math.max(revision, session.getSnapshot().revision);
      applying.current = false;
      setApproval((was) => ({ running: false, after: finished > base ? Math.max(was.after, finished) : was.after }));
    }
  }, [session]);



  // 描き直しの順番。書き直しは1度に1つ：走っているあいだに頼まれたら、終わってから、そのときの版をもう1度だけ書く
  // （打つたびに頼むと、文書を持つ worker で書き直しが打鍵の編集の前に並び、映しが遅れる）。映しが出ているあいだに
  // 届いた版は、映しを出してから ECHO_HOLD たつまで出さない。映しより古い版（後に打った字を、答えか予測で映している。
  // 答えを待っている操作があれば、届くまで待って決める）は
  // 出さない（続けて打っているあいだに pdf.js が描くと、打鍵の編集と取り合って映しが遅れる。出した版の上に映しを当て
  // 直せなければ、続けて打った字が消える）：新しい版は、その版の待ちが描く
  const drawing = useRef({ busy: false, again: false, hold: 0 });
  // 打鍵（予測した字と、予測せずに worker が答えた編集）の数と、最後の打鍵の時刻・前の打鍵との間から決めた待ち
  const typing = useRef({ seen: 0, at: -Infinity, gap: 0 });
  /** 続けて打っているあいだ（最後の打鍵から、その間の 2 倍）の残り（ms）。止まってから打った字は 0 */
  const burst = useCallback(() => {
    const t = typing.current;
    return t.gap > 0 ? Math.max(0, t.at + t.gap - performance.now()) : 0;
  }, []);
  /** 描き終えた版の画に、まだ替えないか（PdfView の hold）：映しがあり、続けて打っている・その版より後の字を映している */
  const hold = useCallback(
    (revision: number) => {
      const now = session?.getSnapshot();
      if (!now?.echo) return false;
      return burst() > 0 || now.revision > revision || !!now.predicted || !!session?.answering;
    },
    [session, burst],
  );
  const present = useCallback(
    async (v: View) => {
      const wait = drawing.current.hold - performance.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      // 映しているあいだに送った操作（予測しなかった打鍵も）の答えを待ってから決める（答えで版が進めば、この版は古い）
      for (let i = 0; i < 20 && session?.getSnapshot().echo && session.answering; i++) {
        await new Promise<void>((r) => {
          const off = session.subscribe(() => (off(), r()));
          setTimeout(() => (off(), r()), 50);
        });
      }
      const now = session?.getSnapshot();
      if (!("error" in v) && now?.echo && (now.revision > v.revision || !!now.predicted)) return;
      show(v);
    },
    [session, show, burst],
  );
  const redraw = useCallback(() => {
    const d = drawing.current;
    if (d.busy) {
      d.again = true;
      return;
    }
    // 今の版は、もう出した（予測した字の映しの後に頼んだ書き直しが、答えの版を書いていた）
    if ((session?.getSnapshot().revision ?? 0) <= shown.current) return;
    d.busy = true;
    const started = performance.now();
    void render(worker)
      .then((v) => {
        cost.current = performance.now() - started;
        return present(v);
      })
      .finally(() => {
        d.busy = false;
        if (!d.again) return;
        d.again = false;
        // 走っているあいだに頼まれた分も、続けて打っているあいだは、打つ手が止まるまで待ってから書く
        setTimeout(redraw, burst());
      });
  }, [worker, session, present, burst]);

  // 描き直しを待ち直すのは、版が変わったとき・映しが出た（消えた）とき・打った字の予測が増えたときだけ。映しの中身が
  // 変わっただけ（キャレットの見本が届いて、予測を当て直した）では待ち直さない：大きなページでは、見本が打鍵の答えの
  // 後に届き、そのたびに描き直しが遅れて、映しが長く残った
  const echoing = snap.echo !== null;
  const predicted = snap.predicted ?? 0;
  useEffect(() => {
    if (snap.revision === 0) return;
    const now = performance.now();
    // 予測した字の答えが届くと、版が1つ進み、予測が1つ減る：打鍵の数は変わらない
    const t = typing.current;
    const seen = snap.revision + predicted;
    if (seen > t.seen) {
      t.gap = now - t.at < ECHO_WAIT ? Math.min(ECHO_WAIT, 2 * (now - t.at)) : 0;
      t.at = now;
    }
    t.seen = seen;
    const ready = session?.displayFor(snap.revision);
    if (!echoing) drawing.current.hold = 0;
    if (ready && !echoing) {
      show(ready);
      return;
    }
    if (!echoing) {
      const timer = setTimeout(() => (ready ? show(ready) : redraw()), Math.min(250, cost.current));
      return () => clearTimeout(timer);
    }
    // 打った字をすぐ映しているあいだは、映しを画面に出してから（そのこまの後）描き直す。続けて打っているあいだは、打つ手が
    // 止まるまで待つ（打つたびに描き直さない）。書き直しが重い文書では、その時間だけ打つ手が止まるのを待つ
    drawing.current.hold = now + ECHO_HOLD;
    const due = t.at + (t.gap > 0 || cost.current > ECHO_WAIT ? Math.max(t.gap, cost.current) : 0);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let painted = false;
    const afterPaint = () => {
      if (painted) return;
      painted = true;
      timer = setTimeout(() => (ready ? void present(ready) : redraw()), Math.max(0, due - performance.now()));
    };
    const frame = requestAnimationFrame(afterPaint);
    const fallback = setTimeout(afterPaint, FRAME_WAIT);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(fallback);
      clearTimeout(timer);
    };
  }, [session, show, present, redraw, snap.revision, echoing, predicted]);
  const view = latest;
  // 文書の今の版と中身：取り消し・やり直しで前の中身に戻ったら、紙面は、その中身で前に描いた画をすぐ見せる（映し・
  // 予測のあいだは、映しが紙面を見せる）。取り消し・やり直しを押して、答えを待っているあいだは、戻る先の中身
  // （foreseen。今の版より後の版になる）
  const foreseen = snap.foreseen;
  const ahead = useMemo(
    () =>
      foreseen !== undefined
        ? { revision: snap.revision + 1, content: foreseen }
        : echoing || predicted
          ? null
          : { revision: snap.revision, content: snap.content },
    [foreseen, echoing, predicted, snap.revision, snap.content],
  );
  // ページの並びは、描くバイト列と一緒に届いたもの（編集で、続きのページが増え・減りする）
  const pages = useMemo(() => (latest && !("error" in latest) ? latest.pages : null) ?? info.pages ?? [], [latest, info]);

  useEffect(() => {
    // 保存していない変更があるまま閉じようとしたら、確かめる。答えを待つ入力（打った直後・字形の取り寄せ中）も含める：
    // worker の答えや React の描き直しを待たない（DocWorker.unsaved）。何も変えていないページには付けない
    const warn = (e: BeforeUnloadEvent) => {
      if (!worker.unsaved) return;
      e.preventDefault();
      e.returnValue = true; // preventDefault だけでは確かめないブラウザもある
    };
    const match = () => {
      if (worker.unsaved) window.addEventListener("beforeunload", warn);
      else window.removeEventListener("beforeunload", warn);
    };
    const stop = worker.watchUnsaved(match);
    match();
    return () => { stop(); window.removeEventListener("beforeunload", warn); };
  }, [worker]);

  // 保存先：開いたファイル（上書き）。別名で保存したら、そのファイル。作成画面が断ったPDFは、保存先なしで開くので
  // 最初の保存は別名で、元とは別の名前を勧める
  const target = saveTarget(name, source, rerouted);
  const handle = useRef<Source>(target.handle);
  const saveName = target.name;
  const files = useMemo(() => new SaveTargets(source, () => worker.originalHash()), [source, worker]);
  const [saving, setSaving] = useState(false);
  const [savePending, setSavePending] = useState<{ readonly previousNotice?: number } | null>(null);
  /** 保存する。only：開いたファイルへの上書きだけ（つないだ AI の保存。保存先を選ぶ窓・ダウンロードにしない）。答えは AI に返す */
  const save = useCallback(
    async (choose = false, only = false): Promise<{ status: "saved"; name: string } | { status: "refused"; message: string }> => {
      const refused = (message: string) => ({ status: "refused" as const, message });
      if (!session) return refused("編集の準備ができていません。");
      if (writing.current) {
        if (writing.current !== worker) session.notify("先の保存が終わってから、もう一度保存してください。");
        return refused("先の保存が終わっていません。");
      }
      const composing = () => !!document.querySelector(".edit-input.composing");
      if (composing()) {
        session.notify("文字の変換を確定してから保存してください。");
        return refused("人が文字の変換を確定していません。");
      }
      setSavePending(null);
      const guard = worker.saveGuard();
      writing.current = worker;
      setSaving(true);
      try {
        const written = await worker.save();
        if ("pendingInput" in written) {
          // 文書の worker への知らせは保留中の入力の後まで表示されない。保存を見送ったことはその場で伝える。
          if (guard()) setSavePending({ previousNotice: session.getSnapshot().notice?.id });
          return refused("先に打った字の処理が終わっていません。終わってから、もう一度保存してください。");
        }
        if ("unchanged" in written) {
          // 署名の生きている文書を直していない：書き直すと署名が検証できなくなるので書かない（ボタンは替えない）。
          // 別名で保存を選んだときだけ、原本の全バイトをそのまま書く
          if (!choose) {
            session.notify("直していないので、原本はそのままです（書き直すと署名が検証できなくなるため、保存し直しません）。");
            return refused("直していないので、原本はそのままです。署名を保つため書き直しません。");
          }
          const result = await saveFile(written.original, saveName, null, files, guard, true, true);
          if (result.status === "cancelled") return refused("保存をやめました。");
          if (result.status === "downloaded") {
            session.notify(`原本のまま「${saveName}」のダウンロードを要求しました。保存完了は確認できていません。`);
            return refused("ダウンロードを始めただけで、保存は確かめられていません。");
          }
          session.notify(`署名を保つため、原本のまま「${result.name}」に保存しました。`);
          return { status: "saved", name: result.name };
        }
        const current = () => guard() && session.getSnapshot().revision === written.revision && !composing();
        requireCurrent(current);
        // 署名のある文書を直したら、署名した元のファイルには上書きしない（最初の保存は別名）
        const signed = !!session.getSnapshot().signature;
        const to = signedSaveTarget(saveName, handle.current, source, signed);
        if (only && !to.handle) return refused("この文書は元のファイルに上書きしません（署名がある・作成画面で開けなかった）。人に別名で保存してもらってください。");
        const result = await saveFile(written.data, to.name, to.handle, files, current, choose, signed || !!rerouted);
        if (result.status === "cancelled") return refused("保存をやめました。");
        if (result.status === "downloaded") {
          // ブラウザに頼んだだけでは、止められずにファイルが届いたか分からない。
          // 保存済み・保存先の確定にはせず、未保存の作業を離れるときの警告を残す。
          session.notify(`ブラウザに「${to.name}」のダウンロードを要求しました。保存完了は確認できていません。`);
          return refused("ダウンロードを始めただけで、保存は確かめられていません。");
        }
        handle.current = result.handle;
        if (!current()) {
          session.notify("保存した後に変更がありました。今の内容をもう一度保存してください。");
          return refused("保存した後に変更がありました。もう一度保存してください。");
        }
        session.saved(written.revision);
        session.notify(`「${result.name}」に保存しました。`);
        return { status: "saved", name: result.name };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        session.notify(`保存できませんでした：${message}`);
        return refused(message);
      } finally {
        if (writing.current === worker) writing.current = null;
        setSaving(false);
      }
    },
    [worker, saveName, session, source, files, writing, rerouted],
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
      } else if (!elsewhere && !applying.current && key === "z") {
        e.preventDefault();
        if (e.shiftKey) session.redo();
        else session.undo();
      } else if (!elsewhere && !applying.current && key === "y") {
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
    if (snap.notice.similar) localStorage.setItem(TOLD_SIMILAR_KEY, "1");
    const id = snap.notice.id;
    const timer = setTimeout(() => setDismissed(id), 8000);
    return () => clearTimeout(timer);
  }, [snap.notice]);
  useEffect(() => {
    if (!savePending) return;
    const timer = setTimeout(() => setSavePending(null), 8000);
    return () => clearTimeout(timer);
  }, [savePending]);
  const notice = snap.notice && snap.notice.id !== dismissed ? snap.notice : null;
  const [rerouteSeen, setRerouteSeen] = useState(false);

  const { tools, overlay: math } = useMathCopy(worker, session, snap);
  // 数式の写しは、元のページの枠だけ（続きのページの枠には、まだ出さない）
  const overlay = useCallback((page: number, sheet: number, geometry: PageGeometry) => (session ? (
    <><PageOverlay session={session} page={page} sheet={sheet} geometry={geometry}
      editingPaused={approval.running || (approval.after > 0 && (geometry.rendered ?? -1) < approval.after)} />
      {sheet === 0 ? math?.(page, geometry) : null}</>
  ) : null), [session, math, approval]);
  // 道具を押しても、入力のフォーカス（キャレット）を奪わない
  const keepFocus = (e: React.MouseEvent) => e.preventDefault();

  // 左のページ一覧と、今読んでいるページ
  const wide = useWide();
  const [onScreen, setOnScreen] = useState<ShownDocument | null>(null);
  // つないだ AI に見せる画像は、今の版を描き終えた画面の文書から（描き終えるのを待つ）
  // AI のページの番号は元のページのもの：画面の枠（続きのページも並ぶ）の番号に直す
  const screen = useRef<{ shown: ShownDocument | null; revision: number; pages: readonly DocPage[] }>({ shown: null, revision: 0, pages: [] });
  screen.current = { shown: onScreen, revision: snap.revision, pages };
  /** 今読んでいる枠（文書のページの並びの番号）と、その元のページ（編集の単位。続きのページは、元のページのもの） */
  const frame = useCurrentPage(pages.length, onScreen);
  const page = pages[frame]?.page ?? frame;
  /** 元のページの数（続きのページを数えない）：つないだ AI が使うページの番号は、元のページのもの */
  const pageCount = useMemo(() => pages.filter((p) => p.sheet === 0).length, [pages]);
  // 今読んでいるページの字と行は、編集を始めたらすぐ worker に読ませておく（ページの画が描けるのを待たない：開いて
  // すぐに押したとき、読むのを待たせない）。画が描けたページは PageOverlay も頼む（同じ頼みは1度だけ送る）
  useEffect(() => {
    if (pages.length > 0) session?.page(page);
  }, [session, page, pages.length]);
  // つないだ AI に、今の文書を答える（つないでいないページでは何もしない）
  useEffect(() => {
    if (!bridge) return;
    bridge.current = {
      opened: info, name, pages: pageCount, page, dirty: snap.dirty,
      ready: !!session,
      read: (index) => worker.pageText(index),
      fields: (index) => worker.fields(index),
      shot: async (index, region, width) => {
        if (snap.copyRestricted) return "copy";
        // 描いているあいだに画面が版を替えると（直した直後など）、前の版は閉じられて描けない：今の版でもう一度
        for (let tries = 0; ; tries++) {
          const now = await until(() => {
            const { shown, revision } = screen.current;
            return shown && shown.revision >= revision ? shown : null;
          }, 20_000);
          if (!now) return "page";
          try {
            const frameAt = screen.current.pages.findIndex((p) => p.page === index && p.sheet === 0);
            return (await pageImage(now, frameAt < 0 ? index : frameAt, region, width)) ?? "page";
          } catch (e) {
            if (tries >= 3 || screen.current.shown === now) throw e;
          }
        }
      },
      save: () => save(false, true),
      edit: (edits, by) => applyAi(() => worker.aiEdit(edits, by)),
      undo: (revision) => worker.aiUndo(revision),
      propose: (by, edits) => worker.aiPropose(by, edits),
      withdraw: (request) => worker.dropProposals({ request }),
      proposals: snap.proposals?.length ?? 0,
      states: (ids) => worker.proposalStates(ids),
      notify: (text) => session?.notify(text),
    };
  }, [bridge, info, name, pageCount, page, snap.dirty, snap.proposals, snap.copyRestricted, session, worker, save, applyAi]);
  useEffect(() => () => {
    if (bridge) bridge.current = null;
  }, [bridge]);
  /** 枠 n（文書のページの並びの番号。ページ一覧の番号）へ */
  const go = useCallback((n: number) => {
    document.querySelectorAll("main [data-page]")[n]?.scrollIntoView({ block: "start" });
  }, []);
  /** 元のページ n（0 から）へ（AI の提案の一覧：番号は元のページのもの） */
  const goPage = useCallback((n: number) => {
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
          <button type="button" onMouseDown={keepFocus} onClick={() => { if (!applying.current) session?.undo(); }} disabled={approval.running || !snap.canUndo} title="元に戻す（Ctrl+Z）">
            元に戻す
          </button>
          <button type="button" onMouseDown={keepFocus} onClick={() => { if (!applying.current) session?.redo(); }} disabled={approval.running || !snap.canRedo} title="やり直す（Ctrl+Y）">
            やり直す
          </button>
          {tools}
        </div>
        <div className="topbar-end">
          {session && !readOnly && !snap.signature?.locked && !info.isEncrypted && !info.recovered && !info.authorSource && <RecoveryMode worker={worker} />}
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
            <p>{snap.signature.for !== undefined && <>「{snap.signature.for}」がこの文書を直そうとしています。</>}{SIGNATURE_ASK}</p>
            <button type="button" className="primary" onMouseDown={keepFocus} onClick={() => session.acceptSignature()}>確認して編集する</button>
            <button type="button" className="quiet" onMouseDown={keepFocus} onClick={() => session.declineSignature()}>やめる</button>
          </div>
        )}
        {savePending ? (
          <p className="notice" role="status">
            保存しませんでした。入力の処理が終わってから、もう一度保存してください。
            {notice && notice.id !== savePending.previousNotice && <><br />{notice.text}</>}
          </p>
        ) : notice && (
          <p className={notice.tone === "info" ? "notice info" : "notice"} role="status">
            {notice.text}
          </p>
        )}
      </header>
      <div className="workspace">
        {wide && pages.length > 0 && <PageRail doc={onScreen} current={frame} onGo={go} />}
        <main
          data-revision={snap.revision}
          aria-busy={approval.running || undefined}
          onPointerDown={(e) => {
            if (applying.current) return;
            // ページの外を押したら、選択をやめる
            if (session && !(e.target as Element).closest("[data-overlay], .toolbar")) {
              // 指を離した後の擬似マウス操作に、入力欄のフォーカスを奪わせない。
              if (e.pointerType === "touch") e.preventDefault();
              const generation = applyGeneration.current;
              paperPress(e.currentTarget, e.nativeEvent, session, null, () => {
                if (!applying.current && generation === applyGeneration.current) session.clear();
              });
            }
          }}
        >
          {!view ? null : "error" in view ? (
            <p role="alert">この文書は書き出せないため、表示できません：{view.error}</p>
          ) : (
            <PdfView data={view.data} password={password} pages={pages} source={worker} revision={view.revision} content={view.content} ahead={ahead} hold={hold} divided={session ? snap.divided : undefined} overlay={session ? overlay : undefined}
              focus={snap.selection?.page ?? null} onDocument={setOnScreen} />
          )}
        </main>
        {snap.proposals && (
          <ProposalLedger
            entries={snap.proposals.map((p) =>
              p.kind === "field"
                ? { kind: "field" as const, id: p.id, request: p.request, by: p.by, page: p.at?.page ?? null, name: p.label ?? p.field, shown: p.shown, was: p.was, found: !!p.at }
                : { kind: "text" as const, id: p.id, request: p.request, by: p.by, page: p.page, find: p.find, replace: p.replace, head: p.head, tail: p.tail, found: !!p.at },
            )}
            accept={(ids) => applyAi(() => worker.acceptProposals(ids))}
            drop={(ids) => worker.dropProposals({ ids })}
            go={goPage}
          />
        )}
      </div>
      <StatusLine>
        <span className={snap.dirty ? "state dirty" : "state"} role={approval.running ? "status" : undefined}
          data-ai-applying={approval.running ? "" : undefined}>
          {approval.running ? "反映中。終わるまで紙面の編集はできません。" : state}
        </span>
        {info.recovered && <span className="note">壊れていた目次を組み立て直して開きました</span>}
        {info.isEncrypted && <span className="note">暗号を解いて開いています</span>}
        {pages.length > 0 && <span className="page-count">{frame + 1} / {pages.length} ページ</span>}
        <label className="option" onMouseDown={keepFocus}>
          <input type="checkbox" checked={similar} onChange={(e) => setSimilar(e.target.checked)} />
          書体にない字を似た書体で補う
        </label>
      </StatusLine>
    </div>
  );
}
