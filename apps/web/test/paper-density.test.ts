import { afterEach, expect, it, vi } from "vitest";
import { paperDensity, watchPaperDensity } from "../src/view/paper-density";

afterEach(() => vi.unstubAllGlobals());

it("watches one display at a time; ignores repeated notifications and releases them on close", () => {
  const queries: [string, EventTarget][] = [];
  const browser = Object.assign(new EventTarget(), {
    devicePixelRatio: 1,
    matchMedia: (q: string) => {
      const e = new EventTarget();
      queries.push([q, e]);
      return e;
    },
  });
  vi.stubGlobal("window", browser);
  const notify = vi.fn();
  const close = watchPaperDensity(notify);
  expect(queries.map(([s]) => s)).toEqual(["(resolution: 1dppx)"]);
  expect(paperDensity()).toBe(1);
  browser.devicePixelRatio = 2;
  queries[0]![1].dispatchEvent(new Event("change"));
  browser.dispatchEvent(new Event("resize"));
  expect(paperDensity()).toBe(2);
  expect(notify).toHaveBeenCalledTimes(1);
  expect(queries.at(-1)?.[0]).toBe("(resolution: 2dppx)");
  browser.devicePixelRatio = 1.25;
  queries[0]![1].dispatchEvent(new Event("change"));
  expect(notify).toHaveBeenCalledTimes(1);
  browser.dispatchEvent(new Event("focus"));
  expect(paperDensity()).toBe(1.25);
  expect(notify).toHaveBeenCalledTimes(2);
  expect(queries.at(-1)?.[0]).toBe("(resolution: 1.25dppx)");
  close();
  browser.devicePixelRatio = 1;
  queries.at(-1)![1].dispatchEvent(new Event("change"));
  browser.dispatchEvent(new Event("focus"));
  browser.dispatchEvent(new Event("resize"));
  expect(notify).toHaveBeenCalledTimes(2);
});

it("still observes a changed density if the host only signals a resize", () => {
  const browser = Object.assign(new EventTarget(), { devicePixelRatio: 1 });
  vi.stubGlobal("window", browser);
  const notify = vi.fn();
  const close = watchPaperDensity(notify);
  browser.devicePixelRatio = 1.5;
  browser.dispatchEvent(new Event("resize"));
  browser.dispatchEvent(new Event("resize"));
  expect(notify).toHaveBeenCalledTimes(1);
  expect(paperDensity()).toBe(1.5);
  close();
});
