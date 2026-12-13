// One session, one serialized stream. No files, network access or dynamic code.
import { AuthorSession } from "../../src/authoring";

let session, fonts;
const value=r=>{ if (!r.ok) throw r.issue; return r.value; };
const state=()=>({revision:session.revision, canUndo:session.canUndo, canRedo:session.canRedo});
const snapshot=()=>({...state(),...session.inspect(),pdf:session.save()});
self.onmessage=({data:m})=>{
  try {
    let r;
    switch (m.action) {
      case "start":
        if (m.fonts) fonts=m.fonts;
        session=value(m.file?AuthorSession.open(m.file,{fonts}):AuthorSession.create(m.draft,{fonts}));
        r=snapshot(); break;
      case "committed": r=snapshot(); break;
      case "inspect": r={...session.inspect(),...state()}; break;
      case "find": r=value(session.find(m.query)); break;
      case "copy": r=value(session.copyText(m.id)); break;
      case "read": r=value(session.read(m.id)); break;
      case "measure": r=value(session.measure(m.block,m.width)); break;
      case "hit": r=session.hit(m.page,m.x,m.y);break;
      case "verify": r=value(session.verify()); break;
      case "preview": r=value(session.preview(m.batch));break;
      case "apply": r={...value(session.apply(m.batch,{acceptWarnings:m.acceptWarnings})),...state()};break;
      case "undo": r={...value(session.undo(m.base)),...state()};break;
      case "redo": r={...value(session.redo(m.base)),...state()};break;
      case "publish": r={pdf:value(session.publish())};break;
      case "save": value(session.verify()); r={pdf:session.save()}; break;
      default: throw Error("未知の命令です。");
    }
    self.postMessage({seq:m.seq,ok:true,value:r}, r?.pdf ? [r.pdf.buffer] : []);
  } catch (e) {
    self.postMessage({seq:m.seq,ok:false,issue:e?.severity ? e : {
      severity:"reject",code:"local",message:String(e?.message ?? e),next:"文書と指定内容を確認してください。",
    }});
  }
};
