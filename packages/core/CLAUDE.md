# packages/core

- 仕様の正本は ISO 32000-2（PDF 2.0）。実装には該当する節番号をコメントで残す。
- 外部ライブラリに頼らない。PDFの理解はすべてここに持つ。
- ブラウザで動く。`src/` で Node.js の機能を使わない（型検査で `src/` には Node の型を与えていない）。
- 保存は2つ。`rewrite()`（アプリの保存）は前の版を残さず、今の版で辿れるオブジェクトだけを同じ番号・同じ値で書き直す。
  編集しなかった部分は、値と描画を変えない。`save()` は増分保存（元のバイト列をそのまま残して追記する）で、署名を保つときに使う。
  どちらも文書（`PdfDocument`）は変えない。
- Flate の圧縮（`src/filters/deflate.ts`）も自作。展開は Node の zlib と自前の inflate の両方で確かめる。
- 入力は壊れている・悪意があるものとして扱う。寛容に読み、無限ループ・スタック溢れ・巨大な確保を起こさない。
- 振る舞いは必ずテストで固定する（`test/`、vitest）。重い検査は `*.gate.test.ts`。
- 独立した実装（qpdf など）で作ったテスト用PDFは `test/fixtures/`（作り方は `make.mjs`）。自作の組み立ては `test/helpers/build.ts`。
- 編集は `setObject`・`createObject` を通す。読んだオブジェクト（辞書の map・配列）を直接書き換えない（保存されず、表示と食い違う）。
- `*.external.gate.test.ts` は独立した実装（qpdf・poppler の pdftoppm）で結果を確かめる。手元で gate を回すにはこの2つ（と poppler-data）と、
  コーパスの命令列の比較に使う pikepdf（`test/tools/requirements.txt`。Python は `PDF_EDITOR_PYTHON`、既定は python3）が要る。
- コンテンツストリーム（`src/content/`）の命令は元のバイト範囲を持つ。範囲だけを読み直しても、書き出して読み直しても
  同じ命令になること（インライン画像の終わりの決め方も、これが崩れないように決めてある）。
- 暗号化辞書（/Encrypt）から辿れるオブジェクトは暗号化されていない（§7.6）。復号せずに読み、編集させない。
- フォントの表（`src/font/data/`）は `scripts/font-data.ts` が固定した元データ（版とハッシュ）から作る。手で直さない。
  元データは `scripts/corpus.sh` が取り、gate が「作り直すと同じ」と「pdf.js の表と食い違わない」を確かめる。
- CJK の定義済みの CMap と文字集合の CID → Unicode（`src/font/data/cjk/`）は `scripts/cmap-data.ts` が Adobe の元データ
  （版とハッシュ）から作る。手で直さない。大きいので使う分だけ読み込む：文書を開いたら `predefinedResources(doc)` を
  `loadPredefined()` で待ってから字を読む（読み込んでいない表は `problems` に残る）。gate が元データの全対応を引き直し
  （`cjk-data.gate.test.ts`）、pdf.js・poppler（poppler-data）と字を1つずつ突き合わせる（`cjk.external.gate.test.ts`、
  基準は `test/corpus/cjk.tsv`）。
- 双方向の文字の表（`src/text/data/bidi.ts`：字の類・対の括弧・鏡に映る字）は `scripts/bidi-data.ts` が Unicode の元データ
  （版とハッシュ）から作る。手で直さない。規則（`src/text/bidi.ts`、UAX #9）は、gate が Unicode の適合テストの全件で
  確かめる（`bidi.gate.test.ts`。元データと適合テストは `scripts/corpus.sh` が取る）。
- フォントのライセンスの印（`src/font/license.ts`）は守る。印がなければ制限なし。「表示・印刷のみ」「埋め込み禁止」の
  フォントを含む文書は編集させない。字の取り寄せ先には「制限なし」「編集可」のものだけを使う（docs/decisions.md）。
