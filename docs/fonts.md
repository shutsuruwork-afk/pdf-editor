# Phase 3 書体：元の書体にない字を補う

`docs/plan.md` のロードマップの Phase 3 の各項目の、作り方・検証・数字の記録。plan.md には1行の要約を置き、ここに詳しく書く。

- [x] フォントのライセンスの印（fsType）を守る：「表示・印刷のみ」「埋め込み禁止」のフォントの字の行は直させず、その
      フォントには字形を足さない（2026-12-08 から。前は文書全体を読むだけにしていた：docs/decisions.md）
      印は OpenType の OS/2 の fsType と、それを写した CFF（Top DICT の PostScript）・Type 1（FontInfo）の /FSType から読む
      （`src/font/license.ts`。gate でコーパスの全プログラムの印を fontTools と比べる）。文書から辿れるフォント記述子を
      すべて見て、該当するものがあれば開いたときにフォントの名前を知らせ、そのフォントの字を含む行をロックする（"license"。
      フォントごとの印は `PdfFont.permission`）。コーパスでは 23 ファイルが
      該当する。文書全体を読むだけにしていたころは、その分の編集が検査の基準から抜けていた（行ごとにしてから、3 ファイル
      の編集と組み直しが検査に戻った）。
- [x] 元のフォントにない字形の補完（TrueType）：元のフォントのプログラムに字を書き足す
      `src/font/truetype-write.ts`：glyf・loca・hmtx・hhea・maxp・post・cmap・head を書き直し、前からの字形のバイト列・
      位置・送り幅は変えない（足した字形は末尾。字形を整える命令は除く。hdmx・LTSH・DSIG は除く）。
      `src/edit/supplement.ts`：単純フォント（名前で引くもの・記号のフォント）と CIDFontType2（Identity-H・V、
      CIDToGIDMap・CIDSet）。使うコードは文書のどこでも描かれていないもの（32 は使わない）。書いたら読み直し、
      描かれているコードの意味（字・字幅・字形・幅が書いてあるか）がすべて同じで、描かれていないコードが違う幅で
      書けるようにならないことを確かめる。プログラム・記述子は新しいオブジェクトにする（共有されていてもよいように）。
      編集では、書体にない字があれば足してから書き換え、足すことと書き換えを1つの取り消しの単位にする。
- [x] 同：CFF（FontFile3 の Type1C を使う単純フォント・CIDFontType0C を使う CIDFontType0、Identity）
      `src/font/type2.ts`：Type 2 の charstring を実行し、輪郭・送り幅と、サブルーチンを展開した charstring（ヒントは残す）を
      作る。gate（`cff-outlines.external.gate.test.ts`）で、コーパスのすべての CFF のすべてのグリフの輪郭と送り幅が fontTools
      と同じ。展開した charstring を実行し直しても同じ。
      `src/font/cff-write.ts`：CFF に字形を書き足す。前からのグリフ・サブルーチン・DICT の項目はバイト列のまま写し、位置を
      指す数と、文字集合・FDSelect だけを書き直す。gate で、コーパスのすべての CFF に写しを1つ書き足し、前からのグリフが
      1つも変わらず、足したグリフが写したグリフと同じで、fontTools もそう読むことを確かめる（足せないのは、グリフの数が
      上限 65535 のフォントだけ）。
      書体のプログラムに字形がすでにあり、辞書が字幅・コードを持たないだけのとき（ほかのフォントの辞書とプログラムを
      共有するなど）は、字形を書き足さずに、その字形に着くコードと字幅・Unicode を足す。
      CFF の兄弟の版：FontMatrix と version が同じで、共通の字の輪郭と送り幅が同じもの。共通の字がなければ、版の手がかり
      （Top DICT の数・Private DICT のヒントの値）が同じもの。
      コーパスの検証（`supplement-corpus`）：77 回のうち 63 回足せた（MinionPro・LatinModernMath・STIX・タイ語・SimSun・
      MingLiU など。どれも poppler の描画が兄弟の字と1画素も同じ、ほかは変わらない、fontTools と合う、取り消すと元の
      バイト列）。断った 14 回は、同じ名前の別の版・太さの書体。
