// 橋渡し（packages/core/scripts/tab-mcp.mjs）を MCP の標準入出力で起こし、道具を呼ぶ（gate の試し用）。
// 管理下の tab-bridge.gate.test.ts は同じ形を中に持つ（変えるには監査役の承認が要るので、まだこちらに寄せていない）
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../../../packages/core/scripts/tab-mcp.mjs", import.meta.url));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Result = { structuredContent: any; content: { type: string; text?: string; data?: string; mimeType?: string }[]; isError: boolean };

export async function startBridge(docs: string, dist: string, name = "Test Agent") {
  const child: ChildProcessWithoutNullStreams = spawn(process.execPath, [script, "--allow", docs, "--app", dist]);
  let buf = "";
  const waits = new Map<number, (m: { result: Result }) => void>();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (d: string) => {
    buf += d;
    for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) {
      const m = JSON.parse(buf.slice(0, i));
      waits.get(m.id)?.(m);
    }
  });
  let n = 0;
  const rpc = (method: string, params: object) => new Promise<{ result: Result }>((done) => {
    const id = ++n;
    waits.set(id, done);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name, version: "1" } });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  /** 道具の答え（MCP の content ごと） */
  const call = async (tool: string, args: object = {}) => (await rpc("tools/call", { name: tool, arguments: args })).result;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tool = async (tool: string, args: object = {}): Promise<any> => (await call(tool, args)).structuredContent;
  return { tool, call, close: () => child.kill() };
}
