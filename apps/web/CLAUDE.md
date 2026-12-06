# apps/web

- PDFのロジックは書かない。`packages/` に置き、ここは表示と操作だけ。
- ユーザーのファイルはブラウザの中だけで処理し、外部に送らない。
- 画面の仕様は `docs/product/` に従う。そこにない判断をしたら `docs/decisions.md` に記録する。

## ページの表示
- 画面は `doc.rewrite()`（保存と同じ、前の版を残さない書き直し）が返したバイト列を描く（見えているもの＝保存されるもの）。
- 描画は当面 pdf.js に任せ、`src/view/pdfjs.ts` の中に閉じ込める。pdf.js は描くことだけに使い、文書の読み書きには使わない。
- ページの並びは core のページ木が正。pdf.js のページとは、ページのオブジェクト（番号）で突き合わせる。
- pdf.js が読む補助データ（CMap・標準書体・wasm）と使用許諾は、`vite.config.ts` が配信先の `pdfjs/` に置く。

## 編集
- 文書を変えるのは core の `DocumentEditor` だけ。画面の側の状態（キャレット・選択・知らせ・保存したか）は
  `src/edit/session.ts` の `EditSession`（React の外の store）が持つ。
- キャレット・選択・入力は、ページの上に重ねた層（`src/edit/PageOverlay.tsx`）。ページの画には手を入れない。
  座標は `PageGeometry.toView`（ユーザー空間 → ページの枠の CSS px。ページの回転を含む）で移す。
- 入力は、キャレットの位置に置いた見えない入力欄（`.edit-input`）で受ける。IME の変換中の字は、確定まで文書に入れない。
- 字の出し入れは、どれも `PageEditor.edit`・`erase`（段落の編集）に渡す。行をまたぐ選択・改行・段落をつなぐのも
  同じ入口。折り返しや行の数を、画面の側で決めない：編集の後のキャレットは、結果の `position` を使う。
  写す文字列は `PageEditor.textBetween`。
- 行が増えたときの知らせは、結果の `overlap`（下のものに重なった。送れなかった理由 `held` を添える）と `outside`
  （ページの外に出た）のときだけ。`held` だけでは知らせない（後ろを送りきれなくても、空いた所に収まっている）。
- 文書に書けないものは、`EditSession` が次の入力まで覚える：段落の終わりの改行（空の段落。`open`）と、字を
  すべて消した段落・行の場所（`emptied`。続けて打った字は、消した編集を取り消して、範囲を置き換えて入れる）。
  このときのキャレットは、字のない所に描く（`Ghost`）。取り消し・やり直しの単位と一緒に戻す。
- 編集のたびに文書の版（`revision`）が進む。`main[data-revision]` と、各ページの `data-rendered-revision`
  （その版を描き終えた）を、検査が待つのに使う。
- 開く・保存は `src/save.ts`（File System Access API。なければ `<input type="file">` とダウンロード）。
- 書体に字形のない字が断られ、core が字形を足せる書体の名前（`wantedFonts`）を返したら、パソコンのフォントを
  Local Font Access（`queryLocalFonts`。許可はブラウザが求めるだけで、画面からは改めて確かめない）で探し、名前の合う
  ものを `addFontSource` で渡してやり直す。同じ名前では1度だけ探す。同じ書体か（版）を確かめるのは core。
  フォントのデータは画面の中だけで使い、外に送らない。検査は `queryLocalFonts` を差し込んで行う。
- 同じ書体が見つからなければ、似た書体で補う（`edit(..., { similar: true })`。切り替えは道具の行、既定は補う、
  ブラウザに覚える）。core が `wantedSimilar` を返したら、その id の同梱の書体を配信先の `fonts/` から読んで
  `addSimilarFont` で渡し、やり直す。補ったら小さく知らせる（`Notice.tone = "info"`）。同梱の書体の目録は
  `src/edit/similar-fonts.json`（gate の `similar-fonts` が書体から作ったものと同じか確かめる）。書体のファイルは
  `vite.config.ts` が `scripts/fonts.mts` の置き場所から配信先に置く（ライセンスの OFL.txt も）。

## 即時の映し
- 打った字は、pdf.js の描き直しを待たずに見せる（`src/edit/echo.ts`。経緯は `docs/decisions.md`）：ページの画の写し
  （映しの当たる範囲だけの canvas）に、編集の順に「前の版の行の字形を、その行の背景の色で消す → 後ろへ送った
  かたまりを、画のまま移す」を当て、その上に、形の変わった行の字形（core の輪郭）を SVG で描く。描き直しが届けば
  消える。確かに描けないとき（字形の分からない書体・背景が一色でない行・傾いたかたまり…）は描かずに待つ。
- 何を消し・移し・描くかは `EditSession` が持つ（`Echo`）。行と操作に版を持ち、ページの画が届いた版
  （`PageGeometry.rendered`）に足りない分だけを当てる。送ったかたまりは core の `EditResult.moved` をそのまま使う
  （行を自分で数え直さない）。編集の前後の行の対は、位置を数で比べる（丸めた文字列で比べない）。
- 描き直しは、映しがあれば打つ手が止まってから（`ECHO_WAIT`）。pdf.js は字を輪郭で塗る（`disableFontFace`）ので、
  映しと同じに見える。重ねた層は `overflow: clip`（送れない。送れると、ページの画とずれる）。
- キャレットを置いたページの前後2ページは、手の空いたときに先に読んでおく（後ろを送るとき、core が柱・ページ番号を
  見分けるのに読む。打ってから読むと、最初の1回だけ待たせる）。

## 快適さ
- 時間のかかる処理には印（`src/perf.ts` の `timed`。User Timing の measure：edit・echo・rewrite・pdfjs-open・
  page-render）を付ける。`test/comfort.gate.test.ts` が実在のPDFで、開くまで・打ってから画面に出るまで・画面が
  固まった時間と、その内訳を測り、予算と比べる（CI では作業の要約に表を出す）。行を足して後ろを送る改行も、
  同じに測る（映しが出ること・描き直しと同じに見えること）。目標は、打った字が 0.1 秒以内に見え、画面が
  0.05 秒以上固まらないこと。

## 検査
- 画面の検査は `test/*.gate.test.ts`（gate だけ。表示は `view`、編集は `edit`。共通の道具は `test/helpers/app.ts`）。本番と同じ `/pdf-editor/` 配下にビルドし、Chromium（Playwright）で開いて
  画素まで確かめる。配信元以外への通信・GET 以外の通信・読み込みの失敗・エラーは、それだけで失敗にする。
- `playwright` の版は、CI と手元のブラウザに合わせて固定している。上げるときは `promote.yml` の導入と合わせて確かめる。
