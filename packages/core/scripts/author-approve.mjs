// A human must invoke this outside of MCP. Not installed as a tool.
import { confirm } from "./bridge/vault.mjs";

const args=process.argv.slice(2);
try {
  if (args.length===1) {
    const {sha256,approvalCode,expiresAt}=confirm(args[0]);
    console.log("手元の preview.pdf と review.json を確認してください。");
    console.log("PDF SHA-256:",sha256,"\n有効期限:",new Date(expiresAt).toISOString());
    console.log("この下見の一括反映に同意する場合だけ、同じコマンドの末尾に --approve "+approvalCode+" を足します。");
  } else if (args.length===3 && args[1]==="--approve" && /^[a-f0-9]{16}$/.test(args[2])) {
    confirm(args[0],args[2]);
    console.log("この下見の反映を一度だけ許可しました。まだ保存はされていません。");
  } else throw new Error();
} catch {
  console.error("承認できません。対象、期限、確認番号、承認済みかを確かめてください。");
  process.exitCode=2;
}
