// Load only this checkout's TypeScript. Document data never participates in module resolution.
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";

const root=new URL("../../src/",import.meta.url).href;
registerHooks({resolve(specifier,ctx,next) {
  if (ctx.parentURL?.startsWith(root) && specifier.startsWith(".")) {
    const url=new URL(specifier,ctx.parentURL).href;
    if (url.startsWith(root)) {
      for (const suffix of [".ts","/index.ts"]) if (existsSync(new URL(url+suffix))) return next(url+suffix,ctx);
    }
  }
  return next(specifier,ctx);
}});
export async function authoring() { return (await import("../../src/index.ts")).AuthorSession; }
export const { initialize,edited }=await import("../../src/authoring/model.ts");
export const { proposalRefusal,proposalImpact }=await import("../../src/authoring/proposal.ts");
