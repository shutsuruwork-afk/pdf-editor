"""Two real MCP processes: make an editable booklet, then change only two parts.
Usage: python3 compose.py /path/to/.corpus/fonts NEW_DIRECTORY
Uses explicit direct editing and one fresh output per process for this fictitious example only.
"""
import asyncio
import json
import sys
from pathlib import Path
from time import perf_counter

from client import local


def booklet():
    styles = {
        "body": dict(size=11.5, leading=1.7, color="#233548", after=10),
        "folio": dict(size=9, color="#466080"),
        "heading": dict(font="serif", size=29, leading=1.32, before=8, after=10, color="#172e46"),
        "tag": dict(font="bold", size=10, color="#ac4129", after=3),
        "subtitle": dict(font="bold", size=13.5, before=9, after=6, color="#24597d"),
        "deck": dict(size=13.0, leading=1.65, color="#364f6c", after=16),
        "table": dict(size=11.0, leading=1.4, padding=7, accent="#24597d", fill="#ebf2f9", after=14),
        "ticket": dict(size=11.5, font="bold", padding=12, fill="#fff0dc", color="#753512", after=16),
        "equation": dict(size=18, fill="#edf4fa", color="#203a55", padding=12, after=12),
        "tip": dict(size=11.2, leading=1.6, color="#204f60", fill="#ebf6f1", padding=12, after=10),
        "list": dict(size=11.5, leading=1.6, accent="#9b3924", after=10),
    }
    ops = [
        dict(op="title", text="灯台のそばで、波を読む。"),
        dict(op="paper", fields=dict(
            header="TIDELINE    /    FIELD NOTES                                            潮見町　海辺の観察ノート",
            footer="架空の観察会　 /　 参加のしおり　　　　{page}   /   {pages}",
            maxPages=2, margin=[55, 50, 51, 50])),
        *(dict(op="style", name=k, fields=v) for k, v in styles.items()),
    ]

    def add(name, kind="paragraph", **kw):
        ops.append({"op": "insert", "block": {"id": name, "kind": kind, **kw}})

    def page(n, tag, title):
        add(f"line{n}", "shape", shape="line", height=2, stroke="#dd633b")
        add(f"tag{n}", text=f"0{n}      /      {tag}", style="tag")
        add(f"title{n}", "heading", text=title)

    page(1, "OBSERVATION     海辺で見るもの", "灯台のそばで、波を読む。")
    add("intro", text="水面のうねりをひとつ見つけたら、次の山が届くまで耳を澄ませてみよう。\n波のリズムを、時計と鉛筆だけで測る小さな観察会です。", style="deck")
    add("method", text="同じ場所を通る、波の山を追う", style="subtitle")
    add("instructions", "list", ordered=True, items=[
        "柵の内側に立ち、灯台の足元にある白い杭を目印に決めます。",
        "一つ目の山が杭を通った瞬間に、時計のスタートを押します。",
        "十一個目の山で時計を止めます。この間に波が十回届きました。",
    ])
    add("rule", text="周期は、かかった時間を波の回数で割ったもの", style="subtitle")
    add("period", "equation", latex=r"T=\frac{t}{n}")
    add("explanation", text="たとえば、十回にかかった時間 t が 68 秒、回数 n が 10 回なら、周期 T は 6.8 秒。波の間隔が揃わなくても、そのまま記録してかまいません。")
    add("record-head", text="二人で交代しながら、三回測って比べる", style="subtitle")
    add("record", "table", columns=[
        dict(id="run", label="観察例"), dict(id="seconds", label="計測時間", align="end"),
        dict(id="period", label="平均周期", align="end"), dict(id="memo", label="気づき", weight=1.65),
    ], rows=[
        dict(id=f"r{i}", cells=dict(run=f"第 {i} 回", seconds=f"{sec} 秒", period=f"{sec/10:.1f} 秒", memo=memo))
        for i, (sec, memo) in enumerate([(68, "遠くに船が見える"), (72, "少し風が強まる"), (65, "細かい波が重なる")], 1)
    ])
    add("safety", style="tip", text="観察は展望台の柵の内側だけで。海に下りず、強風時や波しぶきが届く日は観察をやめ、室内で記録を読み比べます。")
    add("split", "break")

    page(2, "PROGRAM     当日の流れ", "夕方の海を歩く、九十分。")
    add("meeting", text="集合　 潮見町の資料室前　　15:00 から 16:30 まで", style="ticket")
    add("route", text="資料室から海辺の遊歩道を通り、岬の展望台まで歩きます。帰りは同じ道を戻り、資料室でそれぞれの記録を一枚のグラフにまとめます。", style="deck")
    add("timetable", "table", columns=[
        dict(id="time", label="開始時刻", weight=0.8), dict(id="place", label="場所", weight=1.1),
        dict(id="event", label="すること", weight=2.5),
    ], rows=[
        dict(id=key, cells=dict(time=time, place=place, event=event))
        for key, time, place, event in [
            ("start", "15:00", "資料室前", "受付、観察の準備と注意事項の確認"),
            ("walk", "15:10", "遊歩道", "遠くの水面と手前の波を見比べる"),
            ("observe", "15:25", "岬の展望台", "二人一組で波の周期を三回測る"),
            ("return", "15:55", "遊歩道", "観察中に気づいたことを話しながら戻る"),
            ("share", "16:05", "資料室", "記録を持ち寄り、グラフに点を打つ"),
            ("finish", "16:30", "資料室", "記録用紙を持ち帰り、解散"),
        ]
    ])
    add("pack", text="持ちもの", style="subtitle")
    add("bag", "list", items=[
        "鉛筆、消しゴム、用紙が風に飛ばされないようにするクリップ",
        "秒数を測れる時計、またはストップウォッチ付きの携帯電話",
        "歩きやすい靴、風を通しにくい上着、飲みもの",
    ])
    add("question", text="帰る前に、ひとつだけ考えてみよう", style="subtitle")
    add("ask", text="同じ場所にいて、同じ海を見たのに、二組の記録が少しずれたのはなぜでしょう。目印の位置、波の選び方、風向きのうち一つを変え、次にどう確かめるかを考えてみてください。", style="tip")
    return ops