- [x] 同：Type 1（FontFile。TeX の論文に多い）
      `src/font/type1-charstring.ts`：Type 1 の charstring を実行する（サブルーチン、OtherSubrs の flex、ヒントの差し替えは
      飛ばす、seac で2字を重ねる（アクセントのずれは adx + sbx − asb）、知らない命令は飛ばす）。gate
      （`type1-outlines.external.gate.test.ts`）で、fontTools が読めるコーパスのすべての Type 1 のすべてのグリフの輪郭と
      送り幅が fontTools と同じ。CharStrings の空の名前（"/"）も読む。
      `src/font/type1-write.ts`：暗号（eexec）を解いた中身の CharStrings の終わりに足し、元の書き方（RD・ND の言葉、lenIV）
      で暗号化し直す。平文の部分・終わりの部分・前からの charstring とサブルーチンはバイト列のまま。/Length1・2・3 を
      書き直す。輪郭は3次・整数の座標・外側を反時計回りで、ヒントなし。
      単位：FontMatrix の縦の倍率で em を決め（`designEm`）、傾き・横の倍率は書体の行列がほかの字と同じに新しい字にも
      かける（斜体を傾けて作った書体・横に縮めた書体。コーパスの 97 の Type 1 のうち 4。CFF も同じにした）。字を回す・
      裏返す行列は断る（コーパスに 1）。新しい字の幅（/Widths）は行列の横の倍率から。
      gate（`cross-format`）：コーパスの Type 1 に TrueType の字形を書き足して、前からのグリフは変わらず、形は丸めの内、
      poppler が描く字のインクは、輪郭に同じ行列をかけて塗ったものと上下左右の端が1画素以内。fontTools が足した
      プログラムを読めてこちらと合う（元のプログラムを fontTools が読めない 9 を除く。どれも poppler の描画は合う）。
      同じ書体の判定：Type 1 どうしは共通の字の輪郭が同じもの。形式をまたぐときは、ほかと同じ（名前と形）。
      実在の PDF での検証（`supplement-corpus` の似た書体の検査、基準 `test/corpus/supplement-similar.tsv`）：ファイルごとに
      行の書体を1つ選び、その書体にない英字・数字を似た書体から足す。Type 1 は試した 30 回すべて足せた（TrueType 106、
      CFF 51）。どれも行の外の描画が変わらない・qpdf の判定が悪くならない・fontTools が読めてこちらと合う（Type 1 は
      全グリフの輪郭も。元のプログラムを fontTools が読めない 3 を除く）・取り消すと元のバイト列。コーパスには同じ書体の
      Type 1 を2つ埋め込んだ文書がないので、兄弟からの写しは単体テストで確かめる。
      fontTools との突き合わせの道具は、/Type を書いていないフォント記述子（古い pdfTeX の出力）も見るようにした（前は
      見落とし、その Type 1 は突き合わせから漏れていた）。
- [x] 同：OpenType。合成フォントの CIDFontType0（CIDFontType0C と名乗るものも）は 2026-12-11。単純フォントは
      名前で引く CFF（OTTO）と glyf（FontFile3 の OpenType も）。足すコードの名前を /Differences に明記し、
      poppler・pdf.js・PDFium で同じ字形に着くかも見る（`namedOpenTypeGlyphs`。docs/decisions.md 2026-12-13）。
      コーパスで単純な OTTO は 5 辞書、4 プログラム。表示・印刷のみの issue7598 は断る。残る 4 辞書
      （annotation-choice-widget・annotation-text-widget・issue14130・issue215）には Arimo の字形を足せ、fontTools と
      輪郭・寸法が合い、3 ソフトで先頭ページの画が 1 画素も変わらず、足した字のインクの端が取り寄せ元と 1 画素以内。
      フォームなど元の行を編集できない文書もあるので、直接書体に足した検査（`font-formats.external.gate.test.ts`）。
      issue215 では行の編集からも確認。/CIDFontType2 と名乗る OTTO は別（未対応）。
