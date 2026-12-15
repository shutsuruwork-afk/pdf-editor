// Store only *detached*, completely rendered papers, within one PDF.js
// reading of one revision. The owner is the key, not a revision number:
// reopening, changing readers or changing documents cannot hit this cache.
type Bitmap = { readonly width: number; readonly height: number };
type Item<T extends Bitmap> = { view: T; scale: number; ratio: number };

export class RecentPapers<T extends Bitmap> {
  private readonly items = new Map<number, Item<T>>();
  private area = 0;

  // No more than 16 MiB of nominal RGBA pixels, or four pages.
  constructor(private readonly budget = 4 * 1024 * 1024) {}

  put(number: number, view: T, scale: number, ratio: number) {
    this.remove(number);
    const area = view.width * view.height;
    if (!(area > 0 && area <= this.budget)) return;
    while (this.items.size >= 4 || this.area + area > this.budget) {
      const first = this.items.keys().next();
      if (first.done) break;
      this.remove(first.value);
    }
    this.items.set(number, {view, scale, ratio});
    this.area += area;
  }

  take(number: number, scale: number, ratio: number): T | undefined {
    const saved = this.remove(number);
    return saved && saved.scale === scale && saved.ratio === ratio ? saved.view : undefined;
  }

  private remove(number: number) {
    const saved = this.items.get(number);
    if (saved) {
      this.items.delete(number);
      this.area -= saved.view.width * saved.view.height;
    }
    return saved;
  }
}