- CFF の字形は `src/font/type2.ts` で実行する（輪郭・送り幅・サブルーチンの展開）。gate がコーパスの全グリフを
  fontTools と比べる。CFF への書き足しは `src/font/cff-write.ts`（前からのものはバイト列のまま、位置の数だけ書き直す）。
  Type 1 は `src/font/type1-charstring.ts` で実行し（gate が fontTools と比べる）、`src/font/type1-write.ts` で書き足す
  （暗号を解いた CharStrings に足して、元の書き方で暗号化し直す。平文・終わりの部分・前からの charstring はそのまま）。
  足す字形の単位は FontMatrix の縦の倍率から決める（`designEm`）：傾き・横の倍率は書体の行列がほかの字と同じにかける。
- 似た書体（`src/font/similar.ts`）は、元の書体の字を手本に、形の違いを測って選び・合わせる（名前で決めない）。
  可変フォントは `src/font/variation.ts`（gate が fontTools と比べる）。同梱の書体は `scripts/fonts.mts`（OFL のみ）。
- 形式の違う書体からの字形は `src/font/outline.ts` の GlyphOutline（描かれる位置の輪郭・送り幅・em・向き）を介して写す。
  3次 → 2次の誤差は式で決まる（標本で測らない）。TrueType の字形は描かれる位置（左の余白に左端を合わせる。FreeType と同じ）
  で扱う：glyf の座標のままの輪郭（trueTypeRawPath）は fontTools との突き合わせにだけ使う。
- 書体に字形を足す（`src/edit/supplement.ts`）ときは、文書で描かれているコードの意味を1つも変えない。書いたら読み直して
  確かめ、合わなければ書かない。足した字形は、独立した実装（poppler の描画・fontTools）で取り寄せ元と同じことを確かめる。
  TrueType のコードからグリフへの引き方は表示するソフトごとに違うので、poppler と pdf.js の規則（`src/font/viewers.ts`。
  それぞれのソースから写したもの）でも、前からのコードのグリフが変わらず、足したコードが足したグリフに着くことを確かめる。
  cmap の表は増やさない（表が増えると、ソフトが前からの字まで別の表で引く）。既存の字で打つときも、こちらの読み取りと
  両方の規則が同じグリフを引くコードだけを使う（`PdfFont.drawnAlike`）。規則の写しは gate が実際の描画と突き合わせる
  （`viewers.external.gate.test.ts`。pdf.js は Node の中で描く：`test/tools/pdfjs_render.mjs`）。
- フォントで読めなかったこと・推測したことは例外にせず `problems` に残す（コーパスの基準に書体ごとの数が残る）。
- 埋め込みフォントのプログラム（`src/font/{sfnt,cff,type1}.ts`）は、宣言（FontFile の鍵・/Subtype）より中身で形式を
  見分ける。gate がコーパスの全プログラムの読み取りを fontTools（`test/tools/font_dump.py`）と比べ、食い違えば失敗。
  fontTools の流儀の違い（重なるグリフ名に ".1" を足すなど）は `test/helpers/font-compare.ts` で戻してから比べる。
- 文字の抽出（`src/text/`）は、ページの字をすべて、コンテンツストリームの順に返す（ページの外の字も、見えない字も）。
  何を見せるか・どう並べるかは使う側が決める。各字は元の命令と文字列の中のバイトを `source` に持つ（Phase 2 の書き戻し）。
  印つきコンテンツ（§14.6。フォームの中の字は呼んだ側の印も）を `marks` に持ち、構造（§14.7）とは MCID で結ぶ。
- 抽出は、塗った・線を引いた経路（§8.5）も `shapes` に返す（ユーザー空間の線分・色・太さ・切り抜きの範囲・
  どの注釈の外観か・字の形で切り抜かれているか）。罫線（`src/text/rules.ts`）は、そこから「見えている」線と面の
  境目だけを求める（描かれていても見えないものは返さない）。
