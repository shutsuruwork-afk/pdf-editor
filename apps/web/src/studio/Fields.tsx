import { useEffect, type ReactNode, type RefObject } from "react";
import type { AuthorMatch } from "@pdf-editor/core";
import { Tool } from "./Icon";
import type { Studio, View } from "./studio";

export type Props={ studio:Studio; s:View };
// The inspector may have just switched from an outline drawer. Select only
// after its scroll and focus restoration; never interpolate IDs into CSS.
export function useHit(ref:RefObject<HTMLFormElement|null>,match?:AuthorMatch,shift=0){
  useEffect(()=>{
    if (!match) return;
    const frame=requestAnimationFrame(()=>{
      const box=ref.current;
      if (!box || !box.getClientRects().length) return;
      const key=match.id.startsWith("@") ? match.id : match.key;
      const input=Array.from(box.querySelectorAll<HTMLInputElement|HTMLTextAreaElement>("[data-match]"))
        .find(node=>node.dataset.match===key);
      if (!input) return;
      input.focus({preventScroll:true});
      input.setSelectionRange(match.offset+shift,match.offset+shift+match.length);
      input.scrollIntoView({block:"center",inline:"nearest"});
    });
    return ()=>cancelAnimationFrame(frame);
  },[match,ref]);
}
export function Field({label,children,note}: {label:string;children:ReactNode;note?:string}) {
  return <label className="folio-field"><span>{label}{note&&<small>{note}</small>}</span>{children}</label>;
}
export function Scalar({label,value,min=0,max=4000,unit="pt",change,optional,step="any"}:{
  label:string;value?:number;min?:number;max?:number;unit?:string;change:(v:number)=>void;
  optional?:boolean;step?:number|string;
}) {
  return <label className="folio-field"><span>{label}</span>
    <span className="folio-number"><input type="number" min={min} max={max} step={step} aria-label={label}
      value={value===undefined||!Number.isFinite(value)?"":value} placeholder={optional?"自動":""} required={!optional}
      onChange={e=>change(e.target.valueAsNumber)}/>{unit&&<small>{unit}</small>}</span>
  </label>;
}
export function Tick({label,value,change,disabled}:{
  label:string;value:boolean;change:(v:boolean)=>void;disabled?:boolean;
}) {
  return <label className="folio-tick"><input type="checkbox" checked={value} onChange={e=>change(e.target.checked)} disabled={disabled}/>{label}</label>;
}
export function FormBar({studio,s,can,preview}:{can:boolean;preview:()=>void}&Props) {
  return <div className="folio-form-bar">
    {s.draft&&<Tool icon="close" label="入力を取り消す" onClick={()=>studio.resetDraft()} />}
    <Tool icon="eye" disabled={!can} onClick={preview}>下見</Tool>
    <Tool type="submit" className="primary" icon="check" disabled={!can} title="Ctrl / ⌘ + Enter">反映</Tool>
  </div>;
}
export function shortcut(e:React.KeyboardEvent<HTMLFormElement>) {
  if (e.key==="Enter" && (e.metaKey||e.ctrlKey) && !e.nativeEvent.isComposing) {
    e.preventDefault();
    e.currentTarget.requestSubmit();
  }
}
