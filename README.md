# 対象の文書の写し（検査用）

pdf-editor の検査（gate）で使う「対象の文書」（`packages/core/test/corpus/documents.json`）の写しです。元の所が一時的に
止まる・404 を返す（2026-12-09〜 国税庁のホームページの停止、2026-12-18 デジタル庁の一時的な 404）と gate が外の理由で
落ちるので、同じファイルを置きました。gate（監査役の `tools/documents-fallback.sh`）は、元の所から取れないときだけ、
この写しのうち sha256 が一覧と同じものを使います。gate は弱まりません（バイト列まで同じものだけを使う）。

ファイルは元のまま（改変していません）。裁判所の4つは利用条件の掲示がなく、写しを配らない方針なので置いていません。

## 出典と利用の条件

- 国税庁：国税庁ホームページ（https://www.nta.go.jp/）。公共データ利用規約（第1.0版）。利用規約・免責事項・著作権 https://www.nta.go.jp/chuijiko/copy.htm
- 厚生労働省：厚生労働省ホームページ（https://www.mhlw.go.jp/）。公共データ利用規約（第1.0版）。利用規約・リンク・著作権等 https://www.mhlw.go.jp/chosakuken/index.html
- デジタル庁：デジタル庁ウェブサイト（https://www.digital.go.jp/）。公共データ利用規約（第1.0版）。コピーライトポリシー https://www.digital.go.jp/copyright-policy
- Internal Revenue Service：US federal government works (public domain). https://www.irs.gov/
- arXiv の論文：各論文の著者による。Creative Commons Attribution 4.0（https://creativecommons.org/licenses/by/4.0/）。
  元の論文は表の URL（版を固定）。

