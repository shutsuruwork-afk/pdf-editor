/** Only colour the change itself when its two edges are unambiguous.
 * Never claim that one of two identical deletions was the intended one, or
 * split a combining mark from its base. Long changes retain the full text. */
export function changedSpan(old:string, proposed:string) {
  if (!old || !proposed || old===proposed || old.length+proposed.length>16_384 ||
      typeof Intl.Segmenter!=="function") return;
  const seg=new Intl.Segmenter("ja",{granularity:"grapheme"});
  const graphemes=(s:string)=>Array.from(seg.segment(s),g=>g.segment);
  const a=graphemes(old), b=graphemes(proposed);
  const common=Math.min(a.length,b.length);
  let left=0,right=0;
  while(left<common && a[left]===b[left])left++;
  while(right<common && a.at(-1-right)===b.at(-1-right))right++;
  if (left+right>common||left+right===0)return;
  const split=(x:string[])=>[x.slice(0,left).join(""),x.slice(left,x.length-right).join(""),x.slice(x.length-right).join("")] as const;
  return {was:split(a),next:split(b)};
}
