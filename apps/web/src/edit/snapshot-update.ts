// Only the worker's last *accepted* snapshot is a base. Never use a predicted
// one. Immutable old contours survive many consecutive edits, and cloning
// them all over again makes the number of bytes over a burst quadratic.
import type { Snapshot } from "./session";

export interface SnapshotUpdate {
  readonly snapshot: Snapshot;
  /** Old contours at the beginning of the echo: a suffix of the previous set. */
  readonly carried?: { readonly revision: number; readonly count: number };
}

export function packSnapshot(snapshot: Snapshot, previous: Snapshot | null): SnapshotUpdate {
  const echo = snapshot.echo, old = previous?.echo;
  if (!echo?.covers.length || !old || echo.page !== old.page || echo.since !== old.since) return { snapshot };
  const start = old.covers.indexOf(echo.covers[0]!);
  if (start < 0) return { snapshot };
  const count = old.covers.length - start;
  for (let i = 0; i < count; i++) {
    if (old.covers[start + i] !== echo.covers[i]) return { snapshot };
  }
  return {
    snapshot: { ...snapshot, echo: { ...echo, covers: echo.covers.slice(count) } },
    carried: { revision: previous.revision, count },
  };
}

export function unpackSnapshot({ snapshot, carried }: SnapshotUpdate, previous: Snapshot): Snapshot {
  if (!carried) return snapshot;
  const echo = snapshot.echo, old = previous.echo;
  if (!echo || !old || old.page !== echo.page || old.since !== echo.since ||
      previous.revision !== carried.revision || carried.count < 1 || carried.count > old.covers.length) {
    // Never erase the wrong part of the page. No echo requests an immediate
    // full PDF rendering; this does not discard, replay, or change the edit.
    return { ...snapshot, echo: null };
  }
  const covers = [...old.covers.slice(-carried.count), ...echo.covers];
  return { ...snapshot, echo: { ...echo, covers } };
}
