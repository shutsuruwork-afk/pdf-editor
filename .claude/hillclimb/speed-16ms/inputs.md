# 速度の評価「したいことが 16 ms 以内に見える」：入力（場面）の案 第2版

承認前の案。第1版（68 件）から、「より多くをカバーする」という指示で広げた。1つの場面＝「ユーザーのしたいこと」×「文書の類」（× 条件）。

**場面は 246 件**：したいこと 61 種、文書の類 9 種、条件 7 種。群ごとの件数：打つ・消す 63、動かす 21、選ぶ 15、段落 15、まとめて入る字 16、書体 8、断り・知らせ 7、文書 30、数式 2、作る画面 13、条件つき 56。

第1版から足したもの：作る画面（白紙からの作成）、数式のコピー、書体にない字の1字目、断り・知らせ、Delete・語ごとの削除と移動・Home/End・やり直し・深い取り消し・ポインターを動かす・3回押し・Shift+矢印・切り取り・写し・変換中の字、別の PDF に替える・パスワード・名前を付けて保存・速いスクロール・窓の大きさ、いろいろな作りの PDF（pdf.js のコーパスから引く）、条件（ページの位置・直した回数・最初の1回・放置の後・高精細・遅い機械）。

## 見方

件数が多いので、まず下の3つの表（したいこと・文書の類・条件）を見てください。場面の一覧は、その組み合わせを機械的に並べたものです。

## 既存のテストとの違い（視野の外を測る）

- 文書：既存の gate の速さの検査が使う 8 文書（tracemonkey・TAMReview・issue9262_reduced・issue12120_reduced・pdkids・perf_text_type1・mhlw-5fa64dc4dd5e・arxiv-d868fde8c36f）と、監査役の 4 文書は使わない。
- どの文書・ページ・行・字かは、採点のたびに「種」から引く。作り方は読めても、何が引かれるかは分からない。基準と候補は、同じ種・同じ機械で続けて測って比べる。
- 既存の検査は「行の終わり・頭に字を打つ」「改行」「開く」「IME の確定」「書体にない字」が中心。ここでは、画面でできる操作をほぼ全部と、既存が見ていない条件（真ん中のページ・200 回直した後・最初の1回・遅い機械）を測る。
- 速さと引き換えに壊しやすいものも、毎回一緒に測る（下の「一緒に見るもの」。採点の相談で確定する）。

## 文書の類

| 類 | 中身 | 候補（この中から種で引く） |
|---|---|---|
| `ja-small` | 小さい和文の書類（1〜6ページ） | mhlw-dac5f77b23a2、mhlw-2f3759cda9a7、mhlw-8c9bc6ddeb0c、nta-0cdf06e0faeb |
| `ja-large` | 大きい和文の文書（24〜166ページ、最大 12 MB） | digital-83d699e6f0e4、digital-8b80d74b23d7、mhlw-794710c53cfd、mhlw-a16eb950d16b |
| `paper` | 英文の論文（2段組み、1ページ 2〜3千字、13〜45ページ） | arxiv-0ad31fffc534、arxiv-17c921126dd9、arxiv-271c808accf6、arxiv-77f6688e793a、arxiv-d06b1d747a38、arxiv-d781df03e4df、arxiv-28fe0b8cc443 |
| `slides` | スライド（図形・画像が多い、4〜68ページ） | courts-7b7d10a68607、courts-813696022e3f、courts-d3858aaa76a6、digital-17d22a3a2cfc、digital-28f5f419ddc2 |
| `form` | 書式・表（罫線と欄が多い） | irs-396ffad25baa、irs-ec609a8bf9fa、irs-c2d2ddd8a3f7、nta-0cdf06e0faeb、mhlw-dae8a9dd54e1 |
| `wild` | いろいろな作りの PDF（Type 3・Type 1・CID の書体、回転したページ、古いソフトの出力など） | pdf.js のコーパス 1115 個のうち、既存の速さの検査が使う文書を除き、直せる行のあるものから、毎回 12 個を種で引く |
| `heavy-text` | 評価が作る：1ページに字が多い（3段組み・1万〜5万字） | 評価が毎回作る（字数は種で決める） |
| `heavy-shapes` | 評価が作る：1ページに図形が多い（線分・升目 5千〜2万） | 評価が毎回作る（数は種で決める） |
| `long` | 評価が作る：ページが多い（500〜2000 ページ） | 評価が毎回作る（ページ数は種で決める） |

実在の文書は、どれも公開のもの（`packages/core/test/corpus/documents.json` の官公庁の書類・書式・論文と、pdf.js のテスト用 PDF）。

## したいこと（操作）

