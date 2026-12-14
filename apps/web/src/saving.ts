// 保存の順番と「保存できた」の確かめ（通常の編集画面）。保存は、ボタンからも Ctrl+S からも、この1本を通る。
// 保存中にもう一度頼まれたら、重ねて書かず、終わってから1回だけ書き直す（そのあいだに変えたか、別名で保存を
// 頼まれたときだけ）。ダウンロードは、始めただけでは保存できたか分からないので、保存済みにしない。
// 利用者が「保存できた」と押したとき、その版がまだ今の版なら保存済みにする。

/** 1回の保存の結果。written は書いた版 */
export type SaveRun =
  | { status: "saved"; revision: number }
  | { status: "downloaded"; revision: number }
  | { status: "cancelled" };

export interface SavingState {
  /** 保存中 */
  readonly busy: boolean;
  /** ダウンロードを始めた版（利用者が保存できたと確かめるまで、保存済みにしない） */
  readonly receipt: number | null;
}

export class Saving {
  private state: SavingState = { busy: false, receipt: null };
  private running: Promise<void> | null = null;
  private again: { choose: boolean } | null = null;
  /** 最後に書いた（またはダウンロードを始めた）版 */
  private written: number | null = null;
  private readonly listeners = new Set<() => void>();

  /**
   * run は1回の保存（choose なら保存先を選んでもらう）。current は今の版。saved は、版を保存済みにする。
   */
  constructor(
    private readonly run: (choose: boolean) => Promise<SaveRun>,
    private readonly current: () => number,
    private readonly saved: (revision: number) => void,
  ) {}

  get snapshot(): SavingState {
    return this.state;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 保存を頼む。保存中なら、終わってから必要なら1回だけ書き直す。全部終わったら解決する */
  request(choose = false): Promise<void> {
    if (this.running) {
      this.again = { choose: (this.again?.choose ?? false) || choose };
      return this.running;
    }
    this.running = this.loop(choose);
    return this.running;
  }

  /** 利用者が、ダウンロードしたファイルを保存できたと確かめた。その版がまだ今の版なら保存済みにする */
  confirm(): void {
    const receipt = this.state.receipt;
    if (receipt === null) return;
    if (receipt === this.current()) this.saved(receipt);
    this.set({ receipt: null });
  }

  private async loop(choose: boolean): Promise<void> {
    this.set({ busy: true });
    try {
      let next: { choose: boolean } | null = { choose };
      while (next) {
        await this.once(next.choose);
        const again: { choose: boolean } | null = this.again;
        this.again = null;
        // 保存中に頼まれた分：別名で保存か、書いたあとに変えたときだけ書き直す
        next = again && (again.choose || this.written !== this.current()) ? again : null;
      }
    } finally {
      this.again = null;
      this.running = null;
      this.set({ busy: false });
    }
  }

  private async once(choose: boolean): Promise<void> {
    const result = await this.run(choose);
    if (result.status === "cancelled") return;
    this.written = result.revision;
    if (result.status === "saved") {
      this.saved(result.revision);
      this.set({ receipt: null });
    } else {
      this.set({ receipt: result.revision });
    }
  }

  private set(change: Partial<SavingState>) {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }
}