- [x] 同：Type 3（2026-12-13）。/Encoding の名前と /CharProcs の命令、字幅と /ToUnicode を一緒に足す。
      画面は PC 内で同名の書体を探せない場合も、許可されていれば元の字から同梱の書体を探す。
      書体名がない issue5039 で、入力・保存・取り消しと、補わない設定の検査（`apps/web/test/type3.gate.test.ts`）。
      画像マスクも似た書体を探す手本に使える。自分の部品にするのは、色・資源に依らない輪郭だけ。単位・上の向き・
      空きコードと範囲の扱いは docs/decisions.md。コーパスの 75 辞書で、書けない英数字などを 1 字選んだ。
      同梱の書体から行の編集で補えたのは 12 辞書。手本がない・行がない・編集できない場合も含め、Arimo の字形を直接
      足せたのは 63 辞書（32 文書）。断ったのは範囲が不確か 9、空きなし 2、平行移動 1。
      63 辞書の足した字を poppler・pdf.js・PDFium で描くと、輪郭を塗ったものと上下左右の端が 1 画素以内。前からの
      ページの画（使ったページ、なければ先頭ページ。辞書ごとに数えて 75）は、それぞれ 69・74・75 件で完全一致。
      残りは issue19634（6 辞書）が元から poppler で描くたびに異なり、type3_glyph_error は pdf.js が元から描けず、
      一致と数えない。poppler の文字は 75 件一致。代表 6 辞書、入力と取り消し、/FontBBox の反例を
      `font-formats.external.gate.test.ts` に置いた。Type 3 は PDF の命令なので fontTools での照合は取り寄せ元のみ。
      画が変わらなくても、前からの字をコピーできないことがある。上の 75 件で、書き足し前の本文を
      pdf.js で取り出した結果との一致は 70 → 75 件（issue20319_2、issue3188、type3_advance、
      type3_d0_alpha、type3_glyph_error）。poppler も 75 件を維持。5 例と、題名への入力・保存・
      取り消し・やり直しを `type3-reading.external.gate.test.ts` に置いた。
      PDFium の取り出す文字にも変化がある。上の初めの 4 件で、対応不明のままコードの値を返した 35 字と、
      空白に紛れた 1 字が元の字の位置・名前と一致した。最後の 1 件は PDFium では前後とも文字を取り出せない。
      一括で 2 字足す場合と、1 字足して保存し、開き直してから 2 字目を足す場合も比較。取り寄せ元を
      固定した 63 辞書で、各ソフト（poppler・pdf.js・PDFium）で画の違う辞書が 23 → 0 件。
      元の紙面とは別に、同じ大きさと位置で足した 2 字を描いて比べた。書体の自動選択では Arimo だけを
      渡して 2 字とも揃う 13 辞書のうち、幅か輪郭が異なるものが 8 → 0 件。残る 50 辞書はどちらの
      版でも手本や取り寄せ元が足りず、成功に数えない。再発テストは `type3-units*.test.ts`。
- [x] 同：Identity でない CMap の合成フォント（2026-12-13）。文字列に書くコード・CID・グリフ番号を別々に
      割り当てる。縦書き、可変長のコード、名前で引く CFF も含む。共有する子フォント・表を直接は変えない。
      定義済みの CMap は、読み込んだ表の対応をそのまま使えるときだけ。文字の区切りや前の対応を保てないとき、
      用意した上限では空きや対応を確かめられないときは断る（`src/edit/composite-codes.ts`）。
      コーパスの埋め込み 16 辞書のうち、直接補えた 12 辞書を `font-formats.external.gate.test.ts` で検査。
      fontTools と輪郭・寸法が合い、poppler・pdf.js・PDFium で前のページの画は全画素一致、足した字のインクの
      端は 1 画素以内、poppler と pdf.js で足した字を読み取れた。元の文字の読み取りは 10 辞書で不変。
      残る perf_text_cmap_mixed の横・縦は、/ToUnicode がなく、poppler は CID、pdf.js はコードを文字としていた。
      補った後は、元の書体の cmap で同じ字形を指す文字になることを全字（空白を除く）で、他の位置は不変を確かめた。
      行末に実際に打てる行がある 10 辞書でも補えた。うち issue9534_reduced の Q は元の字形をそのまま使えた。
      断った 4 辞書は表示・印刷のみ 3 と、/Encoding が CID を一つも書かず bfchar だけの bug920426。
