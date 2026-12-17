// 人が見ているタブにつなぐ MCP（docs/tab-bridge.md）。127.0.0.1 だけで待ち受け、画面そのものを配る。
// 開けるのは、起動した人が --allow で渡した PDF だけ（AI はパスを渡せない）。
import { options,usage } from "./bridge/tab.mjs";
import { failure } from "./bridge/guard.mjs";

const args=process.argv.slice(2);
if (!args.length || (args.length===1 && args[0]==="--help")) {
  process.stderr.write(usage+"\n");
  if (!args.length) process.exitCode=2;
} else {
  // 依存の警告で JSON-RPC を汚さない・文書の字を出さない
  for (const key of ["info","log","debug","warn","error"]) console[key]=()=>{};
  const abort=()=>process.exit(1);
  process.stdout.on("error",abort);
  process.on("uncaughtException",abort);
  process.on("unhandledRejection",abort);
  try {
    const {tabBridge}=await import("./bridge/tab.mjs");
    const {serve}=await import("./bridge/stdio.mjs");
    const bridge=await tabBridge(options(args));
    process.stderr.write(`タブで開く：${bridge.url}  合言葉：${bridge.code}\n`);
    await serve(bridge.call,process.stdin,process.stdout,bridge.spec);
    bridge.close();
  } catch(e) {
    const {code,next}=failure(e);
    process.stderr.write(code+": "+next+"\n");
    process.exitCode=2;
  }
}
