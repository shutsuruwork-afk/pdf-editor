import { describe, expect, it } from "vitest";
import { RecoverySlot,openRecovery,recoveryFingerprint,recoveryKey,sealRecovery } from "../src/edit/recovery-slot";

class Disk {
  bytes=new Uint8Array(0);
  durable=new Uint8Array(0);
  failSync=false;
  partial=false;
  getSize(){return this.bytes.length;}
  truncate(n:number){const a=new Uint8Array(n);a.set(this.bytes.subarray(0,n));this.bytes=a;}
  flush(){if(this.failSync)throw Error("disk failure");this.durable=this.bytes.slice();}
  close(){}
  read(a:Uint8Array){a.set(this.bytes);return this.bytes.length;}
  write(a:Uint8Array){this.bytes=a.slice(0,this.partial?Math.floor(a.length/2):a.length);return this.bytes.length;}
  crash(){this.bytes=this.durable.slice();}
  slot(){return new RecoverySlot(this as unknown as FileSystemSyncAccessHandle);}
}

const pass="sample passphrase 42";
const payload=new TextEncoder().encode("%PDF-1.7\nNot a real document; synthetic test secret.");
const source=new TextEncoder().encode("original document identity");
async function fixture(){
 const [key,fingerprint]=await Promise.all([recoveryKey(pass),recoveryFingerprint(source)]);
 const packet=await sealRecovery(payload,fingerprint,key);
 return {key,fingerprint,packet};
}
describe("encrypted recovery write barriers",()=>{
 it("requires the same source, and authenticates payload and bytes",async()=>{
   const {fingerprint,packet}=await fixture();
   expect(await openRecovery(packet,fingerprint,pass)).toEqual(payload);
   const other=await recoveryFingerprint(source.slice(1));
   await expect(openRecovery(packet,other,pass)).rejects.toThrow("元と同じPDF");
   const tampered=packet.slice();tampered[tampered.length-1]=tampered[tampered.length-1]!^42;
   await expect(openRecovery(tampered,fingerprint,pass)).rejects.toThrow("元と同じPDF");
 });
 it("invalidates the durable previous copy before accepting a later mutation",async()=>{
   const {packet}=await fixture(),d=new Disk(),s=d.slot();
   const first=s.stamp;
   expect(s.writeIfCurrent(first,packet)).toBe(true);
   expect(d.durable).toEqual(packet);
   s.invalidate();
   expect(s.writeIfCurrent(first,packet)).toBe(false);
   d.crash();
   expect(d.slot().read()).toBeNull();
 });
 it("treats failed invalidation and partial writes as failures, not previous revisions",async()=>{
   const {packet}=await fixture(),d=new Disk(),s=d.slot();
   expect(s.writeIfCurrent(s.stamp,packet)).toBe(true);
   d.failSync=true;
   expect(()=>s.invalidate()).toThrow("disk failure");
   expect(s.hasPacket).toBe(true);
   d.crash();
   expect(d.slot().read()).toEqual(packet);
   d.failSync=false;s.invalidate();
   d.partial=true;
   expect(()=>s.writeIfCurrent(s.stamp,packet)).toThrow("完全に書けません");
   expect(s.hasPacket).toBe(true);
   expect(()=>s.read()).toThrow("完了していません");
   d.crash();
   expect(d.slot().read()).toBeNull();
 });
 it("allows only one published copy per stamp, never two historical slots",async()=>{
   const {packet,key,fingerprint}=await fixture(),d=new Disk(),s=d.slot();
   const next=await sealRecovery(payload.slice(0,-1),fingerprint,key);
   const begin=s.stamp;
   expect(s.writeIfCurrent(begin,packet)).toBe(true);
   expect(s.writeIfCurrent(begin,next)).toBe(false);
   s.invalidate();
   expect(s.writeIfCurrent(begin,next)).toBe(false);
   expect(s.writeIfCurrent(s.stamp,next)).toBe(true);
   expect(await openRecovery(s.read()!,fingerprint,pass)).toEqual(payload.slice(0,-1));
 });
});
