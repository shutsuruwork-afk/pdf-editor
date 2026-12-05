// 定義済みの CMap と文字集合の CID → Unicode の表（src/font/data/cjk/）が、固定した版の Adobe の元データから
// scripts/cmap-data.ts で作ったものと同じで、実行時に読むと元データのすべての対応がそのまま引けること。
// 元データは scripts/corpus.sh が取る。pdf.js・poppler との突き合わせは cjk.external.gate.test.ts。
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { COLLECTIONS, generate, readCMaps, readCollectionUnicode, sourceDir } from "../scripts/cmap-data";
import { collectionUnicode, loadPredefined, predefinedCMap, predefinedCMapCollection } from "../src";
import { effectiveCMap } from "./helpers/cjk";

const dataDir = fileURLToPath(new URL("../src/font/data/cjk", import.meta.url));

describe("CJK data", () => {
  it("is what scripts/cmap-data.ts makes from the pinned sources", () => {
    const made = generate(sourceDir());
    expect(readdirSync(dataDir).sort()).toEqual([...made.keys()].sort());
    for (const [file, text] of made) expect(readFileSync(join(dataDir, file), "utf8") === text, file).toBe(true);
  });

  it("reads back every code, CID and Unicode of the sources", async () => {
    await loadPredefined("all");
    const cmaps = readCMaps(sourceDir());
    expect(cmaps.size).toBe(59);
    let codes = 0;
    for (const [name, source] of cmaps) {
      const cmap = predefinedCMap(name)!;
      const want = effectiveCMap(cmaps, name);
      expect(cmap.vertical, name).toBe(want.vertical);
      expect(predefinedCMapCollection(name), name).toBe(`${source.registry}-${source.ordering}`);
      const wrong: string[] = [];
      for (const c of want.codes) {
        const bytes = Uint8Array.from({ length: c.length }, (_, i) => Math.floor(c.code / 256 ** (c.length - 1 - i)) % 256);
        const read = cmap.readCode(bytes, 0);
        const cid = cmap.cid(c.code);
        if (read.code !== c.code || read.length !== c.length || read.invalid || cid !== c.cid) wrong.push(`${c.code.toString(16)}: ${cid} / ${c.cid}`);
      }
      const mapped = new Set(want.codes.map((c) => c.code));
      for (const [code, cid] of want.notdef) if (!mapped.has(code) && cmap.cid(code) !== cid) wrong.push(`notdef ${code.toString(16)}`);
      expect(wrong.slice(0, 10), name).toEqual([]);
      codes += want.codes.length;
    }
    expect(codes).toBeGreaterThan(450_000);

    for (const collection of COLLECTIONS) {
      const units = readCollectionUnicode(sourceDir(), collection, cmaps);
      const read = collectionUnicode(collection)!;
      const max = Math.max(...units.keys());
      const wrong: string[] = [];
      for (let cid = 0; cid <= max + 100; cid++) {
        const u = units.get(cid);
        if (read(cid) !== (u ? String.fromCharCode(...u) : "")) wrong.push(`${cid}: ${JSON.stringify(read(cid))}`);
      }
      expect(wrong.slice(0, 10), collection).toEqual([]);
      expect(units.size, collection).toBeGreaterThan(18_000);
    }
  });
});
