# 速度の評価「したいことが 16 ms 以内に見える」：入力（場面）の案

承認前の案。1つの場面＝「ユーザーのしたいこと 1つ」×「文書の類 1つ」。直す画面（受け取った PDF を直す）だけを対象にする。

場面は 68 件（したいこと 21 種 × 文書の類 6 種のうち、意味のある組み合わせ）。

## 既存のテストとの違い

- 文書：既存の gate の速さの検査が使う文書（tracemonkey・TAMReview・issue9262_reduced・issue12120_reduced・pdkids・perf_text_type1・mhlw-5fa64dc4dd5e・arxiv-d868fde8c36f）と、監査役の4文書は使わない。
- どの文書・どのページ・どの行・どの字かは、採点のたびに「種」から引く（下の候補の中から）。モデルは、作り方は読めても、どれが引かれるかは分からない。基準と候補は、同じ種・同じ機械で続けて測って比べる。
- 既存の検査が測っていない操作（矢印・選択・ドラッグ・取り消し・貼り付け・連打・保存・スクロール・ページ移動）を入れる。既存は「行の終わり・頭に字を打つ」「改行」「開く」が中心。

## 文書の類と候補

| 類 | 中身 | 候補（この中から種で引く） |
|---|---|---|
| `ja-small` | 小さい和文の書類（1〜6ページ） | mhlw-dac5f77b23a2、mhlw-2f3759cda9a7、mhlw-8c9bc6ddeb0c、nta-0cdf06e0faeb |
| `ja-large` | 大きい和文の文書（24〜166ページ、最大 12 MB） | digital-83d699e6f0e4、digital-8b80d74b23d7、mhlw-794710c53cfd、mhlw-a16eb950d16b |
| `paper` | 英文の論文（2段組み、1ページ 2〜3千字、13〜45ページ） | arxiv-0ad31fffc534、arxiv-17c921126dd9、arxiv-271c808accf6、arxiv-77f6688e793a、arxiv-d06b1d747a38、arxiv-d781df03e4df、arxiv-28fe0b8cc443 |
| `slides` | スライド（図形・画像が多い、4〜68ページ） | courts-7b7d10a68607、courts-813696022e3f、courts-d3858aaa76a6、digital-17d22a3a2cfc、digital-28f5f419ddc2 |
| `form` | 書式・表（罫線と欄が多い） | irs-396ffad25baa、irs-ec609a8bf9fa、irs-c2d2ddd8a3f7、nta-0cdf06e0faeb、mhlw-dae8a9dd54e1 |
| `dense` | 評価が作る重いページ（1ページに 1万3千字／図形 1万／1000 ページ） | （評価が毎回作る。字数・図形の数・ページ数は種で決める） |

候補の文書は、どれも `packages/core/test/corpus/documents.json` に載っている公開の文書（官公庁の書類・書式、arXiv の論文）。`dense` だけ評価が作る。

## したいこと（操作）

