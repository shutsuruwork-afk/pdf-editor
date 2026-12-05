"""Independent reading of page content streams with qpdf (through pikepdf), for cross-checking.

Reads lines "path<TAB>password" on stdin. For each file, writes one JSON line:
  {"file": path, "pages": [{"ref": [num, gen], "count": n, "hash": sha1}, ...]}  or  {"file": path, "error": msg}
With --detail PAGE_NUM, writes the canonical key of every operation of that page instead of the hash.

The canonical key of an operation must match test/helpers/content.ts (canonicalOp):
  operator "(" operands joined by "," ")"; numbers with 6 decimals; names "/" + hex of bytes;
  strings "(" hex ")"; arrays "[...]"; dictionaries "<<" sorted "/hexkey=value" without null values ">>";
  inline images "BI(" sha1 of the data without trailing white space ")".
"""
import hashlib, json, sys
from decimal import Decimal
import pikepdf


def name_bytes(s):
    s = s[1:] if s.startswith("/") else s
    try:
        return s.encode("latin-1")
    except UnicodeEncodeError:
        return s.encode("utf-8", "surrogateescape")


def unescape_name(b):
    """A name as written (/A#20B) to its bytes (A B)."""
    b = b[1:] if b.startswith(b"/") else b
    out = bytearray()
    i = 0
    while i < len(b):
        if b[i] == 0x23 and i + 2 < len(b) + 0 and all(c in b"0123456789abcdefABCDEF" for c in b[i + 1:i + 3]) and len(b[i + 1:i + 3]) == 2:
            out.append(int(b[i + 1:i + 3], 16))
            i += 3
        else:
            out.append(b[i])
            i += 1
    return bytes(out)


def num(x):
    f = float(x)
    if abs(f) >= 1e15:
        return "big"
    s = "%.6f" % f
    return "0.000000" if s == "-0.000000" else s


def key(o):
    if o is None:
        return "null"
    if isinstance(o, bool):
        return "true" if o else "false"
    if isinstance(o, (int, float, Decimal)):
        return num(o)
    if isinstance(o, pikepdf.Name):
        return "/" + unescape_name(bytes(o.unparse())).hex()
    if isinstance(o, pikepdf.String):
        return "(" + bytes(o).hex() + ")"
    if isinstance(o, pikepdf.Array):
        return "[" + ",".join(key(x) for x in o) + "]"
    if isinstance(o, pikepdf.Dictionary):
        items = []
        for k in o.keys():
            v = o.get(k)
            if v is None:
                continue
            items.append(("/" + name_bytes(k).hex(), key(v)))
        items.sort()
        return "<<" + ",".join(k + "=" + v for k, v in items) + ">>"
    if isinstance(o, pikepdf.Object):
        t = o._type_code
        return "?" + str(t)
    return "?" + type(o).__name__


def op_key(operands, op):
    if isinstance(operands, list) and operands and isinstance(operands[0], pikepdf.PdfInlineImage):
        # 終わりの空白をデータに含めるかは実装ごとに違う（qpdf は EI の前の改行も含める）ので、除いて比べる
        data = operands[0].read_raw_bytes().rstrip(b"\x00\t\n\x0c\r ")
        return "BI(" + hashlib.sha1(data).hexdigest() + ")"
    name = bytes(op.unparse()).decode("latin-1")
    return name + "(" + ",".join(key(x) for x in operands) + ")"


def pages_of(pdf, detail):
    out = []
    for page in pdf.pages:
        ref = list(page.objgen)
        if detail is not None and ref[0] != detail:
            continue
        try:
            ops = pikepdf.parse_content_stream(page)
            keys = [op_key(list(operands), op) for operands, op in ops]
        except Exception as e:  # noqa: BLE001 - report any failure of the independent reader
            out.append({"ref": ref, "error": str(e)[:200]})
            continue
        if detail is not None:
            out.append({"ref": ref, "ops": keys})
        else:
            h = hashlib.sha1("\n".join(keys).encode("latin-1", "surrogateescape")).hexdigest()
            out.append({"ref": ref, "count": len(keys), "hash": h})
    return out


def main():
    detail = int(sys.argv[2]) if len(sys.argv) > 2 and sys.argv[1] == "--detail" else None
    for line in sys.stdin:
        line = line.rstrip("\n")
        if not line:
            continue
        path, _, password = line.partition("\t")
        try:
            with pikepdf.open(path, password=password) as pdf:
                res = {"file": path, "pages": pages_of(pdf, detail)}
        except Exception as e:  # noqa: BLE001
            res = {"file": path, "error": str(e)[:200]}
        sys.stdout.write(json.dumps(res) + "\n")
        sys.stdout.flush()


main()