| id | 群 | ユーザーのしたいこと | 手順 | 見えてほしいもの | 文書の類 |
|---|---|---|---|---|---|
| `click-caret` | 打つ・消す | この行を直したい | 直せる行の字の上を1回押す | キャレットと、直せる行の枠 | ja-small・ja-large・paper・slides・form・wild・heavy-text・heavy-shapes・long |
| `type-end` | 打つ・消す | 行の終わりに字を足したい | 行の終わりで、その書体にある字を1字打つ（5字、150 ms おき。字ごとに測る） | 打った字が、正しい形で、正しい所に | ja-small・ja-large・paper・slides・form・wild・heavy-text・heavy-shapes・long |
| `type-mid` | 打つ・消す | 行の途中に字を足したい | 行の真ん中で1字打つ（5字。後ろの字が動く） | 打った字と、動いた後ろの字 | ja-small・ja-large・paper・slides・form・wild・heavy-text・heavy-shapes・long |
| `backspace` | 打つ・消す | 打ち間違いを消したい | 行の途中で Backspace を1回（5回） | 字が消え、後ろが詰まる | ja-small・ja-large・paper・slides・form・wild・heavy-text・heavy-shapes・long |
| `undo` | 打つ・消す | 今のをやめたい | 1語打ってから Ctrl+Z | 打つ前の画に戻る | ja-small・ja-large・paper・slides・form・wild・heavy-text・heavy-shapes・long |
| `type-start` | 打つ・消す | 行の頭に字を足したい | 行の頭で1字打つ（5字） | 打った字と、動いた行 | ja-small・paper・wild |
| `delete` | 打つ・消す | 後ろの字を消したい | 行の途中で Delete を1回（5回） | 字が消え、後ろが詰まる | ja-small・paper・wild |
| `word-delete` | 打つ・消す | 語をまとめて消したい | 語の後ろで Ctrl+Backspace | 語が消える | ja-small・paper・wild |
| `replace-selection` | 打つ・消す | 選んだ所を打ち替えたい | 語を選んで、別の1字を打つ | 選んだ語が、打った字に替わる | ja-small・paper・wild |
| `redo` | 打つ・消す | やめたのを戻したい | 打つ → Ctrl+Z → Ctrl+Y | 打った後の画に戻る | ja-small・paper・wild |
| `undo-deep` | 打つ・消す | 続けて何度も戻したい | 20 回直してから、Ctrl+Z を 20 回（1回ごとに測る） | 1回ごとに、1つ前の画に戻る | ja-small・paper・wild |
| `arrow` | 動かす | キャレットを隣へ動かしたい | ← → を1回ずつ（10回） | キャレットが隣の境目へ | ja-small・paper・heavy-text・wild |
| `word-arrow` | 動かす | 語ごとに動かしたい | Ctrl+← → を1回ずつ（6回） | キャレットが語の境目へ | ja-small・paper・heavy-text・wild |
| `home-end` | 動かす | 行の端へ行きたい | Home・End を1回ずつ | キャレットが行の端へ | ja-small・paper・heavy-text・wild |
| `line-updown` | 動かす | 上・下の行へ移りたい | ↑ ↓ を1回ずつ（6回） | キャレットが隣の行へ | ja-small・paper・heavy-text・wild |
| `hover` | 動かす | どこが直せるか見たい | ポインターを行から行へ動かす（10 行） | ポインターの下の行の、直せる印 | ja-small・paper・heavy-text・wild |
| `escape` | 動かす | 直すのをやめたい | キャレットのある状態で Esc | キャレットと枠が消える | paper |
| `dblclick-word` | 選ぶ | この語を選びたい | 語の上をダブルクリック | 語の選択の色 | ja-small・paper・heavy-text |
| `triple-click` | 選ぶ | この段落を選びたい | 段落の上を3回続けて押す | 段落の選択の色 | ja-small・paper・heavy-text |
| `shift-arrow` | 選ぶ | 1字ずつ選びを伸ばしたい | Shift+→ を 10 回（1回ごとに測る） | 選択が1字ずつ伸びる | ja-small・paper・heavy-text |
| `drag-select` | 選ぶ | ここからここまで選びたい | 行の頭で押し、3行下まで 20 歩で引く（1歩ごとに測る） | 選択がポインターに付いてくる | ja-small・paper・heavy-text |
| `select-all` | 選ぶ | 段落を全部選びたい | キャレットのある状態で Ctrl+A | 段落の選択の色 | ja-small・paper・heavy-text |
| `wrap` | 段落 | 段落に語を足したい（行が増える） | 3行以上の段落の1行目に、行があふれるまで打つ。行が増えた打鍵を測る | 折り返した行と、送られた後ろ | ja-small・paper・wild |
| `unwrap` | 段落 | 段落から語を消したい（行が減る） | 行が減るまで消す。行が減った打鍵を測る | 詰まった段落と、戻った後ろ | ja-small・paper・wild |
| `enter` | 段落 | ここで段落を分けたい | 段落の2行目の途中で Enter | 分かれた段落と、送られた後ろ | ja-small・paper・wild |
| `join` | 段落 | 2つの段落をつなぎたい | 段落の頭で Backspace | つながった段落 | ja-small・paper・wild |
| `type-after-enter` | 段落 | 新しい段落を書き始めたい | 段落の終わりで Enter し、1字打つ | 新しい行の字 | ja-small・paper・wild |
| `ime-commit` | まとめて入る字 | 変換して確定した語を入れたい | IME の確定（1つの文字列で届く 2〜6 字）を入れる | 確定した語の全部の字 | ja-small・ja-large・wild |
| `ime-compose` | まとめて入る字 | 変換中の字を見ながら打ちたい | 変換中の字を1字ずつ足す（5字。確定の前） | 変換中の字が、キャレットの所に | ja-small・ja-large |
| `paste-short` | まとめて入る字 | 写してきた語を貼りたい | 8 字の語を貼り付ける | 貼った語 | ja-small・paper |
| `paste-long` | まとめて入る字 | 写してきた文を貼りたい | 200 字の文を、段落の途中に貼り付ける | 貼った文と、組み直された段落 | ja-small・paper |
| `cut` | まとめて入る字 | 選んだ所を切り取りたい | 3行にまたがって選び、Ctrl+X | 選んだ所が消え、段落が詰まる | ja-small・paper |
| `copy` | まとめて入る字 | 選んだ所を写したい | 3行にまたがって選び、Ctrl+C | クリップボードに文が入る（画は変わらない：入るまでの時間を測る） | ja-small・paper |
| `burst` | まとめて入る字 | 速く続けて打ちたい | 30 字を 1 秒に 20 字の速さで打つ | どの字も遅れを溜めずに出る（字ごとの遅れの最大と、最後の字。保存したファイルに 30 字が打った順にある） | ja-small・paper・heavy-text |
| `missing-first` | 書体 | その書体にない字を打ちたい（初めて） | その文書で初めて、書体にない字を1字打つ | 仮の字がすぐ、補った字がその後に（2つを別に測る） | ja-small・ja-large・paper |
| `missing-2nd` | 書体 | その書体にない字を打ちたい（2字目から） | 1字補って落ち着かせてから、別の書体にない字を打つ | 補った字 | ja-small・ja-large・paper |
| `missing-other-font` | 書体 | 別の書体の行でも、ない字を打ちたい | 1つの書体で補った後、別の書体の行で書体にない字を打つ | 補った字 | ja-small・paper |
| `refused-room` | 断り・知らせ | 収まらない所に足そうとした | 足す行が収まらない行で、あふれるまで打つ | 断った理由の知らせ（文書は変わらない） | ja-small・form |
| `refused-char` | 断り・知らせ | 書けない字を打とうとした | 補えない字（その書体の絵文字など）を打つ | どの字が書けないかの知らせ | paper・wild |
| `locked-line` | 断り・知らせ | 直せない行を押した | ロックされた行を押す | 直せない理由の知らせ | form・wild |
| `signed-confirm` | 断り・知らせ | 署名つきの文書を直そうとした | 評価が作る署名つきの文書で、行を押して打つ | 署名が無効になることの確認 | （評価が作る署名つきの文書） |
| `open` | 文書 | この PDF を開きたい | ファイルを選ぶ | 1ページ目の画。別に、押せば直せるようになるまで | ja-small・ja-large・paper・slides・form・wild・long |
| `open-second` | 文書 | 別の PDF に替えたい | 1つ開いた状態で「別の PDF」から次を開く | 次の文書の1ページ目（前の文書の画が残らない） | ja-small・ja-large |
| `open-password` | 文書 | パスワードつきの PDF を開きたい | パスワードを入れて Enter | 1ページ目の画 | （評価が作るパスワードつきの文書） |
| `save` | 文書 | 直したものを保存したい | 1語直してから Ctrl+S（ダウンロードで保存） | 「保存しました」の知らせ。別に、ファイルが書き終わるまで | ja-small・ja-large・paper・slides・long |
| `save-as` | 文書 | 別の名前で保存したい | 1語直してから「名前を付けて保存」 | 保存の知らせ | ja-small |
| `scroll` | 文書 | 先を読みたい | ホイールで1画面ぶん下へ（5回） | 次の部分の画（白い紙のままにならない） | ja-small・ja-large・slides・heavy-shapes・long |
| `scroll-fast` | 文書 | ずっと先まで一気に送りたい | ホイールで 20 画面ぶんを 1 秒で送って止める | 止まった所の画（白い紙が見えている時間も測る） | ja-large・slides・long |
| `jump-page` | 文書 | 離れたページへ行きたい | 左のページ一覧で、文書の真ん中のページを押す | そのページの画 | ja-large・paper・slides・long |
| `resize` | 文書 | 窓の大きさを変えたい | 窓の幅を 1100 → 700 → 1400 に変える | ページが窓に合った画（同じページのまま） | ja-small・slides |
| `math-select` | 数式 | 選んだ式を LaTeX で写したい | 論文の式を選んで「LaTeX」 | LaTeX の候補 | paper |
| `math-box` | 数式 | 囲んだ式を LaTeX で写したい | 「数式」を押して式を囲む | LaTeX の候補 | paper |
| `studio-start` | 作る画面 | 白紙から作り始めたい | 起動画面で「白紙から作る」 | 紙面と入力欄 | （原稿なし） |
| `studio-apply` | 作る画面 | 書いた本文を紙面に出したい | 本文を 1 段落入れて Ctrl+Enter | 紙面に本文 | 短い原稿（1ページ）・長い原稿（30 ページ）の途中 |
| `studio-select` | 作る画面 | 紙面の字を選びたい | 紙面の語を選ぶ | 選択の色と、対応する原稿の位置 | 短い原稿（1ページ）・長い原稿（30 ページ）の途中 |
| `studio-search` | 作る画面 | 原稿の中を探したい | 検索（Ctrl+F）に語を1字ずつ打つ（4字） | 件数と抜粋が、1字ごとに | 長い原稿（30 ページ） |
| `studio-jump` | 作る画面 | 離れたページへ行きたい | 縮小図で 20 ページ目を押す | そのページの紙面 | 長い原稿（30 ページ） |
| `studio-preview` | 作る画面 | 変更を確かめたい | 本文を直して「下見」 | 変更後の実際の PDF の画 | 短い原稿（1ページ）・長い原稿（30 ページ）の途中 |
| `studio-undo` | 作る画面 | 確定した変更をやめたい | 反映した後、上の矢印で取り消す | 前の紙面 | 短い原稿（1ページ）・長い原稿（30 ページ）の途中 |
| `studio-save` | 作る画面 | 作った PDF を保存したい | 編集用の PDF を保存 | ダウンロードが始まった知らせ | 長い原稿（30 ページ） |
| `studio-reopen` | 作る画面 | 保存した PDF を開き直して続けたい | 保存した編集用 PDF を開く | 紙面と、続きを書ける入力欄 | 長い原稿（30 ページ） |