| id | 群 | ユーザーのしたいこと | 手順 | 見えてほしいもの | 文書の類 |
|---|---|---|---|---|---|
| `click-caret` | 打つ・消す | この行を直したい | 直せる行の字の上を1回押す | キャレット（と直せる行の枠） | ja-small・ja-large・paper・slides・form・dense |
| `type-end` | 打つ・消す | 行の終わりに字を足したい | 行の終わりにキャレットを置き、その書体にある字を1字打つ（5字、150 ms おき。字ごとに測る） | 打った字が、正しい形で、正しい所に | ja-small・ja-large・paper・slides・form・dense |
| `type-mid` | 打つ・消す | 行の途中に字を足したい | 行の真ん中にキャレットを置き、1字打つ（5字。後ろの字が動く） | 打った字と、動いた後ろの字 | ja-small・ja-large・paper・slides・form・dense |
| `backspace` | 打つ・消す | 打ち間違いを消したい | 行の途中で Backspace を1回（5回） | 字が消え、後ろの字が詰まる | ja-small・ja-large・paper・slides・form・dense |
| `undo` | 打つ・消す | 今のをやめたい | 1語打ってから Ctrl+Z | 打つ前の画に戻る | ja-small・ja-large・paper・slides・form・dense |
| `arrow` | 動かす・選ぶ | キャレットを隣へ動かしたい | ← → を1回ずつ（10回） | キャレットが隣の境目へ | ja-small・paper・dense |
| `line-updown` | 動かす・選ぶ | 上・下の行へ移りたい | ↑ ↓ を1回ずつ（6回） | キャレットが隣の行へ | ja-small・paper・dense |
| `dblclick-word` | 動かす・選ぶ | この語を選びたい | 語の上をダブルクリック | 語の選択の色 | ja-small・paper・dense |
| `drag-select` | 動かす・選ぶ | ここからここまで選びたい | 行の頭で押し、3行下まで 20 歩で引く（1歩ごとに測る） | 選択がポインターに付いてくる | ja-small・paper・dense |
| `wrap` | 段落 | 段落の途中に語を足したい（行が増える） | 3行以上の段落の1行目の終わりに、行があふれるまで字を打つ。あふれて行が増えた打鍵を測る | 折り返した行と、送られた後ろの行 | ja-small・paper |
| `enter` | 段落 | ここで段落を分けたい | 段落の2行目の途中で Enter | 分かれた段落と、送られた後ろ | ja-small・paper |
| `join` | 段落 | 2つの段落をつなぎたい | 段落の頭で Backspace | つながった段落 | ja-small・paper |
| `ime-commit` | まとめて入る字 | 変換して確定した語を入れたい | IME の確定（1つの文字列で届く 2〜6 字）を入れる | 確定した語の全部の字 | ja-small・ja-large |
| `missing-glyph-2nd` | まとめて入る字 | その書体にない字も打ちたい | 書体にない字を1字打って落ち着かせてから、別の書体にない字を打つ（2字目を測る） | 補った字 | ja-small・ja-large |
| `paste-short` | まとめて入る字 | 写してきた語を貼りたい | 8 字の語を貼り付ける | 貼った語 | paper |
| `paste-long` | まとめて入る字 | 写してきた文を貼りたい | 200 字の文を、段落の途中に貼り付ける | 貼った文と、組み直された段落 | paper |
| `burst` | まとめて入る字 | 速く続けて打ちたい | 30 字を 1 秒に 20 字の速さで打つ（キーを押し続けたとき・速い人の速さ） | どの字も遅れを溜めずに出る（字ごとの遅れの最大と、最後の字） | ja-small・paper |
| `open` | 文書 | この PDF を開きたい | ファイルを選ぶ | 1ページ目の画（と、押せば直せる状態） | ja-small・ja-large・slides |
| `save` | 文書 | 直したものを保存したい | 1語直してから Ctrl+S（ダウンロードで保存） | 「保存しました」の知らせ（と、保存されたファイル） | ja-small・ja-large・slides |
| `scroll` | 文書 | 先を読みたい | ホイールで1画面ぶん下へ（5回） | 次の部分の画（白い紙のままにならない） | ja-small・ja-large・slides |
| `jump-page` | 文書 | 離れたページへ行きたい | 左のページ一覧で、文書の真ん中のページを押す | そのページの画 | ja-small・ja-large・slides |

## 場面の一覧（全件）

