# 作成PDFの固定作例

前のビルドで作った作成PDFを、今のビルドで開き直せるかを確かめる作例（`test/authored-reopen.test.ts`・
`test/authored-reopen.gate.test.ts`）。作成PDFは、今のビルドで作り直した全バイトが一致したときだけ開き直せる。
書体・組版・圧縮を変えると、それまでに作ったPDFが作成画面で開けなくなる（`docs/design/architecture.md`
の「作った PDF を守る」）。

- 名前は `<作ったビルドのコミット>-<書体の組>-<版>.pdf`。`.json` は作ったときの原稿。
  - 書体の組：`proof` はテスト用の小さな書体（`proof.ttf`。`check` で毎回）、`biz` は同梱の書体
    （`.corpus/fonts` の固定の版。gate で）。
  - 版：`v1` は `draft.json` の原稿から作ったもの、`v2` はそれを開き直して `edit` を一つ反映したもの。
- **作り直さない・消さない・`proof.ttf` を替えない。** 試験が落ちたら、出力が変わった。旧版の作り方と書体の版を
  残して開けるようにする。
- 出力が変わる変更を入れたら、そのビルドの作例を足す（前の作例は残す）：
  `AUTHORED_FIXTURE_BUILD=<コミット> pnpm vitest run test/authored-reopen.test.ts`、
  `AUTHORED_FIXTURE_BUILD=<コミット> GATE=1 pnpm vitest run test/authored-reopen.gate.test.ts`（`packages/core` で）。
