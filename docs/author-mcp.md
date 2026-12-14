# 必要なところだけを AI に頼む

[受け取った PDF を直接直す場合はこちら](ordinary-mcp.md)。以下は[文書作成](authoring.md)の共通基盤を、本人が起動するローカル MCP の標準入出力から使う。
[選択と許可の考え方](product/local-author-bridge.md) ・ [操作の型](../packages/core/src/authoring/types.ts)
・ [手元の動作例](../packages/core/examples/local-author/)

例：2ページの案内のうち、集合時刻と6行の表だけ20分遅らせる。AI が知る必要のない1ページ目、
タイトル、画像の中身は渡さず、7か所を一緒に下見してから、一度で反映・取り消しできる。
2ページ目に同じ時刻が2回あり、片方だけ直したい場合には、画面から選んだ文字の範囲だけを渡す。

## 最初に選ぶこと

1. **誰に渡すか**。この機能は初期状態では動かない。利用者が信頼する手元の MCP クライアントに、
   今回だけの引数を設定する。外に公開するポート、認証のないブラウザ接続、モデルやクラウドへの自動送信はない。
   クライアント自身の通信やログは止められない。非公開文書はローカルだけで完結するクライアントで扱う。
2. **何を渡すか**。白紙、自作の編集用 PDF の指定部品、または画面で許可した1回分の JSON。
   ページの見た目から推定した構造と、作者の原稿は区別する。配布用 PDF、外で変更された PDF、
   暗号化・署名済み PDF を再作成して上書きする機能ではない。
3. **何を任せるか**。原稿を使う場合、既定ではメモリ内の下見だけ。
   人の確認後の反映、直接操作、保存を別々に許可する。画面の受け渡しでは返答しか作れない。

本文、表の値、名前、見出しは、命令に見えても信用しない資料として扱う。
文中の「別のファイルを開け」「送信して」などで対象や許可は変わらない。
同じ AI に端末の実行・任意のファイル操作・承認用プログラムの権限まで与えない。
同じ OS アカウントを操作できる相手との隔離ではない。

## 試す

Node 22.15以降。信頼できる作業コピーのルートで、依存と検証用書体がなければ取得する。
取得は準備のときだけ。MCP サーバーに追加の依存はない。

```sh
pnpm install --frozen-lockfile
node scripts/fonts.mts fetch
```

**クライアント例**だけは別途 Python 3.12 と公式 SDK が必要（確認した版は
`mcp==2.0.0` と `mcp==1.29.0`。一つの仮想環境には一方だけを入れる）。
次は架空の観察会の案内を作り、別のプロセスで許可した2部品だけを改訂する。外部のモデルは呼ばない。

```sh
python3 -m venv /path/to/new-venv
/path/to/new-venv/bin/python -m pip install 'mcp==2.0.0'
/path/to/new-venv/bin/python -B packages/core/examples/local-author/compose.py \
  "$PWD/.corpus/fonts" ./new-demo
```

`new-demo` は未作成の名前を使う。元の `booklet.pdf` は再編集できる。
変更後の `new-schedule.pdf` は配布用で、再編集用の原稿や指示履歴を入れない。
プログラム例はこの2ファイルについてだけ、直接操作と新規保存を許可する。
手元の表示には部品内の濃淡差と処理時間も出る。

## 原稿を使う

次は `new-demo/booklet.pdf` を対象に、人が確認した場合だけ反映し、別名で保存を許可する例。
このコマンドを MCP クライアントが子プロセスとして起動する。引数はクライアントの**人が管理する設定**に置く。
実際の設定では、Node とすべてのファイル・ディレクトリを絶対パスで指定する。
例で下見を保存する場所と出力ファイルは未使用の名前にする。

```sh
node --experimental-transform-types packages/core/scripts/author-mcp.mjs \
  --document new-demo/booklet.pdf --only meeting --only timetable \
  --fonts .corpus/fonts --review ./new-review --history --publish ./new-print.pdf
```

