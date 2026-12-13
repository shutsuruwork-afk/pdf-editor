# 書き足し（core）

元の字を消したり段落を詰めたりせず、今の用紙の指定位置へ書き足す。画面はまだない。
手書き署名は筆跡か画像であり、署名者を証明する機能ではない。白い四角を置いても、下の文字は消えない。

## 使い方

`@pdf-editor/core` の公開入口。次は、左下が (0, 0) の A4 に、用意した書体と画像を使う例。

```ts
import { PdfDocument, rewriteWithAdditions, type PageAddition } from "@pdf-editor/core";

function add(pdf: Uint8Array, font: Uint8Array, picture: Uint8Array) {
  const doc = PdfDocument.load(pdf);
  const items: PageAddition[] = [
    { kind: "text", x: 60, y: 710, size: 16, text: "雨上がりの街", font },
    { kind: "image", x: 60, y: 540, width: 200, height: 140, bytes: picture },
    { kind: "stroke", width: 2, paths: [[[64, 500], [73, 493], [98, 513]]] },
    { kind: "note", x: 330, y: 702, size: 22, contents: "朝の光で撮る", author: "校正" },
    { kind: "highlight", rect: [59, 707, 157, 724], opacity: 0.4 },
    { kind: "square", rect: [55, 535, 265, 685], width: 1.5 },
    { kind: "line", from: [271, 630], to: [310, 660], width: 2, color: [0, 0.4, 0.3] },
    { kind: "ink", paths: [[[320, 650], [332, 657], [338, 653]], [[320, 645], [344, 645]]] },
  ];
  const r = rewriteWithAdditions(doc, [{ page: 0, items }]);
  if (!r.ok) return { saved: false, reason: r.reason, message: r.message };
  const warnings = r.areas.flatMap(a => a.warning ? [a] : []);
  return { saved: true, bytes: r.bytes, warnings };
}
```

- `page` は 0 から。画面上の点ではなく、回転前のページの既定の利用者空間。右が +x、上が +y。
  原点は表示範囲の左下とは限らない。回転・拡大・切り抜きを含む表示変換を逆にかけて渡す。
  矩形は `[左, 下, 右, 上]`。色は RGB で各 0〜1。ペンを離したら次の配列にする。
- 同じページの指定はまとめる。紙に描くものどうし、注釈どうしはそれぞれ指定順。
  `rewriteWithAdditions` は呼び出し前までの編集も含めて `rewrite()` で書いたバイト列を返す。
  成功しても失敗しても、元の文書の編集中の状態を戻す。どれか一つでも断ったら部分的な保存はない。
- 保存前の文書に反映するだけなら `addToPage(doc, page, items)`。成功時だけ文書が変わり、
  `{ok: true, areas}` を返す。その後の保存は `doc.rewrite()`。複数回の操作をまとめて取り消すなら
  呼び出し前の `doc.changeMark()` を記録し、`doc.restoreChanges(mark)` で戻す。
- どちらも `areas` はページ・種類・描画範囲を返す。書いた字の範囲は開始位置や行高の箱ではなく、
  字形の輪郭（制御点を含む）を囲む箱。線幅、丸い端も含めて MediaBox と CropBox の共通部分に収める。

## 本文と注釈の違い

印刷面の `text`・`image`・`stroke` はそれぞれの資源とクリップを持つ Form XObject。
元の描画列から変換・色・クリップ・未完のパスが漏れないようにする。
共有または継承された資源、他のページの内容列、注釈の配列をその場で書き換えない。
もとから閉じた q…Q の並びはさらに包まない。包むだけでインライン画像のまとめ方と補間が変わる読み手がある。
元の壊れた文字命令で後続まで読まれなくなる場合やフォームの再帰呼出しは、元の命令を直さず Form に切り離す。
その際に構造タグの所属を変えてしまう場合や、内容の展開自体が不確かな場合には断る。

注釈には編集可能な座標、UTF-16BE の本文・作成者（指定時）、`/AP /N` の外観を一緒に入れる。
付箋の本文は開いたときに読むもので、印刷面の文字ではない。回転ページでは Poppler が `/Text` の
回転を打ち消し、指定範囲の外にアイコンを描く。そこでは同じ外観とコメントを持つ `/Stamp` を使う。
読み手によって開き方が異なる。蛍光ペンは黒い背景でも消えないよう、通常合成で透かす。

**保存と実際に見えることを区別する。** 注釈は常に本文より上に載り、表示ソフトで隠すこともできる。
既存のスタンプや記入欄を勝手に消したり画像化したりしない。本文と注釈（今回置くものを含む）が重なると、
本文側の `areas[i].warning` に `reason: "annotation-overlap"`、`coverage: "partial" | "full"` と
日本語の `message` を返す。これは注釈の矩形が一部・全部を覆うという意味。透明度や外観を推測しない。
意図した蛍光ペンの重なりでも印が付く。完全に隠れそうなら保存前に利用者に知らせ、位置を選び直す。

## 入力と断る理由

- 字は `x, y` を先頭行の基線の始点として横書き。改行で `lineHeight`（既定は `size × 1.2`）下げる。
  `font` は TrueType 輪郭の書体ファイル。コレクションは `faceIndex`（0 から）。
  同じバイト列オブジェクト・同じ書体の字をまとめ、既存の `subsetTrueType` で部品ごと埋め込む。
  符号点→CID→字形と CID→Unicode を分け、同じ字形でも取り出す文字を区別する。
  字のない書体、編集不可の書体、部分埋め込み不可で分離できない書体は断る。
  単独の部分埋め込み不可の書体は全体を入れる。代用字形、CFF の新規埋め込み、縦組み、
  複雑な文脈に応じた字形選択や行の自動折り返しは行わない。
- 画像は左下と表示幅・高さを指定。PNG はグレー、RGB、色表、透明度・透明色、16 bit、Adam7 に対応。
  色と透明度を離し、透明度をソフトマスクにする。JPEG は 8 bit の DCT（順次・プログレッシブ）、
  グレー・RGB・CMYK。撮影方向・反転は変換行列で反映し、Exif やサムネイルは転記しない。
  画像は 128 MiB 以下。PNG は 2,400 万画素・展開 96 MiB、JPEG は 6,400 万画素まで。
  アニメーションや ICC 色管理は対象外。JPEG の画素復号自体は表示ソフトに任せる。
- `ok: false` のときは `message` に理由、`reason` に分類。`signed` は署名辞書・時刻印・権限を
  署名で付与した文書等。暗号署名の有効性を判定する機能ではない。値のない署名欄だけでは断らない。
  `locked` は暗号解除不可、`permission` は本文・注釈それぞれの変更権限が足りないもの。
  ほかに `page`・`bounds`・`input`・`content`・`image`・`font`・`glyph`・`license`・`rewrite`。

## 検査

```sh
pnpm --filter @pdf-editor/core test test/add
# 固定コーパス取得後。qpdf、pdftoppm、pdftotext、pdf.js の実際の読取結果を見る。
GATE=1 pnpm --filter @pdf-editor/core test test/add.external.gate.test.ts
```

最初の検査では、共有資源・途中で失敗する一括処理・署名・権限・字形・画像・外観も調べる。
二つ目では、ページを4方向に回し、元の変換やクリップが残る用紙へ9種類の印を書く。
印の範囲は書いた側が返す値ではなく検査側で指定し、外側は1画素も違わないこと、
文字ごと、画像の左右ごとに描かれたこと、8通りの撮影方向が正しいことを調べる。
