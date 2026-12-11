"""Independent check, with fontTools, of glyphs appended to CFF OpenType (OTTO) programs (src/font/opentype-write.ts).

Reads lines "before<TAB>after" (paths of two OTTO files) on stdin. For each line, writes one JSON line:
  {"before": path, "glyphs": [n_before, n_after], "hmtx": count, "cff": CharStrings count,
   "old": true when every glyph of "before" draws the same path and has the same advance in "after",
   "new": [[advance, [xMin, yMin, xMax, yMax] | null], ...] for the appended glyphs (font units, bounds rounded)}
or {"before": path, "error": message}.
"""
import io, json, logging, sys
from fontTools.ttLib import TTFont
from fontTools.pens.boundsPen import BoundsPen
from fontTools.pens.recordingPen import RecordingPen

logging.disable(logging.WARNING)


def drawing(gs, name):
    pen = RecordingPen()
    gs[name].draw(pen)
    return pen.value


for line in sys.stdin:
    line = line.rstrip("\n")
    if not line:
        continue
    before_path, after_path = line.split("\t")
    try:
        a = TTFont(before_path)
        b = TTFont(after_path)
        oa, ob = a.getGlyphOrder(), b.getGlyphOrder()
        ga, gb = a.getGlyphSet(), b.getGlyphSet()
        old = len(ob) >= len(oa) and all(
            ob[i] == oa[i] and a["hmtx"][oa[i]][0] == b["hmtx"][ob[i]][0] and drawing(ga, oa[i]) == drawing(gb, ob[i]) for i in range(len(oa))
        )
        new = []
        for name in ob[len(oa):]:
            pen = BoundsPen(gb)
            gb[name].draw(pen)
            new.append([b["hmtx"][name][0], [round(v) for v in pen.bounds] if pen.bounds else None])
        cff = b["CFF "].cff
        top = cff[cff.fontNames[0]]
        # 書き直しても読めるか
        io_out = io.BytesIO()
        b.save(io_out)
        print(json.dumps({"before": before_path, "glyphs": [len(oa), len(ob)], "hmtx": len(b["hmtx"].metrics), "cff": len(top.CharStrings), "old": old, "new": new}), flush=True)
    except Exception as e:  # noqa: BLE001 — what fontTools cannot read is the result
        print(json.dumps({"before": before_path, "error": f"{type(e).__name__}: {e}"}), flush=True)