- 行・段落の推定（`src/text/layout.ts`）は、字の位置・大きさ・コンテンツの順と、罫線と、文の続き方（行の終わりと
  始まりの字）から決める（構造タグには頼らない：多くのPDFにはなく、あっても正しいとは限らない）。図形を渡さなければ
  字だけで決める。使う側（編集・検査）は `shapes` を渡す。行は見えている並びで決める：欄の境目（広い隙間・
  ほかの行の始まりとそろう隙間）では、続けて描いた字も別の行。項目の番号は、後ろの文と同じ行（書式の行を除く）。上下に隣り合う2行ごとの判断を理由と一緒に返し
  （`breaks`）、判断の元が弱い所には「どちらとも言える」の印（`open`）を付ける。別の読み方は `rebreakText`
  （推定し直さず、変えた切れ目だけが変わる）。行の文字列（`text`）は読む順：右から左の文字は、見える並びから
  双方向の規則の逆をたどって並べ直す（`bidi.ts` の `readingOrder`。規則どおりに並べると見える並びになることを確かめる）。
  右から左に読む行（`rtl`）は、鏡に映して左から右の行と同じ規則に通す：右始まり用の規則を別に書かない（規則を
  足すときは、行の向きの位置と `Glyph.order` だけで書けば、どちらの向きにも効く）。`chars`・`start`・`end` は
  見えている向きのまま。正解は3つで、どれも gate が確かめる：見ている人の読み取り
  （コーパスのページの画を読み手が書き起こしたもの。`test/corpus/reading/`・`layout-reading.gate.test.ts`、基準
  `test/corpus/layout-reading.tsv`。作り方は `test/reading/CLAUDE.md`）、Chromium で HTML から作った構造タグ付きのPDF
  （`test/fixtures/layout/`。作り方は `make.mjs`、正解はブラウザの組版から取った JSON。合わない文書も、結果を
  `results.tsv` に基準として残す）、コーパスの構造タグの段落（`test/helpers/structure.ts`・`layout-corpus.gate.test.ts`、
  基準 `test/corpus/layout.tsv`）。規則を足すときは3つの数を見る。1つの文書に合わせ込まない（コーパスのタグの段落の
  半分は IRS の書式1つ）。経緯・食い違いの見立て・研究の課題は `docs/layout.md`。
- 抽出は gate でコーパスの全ページを pdf.js（getTextContent）・poppler（pdftotext -raw）と比べる
  （`test/helpers/text-compare.ts`）。比べる前に、各実装の決まり（どの字を捨てるか・並べ替えるか）をこちらの側で
  まねる。実装の癖で合わないページは、別の実装がこちらと合うことを確かめてから基準に残す。
- 実在のPDFのコーパス（pdf.js のテスト用PDF）は `scripts/corpus.sh` で `.corpus/` に取る（git の管理外）。検査は
  `test/helpers/corpus.ts`、ファイルごとの結果の基準は `test/corpus/*.tsv`。結果が変わったら（改善でも）基準を更新し、
  差分をコミットで見せる。
- ストリームの展開は、形式に合わないデータ（Flate の途中の誤りなど）を例外にせず `notes` に残す。データの終わりが
  切れているだけなら残さない（どの実装も同じところまで読む）。抽出はこれを内容ごとの `guessed` として持つ。
- 編集（`src/edit/`）。書き戻し（`patch.ts`）は、文字を描く命令（Tj・TJ・'・"）のあった場所だけを書き換える。その外の
  命令を足さない・動かさない・書き直さない。ペンの送りは抽出と同じ関数（`glyphAdvance`・`adjustAdvance`）で計算する
  （式を二重に持たない。変えない字の位置が1ビットも変わらないのは、同じ計算だから）。
  別の状態の字（書体・大きさ・色・立ち上がり…）や別の行の字を描くときは、その場所で状態を設定して描き、置き換えた
  範囲の終わりまでに必ず戻す。別のベースラインへは、行の行列が相対の命令（Td・T*…）で決まる所では立ち上がり（Ts）で
  行き、行の行列に触らない（置いて戻すと、後ろの字が最後の桁で動く）。Tm・BT で決まる所だけ、Tm を置いて戻す。
