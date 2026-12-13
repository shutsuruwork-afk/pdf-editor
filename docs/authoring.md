# 白紙から作る文書｜人とプログラムで同じものを直す

[目的と採否](product/document-authoring.md) ・ [書き足しの基盤](add.md) ・ [型定義](../packages/core/src/authoring/types.ts)

ページの座標やPDFの命令列でなく、「最終便の発車時刻を変えて、案内を直す」を1回の変更として渡す。
文書は外に送らない。指示を理解して操作にするAIそのもの・外部との通信は含まない。[製品の作成画面](document-studio.md)でも使える。
手元のプログラム、コマンド、単一タブの操作例から同じ `AuthorSession` を使える。

## 手元で試す

リポジトリ直下。Node 22.15以降（検証は22系）、pnpmはルート指定の版。すでに検査資料を準備してある場合は
書体の取得を省ける。下記の取得は検証用書体を手元に用意するためで、文書は読まない。

```sh
pnpm install --frozen-lockfile
node scripts/fonts.mts fetch
node packages/core/examples/authoring/build.mjs ./author.html
```

出力した新しい HTML をローカルで開く。見本・白紙・編集用PDF・外部画像指定のない原稿JSONから
開始できる。一括操作に JSON の配列を入れるか、文・見出し・式を画面で編集する。
紙面は組版モデルの想像図でなく、保存するPDFを pdf.js で描いたもの。下見と反映を分け、取消とやり直しは1組単位。
書体・ライセンス・描画と組版の処理が1ファイルに入っている。専用の接続や待受ポートは開かない。
これは `apps/web` と別の**動作確認用の画面**であって、一般のPDFをこの画面で編集するものではない。
確認中・未保存時にはページを離れる前の警告を求めるが、ブラウザが必ず出す保証はない。
ダウンロードの完了や OS によるタブの破棄は検知できないので、保存先を確かめる。

画面で「見本」を選んだあと、同じタブで実行する例。下見後は画面の「まとめて反映」で確認する。
`preview` の代わりに `apply` を呼んでもその場で変わる。画面に未反映の入力や別の下見があるときには上書きしない。

```js
const api = window.localAuthor;
const { value: now } = await api.inspect();
const next = await api.preview({
  base: now.revision,
  ops: [
    { op: "replace", id: "intro", find: "朝9時", with: "朝10時" },
    { op: "cell", id: "items", row: "pen", column: "count", value: "3本" },
  ],
});
console.log(next.ok ? next.value.diff : next.issue);
```

`window.localAuthor` から使えるのは `inspect / read / copyText / find / hit / measure / preview / apply /
undo / redo / verify`。すべて Promise で、成功は `{ok:true,value}`、失敗は `{ok:false,issue}`。
ファイルの読み出し・保存は人の操作からだけ。関数を渡した同じタブのコードには文書を読む力がある。
信頼していないコードを実行したり、本番のWebアプリ全体にこの入口を常設したりしない。

## コマンド

新規ディレクトリにだけ出力する。入力原稿・操作・データは UTF-8。作業版PDFは非公開に扱う。
命令はひとつのJSONで結果を返す。失敗時は終了値1、下見・検査は元のファイルを変更しない。

```sh
author() { node --experimental-transform-types packages/core/scripts/author.mjs "$@"; }
cat > draft.json <<'JSON'
{
  "title":"月見港だより",
  "paper":{"header":"{title}","footer":"{page} / {pages}","maxPages":2},
  "styles":{"notice":{"fill":"#eaf4f1","padding":10,"color":"#173830"}},
  "blocks":[
    {"id":"topic","kind":"heading","text":"夏の最終便"},
    {"id":"note","kind":"paragraph","style":"notice","text":"発車は18:20です。"},
    {"id":"grid","kind":"table","columns":[{"id":"station","label":"駅名"},{"id":"time","label":"発車時刻"}],"rows":[]}
  ]
}
JSON
printf 'id,station,time\nlast,月見港,18:20\n' > trips.csv
author create draft.json v1 --rows grid=trips.csv --render
author inspect v1/document.pdf
author find v1/document.pdf 18:20
author inspect v1/document.pdf grid
node - <<'JS'
const base = require("./v1/report.json").revision;
const ops = [
  {op:"replace",id:"note",find:"18:20",with:"18:30"},
  {op:"cell",id:"grid",row:"last",column:"time",value:"18:30"}
];
require("node:fs").writeFileSync("edit.json",JSON.stringify({base,ops}),{flag:"wx"});
JS
author preview v1/document.pdf edit.json review --part note
# 下見と report.json の diff・notices を確認してから：
author apply v1/document.pdf edit.json v2 --expect "$(node -p 'require("./review/report.json").review')"
author check v2/document.pdf proof --part grid
author publish v2/document.pdf public
```

- `revision` は元PDF全体の SHA-256。別の版への操作は `stale` で止まる。
  さらに `--expect` で下見の `review` を指定すれば、操作、CSVから入れた値、書体と画像のハッシュ、
  組んだ結果と差分が異なるときは `review` で止まる。別プロセスは作成時刻とファイルIDを新しくするので
  PDFのバイト一致までは保証しない。下見と**同じバイト**をそのまま反映するには、同じセッションで
  `preview` の直後に同じ内容の `apply` を使う。別の下見を挟むと候補を作り直す。
