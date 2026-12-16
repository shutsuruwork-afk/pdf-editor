// ページの写しがなく、画面から先に選択を描けないだけで、なぞる操作を捨てない。
import { expect, it } from "vitest";
import { linePoint, pageView, type Vector } from "@pdf-editor/core";
import { open } from "../../../packages/core/test/helpers/edit";
import { SessionClient, type DocWorker } from "../src/edit/client";
import type { ToWorker } from "../src/edit/protocol";
import { EditSession } from "../src/edit/session";

const shown = "Prefix TARGET42 suffix.";
const sample = (y = 700) => open("BT /F2 12 Tf 100 " + y + " Td (" + shown + ") Tj ET").doc;

function setup(y = 700) {
  const model = new EditSession(sample(y));
  const queue: ToWorker[] = [];
  const link: Pick<DocWorker, "send" | "onSession"> = { send: (m) => queue.push(m), onSession: null };
  const session = new SessionClient(link, model.getSnapshot());
  const point = (i: number): Vector => {
    const l = model.page(0)!.lines[0]!;
    return linePoint(l, l.stops[i]!, l.baseline - l.ascent / 2);
  };
  const view = (wanted = model) => {
    link.onSession?.({ type: "view", index: 0, view: { ...pageView(wanted.page(0)!, []), base: null, version: 1 } });
  };
  const stale = () => link.onSession?.({ type: "snapshot", snapshot: model.getSnapshot(), views: [], seq: 0, stale: [0] });
  const enact = () => {
    // 同じ文書workerに、押下・なぞりが届いた順。写しの問いは途中で答えを返さなくてもよい。
    for (const m of queue) {
      if (m.type !== "call") continue;
      switch(m.method) {
        case "press": model.press(...m.args); break;
        case "drag": model.drag(...m.args); break;
        case "undo": model.undo(); break;
        default: throw new Error("Unexpected " + m.method);
      }
      link.onSession?.({ type: "snapshot", snapshot: model.getSnapshot(), views: [], seq: m.seq, stale: [] });
    }
  };
  const drag = (from: Vector, to: Vector) => {
    if (session.press(0, from, 2, "caret")) session.drag(0, to);
    enact();
  };
  return { model, session, queue, point, view, stale, drag };
}

it("selects the exact intended text when the gesture begins before the page view has arrived", () => {
  const s = setup();
  s.drag(s.point(7), s.point(15));
  expect(s.queue.map((q) => q.type === "call" ? q.method : q.type)).toEqual(["page", "press", "drag"]);
  expect(s.model.getSnapshot().selection).toEqual({ page: 0, anchor: { line: 0, index: 7 }, focus: { line: 0, index: 15 } });
  s.view();
  expect(s.session.selectedText()).toBe("TARGET42");
  expect(s.model.getSnapshot().revision).toBe(0);
});

it("does not let the stale page view veto an otherwise valid drag", () => {
  const s = setup(730);
  s.view(new EditSession(sample(640)));
  s.stale();
  s.drag(s.point(15), s.point(7));
  expect(s.model.getSnapshot().selection).toEqual({ page: 0, anchor: { line: 0, index: 15 }, focus: { line: 0, index: 7 } });
  expect(s.model.selectedText()).toBe("TARGET42");
});

it("does not make a selection if the deferred press missed, including when a selection existed before it", () => {
  const s = setup();
  s.model.press(0, s.point(2), 2, "caret");
  expect(s.model.getSnapshot().selection).not.toBeNull();
  s.drag([40, 85], s.point(9));
  expect(s.queue.some((m) => m.type === "call" && m.method === "drag")).toBe(true);
  expect(s.model.getSnapshot().selection).toBeNull();
  expect(s.model.getSnapshot().revision).toBe(0);
});

it("keeps the immediate decision unchanged when the current page view can answer", () => {
  const s = setup();
  s.view();
  expect(s.session.press(0, [40, 85], 2, "caret")).toBe(false);
  s.drag(s.point(7), s.point(15));
  expect(s.queue.filter((q) => q.type === "page")).toEqual([]);
  expect(s.model.selectedText()).toBe("TARGET42");
});

it("keeps the previous behavior while an earlier edit may still change the target", () => {
  const s = setup(730);
  s.view(new EditSession(sample(640)));
  s.session.undo(); // worker の答えはまだ。届いた順では押下より先に行う。
  s.drag(s.point(7), s.point(15));
  expect(s.queue.map((q) => q.type === "call" ? q.method : q.type)).toEqual(["undo", "press"]);
  expect(s.model.selectedText()).toBe("");
});
