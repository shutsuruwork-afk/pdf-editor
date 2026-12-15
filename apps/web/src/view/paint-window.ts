// 順番をつけるのは紙だけ。今の窓の中と編集中の紙を、予備の上下の紙より先に描く。
// 画面内の紙を待つ間にスクロールしてきたら、その場で順番を上げる。
interface Job {
  page: number;
  active: boolean;
  draw: () => Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
}

export class PaintWindow {
  private first = 0;
  private end = Infinity;
  private readonly pending = new Set<Job>();
  private readonly running = new Set<Job>();
  private queued = false;

  readonly show = (first: number, end: number) => {
    this.first = first;
    this.end = end;
    this.schedule();
  };

  draw(page: number, active: boolean, draw: Job["draw"]) {
    const job: Job = { page, active, draw };
    this.pending.add(job);
    this.schedule();
    return () => {
      this.pending.delete(job);
      clearTimeout(job.timer);
      if (this.running.delete(job)) this.schedule();
    };
  }

  private front(job: Job) {
    return job.active || (job.page >= this.first && job.page < this.end);
  }

  // 一度の画面更新で届いた依頼を一緒に見る。後ろへ飛んだとき、DOM の順では
  // 飛び先の前のページが先に依頼する。最初に描く紙がそのページとは限らない。
  private schedule() {
    if (this.queued || !this.pending.size) return;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      for (const job of this.pending) if (this.front(job)) this.start(job);
      const busy = Array.from(this.running).some(job => this.front(job));
      for (const job of this.pending) {
        if (!busy) this.start(job);
        // 読み取りに時間がかかっても、予備の紙を待たせるのは短時間だけ。
        else job.timer ??= setTimeout(() => this.start(job), 120);
      }
    });
  }

  private start(job: Job) {
    if (!this.pending.delete(job)) return;
    clearTimeout(job.timer);
    this.running.add(job);
    void job.draw().finally(() => {
      if (this.running.delete(job)) this.schedule();
    });
  }
}
