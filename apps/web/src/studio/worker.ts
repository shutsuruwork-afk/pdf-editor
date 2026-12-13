/// <reference lib="webworker" />
import {
  AuthorSession, authorRoleStyle, type AuthorBatch, type AuthorResult, type AuthorDraft,
} from "@pdf-editor/core";
import { problem, toIssue, type Candidate, type Command, type Response, type Snapshot, type StudioInput } from "./protocol";
import { studioFonts } from "./fonts";

const worker = self as unknown as DedicatedWorkerGlobalScope;
let current: AuthorSession | undefined;
let pending: { work: AuthorSession; batch: AuthorBatch; ticket: number; revision: string } | undefined;
let serial = 0;
let fonts: Promise<Record<string, Uint8Array>> | undefined;
const value = <T>(r: AuthorResult<T>) => { if (!r.ok) throw r.issue; return r.value; };

async function loadFonts() {
  try {
    // This exact same closed set is used for every document. No text, user
    // file names, glyph identifiers or API data participate in a URL.
    const pairs = await Promise.all(studioFonts.map(async ([id, path]) => {
      const url = new URL(import.meta.env.BASE_URL + "fonts/studio/" + path, self.location.href);
      if (url.origin !== self.location.origin) throw Error();
      const r = await fetch(url, { credentials: "omit", mode: "same-origin", redirect: "error", referrerPolicy: "no-referrer" });
      if (!r.ok) throw Error();
      const bytes = new Uint8Array(await r.arrayBuffer());
      if (!bytes.length) throw Error();
      return [id, bytes] as const;
    }));
    return Object.fromEntries(pairs);
  } catch {
    fonts = undefined;
    throw problem("作成用書体を読み込めません。", "font", "このサイトの書体ファイルを確認して、開き直してください。");
  }
}

async function start(input: StudioInput): Promise<Snapshot> {
  if (input.kind !== "paper") {
    const max = input.kind === "pdf" ? 128 : 4;
    if (input.file.size > max * 1024 * 1024) throw problem("開けるファイルは " + max + " MiB 以内です。", "limit");
  }
  const assets = { fonts: await (fonts ??= loadFonts()) };
  let result: AuthorResult<AuthorSession>;
  if (input.kind === "pdf") {
    result = AuthorSession.open(new Uint8Array(await input.file.arrayBuffer()), assets);
  } else {
    let draft: AuthorDraft;
    if (input.kind === "json") {
      try { draft = JSON.parse(await input.file.text()); }
      catch { throw problem("原稿 JSON を読めません。", "input", "UTF-8 の文書原稿を選んでください。"); }
    } else draft = input.draft;
    const pictures = input.kind === "paper" && input.art ? {images:{garden:new Uint8Array(await input.art.arrayBuffer())}} : {};
    result = AuthorSession.create(draft, { ...assets, ...pictures });
  }
  const next = value(result);
  const snapshot = read(next);
  pending = undefined;
  current = next;
  return snapshot;
}

function read(s: AuthorSession, ready?: {pdf:Uint8Array}): Snapshot {
  const model = s.model();
  const roles = Object.fromEntries(["heading1","heading2","heading3","paragraph","list","table","image",
    "shape","equation","contents"].map(role => [role,authorRoleStyle(model, role)]));
  return { ...s.inspect(), model, roles, pdf: ready?.pdf ?? s.save(), canUndo: s.canUndo, canRedo: s.canRedo };
}
function stale(): never {
  throw problem("開いている版と合いません。", "stale", "今の文書をもとに、もう一度提案してください。");
}

async function handle(msg: Command): Promise<unknown> {
  if (msg.kind === "start") return start(msg.body);
  const s = current;
  if (!s) return stale();
  if ("base" in msg.body && s.revision !== msg.body.base) return stale();
  switch (msg.kind) {
    case "find":
      return value(s.find(msg.body.query)).map(p => p.id);
    case "preview": {
      pending = undefined;
      const { batch, attachment } = msg.body;
      if (batch.base !== s.revision) return stale();
      let work = s;
      if (attachment) {
        if (attachment.file.size > 32 * 1024 * 1024) throw problem("画像は 32 MiB 以内で選んでください。", "limit");
        const data = new Uint8Array(await attachment.file.arrayBuffer());
        work = value(s.withImages(batch.base, { [attachment.id]: data }));
      }
      const p = value(work.preview(batch));
      const model = value(work.previewModel(batch));
      pending = { work, batch, ticket: ++serial, revision: p.revision };
      return { ...p, model, ticket: serial } satisfies Candidate;
    }
    case "cancel":
      if (pending?.ticket === msg.body.ticket) pending = undefined;
      return;
    case "commit": {
      const entry = pending;
      if (!entry || entry.ticket !== msg.body.ticket || entry.batch.base !== s.revision) return stale();
      // An acknowledgement is not an instruction to bypass any rejection.
      const result = value(entry.work.apply(entry.batch, { acceptWarnings: msg.body.acknowledge }));
      if (result.revision !== entry.revision) throw problem("下見と異なる版を受け取りました。", "revision");
      pending = undefined;
      current = entry.work;
      return read(current,result);
    }
    case "history": {
      pending = undefined;
      const p = value(s[msg.body.direction](s.revision));
      return read(s,p);
    }
    case "verify": return value(s.verify());
    case "export":
      if (pending) throw problem("まず変更を反映するか、下見を閉じてください。", "pending");
      value(s.verify());
      return msg.body.publish ? value(s.publish()) : s.save();
  }
}

// A file pick may yield while it is read. Serialize that interval as well.
let queue = Promise.resolve();
worker.onmessage = ({ data }: MessageEvent<Command>) => {
  queue = queue.then(async () => {
    let response: Response;
    const transfers: Transferable[] = [];
    try {
      const result = await handle(data);
      if (result instanceof Uint8Array) transfers.push(result.buffer);
      else if (result && typeof result === "object" && "pdf" in result && result.pdf instanceof Uint8Array) {
        transfers.push(result.pdf.buffer);
      }
      response = { id: data.id, ok: true, result };
    } catch (err) { response = { id: data.id, ok: false, issue: toIssue(err) }; }
    worker.postMessage(response, transfers);
  });
};
