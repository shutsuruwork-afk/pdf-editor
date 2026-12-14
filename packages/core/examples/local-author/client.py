"""MCP over local pipes only. Run from a trusted checkout after pnpm install.
Optional client dependency: mcp==2.0.0 or mcp==1.29.0. There is no model, subprocess shell, or network client here.
"""
import json
import mcp
from importlib.metadata import version
import shutil
from contextlib import asynccontextmanager, AsyncExitStack
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

SERVER = Path(__file__).resolve().parents[2] / "scripts/author-mcp.mjs"


@asynccontextmanager
async def local(*args):
    server = StdioServerParameters(
        command=shutil.which("node") or "node",
        args=["--experimental-transform-types", str(SERVER), *map(str, args)],
    )
    async with AsyncExitStack() as stack:
        modern = version("mcp").startswith("2.")
        if modern:
            client = await stack.enter_async_context(mcp.Client(stdio_client(server)))
            assert client.protocol_version == "2026-07-28"
            assert client.server_capabilities.tools is not None
        else:
            read, write = await stack.enter_async_context(stdio_client(server))
            client = await stack.enter_async_context(ClientSession(read, write))
            hello = await client.initialize()
            assert hello.protocolVersion == "2025-11-25"
            assert hello.capabilities.tools is not None
        tools = await client.list_tools()
        names = {t.name for t in tools.tools}
        assert {"pdf_connect", "pdf_preview", "pdf_commit", "pdf_math" if "--pdf" in args else "pdf_reply"} <= names

        context = {}

        async def call(name, *, expect=None, **data):
            tool = "pdf_" + name
            assert tool in names
            arguments = data if name == "connect" else {**context, **data}
            result = await client.call_tool(tool, arguments)
            payload = result.structured_content if modern else result.structuredContent
            assert len(result.content) == 1 and json.loads(result.content[0].text) == payload
            if (result.is_error if modern else result.isError):
                code = payload["issue"]["code"]
                if code != expect:
                    raise RuntimeError(f"{tool}: {code}, {payload['issue']['next']}")
            elif expect:
                raise RuntimeError(f"{tool}: expected refusal {expect}")
            elif name in ("connect", "commit", "history"):
                context.update(handle=payload["handle"], base=payload["base"])
            return payload

        state = await call("connect")
        yield call, state
