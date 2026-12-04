# pdf-editor

## 原則
- 欲しい・必要な要素は、技術的に到達できるかを考えずに議論・設計する。
- 第一原理から考える。既存ツールや慣習を出発点にしない。

## 構成
- `apps/web/` — UI（Vite + React + TypeScript）
- `packages/core/` — PDFの解析・オブジェクトモデル・書き出し（自作）
- `docs/plan.md` — 設計とロードマップ。作業の前に読み、終えたら進捗を更新する
- `docs/product/` — ユーザーのプロダクトデザイン（要件の一次情報）
- pnpm workspace。`pnpm test` / `pnpm typecheck` / `pnpm build` / `pnpm dev`

## CLAUDE.md の運用
- このファイルは原則と構成だけ。常に簡潔に保つ。
- 各フォルダで大事なことは、そのフォルダの `CLAUDE.md` に書く。
