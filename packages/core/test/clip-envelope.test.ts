import { expect, it } from "vitest";
import { clipEnvelope, withClipEnvelope } from "../src/text/clip-envelope";

it("each stored support plane contains all ends and straight interpolations even for disconnected subpaths", () => {
  const edges = [0,0,4,0,4,0,0,4, 100,5,102,10,102,10,103,4,103,4,100,5];
  const proof = clipEnvelope(edges);
  expect(proof.length).toBeGreaterThanOrEqual(3);
  for (let i = 0; i < edges.length; i += 4)
    for (const t of [0, .1, .5, .9, 1]) {
      const x = edges[i]! * t + edges[i+2]! * (1-t);
      const y = edges[i+1]! * t + edges[i+3]! * (1-t);
      expect(proof.every(([a,b,w]) => a*x+b*y <= w)).toBe(true);
    }
  const triangle = clipEnvelope(edges.slice(0,8));
  expect(triangle.some(([a,b,w]) => a*3+b*3 > w)).toBe(true);
  expect(triangle.every(([a,b,w]) => a+b <= w)).toBe(true);
  let active = withClipEnvelope(undefined, triangle);
  for (let i = 0; i < 25; i++) active = withClipEnvelope(active, proof);
  expect(active).toHaveLength(32);
  expect(withClipEnvelope(active, [])).toBe(active);
  expect(clipEnvelope([0,0,4,0,4,0,9,0])).toEqual([]);
  expect(clipEnvelope([0,0,4,0,4,0,9,NaN])).toEqual([]);
});
