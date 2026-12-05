"""Independent reading of embedded font programs with fontTools, for cross-checking src/font/{sfnt,cff,type1}.ts.

Reads lines "path<TAB>password" on stdin. For each file, writes one JSON line:
  {"file": path, "fonts": [FONT, ...]}  or  {"file": path, "error": msg}
FONT is {"ref": [num, gen], "key": "FontFile2", "kind": "sfnt" | "cff" | "type1", ...} with, where fontTools can read it:
  sfnt:  "numGlyphs", "unitsPerEm", "cmaps": [{"platform", "encoding", "format", "count", "hash"}],
         "names": post glyph names in glyph order (or null for post format 3 / no post), "advances": {"count", "hash"},
         "fsType": OS/2 fsType (null without an OS/2 table)
  cff:   "name", "numGlyphs", "ros": [registry, ordering, supplement] | null,
         "charset": glyph names (name-keyed) or CIDs (CID-keyed),
         "encoding": 256 glyph names ("" for none) | "Expert" (predefined; fontTools has no table of it) | null,
         "fsType": the /FSType of the Top DICT PostScript string (null without one)
  type1: "name", "encoding": 256 glyph names ("" for none) | "Standard" | null, "glyphs": CharStrings names, sorted,
         "fsType": FontInfo /FSType (null without one)
and "errors": {part: message} for the parts fontTools cannot read.
With --raw, each input line names a font file (CFF or sfnt) instead of a PDF.
With --outlines, cff also has "outlines": {"count", "hash"} of the lines "gid:width:path" (the path as fontTools'
T2CharString draws it: M x y, L x y, C x1 y1 x2 y2 x y, numbers as round(v * 1000); closePath left out;
"gid:error" when it cannot draw the glyph).
The cmap hash is sha1 of the "code:gid" lines (gid 0 left out) in code order; the advances hash, of the advances
in glyph order joined by ",". With --detail, the full maps are written instead of the hashes.

The font programs are the decoded streams of /FontFile, /FontFile2 and /FontFile3 of every font descriptor.
"""
import hashlib, io, json, logging, re, sys
import pikepdf
from fontTools.ttLib import TTFont
from fontTools.cffLib import CFFFontSet
from fontTools.encodings.StandardEncoding import StandardEncoding
from fontTools.misc import psLib

DETAIL = "--detail" in sys.argv
OUTLINES = "--outlines" in sys.argv
logging.disable(logging.WARNING)  # fontTools warns about odd fonts on stderr; what it cannot read is in "errors"


def digest(lines):
    if DETAIL:
        return lines
    return {"count": len(lines), "hash": hashlib.sha1("\n".join(lines).encode()).hexdigest()}


def part(out, name, f):
    try:
        out.update(f())
    except Exception as e:  # noqa: BLE001 - every failure is reported as data
        out.setdefault("errors", {})[name] = f"{type(e).__name__}: {e}"[:300]


def sfnt(data):
    out = {"kind": "sfnt"}
    font = TTFont(io.BytesIO(data), fontNumber=0 if data[:4] == b"ttcf" else -1, lazy=True)
    order = None

    def glyph_order():
        nonlocal order
        if order is None:
            order = font.getGlyphOrder()
        return order

    part(out, "maxp", lambda: {"numGlyphs": font["maxp"].numGlyphs})
    part(out, "head", lambda: {"unitsPerEm": font["head"].unitsPerEm})

    def cmaps():
        tables = []
        for t in font["cmap"].tables:
            if t.format == 14:
                continue
            ids = font.getReverseGlyphMap()
            pairs = sorted((code, font.getGlyphID(name) if name not in ids else ids[name]) for code, name in t.cmap.items())
            lines = [f"{c}:{g}" for c, g in pairs if g != 0]
            tables.append({"platform": t.platformID, "encoding": t.platEncID, "format": t.format, **({"map": lines} if DETAIL else digest(lines))})
        return {"cmaps": tables}

    part(out, "cmap", cmaps)

    def post():
        if "post" not in font or font["post"].formatType == 3.0:
            return {"names": None}
        names = glyph_order()
        return {"names": names, "postFormat": font["post"].formatType}

    part(out, "post", post)

    def hmtx():
        metrics = font["hmtx"].metrics
        return {"advances": digest([str(metrics[n][0]) for n in glyph_order() if n in metrics])}

    part(out, "hmtx", hmtx)
    part(out, "OS/2", lambda: {"fsType": font["OS/2"].fsType if "OS/2" in font else None})
    if "CFF " in font:
        part(out, "CFF", lambda: {"cff": cff_info(font["CFF "].cff)})
    return out


