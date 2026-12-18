// 一度読んだ紙面を、同じ描き方のまま戻るときにだけ使う。PDF.js の読み手が替われば別の帳面。
const COUNT = 2;
const PIXELS = 2 ** 22; // 手放した紙面を含めて増え続けない（RGBA なら最大16 MiB）

export function releaseCanvas(canvas: HTMLCanvasElement): void {
  if (!canvas.isConnected) canvas.width = canvas.height = 0;
}

type Parked = { key: string; revision: number; content: number; canvas: HTMLCanvasElement };
export class RecentPaper {
  private readonly paper = new Map<number, Parked>();

  keep(page: number, image: Parked): void {
    const { canvas } = image;
    // まだ表示されているものは手元の DOM のもの。覚えるのは取り外した紙面だけ。
    if (canvas.isConnected) return;
    this.drop(page);
    if (canvas.width <= 0 || canvas.height <= 0 || canvas.width * canvas.height > PIXELS) {
      releaseCanvas(canvas);
      return;
    }
    this.paper.set(page, { key: image.key, revision: image.revision, content: image.content, canvas });
    let pixels = [...this.paper.values()].reduce((n, p) => n + p.canvas.width * p.canvas.height, 0);
    while (this.paper.size > COUNT || pixels > PIXELS) {
      const first = this.paper.entries().next().value!;
      pixels -= first[1].canvas.width * first[1].canvas.height;
      this.drop(first[0]);
    }
  }

  take(page: number, key: string, revision: number, content: number): HTMLCanvasElement | null {
    const old = this.paper.get(page);
    if (!old) return null;
    if (old.key !== key || old.revision !== revision || old.content !== content || !old.canvas.width || !old.canvas.height) {
      this.drop(page);
      return null;
    }
    this.paper.delete(page);
    return old.canvas;
  }

  private drop(page: number): void {
    const old = this.paper.get(page);
    if (old) releaseCanvas(old.canvas);
    this.paper.delete(page);
  }
  clear(): void {
    for (const page of this.paper.keys()) this.drop(page);
  }
}