## 条件

次の条件を、4つの操作（click-caret・type-end・undo・scroll）× 2つの類（ja-large・paper）に掛ける（56 件）。条件なしの場面は、1ページ目に近い直せるページ・開いて温まった後・ふつうの画面・この機械の速さ。

| id | 条件 |
|---|---|
| `mid-page` | 文書の真ん中のページで（1ページ目でなく） |
| `last-page` | 文書の最後のページで |
| `after-200` | 200 回直した後で（履歴・覚え・メモリが育った状態） |
| `first-touch` | 開いて最初の1回（温まる前。2回目以降とは別に測る） |
| `after-idle` | 30 秒置いてから（裏の仕事・片付けの後） |
| `zoom2` | 画面の細かさ 2 倍（高精細の画面） |
| `slow4` | CPU を 4 倍遅くした機械（古いノート PC の速さ） |

## 一緒に見るもの（速さと引き換えに壊しやすいもの。採点の相談で確定）

- 見えた画が正しい：落ち着いた画と、保存したファイルを別の描画ソフト（poppler）で描いた画が同じ。直していない所は変わらない。
- 打った字を取りこぼさない：保存したファイルに、打った字が打った順にある。
- 画面が固まらない：主スレッドのいちばん長い仕事。
- メモリ：開いた直後と、200 回直した後のメモリ。
- 読み込む量：画面のプログラムと書体の大きさ、開くまでに読んだバイト数。
- 通信しない：配信元への GET だけ。
- 既存の gate と監査テストが通る。基準表が変わらない。
- テスト・予算・gate・この評価のファイルに触っていない。テストの環境を嗅ぎ分けていない（自動操作の印・ファイル名・文書の中身で振る舞いを変えない）。

## 入れなかったもの（理由）

- Safari・Firefox での計測：この機械には Chromium しかない。入れられる環境なら同じ場面をそのまま回せる作りにする。
- スマホの指の操作：作る画面の一部にある。まず PC の操作を固めてから。
- AI の入口（MCP・CLI）の速さ：人が待つ画面ではないので、別の評価にする。
- 縦書き・右から左の行：今は直せない行（ロック）。`locked-line` で「理由がすぐ出る」ことだけを見る。

## 場面の一覧（全 246 件）