- 段落の編集（`paragraph.ts`、入口は `PageEditor.edit`・`erase`）。段落の文を「字・隙間・行の切れ目・段落の切れ目」の
  列として編集し、行に詰め直す。守ること：1字ずつ打っても、まとめて入れても、同じ組みになる（行の切れ目の意味は
  読んだときに決め、字間・語の間・行の高さを、行にどの字があるかで変わる量から決めない）。動かさない行は命令も
  位置も元のまま。組み直せない段落（`ReflowProblem`）は、行の中の編集（`planLineEdit`）に切り替える。理由を足したら、
  画面の文言も足す。次の語が入るのに折った切れ目は、作者が選んだもの（必ず守る）。両端ぞろえの段落では、組みが
  行の見た目で選んだもの：その行の語の間が、段落でいちばん広げた行（`loose`）より広くならない間だけ守る。
- 組んだ段落は、`DocumentEditor` が字の番号で覚える（`Reading.composed`：行ごとの字・組みの形・選んだ切れ目・広げ方・
  足した行・行の中に溶けた「組みが選んだ切れ目」・ベースライン・隙間の場所）。読み直すたびに推定へ当て直す
  （`relineText`・`withGaps`）：推定が組んだ後の行を別に読んでも、直している段落は組んだとおりに読む。組みで決めた
  量を、次の編集で行から読み直す作りにしない（読み直した値は、打つ順で変わる）。文書に残らない判断（行の中に
  溶けた切れ目など）も、覚えに持つ。覚えは取り消しと一緒に戻る。
- 編集1つで、文書の版（`revision`）は1つ進む。編集の結果（`EditResult`）は、キャレットの行と位置（`position`）、
  字が残らなかったか（`emptied`）、終わりに続く空の段落の数（`open`）、足した行の重なり（`overlap`）を返す。
  画面は、これを読むだけで、行や段落を自分で数え直さない。
- 文書への反映は `DocumentEditor`（`editor.ts`）を通す：共有された内容（複数ページが使うストリーム・フォーム）は
  触ったページの道筋だけを複製し、書き戻すたびに読み直して確かめ、合わなければ元に戻して `EditError`。
  `patchContent` の結果を自分で `setObject` しない。
- 編集させない行は `LineLock`（`line.ts`）に理由つきで持つ。理由を足したら、画面の文言（`apps/web/src/edit/session.ts`）も足す。
  新しく書ける字は「字形があり（`font/presence.ts`）、字幅が辞書にある」ものだけ。書けない字が1つでもあれば、何も変えずに断る。
- 空白の字のない書体の空白は、隙間（次の字の位置）として書く。行の終わりの隙間・並んだ隙間は文書に書けないので、
  `DocumentEditor` が次の編集まで覚えて行の要素として見せる（`hold`・`withHeld`）。文書と行の要素が食い違うのは、
  これと、組んだ段落の覚えだけ。
- 編集の検査：単体は `test/edit.test.ts`。gate はコーパスの各ファイルで行を編集し、読み直した字・取り消し・
  poppler の描画（行の帯の外は1画素も変わらない。入れた字に何かが描かれる）・qpdf の判定を確かめる
  （`test/helpers/edit-corpus.ts`、基準 `test/corpus/edit-N.tsv`）。入れた字が描かれない例外（`NO_INK`）は、
  字の側の理由でないと確かめたものだけを、理由を書いて足す。
- 段落の編集の検査：単体は `test/paragraph.test.ts`。gate はコーパスの各ファイルの段落に語を入れ（まとめて・1字ずつ・
  消す）、読み直した文、打つ順によらない字の位置、取り消し、段落の外の描画を確かめる（`test/helpers/reflow-corpus.ts`、
  基準 `test/corpus/reflow-N.tsv`）。失敗を調べるときは、まず「どの量が、打つ順で変わったか」を見る。
- 基準（`test/corpus/*.tsv`）に、機械に入っている書体で変わる結果を入れない。埋め込まれていない書体の字は、poppler が
  代わりの書体で描く（描かれるかどうかは手元と CI で違う）。同じ機械での前後の比較は、どの書体でもよい。