async def main():
    fonts, out = (Path(x).resolve() for x in sys.argv[1:])
    out.mkdir(mode=0o700)
    first, last = out / "booklet.pdf", out / "new-schedule.pdf"
    timings = {}
    mark = perf_counter()

    def lap(k):
        nonlocal mark
        now = perf_counter()
        timings[k] = round(1000 * (now - mark), 2)
        mark = now

    async with local("--blank", "--fonts", fonts, "--apply", "--editable", first) as (call, empty):
        lap("launch")
        assert empty["parts"] == 0
        preview = await call("preview", ops=booklet())
        lap("create_preview")
        assert preview["pages"] == 2 and not preview["needsReview"]
        proof = await call("check", proposal=preview["proposal"], id="period")
        lap("equation_pdfjs")
        assert proof["rendering"]["ink"] > 0 and proof["rendering"]["lumaRange"] > 80
        first_change = await call("commit", proposal=preview["proposal"])
        lap("commit")
        assert first_change["base"] == preview["target"]
        saved = await call("save")
        lap("save")

    async with local("--document", first, "--only", "meeting", "--only", "timetable",
                    "--fonts", fonts, "--apply", "--publish", last) as (call, start):
        lap("reopen")
        assert start["parts"] == 2 and start["base"] == saved["sha256"]
        visible = await call("structure")
        assert [b["id"] for b in visible["items"]] == ["meeting", "timetable"]
        await call("read", id="intro", expect="scope")
        assert (await call("find", query="15:00"))["total"] == 2
        rows = (await call("read", id="timetable"))["block"]["rows"]
        changes = [dict(op="update", id="meeting", fields={"text":"集合　 潮見町の資料室前　　15:20 から 16:50 まで"})]
        for row in rows:
            hour, minute = map(int, row["cells"]["time"].split(":"))
            h, m = divmod(hour*60 + minute + 20, 60)
            changes.append(dict(op="cell", id="timetable", row=row["id"], column="time", value=f"{h:02}:{m:02}"))
        await call("preview", ops=changes + [{"op":"remove", "id":"intro"}], expect="scope")
        assert (await call("connect"))["base"] == start["base"]
        lap("read_and_refuse")
        proposal = await call("preview", ops=changes)
        lap("revise_preview")
        assert set(proposal["diff"]["changed"]) == {"meeting", "timetable"} and not proposal["needsReview"]
        note = await call("check", proposal=proposal["proposal"], id="meeting")
        lap("notice_pdfjs")
        assert note["rendering"]["lumaRange"] > 80
        revised = await call("commit", proposal=proposal["proposal"])
        lap("revise_commit")
        assert revised["base"] == proposal["target"]
        await call("commit", base=start["base"], proposal=proposal["proposal"], expect="stale")
        await call("history", direction="undo")
        assert (await call("find", query="15:00"))["total"] == 2
        await call("history", direction="redo")
        assert (await call("find", query="15:00"))["total"] == 0
        lap("stale_undo_redo")
        result = await call("save")
        lap("publish")
        await call("save", expect="consumed")
    print(json.dumps({"created":saved["sha256"],"parts":first_change["parts"],"pages":2,
                      "scope":2,"changed":proposal["diff"]["changed"],"batch":len(changes),
                      "equation":proof["rendering"],"notice":note["rendering"],
                      "published":result["sha256"],"ms":timings}, ensure_ascii=False))


if __name__ == "__main__":
    asyncio.run(main())
