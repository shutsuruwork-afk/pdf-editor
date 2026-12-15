import { afterEach, expect, test, vi } from "vitest";
import { paintEcho, type EchoDrawing } from "../src/edit/echo";

const line: EchoDrawing = {
  paperWidth: 100, area: [0, 0, 40, 10], paint: [], over: [], texts: [], glyphs: [],
  steps: [{ erase: [{ d: "M1 2L3 4Z", fill: "#fff" }], cover: [], moves: [], wipe: [] }],
};
function canvas() {
  const context = {
    drawImage: vi.fn(), stroke: vi.fn(), fill: vi.fn(), fillRect: vi.fn(),
    setTransform: vi.fn(), isContextLost: vi.fn(() => false),
  };
  const node = Object.assign(new EventTarget(), {
    width: 100, height: 100, getContext: () => context,
  }) as unknown as HTMLCanvasElement;
  return { node, ...context };
}
afterEach(() => { vi.unstubAllGlobals(); });

test("only an identical visible ground survives a change of foreground text", () => {
  vi.stubGlobal("Path2D", class {});
  const paper = canvas(), layer = canvas();
  const paint = (d: EchoDrawing, width = 100, src = paper) =>
    paintEcho(layer.node, src.node, width, d);
  expect(paint(line)).toEqual({ left: 0, top: 0, width: 40, height: 10 });
  paint({ ...structuredClone(line), glyphs: [{ d: "M5 6L7 8Z", fill: "#000" }] });
  expect(layer.drawImage).toHaveBeenCalledTimes(1);

  const step = line.steps[0]!;
  const replace = (d: string, fill: string) => ({ ...line, steps: [{ ...step, erase: [{ d, fill }] }] });
  paint(replace("M1 2L3 5Z", "#fff")); // same frame, different contour
  paint(replace("M1 2L3 5Z", "#efe"));
  paint(line);
  paint({ ...line, area: [1, 0, 41, 10] });
  paint({ ...line, area: [1, 0, 42, 10] });
  paint(line, 50);
  paint(line, 50, canvas()); // another paper, same dimensions
  expect(layer.drawImage).toHaveBeenCalledTimes(8);
});

test("a decorated ground or lost context cannot be mistaken for a previous erasure", () => {
  vi.stubGlobal("Path2D", class {});
  const paper = canvas(), layer = canvas();
  const paint = (d: EchoDrawing = line) => paintEcho(layer.node, paper.node, 100, d);
  const paintBar = { x: 0, y: 0, width: 10, height: 1, fill: "#ef0" };
  paint();
  paint({ ...line, paint: [paintBar] });
  paint();
  paint({ ...line, steps: [{ ...line.steps[0]!, wipe: [paintBar] }] });
  paint();
  layer.node.dispatchEvent(new Event("contextlost"));
  paint();
  expect(layer.drawImage).toHaveBeenCalledTimes(6);
  expect(layer.fillRect).toHaveBeenCalledTimes(2);
  layer.isContextLost.mockReturnValue(true);
  paint();
  layer.isContextLost.mockReturnValue(false);
  paint();
  expect(layer.drawImage).toHaveBeenCalledTimes(8);
});
