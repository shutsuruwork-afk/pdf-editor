import { defineConfig } from "vitest/config";

// Apple の描画の検査（test/apple/*.check.ts）。macOS の機械でだけ回す（.github/workflows/apple.yml）。gate には入らない。
export default defineConfig({
  test: {
    include: ["test/apple/**/*.check.ts"],
  },
});
