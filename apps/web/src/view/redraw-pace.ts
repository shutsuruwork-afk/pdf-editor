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
    // A rewrite that itself exceeds a frame should not occupy the editing
    // worker at the next keystroke. Preserve the longer quiet period there.
    if (writeCost > 16) return Math.max(350, writeCost);
    return burst ? 120 : 0;
  }
}
