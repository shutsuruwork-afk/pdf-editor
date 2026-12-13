// Validate every untrusted message at the boundary, before any operation.
import { createHash, randomBytes } from "node:crypto";

export const sha = bytes => createHash("sha256").update(bytes).digest("hex");
export const nonce = () => randomBytes(16).toString("hex");
export const record = v => v!==null && typeof v==="object" && !Array.isArray(v);
export const own = (o,k) => Object.hasOwn(o,k);
export const hex = (v,n) => typeof v==="string" && v.length===n && /^[a-f0-9]+$/.test(v);
export const id = v => typeof v==="string" && /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,79}$/u.test(v)
  && !own(Object.prototype,v) && v!=="prototype";

const hints = {
  input:"指定の命令、名前、型を確認してください。余分な指定は受け付けません。",
  scope:"許可した範囲だけを指定してください。対象を広げるには本人が新しく開始します。",
  source:"原稿か素材が変わりました。本人に対象を確かめてもらい、新たに開始してください。",
  stale:"pdf_connect で現在版を確認し、読み直して変更を組み直してください。",
  proposal:"下見が古いか見つかりません。もう一度 pdf_preview を実行してください。",
  approval:"手元の人の確認が必要です。承認が済むまで反映しません。",
  warning:"警告があります。内容を直すか、人が実物を確認できるようにしてください。",
  limit:"件数、本文の長さ、行数またはページ数を減らしてください。",
  expiry:"許可が期限切れです。本人に新しい受け渡しを依頼してください。",
  consumed:"この受け渡しは完了しています。新しい版または許可が必要です。",
  mode:"現在のモードでは利用できません。pdf_connect の利用条件を確認してください。",
  output:"出力できません。既存のファイルを上書きせず、新しい出力先を本人に指定してもらってください。",
  changed:"手元で確かめた下見か許可が変更されました。反映せず、本人の確認をやり直してください。",
  evidence:"実際のPDFで確認できません。部品と書体を確認してください。",
  history:"この版から指定の方向に戻せる一括操作がありません。",
  local:"ローカル処理を完了できませんでした。本人がファイルと設定を確認してください。",
};
export class Problem extends Error {
  constructor(code,details={}) {
    super(code);
    this.info={code, ...details, next:details.next ?? hints[code] ?? hints.input};
  }
}
export function requireThat(condition,code="input",details) {
  if (!condition) throw new Problem(code,details);
}
export function exact(v, allowed, required="") {
  requireThat(record(v) && Object.keys(v).every(k=>allowed.split(" ").includes(k))
    && (!required || required.split(" ").every(k=>own(v,k))));
}
export const failure = e => (e instanceof Problem ? e : new Problem("local")).info;

const decoder = new TextDecoder("utf-8",{fatal:true,ignoreBOM:true});
export const inputLimit = 1152*1024;
/** Reject duplicate (also escaped) keys instead of silently letting the last one
 * decide the authority, target or command. Bound depth before recursive traversal. */
export function parse(bytes) {
  const s=decoder.decode(bytes);
  const stack=[];
  let nodes=0;
  for (let i=0;i<s.length;i++) {
    const c=s[i];
    if (c==='"') {
      const start=i;
      while (++i<s.length && s[i]!=='"') if (s[i]==="\\") i++;
      let j=i+1;
      while (j<s.length && /\s/.test(s[j])) j++;
      if (s[j]===":") {
        const k=JSON.parse(s.slice(start,i+1)), seen=stack.at(-1);
        requireThat(seen && !seen.has(k) && k!=="__proto__" && k!=="prototype" && k!=="constructor");
        seen.add(k);
      }
    } else if (c==="[" || c==="{") {
      requireThat(stack.length<24,"limit");
      stack.push(c==="{" ? new Set() : null);
    } else if (c==="]" || c==="}") stack.pop();
  }
  return JSON.parse(s,(k,v)=>{
    requireThat(++nodes<=150_000 && k.length<=256 && !/\p{Cs}/u.test(k)
      && (typeof v!=="number" || Number.isFinite(v)) && (typeof v!=="string" || !/\p{Cs}/u.test(v)));
    return v;
  });
}