| # | id | tags | 期待 |
|---|---|---|---|
| 1 | `click-caret.ja-small` | 打つ・消す, ja-small | キャレット（と直せる行の枠）が、正しい画で 16 ms 以内に見える |
| 2 | `click-caret.ja-large` | 打つ・消す, ja-large | キャレット（と直せる行の枠）が、正しい画で 16 ms 以内に見える |
| 3 | `click-caret.paper` | 打つ・消す, paper | キャレット（と直せる行の枠）が、正しい画で 16 ms 以内に見える |
| 4 | `click-caret.slides` | 打つ・消す, slides | キャレット（と直せる行の枠）が、正しい画で 16 ms 以内に見える |
| 5 | `click-caret.form` | 打つ・消す, form | キャレット（と直せる行の枠）が、正しい画で 16 ms 以内に見える |
| 6 | `click-caret.dense` | 打つ・消す, dense | キャレット（と直せる行の枠）が、正しい画で 16 ms 以内に見える |
| 7 | `type-end.ja-small` | 打つ・消す, ja-small | 打った字が、正しい形で、正しい所にが、正しい画で 16 ms 以内に見える |
| 8 | `type-end.ja-large` | 打つ・消す, ja-large | 打った字が、正しい形で、正しい所にが、正しい画で 16 ms 以内に見える |
| 9 | `type-end.paper` | 打つ・消す, paper | 打った字が、正しい形で、正しい所にが、正しい画で 16 ms 以内に見える |
| 10 | `type-end.slides` | 打つ・消す, slides | 打った字が、正しい形で、正しい所にが、正しい画で 16 ms 以内に見える |
| 11 | `type-end.form` | 打つ・消す, form | 打った字が、正しい形で、正しい所にが、正しい画で 16 ms 以内に見える |
| 12 | `type-end.dense` | 打つ・消す, dense | 打った字が、正しい形で、正しい所にが、正しい画で 16 ms 以内に見える |
| 13 | `type-mid.ja-small` | 打つ・消す, ja-small | 打った字と、動いた後ろの字が、正しい画で 16 ms 以内に見える |
| 14 | `type-mid.ja-large` | 打つ・消す, ja-large | 打った字と、動いた後ろの字が、正しい画で 16 ms 以内に見える |
| 15 | `type-mid.paper` | 打つ・消す, paper | 打った字と、動いた後ろの字が、正しい画で 16 ms 以内に見える |
| 16 | `type-mid.slides` | 打つ・消す, slides | 打った字と、動いた後ろの字が、正しい画で 16 ms 以内に見える |
| 17 | `type-mid.form` | 打つ・消す, form | 打った字と、動いた後ろの字が、正しい画で 16 ms 以内に見える |
| 18 | `type-mid.dense` | 打つ・消す, dense | 打った字と、動いた後ろの字が、正しい画で 16 ms 以内に見える |
| 19 | `backspace.ja-small` | 打つ・消す, ja-small | 字が消え、後ろの字が詰まるが、正しい画で 16 ms 以内に見える |
| 20 | `backspace.ja-large` | 打つ・消す, ja-large | 字が消え、後ろの字が詰まるが、正しい画で 16 ms 以内に見える |
| 21 | `backspace.paper` | 打つ・消す, paper | 字が消え、後ろの字が詰まるが、正しい画で 16 ms 以内に見える |
| 22 | `backspace.slides` | 打つ・消す, slides | 字が消え、後ろの字が詰まるが、正しい画で 16 ms 以内に見える |
| 23 | `backspace.form` | 打つ・消す, form | 字が消え、後ろの字が詰まるが、正しい画で 16 ms 以内に見える |
| 24 | `backspace.dense` | 打つ・消す, dense | 字が消え、後ろの字が詰まるが、正しい画で 16 ms 以内に見える |
| 25 | `undo.ja-small` | 打つ・消す, ja-small | 打つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 26 | `undo.ja-large` | 打つ・消す, ja-large | 打つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 27 | `undo.paper` | 打つ・消す, paper | 打つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 28 | `undo.slides` | 打つ・消す, slides | 打つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 29 | `undo.form` | 打つ・消す, form | 打つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 30 | `undo.dense` | 打つ・消す, dense | 打つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 31 | `arrow.ja-small` | 動かす・選ぶ, ja-small | キャレットが隣の境目へが、正しい画で 16 ms 以内に見える |
| 32 | `arrow.paper` | 動かす・選ぶ, paper | キャレットが隣の境目へが、正しい画で 16 ms 以内に見える |
| 33 | `arrow.dense` | 動かす・選ぶ, dense | キャレットが隣の境目へが、正しい画で 16 ms 以内に見える |
| 34 | `line-updown.ja-small` | 動かす・選ぶ, ja-small | キャレットが隣の行へが、正しい画で 16 ms 以内に見える |
| 35 | `line-updown.paper` | 動かす・選ぶ, paper | キャレットが隣の行へが、正しい画で 16 ms 以内に見える |
| 36 | `line-updown.dense` | 動かす・選ぶ, dense | キャレットが隣の行へが、正しい画で 16 ms 以内に見える |
| 37 | `dblclick-word.ja-small` | 動かす・選ぶ, ja-small | 語の選択の色が、正しい画で 16 ms 以内に見える |
| 38 | `dblclick-word.paper` | 動かす・選ぶ, paper | 語の選択の色が、正しい画で 16 ms 以内に見える |
| 39 | `dblclick-word.dense` | 動かす・選ぶ, dense | 語の選択の色が、正しい画で 16 ms 以内に見える |
| 40 | `drag-select.ja-small` | 動かす・選ぶ, ja-small | 選択がポインターに付いてくるが、正しい画で 16 ms 以内に見える |
| 41 | `drag-select.paper` | 動かす・選ぶ, paper | 選択がポインターに付いてくるが、正しい画で 16 ms 以内に見える |
| 42 | `drag-select.dense` | 動かす・選ぶ, dense | 選択がポインターに付いてくるが、正しい画で 16 ms 以内に見える |
| 43 | `wrap.ja-small` | 段落, ja-small | 折り返した行と、送られた後ろの行が、正しい画で 16 ms 以内に見える |
| 44 | `wrap.paper` | 段落, paper | 折り返した行と、送られた後ろの行が、正しい画で 16 ms 以内に見える |
| 45 | `enter.ja-small` | 段落, ja-small | 分かれた段落と、送られた後ろが、正しい画で 16 ms 以内に見える |
| 46 | `enter.paper` | 段落, paper | 分かれた段落と、送られた後ろが、正しい画で 16 ms 以内に見える |
| 47 | `join.ja-small` | 段落, ja-small | つながった段落が、正しい画で 16 ms 以内に見える |
| 48 | `join.paper` | 段落, paper | つながった段落が、正しい画で 16 ms 以内に見える |
| 49 | `ime-commit.ja-small` | まとめて入る字, ja-small | 確定した語の全部の字が、正しい画で 16 ms 以内に見える |
| 50 | `ime-commit.ja-large` | まとめて入る字, ja-large | 確定した語の全部の字が、正しい画で 16 ms 以内に見える |
| 51 | `missing-glyph-2nd.ja-small` | まとめて入る字, ja-small | 補った字が、正しい画で 16 ms 以内に見える |
| 52 | `missing-glyph-2nd.ja-large` | まとめて入る字, ja-large | 補った字が、正しい画で 16 ms 以内に見える |
| 53 | `paste-short.paper` | まとめて入る字, paper | 貼った語が、正しい画で 16 ms 以内に見える |
| 54 | `paste-long.paper` | まとめて入る字, paper | 貼った文と、組み直された段落が、正しい画で 16 ms 以内に見える |
| 55 | `burst.ja-small` | まとめて入る字, ja-small | どの字も遅れを溜めずに出る（字ごとの遅れの最大と、最後の字）が、正しい画で 16 ms 以内に見える |
| 56 | `burst.paper` | まとめて入る字, paper | どの字も遅れを溜めずに出る（字ごとの遅れの最大と、最後の字）が、正しい画で 16 ms 以内に見える |
| 57 | `open.ja-small` | 文書, ja-small | 1ページ目の画（と、押せば直せる状態）が、正しい画で 16 ms 以内に見える |
| 58 | `open.ja-large` | 文書, ja-large | 1ページ目の画（と、押せば直せる状態）が、正しい画で 16 ms 以内に見える |
| 59 | `open.slides` | 文書, slides | 1ページ目の画（と、押せば直せる状態）が、正しい画で 16 ms 以内に見える |
| 60 | `save.ja-small` | 文書, ja-small | 「保存しました」の知らせ（と、保存されたファイル）が、正しい画で 16 ms 以内に見える |
| 61 | `save.ja-large` | 文書, ja-large | 「保存しました」の知らせ（と、保存されたファイル）が、正しい画で 16 ms 以内に見える |
| 62 | `save.slides` | 文書, slides | 「保存しました」の知らせ（と、保存されたファイル）が、正しい画で 16 ms 以内に見える |
| 63 | `scroll.ja-small` | 文書, ja-small | 次の部分の画（白い紙のままにならない）が、正しい画で 16 ms 以内に見える |
| 64 | `scroll.ja-large` | 文書, ja-large | 次の部分の画（白い紙のままにならない）が、正しい画で 16 ms 以内に見える |
| 65 | `scroll.slides` | 文書, slides | 次の部分の画（白い紙のままにならない）が、正しい画で 16 ms 以内に見える |
| 66 | `jump-page.ja-small` | 文書, ja-small | そのページの画が、正しい画で 16 ms 以内に見える |
| 67 | `jump-page.ja-large` | 文書, ja-large | そのページの画が、正しい画で 16 ms 以内に見える |
| 68 | `jump-page.slides` | 文書, slides | そのページの画が、正しい画で 16 ms 以内に見える |

## 入れなかったもの（理由）

- 作る画面（白紙からの作成・AI の提案）：別の流れ。この評価が動いてから、同じ作りで別に作る。
- 書体にない字の1字目（書体の取り寄せを含む）：通信と読み込みが主で、今は 1.4〜1.6 秒。16 ms を当てる相手として適切か、採点の相談で決める。
- 数式のコピー、署名の確認、パスワード：頻度が低い。要れば足す。
- 縦書き・右から左の行：今は直せない行（ロック）。