- [x] 字の取り寄せ先：同じ文書の同じ書体の別の埋め込み（`src/edit/sources.ts`）
      同じ書体とみなすのは、名前・unitsPerEm・head の版と日時が同じで、どちらにもある字の輪郭と送り幅がすべて同じもの
      （コーパスには、同じ名前で太さ・傾きの違うもの、版の違うものがある）。字形は、表示するソフトがそのコードで描く
      グリフから取る（PdfFont.trueType）。
      検証（gate、`supplement-corpus.external.gate.test.ts`、基準 `test/corpus/supplement.tsv`）：同じ書体を TrueType で
      2つ以上埋め込んだ文書で、兄弟にあって行の書体にない字を入れる。52 回のうち 40 回足せて、どれも：足した字形だけを
      描くと兄弟の字と poppler の描画が1画素も違わない・行の帯の外の描画が変わらない・qpdf の判定が悪くならない・
      fontTools が足したプログラムを読めてこちらの読み取りと合う・取り消すと元のバイト列。足せなかった 12 回は、同じ
      名前の書体が別の版か別の太さ・傾き。
- [x] 字の取り寄せ先：パソコンのフォント（Local Font Access。Chromium 系のブラウザ）
      画面は、断られた字の書体の名前で `queryLocalFonts` を引き（PostScript の名前、なければ英数字だけの名前で比べる）、
      見つかったフォントのファイルを core に渡してやり直す。core は名前を信じず、版の印（head の版・日時と
      unitsPerEm）が同じで、共通の字の輪郭と送り幅が同じものだけを使う（PDF の書体の名前は Shift_JIS のバイト列の
      こともある）。TrueType Collection の中のフォントも。ライセンスの印が埋め込みと編集を許さないもの
      （表示・印刷のみ・埋め込み禁止・部分の埋め込み禁止・画像のみ）は使わない。字形を足すことと書き換えは、取り消しの
      1つの単位（文書の版は2つ進む）。
      CFF の輪郭のフォント（OpenType の .otf）も使う（下の、形式をまたいだ写し）。
- [x] 形式をまたいだ字形の写し：TrueType の2次曲線 ⇄ CFF の3次曲線（`src/font/outline.ts`）
      2次 → 3次は同じ曲線を3次で（制御点は 2/3 の位置。Type 2 の charstring には座標を整数に丸めて書く）。3次 → 2次は近似：
      3次を等分し、それぞれを2次1本（制御点 (3(b+c)−(a+d))/4）で。そのときの差はちょうど D·t(t−½)(t−1)（D は3次の
      3階差分）なので、差の最大 |D|·√3/36 が許容（1/2000 em。12pt を 400% で見て 0.03 画素）以下になる最少の等分に
      する（標本で測ると、許容を 1% 越えるところを見落とした）。コーパスの CFF の 160 万本の3次は、平均 1.86 本の2次に
      なった。TrueType の座標の丸め（0.5 単位まで）が加わる。輪郭の向きは、形式の決まりに合わせて逆にする（TrueType は
      外側が時計回り、CFF は反時計回り）。TrueType の字形は描かれる位置（左の余白に左端を合わせたもの。FreeType・Acrobat
      と同じ。gate で poppler の描画と比べて、38 のプログラム（合成グリフ 14）で合う）から写し、足した TrueType の字形は
      左の余白 = 左端にする。ヒント・字形を整える命令は写さない。CID-keyed の CFF の単位は Font DICT の FontMatrix
      （あれば Top DICT のものを続けたもの）。
      同じ書体の判定（形式が違うとき。`src/edit/sources.ts`）：名前が同じで、共通の字のすべてで形の違い（向き・始まりの
      点・曲線の次数によらない輪郭どうしの距離）が 8/1000 em 以内、送り幅の違いが 0.6/1000 em 以内。コーパスで同じ名前の
      TrueType と CFF の組（292。27 の書体：Arial・Calibri・Times New Roman など。別のソフトが CFF に写したもの）を
      比べた：写すときの丸めで 1/0.5、曲線を近づけて写すソフトで 5.3 まで違い、同じ名前の別の作り（Times-Roman・Arial を
      名乗るもの）は 13 以上違う。5/1000 em は 12pt の字で 0.06 画素。
      gate（`cross-format.external.gate.test.ts`、基準 `test/corpus/cross-format.tsv`）：コーパスの TrueType 484・CFF 284 の
      プログラムに、別の形式の字形を1つずつ書き足す（674 回。足せないのは、表の壊れた・まとめた（Collection）TrueType の
      18 と、グリフの数が上限・DICT の壊れた CFF の 4）。どれも、前からの
      グリフは変わらず、fontTools が読めてこちらの読み取りと合い（元から fontTools と合わない 3 を除く）、形は許容の内、
      poppler が描く字のインクは輪郭を塗ったものと上下左右の端が1画素以内。この gate で見つけたこと：
      CFF に小数の座標（16.16）を書くと、FreeType（poppler）は描くうちに輪郭がずれていく（1/1000 em ほど。コーパスの
      小数の座標の CFF も同じ）ので、整数に丸めて書く。縦書きの寸法（vhea・vmtx）を持つ TrueType には、足した字形の分も
      書く（前は書かず、fontTools が読めなくなった）。
      名前を求めるのは、形の近い別の書体（Arial と Helvetica の H など）を、共通の字が少ないときに取り違えないため。
      パソコンのフォントの名前は、PostScript・ファミリー・書体の名前を英数字だけの小文字で比べる。
