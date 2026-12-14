import type { AuthorBlock, AuthorModel, AuthorOperation, NamedBlock, TypeStyle } from "./types";

/** The same two controls on the paper and over local stdio. Never change
 * other paragraphs that happen to refer to the same named style. */
export function authorLocalStyle(model:AuthorModel,block:AuthorBlock,changes:TypeStyle,newName:()=>string) {
  const old=block.style;
  const unique=old && /^local-[a-f0-9]{16}$/.test(old) &&
    model.blocks.filter(b=>b.style===old).length===1 && model.blocks.find(b=>b.style===old)?.id===block.id;
  const name=unique?old!:newName();
  if (!unique && model.styles && Object.hasOwn(model.styles,name)) throw new Error("style collision");
  const fields={...(old?model.styles?.[old]:undefined),...changes};
  return {op:"style",name,fields} as const satisfies AuthorOperation;
}

/** Duplicate the flowing content after the original, not its ID or pin. */
export function authorDuplicate({id,at:_pin,...block}:NamedBlock):AuthorOperation {
  return {op:"insert",block,after:id};
}
