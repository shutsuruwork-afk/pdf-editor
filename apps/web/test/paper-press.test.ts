import { describe, expect, it } from "vitest";
import { paperPress } from "../src/edit/paper-press";

// 指は複数ページにまたがる。窓の捕捉段階で届く順に流す。
function pointer(type: string, pointerId = 1, pointerType = "touch"): PointerEvent {
  return Object.assign(new Event(type), { pointerId, pointerType, isPrimary: pointerId === 1 }) as PointerEvent;
}
function gesture(kind = "touch", id = 1) {
  const win = new EventTarget();
  const state = { revision: 0 };
  const page = { ownerDocument: { defaultView: win }, isConnected: true };
  const presses: (PointerEvent | null)[] = [];
  paperPress(page as unknown as HTMLElement, pointer("pointerdown", id, kind), { getSnapshot: () => state }, 0, (drag) => presses.push(drag));
  const send = (type: string, other = id, device = kind) => {
    const e = pointer(type, other, device);
    win.dispatchEvent(e);
    return e;
  };
  return { state, page, presses, send };
}

describe("a touch on the paper", () => {
  it("only accepts a tap on release, once", () => {
    const { presses, send } = gesture();
    expect(presses).toEqual([]);
    send("pointerup");
    send("lostpointercapture");
    send("pointerup");
    expect(presses).toEqual([null]);
  });
  it("never moves the edit target when the browser takes a swipe", () => {
    const { presses, send } = gesture();
    send("pointermove");
    send("pointercancel");
    send("pointerup");
    expect(presses).toEqual([]);
  });
  it("keeps the end of a selection that is released without cancellation", () => {
    const { presses, send } = gesture();
    send("pointermove");
    const last = send("pointermove");
    expect(presses).toEqual([]);
    send("pointerup");
    expect(presses).toHaveLength(1);
    expect(presses[0]).toBe(last);
  });
  it("neither finger of a pinch initiates a selection", () => {
    const first = gesture();
    first.send("pointerdown", 2);
    first.send("pointerup");
    expect(first.presses).toEqual([]);
    const second = gesture("touch", 2);
    second.send("pointerup");
    expect(second.presses).toEqual([]);
  });
  it.each(["scroll", "resize", "blur", "lostpointercapture"])("drops the gesture on %s", (type) => {
    const { presses, send } = gesture();
    send(type);
    send("pointerup");
    expect(presses).toEqual([]);
  });
  it("does not send a delayed press to a removed page", () => {
    const { page, presses, send } = gesture();
    page.isConnected = false;
    send("pointerup");
    expect(presses).toEqual([]);
  });
  it("does not clear or move a selection on a newer revision", () => {
    const { state, presses, send } = gesture();
    state.revision++;
    send("pointerup");
    expect(presses).toEqual([]);
  });
  it("does not mistake a different pointer for the touch", () => {
    for (const [id, kind] of [[2, "touch"], [1, "pen"]] as const) {
      const { presses, send } = gesture();
      send("pointerup", id, kind);
      expect(presses).toEqual([]);
    }
  });
  it.each(["mouse", "pen"])("keeps %s presses immediate", (kind) => {
    const { presses, send } = gesture(kind);
    expect(presses).toEqual([null]);
    send("pointermove");
    send("pointerup");
    expect(presses).toEqual([null]);
  });
});

describe("consecutive presses on the same paper", () => {
  function sequence() {
    const win = new EventTarget();
    const target = { ownerDocument: { defaultView: win }, isConnected: true } as unknown as HTMLElement;
    const state = { revision: 0 };
    const paper = { getSnapshot: () => state };
    const counts: number[] = [];
    function tap(page: number | null = 0, end = "pointerup", device = "touch") {
      const down = Object.assign(pointer("pointerdown", 1, device), { clientX: 48, clientY: 239 });
      Object.defineProperty(down, "timeStamp", { value: counts.length * 100 });
      paperPress(target, down, paper, page, (_, count) => counts.push(count));
      win.dispatchEvent(pointer(end, 1, device));
    }
    return { state, tap, counts };
  }
  it("keeps word and paragraph selection on uninterrupted taps", () => {
    const { tap, counts } = sequence();
    tap(); tap(); tap();
    expect(counts).toEqual([1, 2, 3]);
  });
  it.each(["pointercancel", "scroll", "pointerdown"])("breaks the sequence on %s, including from a margin", (end) => {
    for (const page of [0, 1, null]) {
      const { tap, counts } = sequence();
      tap(); tap(page, end); tap();
      expect(counts).toEqual([1, 1]);
    }
  });
  it("does not carry a tap to another page, revision or device", () => {
    const { state, tap, counts } = sequence();
    tap(); tap(1); tap();
    state.revision++;
    tap(); tap(0, "pointerup", "mouse");
    expect(counts).toEqual([1, 1, 1, 1, 1]);
  });
});
