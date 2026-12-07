# .github

## main への反映
- main を直接 push しない。main を更新するのは `promote` ワークフローだけ。
- main はマージコミットを受け付けない（リポジトリの規則。履歴は1列）。ほかの作業を取り込むときも merge せず rebase する。
- 手順：作業ブランチを `origin/main` の上に rebase で揃え、`pnpm gate` と監査テスト（下記）を手元で通してから、
  同じコミットを `promote/<topic>` に push する。CI が gate を通せば main がそのコミットへ早送りされる。
- 結果は Actions で確認する。失敗したら直して作業ブランチから出し直す。
- main は保護されている（`gate` の成功が必須・強制 push と削除は不可）。直接 push は拒否される。
- promote が成功すると `pages` ワークフローが Web アプリを GitHub Pages に公開する。

## テストの強さ
- 作業中・作業ブランチ：`pnpm check`（変わったパッケージと、それに依存するものだけ）。
- main への入口：`pnpm gate`（全型検査・全テスト・`*.gate.test.ts`・ビルド）。
- 重い検査（ファジング、PDFコーパスの往復、描画の比較）は `*.gate.test.ts` に置く。
- gate は qpdf と poppler-utils・poppler-data（CJK の CMap の突き合わせ）、pikepdf・fontTools・pypdfium2（PDFium の描画）
  （`packages/core/test/tools/requirements.txt`、版とハッシュで固定）、
  画面の検査用の Chromium（Playwright）を入れてから走る（`promote.yml`）。
  外部ツールがなければ、その検査は飛ばさず失敗させる。
- gate のジョブは `ubuntu-24.04` で走らせる（手元の環境と同じ qpdf・poppler の版）。コーパスの基準（文字の比較など）は
  道具の版に依存するので `ubuntu-latest` にしない。版を上げるときは、手元と CI をそろえて基準を作り直す。
- `pnpm gate` は最初に `scripts/corpus.sh` で実在のPDFのコーパスを取ってくる（ネットワークが要る）。
- gate のテストは必ず再現可能にする（乱数は固定の種）。揺らぐテストは main を止める。

## コミット
- コミットメッセージにセッションへのリンク（`Claude-Session:` 行）を入れない。
- 作者のメールアドレスは noreply のものだけにする。
- CI で使う外部の Action はコミットのハッシュで固定する（タグは書き換えられるため）。

## 監査
- gate には監査役（Claude Projects の別プロジェクト、毎日定期実行）の監査テスト `pdf-editor-audit` の `run.sh` が入る。
- 手元で確かめるときは、`pdf-editor-audit` を作業ディレクトリの外に読み取り専用で clone し、`bash <clone>/run.sh <pdf-editor のパス>` を実行する。
- 監査テストは監査役の管轄。実装者は変更しない・弱めない・回避しない（CI 設定から外すことも含む）。
- 監査テストと食い違ったら、pdf-editor に `audit` ラベルの issue を立てて監査役の判断を待つ。
- gate の一部（gate のテスト・補助・見本・基準表 `test/corpus/*.tsv`・promote.yml・corpus.sh・vitest.config・scripts）は、
  監査役が指紋で管理する（pdf-editor-audit の `gate/managed.json`）。変える・消すときは、ブランチの段階で `audit` の
  issue で承認を求め（ブランチかコミットと、理由。基準表なら、どの行がなぜ変わるか）、待つあいだは別の作業を進める。
  一覧にない gate のテストを足すのは承認なしでよい。