def cff_info(cff):
    top = cff.topDictIndex[0]
    charset = list(top.charset)
    ros = getattr(top, "ROS", None)
    out = {"name": cff.fontNames[0], "numGlyphs": len(charset), "ros": list(ros) if ros else None}
    ps = getattr(top, "PostScript", None)
    found = re.search(r"/FSType\s+(\d+)\s+def\b", ps) if isinstance(ps, str) else None
    out["fsType"] = int(found.group(1)) if found else None
    if ros:
        if OUTLINES:
            out["outlines"] = outlines(top, charset)
        out["charset"] = [0 if n == ".notdef" else int(n[3:]) for n in charset]
        out["encoding"] = None
        return out
    if OUTLINES:
        out["outlines"] = outlines(top, charset)
    out["charset"] = charset
    enc = getattr(top, "Encoding", "StandardEncoding")
    names = set(charset)
    if enc == "StandardEncoding":
        enc = [n if n in names else "" for n in StandardEncoding]
    elif enc == "ExpertEncoding":
        out["encoding"] = "Expert"  # fontTools has no table of the predefined Expert encoding
        return out
    out["encoding"] = ["" if n == ".notdef" else n for n in enc]
    return out


def outlines(top, charset):
    from fontTools.pens.recordingPen import RecordingPen

    def num(v):
        return str(round(v * 1000))

    lines = []
    for gid, name in enumerate(charset):
        cs = top.CharStrings[name]
        pen = RecordingPen()
        try:
            cs.draw(pen)
        except Exception as e:  # noqa: BLE001
            lines.append(f"{gid}:error")
            continue
        ops = []
        for op, args in pen.value:
            if op == "moveTo":
                ops.append("M " + " ".join(num(v) for p in args for v in p))
            elif op == "lineTo":
                ops.append("L " + " ".join(num(v) for p in args for v in p))
            elif op == "curveTo":
                ops.append("C " + " ".join(num(v) for p in args for v in p))
        lines.append(f"{gid}:{num(cs.width)}:{' '.join(ops)}")
    return digest(lines)


def cff(data):
    font = CFFFontSet()
    font.decompile(io.BytesIO(data), None)
    return {"kind": "cff", **cff_info(font)}


def type1(data):
    out = {"kind": "type1"}

    def read():
        font = psLib.suckfont(data)
        enc = font.get("Encoding")
        if isinstance(enc, list):
            names = ["" if n == ".notdef" else n for n in enc]
            enc = "Standard" if enc == StandardEncoding else names
        info = font.get("FontInfo")
        fs = info.get("FSType") if isinstance(info, dict) else None
        return {"name": font.get("FontName"), "encoding": enc, "glyphs": sorted(font["CharStrings"].keys()), "fsType": fs if isinstance(fs, int) else None}

    part(out, "font", read)
    return out


def kind(data):
    if data[:4] in (b"\x00\x01\x00\x00", b"true", b"OTTO", b"ttcf", b"typ1"):
        return sfnt
    if len(data) > 2 and data[0] == 1 and data[1] == 0 and data[2] >= 4:
        return cff
    return type1


def fonts(pdf):
    seen = set()
    out = []
    for obj in pdf.objects:
        if not isinstance(obj, pikepdf.Dictionary) or obj.get("/Type") != "/FontDescriptor":
            continue
        for key in ("/FontFile", "/FontFile2", "/FontFile3"):
            stream = obj.get(key)
            if not isinstance(stream, pikepdf.Stream) or not stream.is_indirect or stream.objgen in seen:
                continue
            seen.add(stream.objgen)
            entry = {"ref": list(stream.objgen), "key": key[1:]}
            try:
                data = stream.read_bytes()
            except Exception as e:  # noqa: BLE001
                entry["errors"] = {"stream": f"{type(e).__name__}: {e}"[:300]}
                out.append(entry)
                continue
            reader = kind(data)
            try:
                entry.update(reader(data))
            except Exception as e:  # noqa: BLE001
                entry["kind"] = reader.__name__
                entry.setdefault("errors", {})["font"] = f"{type(e).__name__}: {e}"[:300]
            out.append(entry)
    return out


def raw(path):
    """--raw: the line names a font file (CFF or sfnt), not a PDF."""
    data = open(path, "rb").read()
    entry = {"ref": [0, 0], "key": "file"}
    reader = kind(data)
    try:
        entry.update(reader(data))
    except Exception as e:  # noqa: BLE001
        entry["kind"] = reader.__name__
        entry.setdefault("errors", {})["font"] = f"{type(e).__name__}: {e}"[:300]
    return [entry]


def main():
    if "--raw" in sys.argv:
        for line in sys.stdin:
            path = line.rstrip("\n").partition("\t")[0]
            print(json.dumps({"file": path, "fonts": raw(path)}), flush=True)
        return
    for line in sys.stdin:
        path, _, password = line.rstrip("\n").partition("\t")
        try:
            with pikepdf.open(path, password=password) as pdf:
                result = {"file": path, "fonts": fonts(pdf)}
        except Exception as e:  # noqa: BLE001
            result = {"file": path, "error": f"{type(e).__name__}: {e}"[:300]}
        print(json.dumps(result), flush=True)


main()
