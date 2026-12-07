# PDFium（Chrome の描画。pypdfium2：版は requirements.txt）でページを描き、PPM（P6）に書く。
# 標準入力の1行ごとに：PDF のパス・ページの番号（0 から）・倍率（1 は 72 dpi）・書く先のパス（タブ区切り）。
# 描いたページごとに、標準出力に「書く先のパス・ページの字のフォントがすべて埋め込みのまま使われたか（1 か 0。字がなければ -）」
# を1行（タブ区切り）。PDFium はフォントのプログラムを開けないと代わりの書体で描き、埋め込みでないとみなす。
# 描けなかったページは書かない（呼ぶ側が、書かれていないことで分かる）。
import sys

import pypdfium2 as pdfium
import pypdfium2.raw as pdfium_c

for line in sys.stdin:
    parts = line.rstrip("\n").split("\t")
    if len(parts) != 4:
        continue
    path, index, scale, out = parts[0], int(parts[1]), float(parts[2]), parts[3]
    try:
        pdf = pdfium.PdfDocument(path)
        page = pdf[index]
        embedded = [
            pdfium_c.FPDFFont_GetIsEmbedded(pdfium_c.FPDFTextObj_GetFont(obj.raw))
            for obj in page.get_objects(filter=[pdfium_c.FPDF_PAGEOBJ_TEXT])
        ]
        bitmap = page.render(scale=scale, rev_byteorder=True, fill_color=(255, 255, 255, 255))
        width, height, stride, channels = bitmap.width, bitmap.height, bitmap.stride, bitmap.n_channels
        raw = bytes(bitmap.buffer)
        rows = bytearray()
        for y in range(height):
            row = raw[y * stride : y * stride + width * channels]
            if channels == 3:
                rows += row
            else:
                for x in range(width):
                    rows += row[x * channels : x * channels + 3]
        with open(out, "wb") as f:
            f.write(b"P6 %d %d 255\n" % (width, height))
            f.write(rows)
        print(f"{out}\t{(1 if all(embedded) else 0) if embedded else '-'}", flush=True)
        pdf.close()
    except Exception as e:  # 描けないページは書かない
        print(f"{path}: {e}", file=sys.stderr)