- `inspect` は一覧・配置・短い見本。個別の構造は `inspect PDF ID`、表をタブ区切りで、式を原本どおりに
  取り出すなら `copy PDF ID`。`find` は内容の部分一致で、同名の識別子を探す操作ではない。
  `measure PDF block.json 幅pt` で配置前の行数と高さがわかる。
- `--render` は実画、`--part ID` は指定領域（外側6ptを含む）のPNGとページ内の字数・不足数を返す。
  下見で `--part` を省けば変更された現存ページだけ、`check` なら全ページ。寸法変更も対象になる。
- `--rows 表名=CSV` は1列目を `id`、以後の見出しを列名として読む。引用符・埋め込み改行に対応し、
  先頭のゼロを残す。作成時は空の表に、変更時は最後に行の入れ替え操作を追加する。
  `--font 名前=TTF` と `--image 名前=ファイル` も繰り返せる。開き直すときに元の画像はいらない。
  埋込済みの画像と同じ名前ではなく、新しい名前で差し替える。
- `infer ordinary.pdf 2` は既存PDFの2ページ目の推定と未確定の切れ目を `source:"inferred",readOnly:true`
  として返す。この番号を作成原稿のIDにしたり、通常のPDFを暗黙に作り直したりしない。

### 何度もやり取りするとき

`author pipe @blank out` または `author pipe v1/document.pdf out`。1行につき1つのJSONを送る。
最初の応答を読んだ後の会話例（`R1` は実際の版に置換）。`seq` は0から、毎回 `revision` は今の確定版。
下見の `target` は候補の版。実際に出力するのは `save` のときだけで、成功すると終わる。

```jsonl
{"action":"find","query":"18:20"}
{"action":"read","id":"note"}
{"action":"preview","base":"R1","ops":[{"op":"replace","find":"18:20","with":"18:30","all":true}],"id":"note"}
{"action":"apply","base":"R1","ops":[{"op":"replace","find":"18:20","with":"18:30","all":true}]}
{"action":"verify"}
{"action":"save","base":"R2"}
```

`R2` は apply の新しい `revision`。追加操作には `undo / redo`（base 必須）、`render`（id 指定のPNGをBase64で返す）、
`copy / hit / measure / inspect` がある。受け取る本文にローカルパスを指定させない。ログや操作をPDFに保存しない。

## 共通APIと原稿

```ts
import { AuthorSession, type AuthorResult } from "@pdf-editor/core";

function use<T>(result: AuthorResult<T>): T {
  if (!result.ok) throw new Error(result.issue.message + " " + result.issue.next);
  return result.value;
}

function example(body: Uint8Array) {
  const s = use(AuthorSession.create({
    blocks: [{ id: "when", kind: "paragraph", text: "18:20 発" }],
  }, { fonts: { body } }));
  const request = { base: s.revision, ops: [
    { op: "replace" as const, id: "when", find: "18:20", with: "18:30" },
  ] };
  const proposal = use(s.preview(request));
  // proposal.pdf をそのまま表示する。警告や差分を確認し、反映しない場合は apply を呼ばない。
  const done = use(s.apply(request));
  if (done.revision !== proposal.revision) throw Error("下見と一致しません。");
  use(s.verify());
  const again = use(AuthorSession.open(s.save(), { fonts: { body } }));
  return use(again.copyText("when"));
}
```

- 座標は左上から右・下、寸法はpt、ページは1始まり。省略時はA4（595.28 × 841.89）、四辺48pt。
  `paper.margin` は数1つ、または上右下左。ヘッダーとフッターに `{page}`、`{pages}`、`{title}` を使える。
  `maxPages` に収まらなければ拒否する。明示的に `minScale` を許したときだけ、流す文や余白を1%刻みで縮め、
  最初に収まる倍率を通知する（0.60以上。固定枠・柱・画像寸法などを勝手に縮めない）。
- `blocks` は読み順。見出し `heading` は level 1〜3、`paragraph` は LF 改行可。箇条書き `list` は
  `items` と任意の `ordered`。表 `table` は列の `id / label / weight / align` と各行の `id / cells` で表す。
  列幅は比。行は分断せず見出しを反復し、空欄もタグを残す。見出しを `contents` が参照し、目次の
  行のページ・リンクとしおりを作り直す。`break` は強制改ページ。
- 画像 `image` は `asset / alt` と必要なら幅・高さ。手元のPNG/JPEGを登録する。
  図形 `shape` は `rectangle / ellipse / line`、高さ必須。全幅でなくしたければ幅を指定する。
  `at:{ page, x, y, width }` を付けると、流れとは別の固定枠になる。高さは中身から測る。
  固定枠は別の枠と重なれない。文字周りの図形の回り込みや自由な重ね合わせではない。
