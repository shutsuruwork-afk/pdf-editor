import { configDefaults, defineConfig } from "vitest/config";

// *.gate.test.ts は main に入る前だけ走らせる重いテスト（GATE=1）。
const gate = process.env.GATE === "1";

export default defineConfig({
  test: {
    // 重い単体テスト（layout・reading・paragraph の打つ順の比較）は、機械が混むと 5 秒を超える（2026-12-07、
    // 並べて走らせた 9 回のすべてで時間切れ）。時間切れは遅さの検査ではないので、余裕を持たせる。
    testTimeout: 60_000,
    exclude: gate ? configDefaults.exclude : [...configDefaults.exclude, "**/*.gate.test.ts"],
  },
});
