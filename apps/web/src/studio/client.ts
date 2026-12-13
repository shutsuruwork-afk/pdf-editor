import type { AuthorIssue } from "@pdf-editor/core";
import { problem, type Job, type Response } from "./protocol";

/** A studio owns exactly one authoring worker; no global document or file handle. */
export class StudioClient {
  private serial = 0;
  private closed = false;
  private readonly pending = new Map<number, { ok: (value: unknown) => void; fail: (issue: AuthorIssue) => void }>();
  private readonly worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module", name: "pdf-editor/studio" });

  constructor() {
    this.worker.onmessage = ({ data }: MessageEvent<Response>) => {
      const handler = this.pending.get(data.id);
      if (!handler) return;
      this.pending.delete(data.id);
      if (data.ok) handler.ok(data.result);
      else handler.fail(data.issue);
    };
    this.worker.onerror = this.worker.onmessageerror = () => this.dispose();
  }

  ask<K extends keyof Job>(kind: K, body: Job[K][0]): Promise<Job[K][1]> {
    if (this.closed) return Promise.reject(this.failure());
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { ok: resolve as (v: unknown) => void, fail: reject });
      try { this.worker.postMessage({ id, kind, body }); }
      catch {
        this.pending.delete(id);
        reject(problem("この形式の操作は渡せません。"));
      }
    });
  }
  private failure() {
    return problem("文書の処理が停止しました。", "closed", "直前の編集用ファイルを開き直してください。");
  }
  dispose() {
    this.closed = true;
    this.worker.terminate();
    for (const p of this.pending.values()) p.fail(this.failure());
    this.pending.clear();
  }
}
