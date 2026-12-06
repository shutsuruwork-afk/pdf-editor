# pdf-editor

## 原則
- 欲しい・必要な要素は、技術的に到達できるかを考えずに議論・設計する。
- 第一原理から考える。既存ツールや慣習を出発点にしない。
- ユーザー第一。快適さ（待たせない・固まらない・迷わせない）は、正しさと同じく必要な要素として設計し、測る。

## 構成
- `apps/web/` — UI（Vite + React + TypeScript）
- `packages/core/` — PDFの解析・オブジェクトモデル・書き出し（自作）
- `docs/plan.md` — 設計とロードマップの要点。作業の前に読み、終えたら1行で進捗を更新する（詳しくは `docs/` の各ファイル、決定は `docs/decisions.md`）
- `docs/product/` — ユーザーのプロダクトデザイン（要件の一次情報）
- `docs/layout.md` — 行・段落の推定の経緯と研究の課題
- `.github/` — CI。main への反映方法とテストの強さはここの `CLAUDE.md`
- pnpm workspace。`pnpm check`（変更分）/ `pnpm gate`（main 用の全検査）/ `pnpm dev`

## CLAUDE.md の運用
- このファイルは原則と構成だけ。常に簡潔に保つ。
- 各フォルダで大事なことは、そのフォルダの `CLAUDE.md` に書く。
