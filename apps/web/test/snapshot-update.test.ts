import { expect, test } from "vitest";
import { packSnapshot, unpackSnapshot } from "../src/edit/snapshot-update";
import type { EchoCover, Snapshot } from "../src/edit/session";

const cover = (revision: number): EchoCover => ({
  revision, born: revision - 1, quad: [[1,2],[4,2],[4,8],[1,8]], glyphs: [[revision,2,1,5,2]],
});
const snapshot = (revision: number, covers: EchoCover[], page = 2): Snapshot => ({
  revision, selection: null, ghost: null, notice: null, canUndo: true, canRedo: false, dirty: true,
  echo: { page, since: 0, covers, fresh: new Map([["a",revision]]), marks: [], moves: [] },
});

test("a long burst sends each old outline just once, even when the viewer catches up partway", () => {
  let source: Snapshot | null = null, client: Snapshot = { ...snapshot(0, []), echo: null };
  let transferred = 0;
  for (let i = 1; i <= 128; i++) {
    const retained: EchoCover[] = source?.echo?.covers.slice(-7) ?? [];
    const previous: Snapshot | null = source;
    source = snapshot(i, [...retained, cover(i)]);
    const message = structuredClone(packSnapshot(source, previous));
    transferred += message.snapshot.echo!.covers.length;
    client = unpackSnapshot(message, client);
    expect(client).toEqual(source);
  }
  expect(transferred).toBe(128);
});

test("a changed, absent or wrong base must never draw old glyphs on the wrong page", () => {
  const a = cover(1), b = cover(2), c = cover(3);
  const prev = snapshot(2, [a, b]), next = snapshot(3, [b, c]);
  const message = structuredClone(packSnapshot(next,prev));
  expect(message.snapshot.echo!.covers).toEqual([c]);
  expect(unpackSnapshot(message, structuredClone(prev))).toEqual(next);
  for (const stale of [snapshot(1,[a]), snapshot(2,[]), snapshot(2,[a,b],1), {...prev,echo:null}]) {
    expect(unpackSnapshot(message, stale)).toEqual({ ...next, echo: null });
  }
  expect(packSnapshot(snapshot(3,[a,c]), prev).carried).toBeUndefined();
  expect(packSnapshot(snapshot(3,[b,c],0), prev).carried).toBeUndefined();
  expect(packSnapshot(snapshot(3,[cover(2),c]), prev).carried).toBeUndefined();
});