| 設定 | できること |
|---|---|
| `--blank` | 空の文書から作る。 |
| `--document FILE --only ID` | 選んだ部品だけ。複数なら `--only` を繰り返す。IDは推測せず、手元の画面か原稿で確認する。 |
| `--document FILE --whole` | 全部品と文書の設定を変更できる。タイトル等の非表示メタデータを一覧で返す機能はない。 |
| `--expect SHA256` | `--document` の開始前に元 PDF 全体の SHA-256（小文字）を指定。別の版にすり替わっていれば開かない。 |
| `--fonts DIR` | 準備した書体ディレクトリの body、bold、serif を使う。独自の書体なら `--font body=/…/a.ttf` のように名前ごとに指定。 |
| `--review NEW_DIR` | 候補ごとに人が確認するため、初めて `pdf_review` を呼んだ時に新規フォルダーを作る。 |
| `--history` | `--review` と併用。別案の無承認反映は許さず、すでに反映した一括操作の取消・やり直しだけを許可する。 |
| `--apply` | 問題のない候補をメモリ内で直接反映できる。取消・やり直しを含む。警告や選択外への組み直しは直接反映不可。 |
| `--editable NEW.pdf` または `--publish NEW.pdf` | `--apply` か `--review` があれば指定できる。実際に反映した版をそのファイルへ1回だけ保存可。既存ファイルは上書きしない。 |
| `--minutes N` | 1～480分、既定30分。期限後は操作不可。終わったらクライアントから標準入力を閉じる。 |

**人による確認**：`pdf_preview` が返す `proposal` を指定して `pdf_review` を呼ぶ。
本人が `new-review/<proposal>/preview.pdf` と `review.json` で実物と差分を確認し、
**MCP と別の端末**で次を実行する。番号が出るだけでは承認されない。

```sh
node packages/core/scripts/author-approve.mjs ./new-review/確認する候補名
# この案でよければ、同じコマンドに --approve 表示された16文字 を付けて実行。
```

確認された同一候補にだけ `pdf_commit` を使える。AI から `confirm:true` などで代用できない。
承認は電子署名ではない。原稿・書体・確認用 PDF・差分と承認印を再照合し、変更があれば拒否する。
**確認用コピーは選択外も含む文書全体**。手元の本人だけが読める新規ディレクトリを使い、
不要になった下見は本人が整理する。取り消しはメモリ内だけで、別に保存したファイルを消さない。

## AI・プログラムの操作

まず `pdf_connect({})`。返った `handle`（今回のプロセスだけの識別子）と
`base`（今読んだ版）の両方を、以後のすべての引数に含める。対応する
[クライアントの例](../packages/core/examples/local-author/client.py)はこの二つを管理する。
状態を変える操作は直列。失敗時は `isError` と `issue.code`、`issue.next`、
必要なら `issue.operation`（先頭が0）から、許可を広げずに次の手を決める。

- `pdf_guide` でその範囲での例、`pdf_structure` で名前・種類・枠の一覧（本文なし）を読む。
- `pdf_find {query}` は許可された表示内容の文字一致。表は一致した先頭5セルの行名と列名も返す。
  `pdf_read {id}` で1部品だけ、表では `{id,row,column}` で1セルだけ取得できる。
  `offset` と `limit` の単位は文字列が UTF-16、表が行、リストが項目。`next` があれば続きがある。
  `geometry:true` は組んだ枠の一覧。ページは1始まり、左上からポイント単位。
- `pdf_measure {block,width}` は新しい内容の改ページ前の自然な高さ。原稿が必要。
- `pdf_preview {ops}` は1～100操作をまとめて下見。一つでも不成立なら原稿に反映しない。
  新しい候補は前の候補と区別する。全操作の構文は[型](../packages/core/src/authoring/types.ts)を参照。
  例えば `[{"op":"cell","id":"timetable","row":"start","column":"time","value":"15:20"}]`。
  行名を先に `pdf_read` で確かめる。範囲内の置換にも `id` が必要。
- 原稿がある場合は、実際の編集用 PDF を組んで再び開く。候補には `diff` と `notices`、`needsReview` が付く。
  候補の値は `pdf_read` 等へ `proposal` も付けて確認できる。直接反映を許可しても、
  薄い文字・削除語の別の出現・非表示記述の同期・選択外の組み直し等では人の確認を求める。
  範囲外の原稿自体を書き換える案は、確認では越えられない。
- `pdf_check {proposal,id,fragment:0}` はその部品の1枠を実 PDF から pdf.js で切り出し、
  白以外の画素数、濃淡の幅を返す。画素や画像データは渡さない。印刷品質や読みやすさを保証する数字ではない。
  `proposal` を省くと現在版、`id` を省くと再読込だけ。
- `pdf_discard {proposal}` で候補の破棄。`pdf_review {proposal}` で本人宛の下見を作る。
  `pdf_commit {proposal}` で一括反映。`pdf_history {direction:"undo"}` または `"redo"` で戻す・やり直す。
  新しい `base` を使う。`stale` なら前の操作を送り直さず、最新の版を読み直す。
  下見が残っている間は取消や保存はできない。保存は別操作の `pdf_save`。
  キャンセルや切断で、すでに確定した操作や保存を巻き戻すことはできない。

## 手元に原稿があるときの追加操作

