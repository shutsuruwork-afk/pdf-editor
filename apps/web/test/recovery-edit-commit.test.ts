import { expect, it } from "vitest";
import { PdfDocument } from "@pdf-editor/core";
import { EditSession } from "../src/edit/session";
import { RecoverySlot, recoveryFingerprint, recoveryKey, sealRecovery } from "../src/edit/recovery-slot";

class DurableFile {
  bytes = new Uint8Array<ArrayBuffer>(new ArrayBuffer(0));
  durable = new Uint8Array<ArrayBuffer>(new ArrayBuffer(0));
  failFlush = false;
  attempts = 0;
  getSize() { return this.bytes.length; }
  truncate(n: number) { this.attempts++; this.bytes = this.bytes.slice(0, n); }
  flush() { if (this.failFlush) throw new Error("synthetic flush failure"); this.durable = this.bytes.slice(); }
  close() {}
  read(out: Uint8Array) { out.set(this.bytes); return this.bytes.length; }
  write(bytes: Uint8Array<ArrayBuffer>) { this.bytes = bytes.slice(); return bytes.length; }
}

function paper(): Uint8Array<ArrayBuffer> {
  const content = "BT /F1 16 Tf 30 150 Td (DRAFT) Tj 0 -65 Td (UNCHANGED) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    "<< /Length " + content.length + " >>\nstream\n" + content + "\nendstream",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  ];
  let pdf = "%PDF-1.7\n";
  const offsets = objects.map((object, i) => {
    const at = pdf.length;
    pdf += (i+1)+" 0 obj\n"+object+"\nendobj\n";
    return at;
  });
  const start = pdf.length;
  return new TextEncoder().encode(pdf + "xref\n0 6\n0000000000 65535 f \n"+
    offsets.map(at=>String(at).padStart(10,"0")+" 00000 n \n").join("")+
    "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n"+start+"\n%%EOF\n");
}

async function draft() {
  const original = paper(), doc = PdfDocument.load(original);
  const session = new EditSession(doc);
  session.press(0, [67, 153], 5, "caret");
  session.moveToEdge("end", false);
  session.insert("X");
  expect(session.getSnapshot().revision).toBe(1);
  const plan = session.prepareSave();
  if (plan.status !== "ready") throw new Error("the fixture must be inspected successfully");
  const fingerprint = await recoveryFingerprint(original);
  const secret = await recoveryKey("synthetic draft tests only");
  const packet = await sealRecovery(plan.bytes as Uint8Array<ArrayBuffer>,fingerprint,secret);
  const disk = new DurableFile();
  const slot = new RecoverySlot(disk as unknown as FileSystemSyncAccessHandle);
  session.recoveryBarrier={present:()=>slot.hasPacket,invalidate:()=>slot.invalidate()};
  return {session, doc, packet, disk, slot};
}

it("keeps the identical durable current copy after a real no-op, even if storage would fail", async () => {
  const {session, doc, packet, disk, slot}=await draft();
  const before = doc.changeMark(), mark = session.editor.historyPoint;
  expect(slot.writeIfCurrent(slot.stamp, packet)).toBe(true);
  const calls = disk.attempts;
  disk.failFlush = true;
  session.moveToEdge("start", false);
  session.remove(-1);
  expect(session.getSnapshot().revision).toBe(1);
  expect(session.getSnapshot().notice).toBeNull();
  expect(session.editor.historyPoint).toBe(mark);
  expect(doc.changeMark()).toEqual(before);
  expect(disk.attempts).toBe(calls);
  expect(disk.durable).toEqual(packet);
  expect(slot.read()).toEqual(packet);
});

it("rolls back a tentative deletion if the durable older copy cannot be invalidated", async () => {
  const {session, doc, packet, disk, slot}=await draft();
  const before = doc.changeMark(), mark = session.editor.historyPoint;
  const selection = session.getSnapshot().selection;
  expect(slot.writeIfCurrent(slot.stamp, packet)).toBe(true);
  disk.failFlush = true;
  session.remove(-1);
  const denied = session.getSnapshot();
  expect(denied.notice?.text).toContain("この変更は行っていません");
  expect(denied.selection).toBe(selection);
  expect(denied.revision).toBe(1);
  expect(denied.canUndo).toBe(true);
  expect(denied.canRedo).toBe(false);
  expect(session.editor.historyPoint).toBe(mark);
  expect(doc.changeMark()).toEqual(before);
  expect(session.page(0)?.lines[0]?.line.text).toBe("DRAFTX");
  expect(disk.durable).toEqual(packet); // The requested deletion never became an edit.

  disk.failFlush = false;
  session.remove(-1);
  expect(session.getSnapshot().revision).toBe(2);
  expect(session.page(0)?.lines[0]?.line.text).toBe("DRAFT");
  expect(disk.durable.length).toBe(0);
  expect(slot.read()).toBeNull();
  session.undo();
  expect(session.page(0)?.lines[0]?.line.text).toBe("DRAFTX");
  session.redo();
  expect(session.page(0)?.lines[0]?.line.text).toBe("DRAFT");
});

it("allows only the newest epoch to publish after an accepted deletion", async () => {
  const {session, packet, disk, slot}=await draft();
  const sealingFromBefore = slot.stamp;
  session.remove(-1);
  expect(session.getSnapshot().revision).toBe(2);
  expect(slot.writeIfCurrent(sealingFromBefore, packet)).toBe(false);
  expect(disk.durable.length).toBe(0);
  expect(slot.read()).toBeNull();
});