| ファイル | 出典 | 元の URL | sha256 |
|---|---|---|---|
| `nta-0cdf06e0faeb.pdf` | 国税庁 | https://www.nta.go.jp/taxes/tetsuzuki/shinsei/annai/shinkoku/pdf/r02kosei-ki.pdf | 0cdf06e0faebfe8b92030e50f44342d39d2442b2b0b320efec784331fb038a5b |
| `nta-53c87cc9df38.pdf` | 国税庁 | https://www.nta.go.jp/taxes/tetsuzuki/shinsei/annai/shinkoku/pdf/r07kosei-ki.pdf | 53c87cc9df38b0ac8944b92f8201383a479a7ab3f999280fd5425262dadbcff3 |
| `nta-f9236d527965.pdf` | 国税庁 | https://www.nta.go.jp/taxes/tetsuzuki/shinsei/annai/shinkoku/pdf/r02kosei.pdf | f9236d527965fc458bc9ad92d033e62355adbbe13e2eefeaeeebe1bca0e4d27d |
| `mhlw-794710c53cfd.pdf` | 厚生労働省 | https://www.mhlw.go.jp/content/001620507.pdf | 794710c53cfd25be7127c065725252683a4d00357f93acf3579fa7cdfcca632a |
| `mhlw-8c9bc6ddeb0c.pdf` | 厚生労働省 | https://www.mhlw.go.jp/file/06-Seisakujouhou-11600000-Shokugyouanteikyoku/0000171017_1.pdf | 8c9bc6ddeb0ce657efb3c0a3d817a9a8fe32903d7d74caf1c7bc8adc7c4f5b81 |
| `mhlw-a16eb950d16b.pdf` | 厚生労働省 | https://www.mhlw.go.jp/file/06-Seisakujouhou-11600000-Shokugyouanteikyoku/roumukanri.pdf | a16eb950d16b0b8f4c29a1d807b431e9afed85fa2d9e45282f13ac02b4514fc7 |
| `mhlw-dac5f77b23a2.pdf` | 厚生労働省 | https://www.mhlw.go.jp/content/10800000/000717860.pdf | dac5f77b23a29d24ad69a4ae7eb4f786232704f42cecd6dcdee98649acec706c |
| `mhlw-5fa64dc4dd5e.pdf` | 厚生労働省 | https://www.mhlw.go.jp/content/10800000/000718768.pdf | 5fa64dc4dd5e1441fcaef39c52778bea0e8d61cc500586e0d0f045b6eb9e75da |
| `mhlw-2f3759cda9a7.pdf` | 厚生労働省 | https://www.mhlw.go.jp/content/10800000/000717863.pdf | 2f3759cda9a74cdee1871a6576edbca5a29c604e0ca9438c5acb4f9a6d582661 |
| `mhlw-dae8a9dd54e1.pdf` | 厚生労働省 | https://www.mhlw.go.jp/content/10800000/000718771.pdf | dae8a9dd54e11357a86121bef5c97a3fb14c0b32f47ab195b7af4910b5c8e0f1 |
| `digital-17d22a3a2cfc.pdf` | デジタル庁 | https://www.digital.go.jp/assets/contents/node/basic_page/field_ref_resources/b6f42eb7-26ae-4496-9715-f8a828b26033/60a2b296/20240920_policies_agile-improvement-team_outline_01.pdf | 17d22a3a2cfcb2dff9e28d4d66a0d7bacaca962ff9205f9caa1ee71cf8c7b306 |
| `digital-c12ca72449c8.pdf` | デジタル庁 | https://www.digital.go.jp/assets/contents/node/basic_page/field_ref_resources/95ff17aa-765a-4d0d-9770-e08a6a3c1e90/8cd46cf7/20230417_resources_report_doc_02.pdf | c12ca72449c8a98b619a89559437e4de673c8877b49288138d9130749095b243 |
| `digital-318b3bc36436.pdf` | デジタル庁 | https://www.digital.go.jp/assets/contents/node/basic_page/field_ref_resources/ed91c288-7d40-4a9b-9d86-1007f256ada6/c4e8516b/20230512_en_priority_Quarterly%20Report%202023.1-2023.3_01.pdf | 318b3bc364366b1e8216258995660ba72f8c20a3becc4529bf764dc86960b5cd |
| `digital-8b80d74b23d7.pdf` | デジタル庁 | https://www.digital.go.jp/assets/contents/node/basic_page/field_ref_resources/95ff17aa-765a-4d0d-9770-e08a6a3c1e90/16b9cf2f/20260706_resources_report_doc_01.pdf | 8b80d74b23d798ecd60566cac12c6ba7966d0d1646e827c5f5752e1e4371dee9 |
| `digital-83d699e6f0e4.pdf` | デジタル庁 | https://www.digital.go.jp/assets/contents/node/basic_page/field_ref_resources/95ff17aa-765a-4d0d-9770-e08a6a3c1e90/da0794c2/20230417_resources_report_doc_01.pdf | 83d699e6f0e4b81c5904dd9ec1f2c4010fa7c3c9db6967fb1127cbd9b60b5f64 |
| `digital-28f5f419ddc2.pdf` | デジタル庁 | https://www.digital.go.jp/assets/contents/node/basic_page/field_ref_resources/ed91c288-7d40-4a9b-9d86-1007f256ada6/b6075ecd/20231107_en_annual_report_01.pdf | 28f5f419ddc2485750fa7f566255538543f134456f0638a052165cd93acecce9 |
| `digital-0a7a9254ebaa.pdf` | デジタル庁 | https://www.digital.go.jp/assets/contents/node/basic_page/field_ref_resources/95ff17aa-765a-4d0d-9770-e08a6a3c1e90/20220401_resources_leveraging_digital_technology_separate_02.pdf | 0a7a9254ebaa42068760b540674414735232feb7953a6f24af880cfa06d11c8c |
| `digital-213d4c31f89e.pdf` | デジタル庁 | https://www.digital.go.jp/assets/contents/node/basic_page/field_ref_resources/95ff17aa-765a-4d0d-9770-e08a6a3c1e90/414ffb3a/20260508_policies_digital-agency_booklet-en_01.pdf | 213d4c31f89ef61d7bdb98295679639f422728b5e74fcace63dcbbfd2c7c33b2 |
| `irs-b9c7d6f60273.pdf` | Internal Revenue Service (US federal government work, public domain) | https://www.irs.gov/pub/irs-pdf/f1040.pdf | b9c7d6f6027374fdd5dc4688bd9c8b1098084fabe719910aa2607c8e897ee2ef |
| `irs-975a0829bf95.pdf` | Internal Revenue Service (US federal government work, public domain) | https://www.irs.gov/pub/irs-pdf/f1040s1.pdf | 975a0829bf951d2fd8e9120a7e24b795eed4d7651b0fd5969cca2c7188cb62c7 |
| `irs-86c6d0c15c80.pdf` | Internal Revenue Service (US federal government work, public domain) | https://www.irs.gov/pub/irs-pdf/f1040s3.pdf | 86c6d0c15c80a287c61cbc01fa9c15690aaa4bec6f4d5a918eef2c3b1703f92c |
| `irs-14377021f958.pdf` | Internal Revenue Service (US federal government work, public domain) | https://www.irs.gov/pub/irs-pdf/f2848.pdf | 14377021f95856c453d903aae6a178d8371b3a96e65c28418862394d9f8c2d8e |
| `irs-396ffad25baa.pdf` | Internal Revenue Service (US federal government work, public domain) | https://www.irs.gov/pub/irs-pdf/f1040es.pdf | 396ffad25baa737b33a67d27624f7444be3ac4e7245d287aebe5f89864f90b54 |
| `irs-ec609a8bf9fa.pdf` | Internal Revenue Service (US federal government work, public domain) | https://www.irs.gov/pub/irs-pdf/iw9.pdf | ec609a8bf9fac7da593355a57e49e0aa4d569eaceca3a7a84255104d864b1c34 |
| `irs-c2d2ddd8a3f7.pdf` | Internal Revenue Service (US federal government work, public domain) | https://www.irs.gov/pub/irs-pdf/p1040.pdf | c2d2ddd8a3f7a6b4cf7d77b468ff69931e3ef134d855335580e61095b78fe0e9 |
| `arxiv-d868fde8c36f.pdf` | arXiv 2612.09916v1 (math.CO) | https://arxiv.org/pdf/2612.09916v1 | d868fde8c36f848d82b276ab6e29c9f0ef970d2a2d08382897a6ddfeeb204b3c |
| `arxiv-4b175a9ba7b1.pdf` | arXiv 2612.09989v1 (math.CO) | https://arxiv.org/pdf/2612.09989v1 | 4b175a9ba7b18eea8380b4e158e871f041e590c737a62a04575bf583bf957bd0 |
| `arxiv-0ad31fffc534.pdf` | arXiv 2612.07520v1 (physics.optics) | https://arxiv.org/pdf/2612.07520v1 | 0ad31fffc534f17664ca03d767a0e4a6879d4ab30bad32febd2247e913970a39 |
| `arxiv-17c921126dd9.pdf` | arXiv 2612.10488v1 (cs.CL) | https://arxiv.org/pdf/2612.10488v1 | 17c921126dd930b9ca30bbe4a310c962d584dcdd11d1fcb0d905acf4c37ac0f5 |
| `arxiv-28fe0b8cc443.pdf` | arXiv 2612.02245v1 (econ.GN) | https://arxiv.org/pdf/2612.02245v1 | 28fe0b8cc4437f0254fbbce5a5c1caabd9623233bb60823cdcd116d2bb2df0ba |
| `arxiv-60713d184550.pdf` | arXiv 2612.00852v1 (q-bio.NC) | https://arxiv.org/pdf/2612.00852v1 | 60713d18455049a6a99ce554d6fcd70d0f673df9e9ef657e827e6760e593349f |
| `arxiv-d781df03e4df.pdf` | arXiv 2612.08071v1 (stat.ME) | https://arxiv.org/pdf/2612.08071v1 | d781df03e4dffc2e6adece2c0e00a37caa978974a23188f4eccc7a7c49986f81 |
| `arxiv-d06b1d747a38.pdf` | arXiv 2612.03632v1 (math.CO) | https://arxiv.org/pdf/2612.03632v1 | d06b1d747a384735fabec74bea0bca6c33fbeb6e0868bb41cb43632dc6b590df |
| `arxiv-77f6688e793a.pdf` | arXiv 2612.08073v1 (stat.ME) | https://arxiv.org/pdf/2612.08073v1 | 77f6688e793a7a6c14c852e20d5270f66088b4079d48bd647cba752c7950f8f7 |
| `arxiv-271c808accf6.pdf` | arXiv 2612.10286v1 (cs.CL) | https://arxiv.org/pdf/2612.10286v1 | 271c808accf6d23624d39b8b5c30cb6388710d8dbf7f03dd1bc4bc517515f329 |
