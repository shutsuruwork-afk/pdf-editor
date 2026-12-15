// 画面に描くためだけの、同じ文書の最新の書き出し。操作や保存の状態は持たない。
// 確定の返事 → 書き出し → 解析の間に、React が前の画面を描き終えるのを待たない。
// 画面への差し替えは、照合・描画まで済んだ後に、これまで通り PdfView が行う。
import type { SessionClient } from "../edit/client";
import { RedrawPace } from "./redraw-pace";

type Written = { readonly data: Uint8Array; readonly revision: number; readonly writeMs?: number };
type Result = Written | { readonly error: string };
type Session = Pick<SessionClient, "subscribe" | "getSnapshot" | "displayFor">;

export class PaperFeed {
  private latest?: Written;
  private cost = 0;
  private failure = -1;
  private readonly listeners = new Set<(written: Written) => void>();

  constructor(private readonly report: (failure: string | null) => void) {}

  accept(result: Result, requested: number) {
    if ("error" in result) {
      if (requested > this.revision && requested > this.failure) {
        this.failure = requested;
        this.report(result.error);
      }
      return;
    }
    if (result.revision <= this.revision || result.revision < this.failure) return;
    this.failure = -1;
    // 書き出しそのものの所要時間。画面の待ちや通信の往復は含めない。
    if (result.writeMs !== undefined) this.cost = result.writeMs;
    this.latest = result;
    this.report(null);
    for (const receive of this.listeners) receive(result);
  }

  private get revision() { return this.latest?.revision ?? -1; }

  follow(session: Session, render: () => Promise<Result>) {
    const pace = new RedrawPace();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let last: { revision: number; predicted: boolean; echoing: boolean } | undefined;
    let stopped = false;
    const read = () => {
      const snap = session.getSnapshot();
      const { revision } = snap;
      const predicted = !!snap.predicted;
      const echoing = !!snap.echo && !snap.echo.history;
      // 写しや文字の見本だけが届いた場合は、同じ版を待ち直さない。
      if (last?.revision === revision && last.predicted === predicted && last.echoing === echoing) return;
      last = { revision, predicted, echoing };
      clearTimeout(timer);
      if (predicted || revision === 0 || revision <= this.revision) return;
      const ready = session.displayFor(revision);
      const write = () => {
        if (revision <= this.revision) return;
        if (ready) return this.accept(ready, revision);
        void pace.writeOnce(revision, async () => {
          const result = await render();
          if (!stopped) this.accept(result, revision);
        });
      };
      const delay = pace.delay(revision, performance.now(), echoing, ready ? 0 : this.cost);
      if (!delay) write();
      else timer = setTimeout(write, delay);
    };
    const unsubscribe = session.subscribe(read);
    read();
    return () => {
      stopped = true;
      clearTimeout(timer);
      unsubscribe();
    };
  }

  watch(start: (written: Written) => () => void) {
    let stop: (() => void) | undefined;
    const receive = (written: Written) => {
      stop?.();
      stop = start(written);
    };
    this.listeners.add(receive);
    if (this.latest) receive(this.latest);
    return () => {
      this.listeners.delete(receive);
      stop?.();
    };
  }
}