- [x] 可変フォントの読み取り（`src/font/variation.ts`：fvar・avar・gvar・HVAR）
      軸の位置での字形と送り幅（gvar の組ごとの重み、ずれを持たない点の補い（IUP）、位相点、HVAR の送り幅）。字形ごとの
      組は一度だけ読んで覚える（似た書体の太さ・幅を合わせるため、位置を変えて何度も引く）。gate
      （`variation.external.gate.test.ts`）で、同梱の可変フォントのすべてを、軸の端と途中の3つの位置で、はじめの 600 字形の
      輪郭と送り幅が fontTools と同じことを確かめる（違ってよいのは、2次曲線の間の中点の丸め 1/1000 単位だけ）。
- 正規の可変 TrueType 原本を持っている場合の補完（共有 core の入口）：
  `DocumentEditor.addOriginalFontSource(fontRef, bytes, trustedSha256, trustedWeight?)`。
  呼び出し側は元の書体であると分かっているファイルと、照合済みの SHA-256（32 バイト）をこの書体に明示する。
  PDF の名前・書体の名前・PDF 自身の未確認のメタデータから原本と決めない。画面のファイル選択への接続は別。
  同じプログラム・同じ文書から字を取れるならまずそれを使い、次に明示された原本を使う。
  使えるのは、横書き・同じ unitsPerEm・太さ1軸・許可のある TrueType。手本は8〜64字の単純グリフ、
  補う字は命令なしの単純グリフ。左の余白を HVAR の別表から取るものはこの道に入れない。
  見本の字の本当に格納された点（2次曲線の中点は推定される点なので除外）と余白・送り幅から、
  それらに合う軸の範囲をすべて残す。その範囲のどこでも格納点・送り幅・左余白が同じ整数になる字だけを
  既存の追記と検査へ渡す。元の太さまで権威ある資料で分かれば、それが見本と矛盾しない場合に範囲を狭められる。
  判定できなければ原本からの補完はしない。従来の許可された他の取り寄せ元や近似は、従来どおり別扱い。
  登録は編集セッション内だけ：このフォントの参照と、元の格納点・字幅が残っている版に限る。
  `removeOriginalFontSource(fontRef)` で解除でき、解除しても書き戻した字・Undo 履歴は変えない。
