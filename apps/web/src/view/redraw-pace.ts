// Coalesce expensive *PDF* work during a burst, never the user's commands.
// A single accepted edit can start its full render alongside the live echo.
export class RedrawPace {
  private previous?: { revision: number; at: number; burst: boolean };

  delay(revision: number, now: number, echoing: boolean, writeCost: number): number {
    const last = this.previous;
    // Re-evaluating the same committed revision is not another keystroke.
    const burst = last?.revision === revision ? last.burst : !!last && now - last.at < 120;
    if (last?.revision !== revision) this.previous = { revision, at: now, burst };
    if (!echoing) return 0; // no reliable early picture, or Undo/Redo
    // A long rewrite must not occupy the editing worker at the next
    // keystroke. Preserve a longer quiet period only for such documents.
    // If a whole rewrite fits in the same quiet interval, a single
    // moderately slow sample shouldn't postpone the next press by 350 ms.
    if (writeCost >= 120) return writeCost;
    return burst ? 120 : 0;
  }

  private writing = -1;

  /** A rejected overlay can clear the echo while its real rendering is
   * already on the way. Do not start that same revision a second time. */
  async writeOnce(revision: number, write: () => Promise<void>) {
    if (this.writing >= revision) return;
    this.writing = revision;
    try { await write(); }
    finally { if (this.writing === revision) this.writing = -1; }
  }
}
