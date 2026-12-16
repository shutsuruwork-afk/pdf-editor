/** 表示だけの書き出し。保存は、表示用のデータ・待ち合わせを使わず、保存を頼んだ所で書き出す。 */
export type Paper = { data: Uint8Array; revision: number };
export type View = Paper | { error: string };

interface Request {
  revision: number;
  ready?: Paper;
  /** まだ書けていない打鍵、または複数の絵を順に移す途中。映しが落ち着くまで従来どおり待つ */
  pending?: boolean;
}

/**
 * 端末の中で確定した変更は、打ち終わりを待たずに描き始める。書き出しが重ければ、その分だけ次の
 * 書き出しを間引く（最初の一度は待たない）。要求・書き出しを積まず、古い答えで巻き戻さない。
 */
export class Redraw {
  private shown = -1;
  private closed = false;
  private latest?: Request;
  private timer?: ReturnType<typeof setTimeout>;
  private writing = false;
  private next = 0;

  constructor(private readonly write: () => Promise<Paper>, private readonly show: (view: View) => void) {}

  request(request: Request): void {
    if (this.closed || request.revision < (this.latest?.revision ?? 0) || request.revision <= this.shown) return;
    clearTimeout(this.timer);
    this.latest = request;
    this.schedule();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.latest = undefined;
  }

  private schedule(): void {
    const current = this.latest;
    if (!current || current.revision <= this.shown || (this.writing && !current.ready)) return;
    const delay = current.pending ? 350 : current.ready ? 0 : this.next - performance.now();
    if (delay > 0) this.timer = setTimeout(() => this.start(current), delay);
    else this.start(current);
  }

  private start(request: Request): void {
    if (request !== this.latest || request.revision <= this.shown) return;
    if (request.ready?.revision === request.revision) {
      this.accept(request.ready);
      return;
    }
    if (this.writing) return;
    this.writing = true;
    const started = performance.now();
    void this.write().then((v) => this.accept(v), (err: unknown) => {
      if (this.latest?.revision === request.revision && this.shown < request.revision) {
        this.shown = request.revision;
        this.show({ error: err instanceof Error ? err.message : String(err) });
      }
    }).finally(() => {
      this.writing = false;
      const done = performance.now();
      this.next = done + Math.min(250, done - started);
      clearTimeout(this.timer);
      this.schedule();
    });
  }

  private accept(view: Paper): void {
    if (!this.latest || view.revision < this.latest.revision || view.revision <= this.shown) return;
    this.shown = view.revision;
    this.show(view);
  }
}
