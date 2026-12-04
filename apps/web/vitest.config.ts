import { configDefaults, defineConfig } from "vitest/config";

// *.gate.test.ts は main に入る前だけ走らせる重いテスト（GATE=1）。
const gate = process.env.GATE === "1";

export default defineConfig({
  test: {
    exclude: gate ? configDefaults.exclude : [...configDefaults.exclude, "**/*.gate.test.ts"],
    passWithNoTests: true,
  },
});