- 式 `equation` の `latex` は原本を保持。四則、ギリシャ文字の一部、上下の添字、分数、平方根などを
  文字と線で組む。例：`"t = \\frac{60d}{v} + t_0"`。TeX全体の処理系ではない。
  マクロ・外部ファイル・任意コードは動かさない。未対応の命令や3pt未満になる一部は拒否する。
- `styles` は名前から書式への対応。body・役割（heading / heading1 / paragraph / table / folio など）・
  部品自身の `style` の順に上書きする。色は #rrggbb、行高はサイズの倍率。
  `measure(block,width)` は指定幅での1回分の高さ（外側の空きと次ページの反復分を除く）を返す。
  組んだ後の実測は `inspect().layout.parts` のページごとの `fragments`。固定位置から部品名を引くなら `hit`。
- 名前を省略した部品には通し番号 `part-N` を割り当てる。明示分も予約し、削除・Undo・再開でも番号を戻さない。
  同じ組の中で削除した名前を再使用できない。任意の明示名には削除履歴を保存しないので、
  別の組から敢えて同じ名前を付けるときは新しい部品であることに注意する。版なしの変更は受け付けない。

## 変更と確認

- `insert` と `move` の `after` は直前の部品名、先頭ならnull。変更は `update`、削除は `remove`。
  `cell` で表名・行名・列名を指定できる。`rows` は入れ替え（`append:true` なら追加）。
  `style` は一か所の変更を利用箇所すべてに反映。`paper` の指定済み項目、`update` の任意項目はnullで解除できる。
  `title` の text もnullで消せる。
- `replace` は正規表現でなく文字列の一致。複数箇所なら `all:true` が必要。
  ID指定ならその部品内だけで、指定なしなら見出し、本文、箇条書き、表の列見出し・セル、説明文、
  数式の原文、`@title`、`@header`、`@footer` の文字まで。`find` もこの単位で探す。
  別セルをつないで探さず、テンプレートの変数・ID・書式名は置換対象にしない。
  数のセルを文字列置換したときだけ文字列になる。数として確定したいときは `cell` に数を渡す。
- `diff` は追加・削除・内容変更・移動・組み直し・対象ページ・設定。部品の変更とページ全体の表示変化を
  分ける。変わった指示が見た目も変えたことまでは保証しない。
- `notices` と失敗時の `issue` は `severity / code / message / next`、対象の名前やページ、枠、操作の添字
  （0始まり）を返す。重なりなら2つの名前を手掛かりに `measure`、移動、幅や紙面の見直しを行い、
  同じ基点からやり直せる。拒否なら全部取り消す。警告は下見できるが確認なしには反映しない。
  例：背景と同じ色の文字は拒否、明暗比3未満の文字は警告。確認は `{acceptWarnings:true}` または
  `--accept-warnings` を明示する。拒否を無効にする指定はない。お知らせは止めない。
- 受理した操作を単位にUndo/Redoする。履歴はセッション内だけ、片方向32組または原稿の見積り16MiBまで。
  `verify` は配置と再生成したPDFのバイトを照合する。絵が意図どおりかの最後の確認は実画で行う。

## 保存・削除の境界

標準タグ、しおり、リンク、画像、文字、埋め込み書体を含む実PDFを作る。編集用は `/PieceInfo` 内に現在の
構造と画像参照、版と次の番号を置く。履歴・以前の値・AIの命令・素材のパスは入れない。署名や暗号を
意図せず壊さないため、この入口ではそれらを編集しない。編集用は現行形式・同じ書体と生成規則で照合できる
ことが必要。PDFを別の道具で上書きしたり、使う書体・組版が変わったりしたら、無理に復元しない。
`publish` は非公開の原稿を落とす。配布版では標準タグとAltも残すが、元の安定IDで再編集はできない。

書き直した版だけを生成し、見えなくなった以前の文字列と同じ値が別の説明・非表示タイトルにあれば、
新しい表現へ同期するか削除する。画像の説明が空になる場合は「画像」とし、見直しを促す。
変更済みの信号を `hidden-cleaned`、別の見える箇所に残る場合は `visible-copy` として変更結果に返す。
参照名や数式に当たり、意味を壊さず取り除けない場合は拒否する。IDや書式名に個人情報を入れない。
比較対象は各欄の元の値、置換語、書き換えた欄の先頭末尾の共通部分を除いた差。短い英数の語境界を尊重し、
例えば「1」を直しても「2021年」は変えず、短い姓が説明にあるときはそこも照合する。
**墨消しや匿名化の保証ではない**。表記揺れ、複数の断片にまたがる一致、画像の中身や外部に保存した原本は
自動処理しない。見せたくない個人情報の有無は別に確認する。

## 検証と残り

```sh
pnpm check
GATE=1 pnpm --filter @pdf-editor/core test test/author
pnpm build
```

作成・変更・配布の実PDFを qpdf、Poppler、pdf.js で読む。入出力は CLI から行い、既存検査・基準は変更しない。
独立した画面例は Chromium でPCとタッチ幅を検査。試したのは水平な日英の組版が中心で、
縦書き・ルビ・複雑な文字の形成・任意の数式・複数人の同時編集・外部AIやMCPの接続・本体の製品画面は
この段階の対象外。一般のPDFをこの構造に変えたとは扱わない。
