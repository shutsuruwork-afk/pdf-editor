# 国税庁の文書の写し（検査用）

pdf-editor の検査（gate）で使う、国税庁のホームページの文書の写しです。国税庁のホームページが止まっている間
（2026-12-09〜）、検査が同じファイルを取れるように置きました。gate は、元の所から取れないときだけ、この写しの
うち sha256 が `packages/core/test/corpus/documents.json` の一覧と同じものを使います。

ファイルは元のまま（改変していません）。

| ファイル | 元の URL | sha256 |
|---|---|---|
| `nta-0cdf06e0faeb.pdf` | https://www.nta.go.jp/taxes/tetsuzuki/shinsei/annai/shinkoku/pdf/r02kosei-ki.pdf | 0cdf06e0faebfe8b92030e50f44342d39d2442b2b0b320efec784331fb038a5b |
| `nta-53c87cc9df38.pdf` | https://www.nta.go.jp/taxes/tetsuzuki/shinsei/annai/shinkoku/pdf/r07kosei-ki.pdf | 53c87cc9df38b0ac8944b92f8201383a479a7ab3f999280fd5425262dadbcff3 |
| `nta-f9236d527965.pdf` | https://www.nta.go.jp/taxes/tetsuzuki/shinsei/annai/shinkoku/pdf/r02kosei.pdf | f9236d527965fc458bc9ad92d033e62355adbbe13e2eefeaeeebe1bca0e4d27d |

出典：国税庁ホームページ（https://www.nta.go.jp/）。利用の条件は、国税庁ホームページの利用規約
（https://www.nta.go.jp/chuijiko/riyokiyaku/index.htm）によります。