- [x] 字の取り寄せ先：似た書体（`src/font/similar.ts`、同梱の書体は `scripts/fonts.mts`）
      同じ書体がどこにもないとき、同梱の自由な書体（OFL）から、元の書体の英字・数字を手本に形を合わせて作る：
      候補を目録（字ごとの送り幅・高さ。書体のファイルを読まずに絞る）で4つに絞り、それぞれ、可変フォントは幅の軸を
      送り幅の比が 1 に・太さの軸をインクの面積が同じになる位置にし、縦横の倍率と傾きを合わせ、手本との形の違い
      （違う画素の面積 / 輪郭の長さ：em あたりの輪郭の平均のずれ）の最も小さいものを選ぶ。
      同梱：字幅が同じ書体（Arimo＝Arial・Helvetica、Tinos＝Times、Cousine＝Courier New、Carlito＝Calibri、
      Caladea＝Cambria、Gelasio＝Georgia）、形の近い書体（Courier Prime、Crimson Pro、Source Sans 3・Serif 4、EB Garamond、
      Didact Gothic、Jost、Barlow）、太さ・幅の軸で広く似せる書体（Noto Sans・Serif・Sans Mono、Roboto、Open Sans）、
      TeX の書体と同じ形の書体（CMU：Computer Modern Unicode の Serif・Sans Serif・Typewriter Text。TeX の書体の名前
      （CMR10・LMRoman10・SFRM1000・ECRM1000 など）の書体にだけ候補にする：`isTeXFontName`）。
      どれも OFL 1.1。リポジトリには入れず、固定した版とハッシュで取る（CMU は、TrueType を同梱した npm の包み
      computer-modern 0.1.3 を、包みと中のファイルの両方のハッシュで）。CMU には予約された書体名（Computer Modern
      Unicode fonts）がある：配る土台と部分は、輪郭と送り幅の表だけを持ち、書体名の表を持たない（予約名の付いた
      改変版を配らない）。ライセンスの文は一緒に配る。
      和文の書体（`docs/decisions.md` 2026-12-08）：BIZ UDゴシック・UDPゴシック（字幅が MS ゴシック・MS Pゴシックと
      同じ）、Noto Sans JP・Serif JP（太さの軸）、BIZ UDP明朝（プロポーショナルの明朝のかなの字幅に）、M PLUS Rounded
      1c（角ばった丸ゴシック）。かな・漢字を補うときは、かな（92 字）を手本にする（英字・数字は、その書体の英字を手本に
      欧文の同梱から：`similarScript`）。名前（Shift_JIS・UTF-8 で読み直す：
      `decodeFontName`）が明朝・ゴシック・丸ゴシックを言えば、その系統の書体だけを候補にする（`japaneseStyle`）。
      縦横は同じ倍率で、傾けない。漢字・全角の記号（かなが等幅ならかなも）は、元の書体の全角の送り幅で真ん中に置く。
      互換漢字（U+F900〜）は、正規化した統合漢字の字形を使う。検証：`similar-japanese.external.gate.test.ts`（対象の
      文書と pdf.js のコーパスの和文の書体で、かな 2 字・漢字 3 字を隠す。基準 `test/corpus/similar-japanese.tsv`）。
      可変フォントの部分は、送り幅のずれの表（HVAR）を、部分の字形の使う行だけにして作り直す（そのまま写すと、
      部分ごとに表の全体が付き、Noto Sans JP が 9 MB から 27 MB になった）。
      順は、同じ書体（自分のプログラム・文書の中・パソコン）が先で、似た書体はそのあと（パソコンのフォントは許可が要り、
      非同期に読むので、core は頼まれたときだけ似た書体を使う：`replace(..., { similar: true })`）。
      画面は、似た書体で補ったら小さく知らせ、道具の行の切り替えで使わないこともできる（既定は使う。ユーザーの判断）。
      要る書体（目録で絞った8つまで）の土台（手本の英字・数字）だけを配信元から読み、選んだ書体の、要る字を含む部分
      （Unicode の 128 字ごと）だけを足す（書体は組み立てで分けておく：`truetype-subset.ts`。1回の補完で読む量は、
      書体を丸ごと読んでいた 2.5〜6 MB から、土台の 8 つ（中央値 17 KB）と部分の 1 つほどに）。
      検証：corpus（`similar-corpus.external.gate.test.ts`、基準 `test/corpus/similar.tsv`）で、埋め込みフォントの字を
      1つずつ隠して作り、本物と比べる（結果は `docs/decisions.md` の 2026-12-06）。可変フォントの読み取りがあるので、太字も同じ書体から。
      編集の端から端まで（`supplement-corpus` の2つ目の検査、基準 `test/corpus/supplement-similar.tsv`）：TrueType・CFF・
      Type 1 の書体に似た書体から字を足し、兄弟からの写しと同じ検査（行の外の描画・qpdf・fontTools・取り消し）を通す。