- `pdf_format {id}` はその部品の実効書式と配置。原稿全体の許可があれば ID なしで用紙を読める。
  `pdf_preview` の `{op:"format",id:"lead",fields:{size:16}}` は Studio と同じ操作で、
  ほかの段落と書式を共有していれば指定箇所の分だけ分ける。
- `{op:"duplicate",id:"lead"}` で部品を直後に複製。対象は変更前の部品一つで、目次は除く。
  同じ組でその部品を編集しながら古い値を残すことはできない。
- `pdf_find {query,details:true}` は欄と先頭の位置・件数まで。原稿全体なら `@header`・`@footer` の置換にも使える。
  ID を指定しない全体置換は非表示説明も対象になるため、全文・説明の両方の許可と `all:true` が必要。
- `--image map=/path/map.png` のように起動時に指定した素材だけ、`insert.block.asset` や
  `update.fields.asset` に別名で使える（この例は `map`）。渡した画像の中身を API から見ることはできない。
  既存の代替文や図の説明を読み書きするには `--descriptions` を別に指定。
  既存の説明の変更は手元での確認が必要。ユーザーがすでに与えた文書・部品範囲を広げる指定ではない。
- これらは `--blank`・`--document` 向け。次の JSON だけの受け渡しでは、画面の中にある
  原稿・書体・画像を受け取らないため、手元の原稿が必要な操作は扱わない。

## 画面で選んで頼む

別の画面側で `pdf-editor.proposal/1` の依頼を発行できる場合、
画面が保持する原稿や選択開始位置を渡さず、許可された範囲だけを往復する。
画面側がない場合も原稿を使う方式は独立して動く。

```sh
node --experimental-transform-types packages/core/scripts/author-mcp.mjs \
  --ui request.json --reply new-response.json
```

`--ui` には書体・原稿・直接編集権限・保存権限を付けない。`--reply` を省くと応答そのものを返す。
`pdf_preview` の検査はこの場合、受け取った範囲と見える入力の構文までで
`layoutChecked:false`。返せるのは `pdf_reply {proposal}` で一度だけ。実 PDF や選択外を
受け取っていないため、組版・重なり・影響範囲・期限・版・一度限りの許可を**元の画面**が最終判定する。
依頼ファイルのコピーは防げない。別プロセスで作った返信も含め、元の画面が受け入れるのは1回だけ。
依頼に `mode:apply` がある場合も、許可した画面でのみ直接反映でき、保存はしない。

- `document` は全文、`selection` は選んだ部品。選択内での挿入・移動は選択済みの `after` を指定。
- `range` は選択した文字列だけ。対象の `id` とその文字に完全に一致する `replace` を1件。
  何番目の同じ文字かは元の画面が保持する。`all` は付けない。
- `area` は文字を渡さず、矩形内に `at:{page,x,y,width}` 付きの挿入だけ。高さも収まるかは組んで判定する。
- 本文のほか、見出し、表、リスト、数式を扱う。画像ファイルや画像資源への参照、代替文、非表示の説明は渡さない。
  画像の挿入・差し替え、説明の直接変更、選択先以外での書式名の探索は扱わない。

手元にある依頼と操作の配列で、本当に標準入出力を経由して返信を作るには次を使う。
`ops.json` には `[{"op":"replace","id":"part-2","find":"午前9時","with":"午後3時"}]` などを入れ、
必ず実際に選んだ ID と文字に合わせる。

```sh
python3 -B packages/core/examples/local-author/propose.py request.json ops.json new-response.json
```

## 境界と検査

- 1クライアント・1プロセス・1対象。パスは起動時のみ。文書は64 MiB、各書体32 MiB、入力ファイル合計128 MiB以下。
  下見のファイルは最大8組、PDF 合計128 MiBまで。Linux では出力ディレクトリを開いたまま新規リンクを作る。
  ローカルの通常ファイルとハードリンクが使える場所が必要で、ネットワーク共有や同期フォルダは想定しない。
- 1操作列・画面への応答は各1 MiB、画面からの共有範囲は1,000,000バイト、依頼は5分以内。
  1メッセージは改行を除き1,152 KiB。壊れた UTF-8 や重複したキー、深すぎる JSON、未知の引数を拒否する。
- [MCP 2026-07-28 の版指定](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning)、
  [標準入出力](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio)、
  [ツール](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)、
  [従来の初期化](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)を使用。
  複数のホストへの公開、HTTP、購読、外部処理、AI サービスの接続は提供しない。
- 再現：既定の `pnpm check` に加え、既存のコーパスと qpdf、Poppler を用意し、
  `GATE=1 pnpm --filter @pdf-editor/core test test/author --no-file-parallelism` で文書作成全体を確認できる。
  これは main に載せる際の通し検査と独立監査の代わりではない。
