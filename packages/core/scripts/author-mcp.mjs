// No listener, network client, default document, dynamic file arguments or log.
import { options,usage } from "./bridge/vault.mjs";
import { failure } from "./bridge/guard.mjs";

const args=process.argv.slice(2);
if (!args.length || (args.length===1 && args[0]==="--help")) {
  process.stderr.write(usage+"\n");
  if (!args.length) process.exitCode=2;
} else {
  // Never let dependency warnings contaminate JSON-RPC or echo document strings.
  for (const key of ["info","log","debug","warn","error"]) console[key]=()=>{};
  const abort=()=>process.exit(1);
  process.stdout.on("error",abort);
  process.on("uncaughtException",abort);
  process.on("unhandledRejection",abort);
  try {
    const config=options(args);
    const {workspace}=await import("./bridge/workspace.mjs");
    const {serve}=await import("./bridge/stdio.mjs");
    await serve(await workspace(config));
  } catch(e) {
    const {code,next}=failure(e);
    process.stderr.write(code+": "+next+"\n");
    process.exitCode=2;
  }
}