- [x] 表示するソフトの規則（`src/font/viewers.ts`）：単純な TrueType のフォントのコードから、どのグリフを描くか
      poppler（GfxFont.cc の Gfx8BitFont::getCodeToGIDMap と /Encoding の読み方。24.02）と pdf.js（fonts.js の
      readCmapTable と TrueType の対応づけ。2026-12）の規則を、それぞれのソースから写した。どちらも MacRomanEncoding に、
      仕様の表にない Mac OS Roman の 15 字（≠ ∞ π など）を持つ。
      使い道は2つ。字を足すとき（`supplement.ts`）：書いたあと、両方の規則で前からの字のグリフが変わらず、足したコードが
      足したグリフに着くことを確かめる。cmap の表は増やさず、ソフトが引く表だけに、そのソフトの引き方で足す。
      既存の字で打つとき（`PdfFont.drawnAlike`・`encode.ts`）：こちらの読み取りと両方の規則が同じグリフを引くコード
      だけを書ける字にする。コーパスの TrueType の 383 書体のうち 21 で食い違っていた（記号の Arial の †・® は両方の
      ソフトで空白、エンコーディングのない書体の ’ は ' に描かれる、など）。合わない字は、字を足す道に回る。
      検証（gate、`viewers.external.gate.test.ts`、基準 `test/corpus/viewers.tsv`）：コーパスの単純な TrueType の
      392 の辞書で、規則どうしの食い違うコードのすべてと合うコードを、元の辞書のまま大きく描き、規則が引くグリフの
      輪郭を塗ったものとインクの端を比べる。poppler は pdftoppm で、pdf.js は Node の中で（`test/tools/pdfjs_render.mjs`）
      描く。5597 コードのうち合わないのは 72：cmap の目次の壊れた1書体の 68 と、ほか 4（Apple のロゴの字など）。
      描き方の違い：pdf.js は着くグリフのないコードを描かず、TrueType の字形を左の余白で詰めずに（glyf の座標のまま）描く。
      PDFium（Chrome。core/fpdfapi/font の CPDF_TrueTypeFont::LoadGlyphMap ほか、2026-12 の main）の規則も写した
      （`pdfiumGlyphs`）。PDFium はフォントを FreeType で開き、その「顔」で引くので、FreeType の顔の作り方も写した
      （`src/font/freetype.ts`）：壊れた cmap の表は捨てる（位置 0・表の外・形式の検査に落ちるもの）、Unicode の表が
      なくグリフ名があれば名前から (3,1) の表を作る、unitsPerEm が 16〜16384 の外などのプログラムは開かない（PDFium は
      代わりの書体で描く）。PDFium の実際の描画（pypdfium2 5.14.0 = PDFium 156.0.8076.0）と、上と同じ作りで突き合わせて、
      392 の辞書の 2947 コード（うち 1480 は、こちらか poppler・pdf.js と食い違うコード）がすべて合い、代わりの書体で
      描かれる 1 書体も言い当てる（2026-12-07。gate に入れるのは監査役の承認待ち：pypdfium2 を requirements に足す）。
      字を足すとき・既存の字で打つときの確かめにも加えた：記号の書体で (1,0) だけを持つ Arial,Bold の 176（°）は、
      ほかの3つは同じグリフを引くが、PDFium は MacRoman の ∞ の名前で引いて何も描かない。こうしたコード（コーパスの
      430 書体で 2 字）は既存の字で打たず、字を足す道に回す。PDFium が開かない書体は問わない（どの字も代わりの書体）。
      Apple（プレビュー・Safari。Quartz）の規則は、ソースが公開されていないので写せない。代わりに macOS の CI
      （`.github/workflows/apple.yml`。gate の外）で同じ作りの升目を Quartz で描き（`test/apple/quartz_render.swift`）、
      4 つの規則（こちら・poppler・pdf.js・PDFium）のどれと同じグリフを描くかを数える（`test/apple/viewers-apple.check.ts`、
      基準 `test/apple/viewers-apple.tsv`）。2950 コードで、4 つの規則がそろうコードは、Apple もいつも同じグリフを描く
      （既存の字で打つときの条件は Apple でも成り立つ）。食い違うコードで Apple と同じなのは、pdf.js 2623・こちら 2604・
      PDFium 2514・poppler 2108。こちらの読み取りだけがほかの4つと違うコードが 338 ある（ほかが何も描かないのに
      こちらはグリフを引く 194、その逆 48、違うグリフ 96）。編集には使わない（打つのは4つがそろうコードだけ）が、
      読み取りを、ソフトのそろった描き方に合わせる余地がある。