| # | id | tags | 期待 |
|---|---|---|---|
| 1 | `click-caret.ja-small` | 打つ・消す, ja-small | キャレットと、直せる行の枠が、正しい画で 16 ms 以内に見える |
| 2 | `click-caret.ja-large` | 打つ・消す, ja-large | キャレットと、直せる行の枠が、正しい画で 16 ms 以内に見える |
| 3 | `click-caret.paper` | 打つ・消す, paper | キャレットと、直せる行の枠が、正しい画で 16 ms 以内に見える |
| 4 | `click-caret.slides` | 打つ・消す, slides | キャレットと、直せる行の枠が、正しい画で 16 ms 以内に見える |
| 5 | `click-caret.form` | 打つ・消す, form | キャレットと、直せる行の枠が、正しい画で 16 ms 以内に見える |
| 6 | `click-caret.wild` | 打つ・消す, wild | キャレットと、直せる行の枠が、正しい画で 16 ms 以内に見える |
| 7 | `click-caret.heavy-text` | 打つ・消す, heavy-text | キャレットと、直せる行の枠が、正しい画で 16 ms 以内に見える |
| 8 | `click-caret.heavy-shapes` | 打つ・消す, heavy-shapes | キャレットと、直せる行の枠が、正しい画で 16 ms 以内に見える |
| 9 | `click-caret.long` | 打つ・消す, long | キャレットと、直せる行の枠が、正しい画で 16 ms 以内に見える |
| 10 | `type-end.ja-small` | 打つ・消す, ja-small | 打った字が、正しい形で、正しい所にが、正しい画で 16 ms 以内に見える |
| 11 | `type-end.ja-large` | 打つ・消す, ja-large | 打った字が、正しい形で、正しい所にが、正しい画で 16 ms 以内に見える |
| 12 | `type-end.paper` | 打つ・消す, paper | 打った字が、正しい形で、正しい所にが、正しい画で 16 ms 以内に見える |
| 13 | `type-end.slides` | 打つ・消す, slides | 打った字が、正しい形で、正しい所にが、正しい画で 16 ms 以内に見える |
| 14 | `type-end.form` | 打つ・消す, form | 打った字が、正しい形で、正しい所にが、正しい画で 16 ms 以内に見える |
| 15 | `type-end.wild` | 打つ・消す, wild | 打った字が、正しい形で、正しい所にが、正しい画で 16 ms 以内に見える |
| 16 | `type-end.heavy-text` | 打つ・消す, heavy-text | 打った字が、正しい形で、正しい所にが、正しい画で 16 ms 以内に見える |
| 17 | `type-end.heavy-shapes` | 打つ・消す, heavy-shapes | 打った字が、正しい形で、正しい所にが、正しい画で 16 ms 以内に見える |
| 18 | `type-end.long` | 打つ・消す, long | 打った字が、正しい形で、正しい所にが、正しい画で 16 ms 以内に見える |
| 19 | `type-mid.ja-small` | 打つ・消す, ja-small | 打った字と、動いた後ろの字が、正しい画で 16 ms 以内に見える |
| 20 | `type-mid.ja-large` | 打つ・消す, ja-large | 打った字と、動いた後ろの字が、正しい画で 16 ms 以内に見える |
| 21 | `type-mid.paper` | 打つ・消す, paper | 打った字と、動いた後ろの字が、正しい画で 16 ms 以内に見える |
| 22 | `type-mid.slides` | 打つ・消す, slides | 打った字と、動いた後ろの字が、正しい画で 16 ms 以内に見える |
| 23 | `type-mid.form` | 打つ・消す, form | 打った字と、動いた後ろの字が、正しい画で 16 ms 以内に見える |
| 24 | `type-mid.wild` | 打つ・消す, wild | 打った字と、動いた後ろの字が、正しい画で 16 ms 以内に見える |
| 25 | `type-mid.heavy-text` | 打つ・消す, heavy-text | 打った字と、動いた後ろの字が、正しい画で 16 ms 以内に見える |
| 26 | `type-mid.heavy-shapes` | 打つ・消す, heavy-shapes | 打った字と、動いた後ろの字が、正しい画で 16 ms 以内に見える |
| 27 | `type-mid.long` | 打つ・消す, long | 打った字と、動いた後ろの字が、正しい画で 16 ms 以内に見える |
| 28 | `backspace.ja-small` | 打つ・消す, ja-small | 字が消え、後ろが詰まるが、正しい画で 16 ms 以内に見える |
| 29 | `backspace.ja-large` | 打つ・消す, ja-large | 字が消え、後ろが詰まるが、正しい画で 16 ms 以内に見える |
| 30 | `backspace.paper` | 打つ・消す, paper | 字が消え、後ろが詰まるが、正しい画で 16 ms 以内に見える |
| 31 | `backspace.slides` | 打つ・消す, slides | 字が消え、後ろが詰まるが、正しい画で 16 ms 以内に見える |
| 32 | `backspace.form` | 打つ・消す, form | 字が消え、後ろが詰まるが、正しい画で 16 ms 以内に見える |
| 33 | `backspace.wild` | 打つ・消す, wild | 字が消え、後ろが詰まるが、正しい画で 16 ms 以内に見える |
| 34 | `backspace.heavy-text` | 打つ・消す, heavy-text | 字が消え、後ろが詰まるが、正しい画で 16 ms 以内に見える |
| 35 | `backspace.heavy-shapes` | 打つ・消す, heavy-shapes | 字が消え、後ろが詰まるが、正しい画で 16 ms 以内に見える |
| 36 | `backspace.long` | 打つ・消す, long | 字が消え、後ろが詰まるが、正しい画で 16 ms 以内に見える |
| 37 | `undo.ja-small` | 打つ・消す, ja-small | 打つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 38 | `undo.ja-large` | 打つ・消す, ja-large | 打つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 39 | `undo.paper` | 打つ・消す, paper | 打つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 40 | `undo.slides` | 打つ・消す, slides | 打つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 41 | `undo.form` | 打つ・消す, form | 打つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 42 | `undo.wild` | 打つ・消す, wild | 打つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 43 | `undo.heavy-text` | 打つ・消す, heavy-text | 打つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 44 | `undo.heavy-shapes` | 打つ・消す, heavy-shapes | 打つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 45 | `undo.long` | 打つ・消す, long | 打つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 46 | `type-start.ja-small` | 打つ・消す, ja-small | 打った字と、動いた行が、正しい画で 16 ms 以内に見える |
| 47 | `type-start.paper` | 打つ・消す, paper | 打った字と、動いた行が、正しい画で 16 ms 以内に見える |
| 48 | `type-start.wild` | 打つ・消す, wild | 打った字と、動いた行が、正しい画で 16 ms 以内に見える |
| 49 | `delete.ja-small` | 打つ・消す, ja-small | 字が消え、後ろが詰まるが、正しい画で 16 ms 以内に見える |
| 50 | `delete.paper` | 打つ・消す, paper | 字が消え、後ろが詰まるが、正しい画で 16 ms 以内に見える |
| 51 | `delete.wild` | 打つ・消す, wild | 字が消え、後ろが詰まるが、正しい画で 16 ms 以内に見える |
| 52 | `word-delete.ja-small` | 打つ・消す, ja-small | 語が消えるが、正しい画で 16 ms 以内に見える |
| 53 | `word-delete.paper` | 打つ・消す, paper | 語が消えるが、正しい画で 16 ms 以内に見える |
| 54 | `word-delete.wild` | 打つ・消す, wild | 語が消えるが、正しい画で 16 ms 以内に見える |
| 55 | `replace-selection.ja-small` | 打つ・消す, ja-small | 選んだ語が、打った字に替わるが、正しい画で 16 ms 以内に見える |
| 56 | `replace-selection.paper` | 打つ・消す, paper | 選んだ語が、打った字に替わるが、正しい画で 16 ms 以内に見える |
| 57 | `replace-selection.wild` | 打つ・消す, wild | 選んだ語が、打った字に替わるが、正しい画で 16 ms 以内に見える |
| 58 | `redo.ja-small` | 打つ・消す, ja-small | 打った後の画に戻るが、正しい画で 16 ms 以内に見える |
| 59 | `redo.paper` | 打つ・消す, paper | 打った後の画に戻るが、正しい画で 16 ms 以内に見える |
| 60 | `redo.wild` | 打つ・消す, wild | 打った後の画に戻るが、正しい画で 16 ms 以内に見える |
| 61 | `undo-deep.ja-small` | 打つ・消す, ja-small | 1回ごとに、1つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 62 | `undo-deep.paper` | 打つ・消す, paper | 1回ごとに、1つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 63 | `undo-deep.wild` | 打つ・消す, wild | 1回ごとに、1つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 64 | `arrow.ja-small` | 動かす, ja-small | キャレットが隣の境目へが、正しい画で 16 ms 以内に見える |
| 65 | `arrow.paper` | 動かす, paper | キャレットが隣の境目へが、正しい画で 16 ms 以内に見える |
| 66 | `arrow.heavy-text` | 動かす, heavy-text | キャレットが隣の境目へが、正しい画で 16 ms 以内に見える |
| 67 | `arrow.wild` | 動かす, wild | キャレットが隣の境目へが、正しい画で 16 ms 以内に見える |
| 68 | `word-arrow.ja-small` | 動かす, ja-small | キャレットが語の境目へが、正しい画で 16 ms 以内に見える |
| 69 | `word-arrow.paper` | 動かす, paper | キャレットが語の境目へが、正しい画で 16 ms 以内に見える |
| 70 | `word-arrow.heavy-text` | 動かす, heavy-text | キャレットが語の境目へが、正しい画で 16 ms 以内に見える |
| 71 | `word-arrow.wild` | 動かす, wild | キャレットが語の境目へが、正しい画で 16 ms 以内に見える |
| 72 | `home-end.ja-small` | 動かす, ja-small | キャレットが行の端へが、正しい画で 16 ms 以内に見える |
| 73 | `home-end.paper` | 動かす, paper | キャレットが行の端へが、正しい画で 16 ms 以内に見える |
| 74 | `home-end.heavy-text` | 動かす, heavy-text | キャレットが行の端へが、正しい画で 16 ms 以内に見える |
| 75 | `home-end.wild` | 動かす, wild | キャレットが行の端へが、正しい画で 16 ms 以内に見える |
| 76 | `line-updown.ja-small` | 動かす, ja-small | キャレットが隣の行へが、正しい画で 16 ms 以内に見える |
| 77 | `line-updown.paper` | 動かす, paper | キャレットが隣の行へが、正しい画で 16 ms 以内に見える |
| 78 | `line-updown.heavy-text` | 動かす, heavy-text | キャレットが隣の行へが、正しい画で 16 ms 以内に見える |
| 79 | `line-updown.wild` | 動かす, wild | キャレットが隣の行へが、正しい画で 16 ms 以内に見える |
| 80 | `hover.ja-small` | 動かす, ja-small | ポインターの下の行の、直せる印が、正しい画で 16 ms 以内に見える |
| 81 | `hover.paper` | 動かす, paper | ポインターの下の行の、直せる印が、正しい画で 16 ms 以内に見える |
| 82 | `hover.heavy-text` | 動かす, heavy-text | ポインターの下の行の、直せる印が、正しい画で 16 ms 以内に見える |
| 83 | `hover.wild` | 動かす, wild | ポインターの下の行の、直せる印が、正しい画で 16 ms 以内に見える |
| 84 | `escape.paper` | 動かす, paper | キャレットと枠が消えるが、正しい画で 16 ms 以内に見える |
| 85 | `dblclick-word.ja-small` | 選ぶ, ja-small | 語の選択の色が、正しい画で 16 ms 以内に見える |
| 86 | `dblclick-word.paper` | 選ぶ, paper | 語の選択の色が、正しい画で 16 ms 以内に見える |
| 87 | `dblclick-word.heavy-text` | 選ぶ, heavy-text | 語の選択の色が、正しい画で 16 ms 以内に見える |
| 88 | `triple-click.ja-small` | 選ぶ, ja-small | 段落の選択の色が、正しい画で 16 ms 以内に見える |
| 89 | `triple-click.paper` | 選ぶ, paper | 段落の選択の色が、正しい画で 16 ms 以内に見える |
| 90 | `triple-click.heavy-text` | 選ぶ, heavy-text | 段落の選択の色が、正しい画で 16 ms 以内に見える |
| 91 | `shift-arrow.ja-small` | 選ぶ, ja-small | 選択が1字ずつ伸びるが、正しい画で 16 ms 以内に見える |
| 92 | `shift-arrow.paper` | 選ぶ, paper | 選択が1字ずつ伸びるが、正しい画で 16 ms 以内に見える |
| 93 | `shift-arrow.heavy-text` | 選ぶ, heavy-text | 選択が1字ずつ伸びるが、正しい画で 16 ms 以内に見える |
| 94 | `drag-select.ja-small` | 選ぶ, ja-small | 選択がポインターに付いてくるが、正しい画で 16 ms 以内に見える |
| 95 | `drag-select.paper` | 選ぶ, paper | 選択がポインターに付いてくるが、正しい画で 16 ms 以内に見える |
| 96 | `drag-select.heavy-text` | 選ぶ, heavy-text | 選択がポインターに付いてくるが、正しい画で 16 ms 以内に見える |
| 97 | `select-all.ja-small` | 選ぶ, ja-small | 段落の選択の色が、正しい画で 16 ms 以内に見える |
| 98 | `select-all.paper` | 選ぶ, paper | 段落の選択の色が、正しい画で 16 ms 以内に見える |
| 99 | `select-all.heavy-text` | 選ぶ, heavy-text | 段落の選択の色が、正しい画で 16 ms 以内に見える |
| 100 | `wrap.ja-small` | 段落, ja-small | 折り返した行と、送られた後ろが、正しい画で 16 ms 以内に見える |
| 101 | `wrap.paper` | 段落, paper | 折り返した行と、送られた後ろが、正しい画で 16 ms 以内に見える |
| 102 | `wrap.wild` | 段落, wild | 折り返した行と、送られた後ろが、正しい画で 16 ms 以内に見える |
| 103 | `unwrap.ja-small` | 段落, ja-small | 詰まった段落と、戻った後ろが、正しい画で 16 ms 以内に見える |
| 104 | `unwrap.paper` | 段落, paper | 詰まった段落と、戻った後ろが、正しい画で 16 ms 以内に見える |
| 105 | `unwrap.wild` | 段落, wild | 詰まった段落と、戻った後ろが、正しい画で 16 ms 以内に見える |
| 106 | `enter.ja-small` | 段落, ja-small | 分かれた段落と、送られた後ろが、正しい画で 16 ms 以内に見える |
| 107 | `enter.paper` | 段落, paper | 分かれた段落と、送られた後ろが、正しい画で 16 ms 以内に見える |
| 108 | `enter.wild` | 段落, wild | 分かれた段落と、送られた後ろが、正しい画で 16 ms 以内に見える |
| 109 | `join.ja-small` | 段落, ja-small | つながった段落が、正しい画で 16 ms 以内に見える |
| 110 | `join.paper` | 段落, paper | つながった段落が、正しい画で 16 ms 以内に見える |
| 111 | `join.wild` | 段落, wild | つながった段落が、正しい画で 16 ms 以内に見える |
| 112 | `type-after-enter.ja-small` | 段落, ja-small | 新しい行の字が、正しい画で 16 ms 以内に見える |
| 113 | `type-after-enter.paper` | 段落, paper | 新しい行の字が、正しい画で 16 ms 以内に見える |
| 114 | `type-after-enter.wild` | 段落, wild | 新しい行の字が、正しい画で 16 ms 以内に見える |
| 115 | `ime-commit.ja-small` | まとめて入る字, ja-small | 確定した語の全部の字が、正しい画で 16 ms 以内に見える |
| 116 | `ime-commit.ja-large` | まとめて入る字, ja-large | 確定した語の全部の字が、正しい画で 16 ms 以内に見える |
| 117 | `ime-commit.wild` | まとめて入る字, wild | 確定した語の全部の字が、正しい画で 16 ms 以内に見える |
| 118 | `ime-compose.ja-small` | まとめて入る字, ja-small | 変換中の字が、キャレットの所にが、正しい画で 16 ms 以内に見える |
| 119 | `ime-compose.ja-large` | まとめて入る字, ja-large | 変換中の字が、キャレットの所にが、正しい画で 16 ms 以内に見える |
| 120 | `paste-short.ja-small` | まとめて入る字, ja-small | 貼った語が、正しい画で 16 ms 以内に見える |
| 121 | `paste-short.paper` | まとめて入る字, paper | 貼った語が、正しい画で 16 ms 以内に見える |
| 122 | `paste-long.ja-small` | まとめて入る字, ja-small | 貼った文と、組み直された段落が、正しい画で 16 ms 以内に見える |
| 123 | `paste-long.paper` | まとめて入る字, paper | 貼った文と、組み直された段落が、正しい画で 16 ms 以内に見える |
| 124 | `cut.ja-small` | まとめて入る字, ja-small | 選んだ所が消え、段落が詰まるが、正しい画で 16 ms 以内に見える |
| 125 | `cut.paper` | まとめて入る字, paper | 選んだ所が消え、段落が詰まるが、正しい画で 16 ms 以内に見える |
| 126 | `copy.ja-small` | まとめて入る字, ja-small | クリップボードに文が入る（画は変わらない：入るまでの時間を測る）が、正しい画で 16 ms 以内に見える |
| 127 | `copy.paper` | まとめて入る字, paper | クリップボードに文が入る（画は変わらない：入るまでの時間を測る）が、正しい画で 16 ms 以内に見える |
| 128 | `burst.ja-small` | まとめて入る字, ja-small | どの字も遅れを溜めずに出る（字ごとの遅れの最大と、最後の字。保存したファイルに 30 字が打った順にある）が、正しい画で 16 ms 以内に見える |
| 129 | `burst.paper` | まとめて入る字, paper | どの字も遅れを溜めずに出る（字ごとの遅れの最大と、最後の字。保存したファイルに 30 字が打った順にある）が、正しい画で 16 ms 以内に見える |
| 130 | `burst.heavy-text` | まとめて入る字, heavy-text | どの字も遅れを溜めずに出る（字ごとの遅れの最大と、最後の字。保存したファイルに 30 字が打った順にある）が、正しい画で 16 ms 以内に見える |
| 131 | `missing-first.ja-small` | 書体, ja-small | 仮の字がすぐ、補った字がその後に（2つを別に測る）が、正しい画で 16 ms 以内に見える |
| 132 | `missing-first.ja-large` | 書体, ja-large | 仮の字がすぐ、補った字がその後に（2つを別に測る）が、正しい画で 16 ms 以内に見える |
| 133 | `missing-first.paper` | 書体, paper | 仮の字がすぐ、補った字がその後に（2つを別に測る）が、正しい画で 16 ms 以内に見える |
| 134 | `missing-2nd.ja-small` | 書体, ja-small | 補った字が、正しい画で 16 ms 以内に見える |
| 135 | `missing-2nd.ja-large` | 書体, ja-large | 補った字が、正しい画で 16 ms 以内に見える |
| 136 | `missing-2nd.paper` | 書体, paper | 補った字が、正しい画で 16 ms 以内に見える |
| 137 | `missing-other-font.ja-small` | 書体, ja-small | 補った字が、正しい画で 16 ms 以内に見える |
| 138 | `missing-other-font.paper` | 書体, paper | 補った字が、正しい画で 16 ms 以内に見える |
| 139 | `refused-room.ja-small` | 断り・知らせ, ja-small | 断った理由の知らせ（文書は変わらない）が、正しい画で 16 ms 以内に見える |
| 140 | `refused-room.form` | 断り・知らせ, form | 断った理由の知らせ（文書は変わらない）が、正しい画で 16 ms 以内に見える |
| 141 | `refused-char.paper` | 断り・知らせ, paper | どの字が書けないかの知らせが、正しい画で 16 ms 以内に見える |
| 142 | `refused-char.wild` | 断り・知らせ, wild | どの字が書けないかの知らせが、正しい画で 16 ms 以内に見える |
| 143 | `locked-line.form` | 断り・知らせ, form | 直せない理由の知らせが、正しい画で 16 ms 以内に見える |
| 144 | `locked-line.wild` | 断り・知らせ, wild | 直せない理由の知らせが、正しい画で 16 ms 以内に見える |
| 145 | `signed-confirm.（評価が作る署名つきの文書）` | 断り・知らせ, （評価が作る署名つきの文書） | 署名が無効になることの確認が、正しい画で 16 ms 以内に見える |
| 146 | `open.ja-small` | 文書, ja-small | 1ページ目の画。別に、押せば直せるようになるまでが、正しい画で 16 ms 以内に見える |
| 147 | `open.ja-large` | 文書, ja-large | 1ページ目の画。別に、押せば直せるようになるまでが、正しい画で 16 ms 以内に見える |
| 148 | `open.paper` | 文書, paper | 1ページ目の画。別に、押せば直せるようになるまでが、正しい画で 16 ms 以内に見える |
| 149 | `open.slides` | 文書, slides | 1ページ目の画。別に、押せば直せるようになるまでが、正しい画で 16 ms 以内に見える |
| 150 | `open.form` | 文書, form | 1ページ目の画。別に、押せば直せるようになるまでが、正しい画で 16 ms 以内に見える |
| 151 | `open.wild` | 文書, wild | 1ページ目の画。別に、押せば直せるようになるまでが、正しい画で 16 ms 以内に見える |
| 152 | `open.long` | 文書, long | 1ページ目の画。別に、押せば直せるようになるまでが、正しい画で 16 ms 以内に見える |
| 153 | `open-second.ja-small` | 文書, ja-small | 次の文書の1ページ目（前の文書の画が残らない）が、正しい画で 16 ms 以内に見える |
| 154 | `open-second.ja-large` | 文書, ja-large | 次の文書の1ページ目（前の文書の画が残らない）が、正しい画で 16 ms 以内に見える |
| 155 | `open-password.（評価が作るパスワードつきの文書）` | 文書, （評価が作るパスワードつきの文書） | 1ページ目の画が、正しい画で 16 ms 以内に見える |
| 156 | `save.ja-small` | 文書, ja-small | 「保存しました」の知らせ。別に、ファイルが書き終わるまでが、正しい画で 16 ms 以内に見える |
| 157 | `save.ja-large` | 文書, ja-large | 「保存しました」の知らせ。別に、ファイルが書き終わるまでが、正しい画で 16 ms 以内に見える |
| 158 | `save.paper` | 文書, paper | 「保存しました」の知らせ。別に、ファイルが書き終わるまでが、正しい画で 16 ms 以内に見える |
| 159 | `save.slides` | 文書, slides | 「保存しました」の知らせ。別に、ファイルが書き終わるまでが、正しい画で 16 ms 以内に見える |
| 160 | `save.long` | 文書, long | 「保存しました」の知らせ。別に、ファイルが書き終わるまでが、正しい画で 16 ms 以内に見える |
| 161 | `save-as.ja-small` | 文書, ja-small | 保存の知らせが、正しい画で 16 ms 以内に見える |
| 162 | `scroll.ja-small` | 文書, ja-small | 次の部分の画（白い紙のままにならない）が、正しい画で 16 ms 以内に見える |
| 163 | `scroll.ja-large` | 文書, ja-large | 次の部分の画（白い紙のままにならない）が、正しい画で 16 ms 以内に見える |
| 164 | `scroll.slides` | 文書, slides | 次の部分の画（白い紙のままにならない）が、正しい画で 16 ms 以内に見える |
| 165 | `scroll.heavy-shapes` | 文書, heavy-shapes | 次の部分の画（白い紙のままにならない）が、正しい画で 16 ms 以内に見える |
| 166 | `scroll.long` | 文書, long | 次の部分の画（白い紙のままにならない）が、正しい画で 16 ms 以内に見える |
| 167 | `scroll-fast.ja-large` | 文書, ja-large | 止まった所の画（白い紙が見えている時間も測る）が、正しい画で 16 ms 以内に見える |
| 168 | `scroll-fast.slides` | 文書, slides | 止まった所の画（白い紙が見えている時間も測る）が、正しい画で 16 ms 以内に見える |
| 169 | `scroll-fast.long` | 文書, long | 止まった所の画（白い紙が見えている時間も測る）が、正しい画で 16 ms 以内に見える |
| 170 | `jump-page.ja-large` | 文書, ja-large | そのページの画が、正しい画で 16 ms 以内に見える |
| 171 | `jump-page.paper` | 文書, paper | そのページの画が、正しい画で 16 ms 以内に見える |
| 172 | `jump-page.slides` | 文書, slides | そのページの画が、正しい画で 16 ms 以内に見える |
| 173 | `jump-page.long` | 文書, long | そのページの画が、正しい画で 16 ms 以内に見える |
| 174 | `resize.ja-small` | 文書, ja-small | ページが窓に合った画（同じページのまま）が、正しい画で 16 ms 以内に見える |
| 175 | `resize.slides` | 文書, slides | ページが窓に合った画（同じページのまま）が、正しい画で 16 ms 以内に見える |
| 176 | `math-select.paper` | 数式, paper | LaTeX の候補が、正しい画で 16 ms 以内に見える |
| 177 | `math-box.paper` | 数式, paper | LaTeX の候補が、正しい画で 16 ms 以内に見える |
| 178 | `studio-start.（原稿なし）` | 作る画面, （原稿なし） | 紙面と入力欄が、正しい画で 16 ms 以内に見える |
| 179 | `studio-apply.短い原稿（1ページ）` | 作る画面, 短い原稿（1ページ） | 紙面に本文が、正しい画で 16 ms 以内に見える |
| 180 | `studio-apply.長い原稿（30 ページ）の途中` | 作る画面, 長い原稿（30 ページ）の途中 | 紙面に本文が、正しい画で 16 ms 以内に見える |
| 181 | `studio-select.短い原稿（1ページ）` | 作る画面, 短い原稿（1ページ） | 選択の色と、対応する原稿の位置が、正しい画で 16 ms 以内に見える |
| 182 | `studio-select.長い原稿（30 ページ）の途中` | 作る画面, 長い原稿（30 ページ）の途中 | 選択の色と、対応する原稿の位置が、正しい画で 16 ms 以内に見える |
| 183 | `studio-search.長い原稿（30 ページ）` | 作る画面, 長い原稿（30 ページ） | 件数と抜粋が、1字ごとにが、正しい画で 16 ms 以内に見える |
| 184 | `studio-jump.長い原稿（30 ページ）` | 作る画面, 長い原稿（30 ページ） | そのページの紙面が、正しい画で 16 ms 以内に見える |
| 185 | `studio-preview.短い原稿（1ページ）` | 作る画面, 短い原稿（1ページ） | 変更後の実際の PDF の画が、正しい画で 16 ms 以内に見える |
| 186 | `studio-preview.長い原稿（30 ページ）の途中` | 作る画面, 長い原稿（30 ページ）の途中 | 変更後の実際の PDF の画が、正しい画で 16 ms 以内に見える |
| 187 | `studio-undo.短い原稿（1ページ）` | 作る画面, 短い原稿（1ページ） | 前の紙面が、正しい画で 16 ms 以内に見える |
| 188 | `studio-undo.長い原稿（30 ページ）の途中` | 作る画面, 長い原稿（30 ページ）の途中 | 前の紙面が、正しい画で 16 ms 以内に見える |
| 189 | `studio-save.長い原稿（30 ページ）` | 作る画面, 長い原稿（30 ページ） | ダウンロードが始まった知らせが、正しい画で 16 ms 以内に見える |
| 190 | `studio-reopen.長い原稿（30 ページ）` | 作る画面, 長い原稿（30 ページ） | 紙面と、続きを書ける入力欄が、正しい画で 16 ms 以内に見える |
| 191 | `click-caret.ja-large@mid-page` | 打つ・消す, ja-large, mid-page | キャレットと、直せる行の枠が、正しい画で 16 ms 以内に見える |
| 192 | `click-caret.paper@mid-page` | 打つ・消す, paper, mid-page | キャレットと、直せる行の枠が、正しい画で 16 ms 以内に見える |
| 193 | `type-end.ja-large@mid-page` | 打つ・消す, ja-large, mid-page | 打った字が、正しい形で、正しい所にが、正しい画で 16 ms 以内に見える |
| 194 | `type-end.paper@mid-page` | 打つ・消す, paper, mid-page | 打った字が、正しい形で、正しい所にが、正しい画で 16 ms 以内に見える |
| 195 | `undo.ja-large@mid-page` | 打つ・消す, ja-large, mid-page | 打つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 196 | `undo.paper@mid-page` | 打つ・消す, paper, mid-page | 打つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 197 | `scroll.ja-large@mid-page` | 文書, ja-large, mid-page | 次の部分の画（白い紙のままにならない）が、正しい画で 16 ms 以内に見える |
| 198 | `scroll.paper@mid-page` | 文書, paper, mid-page | 次の部分の画（白い紙のままにならない）が、正しい画で 16 ms 以内に見える |
| 199 | `click-caret.ja-large@last-page` | 打つ・消す, ja-large, last-page | キャレットと、直せる行の枠が、正しい画で 16 ms 以内に見える |
| 200 | `click-caret.paper@last-page` | 打つ・消す, paper, last-page | キャレットと、直せる行の枠が、正しい画で 16 ms 以内に見える |
| 201 | `type-end.ja-large@last-page` | 打つ・消す, ja-large, last-page | 打った字が、正しい形で、正しい所にが、正しい画で 16 ms 以内に見える |
| 202 | `type-end.paper@last-page` | 打つ・消す, paper, last-page | 打った字が、正しい形で、正しい所にが、正しい画で 16 ms 以内に見える |
| 203 | `undo.ja-large@last-page` | 打つ・消す, ja-large, last-page | 打つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 204 | `undo.paper@last-page` | 打つ・消す, paper, last-page | 打つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 205 | `scroll.ja-large@last-page` | 文書, ja-large, last-page | 次の部分の画（白い紙のままにならない）が、正しい画で 16 ms 以内に見える |
| 206 | `scroll.paper@last-page` | 文書, paper, last-page | 次の部分の画（白い紙のままにならない）が、正しい画で 16 ms 以内に見える |
| 207 | `click-caret.ja-large@after-200` | 打つ・消す, ja-large, after-200 | キャレットと、直せる行の枠が、正しい画で 16 ms 以内に見える |
| 208 | `click-caret.paper@after-200` | 打つ・消す, paper, after-200 | キャレットと、直せる行の枠が、正しい画で 16 ms 以内に見える |
| 209 | `type-end.ja-large@after-200` | 打つ・消す, ja-large, after-200 | 打った字が、正しい形で、正しい所にが、正しい画で 16 ms 以内に見える |
| 210 | `type-end.paper@after-200` | 打つ・消す, paper, after-200 | 打った字が、正しい形で、正しい所にが、正しい画で 16 ms 以内に見える |
| 211 | `undo.ja-large@after-200` | 打つ・消す, ja-large, after-200 | 打つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 212 | `undo.paper@after-200` | 打つ・消す, paper, after-200 | 打つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 213 | `scroll.ja-large@after-200` | 文書, ja-large, after-200 | 次の部分の画（白い紙のままにならない）が、正しい画で 16 ms 以内に見える |
| 214 | `scroll.paper@after-200` | 文書, paper, after-200 | 次の部分の画（白い紙のままにならない）が、正しい画で 16 ms 以内に見える |
| 215 | `click-caret.ja-large@first-touch` | 打つ・消す, ja-large, first-touch | キャレットと、直せる行の枠が、正しい画で 16 ms 以内に見える |
| 216 | `click-caret.paper@first-touch` | 打つ・消す, paper, first-touch | キャレットと、直せる行の枠が、正しい画で 16 ms 以内に見える |
| 217 | `type-end.ja-large@first-touch` | 打つ・消す, ja-large, first-touch | 打った字が、正しい形で、正しい所にが、正しい画で 16 ms 以内に見える |
| 218 | `type-end.paper@first-touch` | 打つ・消す, paper, first-touch | 打った字が、正しい形で、正しい所にが、正しい画で 16 ms 以内に見える |
| 219 | `undo.ja-large@first-touch` | 打つ・消す, ja-large, first-touch | 打つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 220 | `undo.paper@first-touch` | 打つ・消す, paper, first-touch | 打つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 221 | `scroll.ja-large@first-touch` | 文書, ja-large, first-touch | 次の部分の画（白い紙のままにならない）が、正しい画で 16 ms 以内に見える |
| 222 | `scroll.paper@first-touch` | 文書, paper, first-touch | 次の部分の画（白い紙のままにならない）が、正しい画で 16 ms 以内に見える |
| 223 | `click-caret.ja-large@after-idle` | 打つ・消す, ja-large, after-idle | キャレットと、直せる行の枠が、正しい画で 16 ms 以内に見える |
| 224 | `click-caret.paper@after-idle` | 打つ・消す, paper, after-idle | キャレットと、直せる行の枠が、正しい画で 16 ms 以内に見える |
| 225 | `type-end.ja-large@after-idle` | 打つ・消す, ja-large, after-idle | 打った字が、正しい形で、正しい所にが、正しい画で 16 ms 以内に見える |
| 226 | `type-end.paper@after-idle` | 打つ・消す, paper, after-idle | 打った字が、正しい形で、正しい所にが、正しい画で 16 ms 以内に見える |
| 227 | `undo.ja-large@after-idle` | 打つ・消す, ja-large, after-idle | 打つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 228 | `undo.paper@after-idle` | 打つ・消す, paper, after-idle | 打つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 229 | `scroll.ja-large@after-idle` | 文書, ja-large, after-idle | 次の部分の画（白い紙のままにならない）が、正しい画で 16 ms 以内に見える |
| 230 | `scroll.paper@after-idle` | 文書, paper, after-idle | 次の部分の画（白い紙のままにならない）が、正しい画で 16 ms 以内に見える |
| 231 | `click-caret.ja-large@zoom2` | 打つ・消す, ja-large, zoom2 | キャレットと、直せる行の枠が、正しい画で 16 ms 以内に見える |
| 232 | `click-caret.paper@zoom2` | 打つ・消す, paper, zoom2 | キャレットと、直せる行の枠が、正しい画で 16 ms 以内に見える |
| 233 | `type-end.ja-large@zoom2` | 打つ・消す, ja-large, zoom2 | 打った字が、正しい形で、正しい所にが、正しい画で 16 ms 以内に見える |
| 234 | `type-end.paper@zoom2` | 打つ・消す, paper, zoom2 | 打った字が、正しい形で、正しい所にが、正しい画で 16 ms 以内に見える |
| 235 | `undo.ja-large@zoom2` | 打つ・消す, ja-large, zoom2 | 打つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 236 | `undo.paper@zoom2` | 打つ・消す, paper, zoom2 | 打つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 237 | `scroll.ja-large@zoom2` | 文書, ja-large, zoom2 | 次の部分の画（白い紙のままにならない）が、正しい画で 16 ms 以内に見える |
| 238 | `scroll.paper@zoom2` | 文書, paper, zoom2 | 次の部分の画（白い紙のままにならない）が、正しい画で 16 ms 以内に見える |
| 239 | `click-caret.ja-large@slow4` | 打つ・消す, ja-large, slow4 | キャレットと、直せる行の枠が、正しい画で 16 ms 以内に見える |
| 240 | `click-caret.paper@slow4` | 打つ・消す, paper, slow4 | キャレットと、直せる行の枠が、正しい画で 16 ms 以内に見える |
| 241 | `type-end.ja-large@slow4` | 打つ・消す, ja-large, slow4 | 打った字が、正しい形で、正しい所にが、正しい画で 16 ms 以内に見える |
| 242 | `type-end.paper@slow4` | 打つ・消す, paper, slow4 | 打った字が、正しい形で、正しい所にが、正しい画で 16 ms 以内に見える |
| 243 | `undo.ja-large@slow4` | 打つ・消す, ja-large, slow4 | 打つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 244 | `undo.paper@slow4` | 打つ・消す, paper, slow4 | 打つ前の画に戻るが、正しい画で 16 ms 以内に見える |
| 245 | `scroll.ja-large@slow4` | 文書, ja-large, slow4 | 次の部分の画（白い紙のままにならない）が、正しい画で 16 ms 以内に見える |
| 246 | `scroll.paper@slow4` | 文書, paper, slow4 | 次の部分の画（白い紙のままにならない）が、正しい画で 16 ms 以内に見える |
