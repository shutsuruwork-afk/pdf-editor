# pdf-editor
- 欲しい・必要な要素は、技術的に到達できるかを考えずに設計する。第一原理から考える。
- ユーザー第一：待たせない・固まらない・迷わせないことも、正しさと同じく要件。
- 構成：apps/web（画面、Vite + React）、packages/core（PDF の解析・編集・書き出しを自作）。pnpm workspace。
- ユーザーの要件は `docs/product/`（最優先）。作業中は `pnpm check`。main への反映は `.github/README.md`。