- [x] 字の取り寄せ先：部品からの組み立て（é = e + ´。`src/font/compose.ts`）
      書体にないアクセントの付いた字を、同じ書体の元の字と印から作る。印は、同じ印のほかの字（á から a を除いた残り）、
      なければ印だけの字（´・U+0301）から。置き方（縦：上の線からのすきま、横：上の線のあたりのインクの真ん中に印の
      付け根）は、同梱の書体で作者の置き方と比べて決めた（docs/decisions.md 2026-12-11）。点のある i・j には、点のない
      字（ı、なければ i から点の輪郭を除いたもの）。書体に印がどこにもなければ、似た書体の印だけを付ける（似た書体を
      使う設定のとき）。検証：`compose-corpus.external.gate.test.ts`（書体にある字を隠して組み立て、本物と比べる。
      基準 `test/corpus/compose.tsv`）。組み立てない字：ogonek・ď ľ ť Ľ・ģ ķ ļ ņ ŗ・印が2つの字（似た書体の字を丸ごと）。
- [ ] 新しく打った字の字詰め（カーニング）と合字を、元の組みに合わせる
      調べ（2026-12-11、対象の文書）：
      - 字詰め：同じ命令（TJ）の中で続く字の、送りとペンの動きの差（TJ の数）を、字の組ごとに集めると、論文
        （pdfTeX）と IRS の様式（3 つ）で、語の中の字の組の 10〜20% に、ページの中でいつも同じ値の字詰めがある
        （論文：±27.8・±55.6・Ve 100 など。様式：Ta 111・Pa 39・Fo 29）。語の間（TJ の −250〜−500）は字詰めではないので、
        大きさ 200/1000 em を超える値は除く。今は、新しく隣り合う字の間を語の字間で組む（#20）ので、打った「To」
        「Ve」は、元の文書より 0.03〜0.11 em 離れる。
      - 合字：論文 10 のうち 8 が fi・ff・fl・ffi の合字の字形を使い、どれも書ける（ToUnicode が "fi" などを引く）。
        今は、打った "fi" は f と i の字形になる（Computer Modern では、f の肩と i の点が重なる）。
      やり方（案）：
      - 字詰め：ページの字から、書体ごとに「字の組（コード）→ TJ の数」の表を作る（同じ組がいつも同じ値のものだけ。
        ±2 のずれまで。3 未満は 0）。新しく隣り合う2字が同じ書体で表にあれば、語の字間にその値を足す。行の中の編集
        （line.ts の planLineEdit）と、段落の組み直し（paragraph.ts の arrange の lead）の両方。段落の組み直しは
        Phase 4 の受け持ちなので、手を入れる前に、受け持ちのセッションと合わせる。
      - 合字：文書がその書体で合字を使っていれば、打った字の並びに、長いものから（ffi・ffl → ff・fi・fl）合字の字形を
        使う。合字は1つの要素（セル）なので、消すと2字とも消える（元の文書の合字も今そう）。合字の中の字を1つずつ
        消せるよう、消すときは、合字を分けた字形で書けるなら分けてから消す。キャレットを合字の中に置く（字形の幅を
        字の数で割った位置）のと合わせて、行のモデル（line.ts）と画面（apps/web）の変更になる。
- [ ] 日本語（縦書き含む）：横書きの字を似た書体から補うことはできた（上）。縦書き・ルビ・異体字の選択が残り
