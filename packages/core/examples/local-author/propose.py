"""Convert one authorized UI selection + local operation batch into one response.
Usage: python3 -B propose.py REQUEST.json OPERATIONS.json NEW_RESPONSE.json
OPERATIONS is a JSON array. The originating UI still owns the one-time grant.
"""
import asyncio
import json
import sys
from pathlib import Path

from client import local


def unique(pairs):
    row = dict(pairs)
    if len(row) != len(pairs):
        raise ValueError("duplicate key")
    return row


async def main():
    request, actions, reply = (Path(x).absolute() for x in sys.argv[1:])
    if not actions.is_file() or actions.stat().st_size > 1_048_576:
        raise ValueError("needs one small JSON array")
    ops = json.loads(actions.read_text(encoding="utf-8"), object_pairs_hook=unique)
    if not isinstance(ops, list):
        raise ValueError("expected a JSON array")
    json.dumps(ops, allow_nan=False)
    async with local("--ui", request, "--reply", reply) as (call, _):
        preview = await call("preview", ops=ops)
        if preview["layoutChecked"] or not preview["needsUI"]:
            raise ValueError("unexpected server mode")
        report = await call("reply", proposal=preview["proposal"])
        assert report == {"exported": True, "applied": False, "needsUI": True}
        print(json.dumps(report))


if __name__ == "__main__":
    asyncio.run(main())
