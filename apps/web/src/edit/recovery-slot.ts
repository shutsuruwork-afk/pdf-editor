// Recovery holds one encrypted copy, never an edit log or a previous revision.
const MAGIC = new TextEncoder().encode("PDFEditorRecovery/1\0");
const SALT = 16, NONCE = 12, TAG = 16;
const HEADER = MAGIC.length + SALT + NONCE;
export const recoveryLimit = 32 * 1024 * 1024;

type Bytes = Uint8Array<ArrayBuffer>;
export type RecoverySecret = { key: CryptoKey; salt: Bytes };
export async function recoveryKey(passphrase: string, salt = crypto.getRandomValues(new Uint8Array(SALT))): Promise<RecoverySecret> {
  if (passphrase.length < 12 || passphrase.length > 1024) throw new Error("復旧用の合言葉は12文字以上にしてください。");
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(passphrase),"PBKDF2",false,["deriveKey"]);
  const key = await crypto.subtle.deriveKey({name:"PBKDF2", hash:"SHA-256", iterations:600_000, salt},material,
    {name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  return { key, salt };
}
/** The default has no extra password. This key is non-extractable through
 * Web Crypto, but someone controlling this browser profile/origin can use it. */
export async function deviceRecoveryKey(create: boolean): Promise<RecoverySecret> {
  const next=create?await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]):null;
  const db=await new Promise<IDBDatabase>((resolve,reject)=>{
    const request=indexedDB.open("pdf-editor-recovery-keys-v1",1);
    request.onupgradeneeded=()=>request.result.createObjectStore("keys");
    request.onerror=()=>reject(request.error);
    request.onsuccess=()=>resolve(request.result);
  });
  try {
    return await new Promise<RecoverySecret>((resolve,reject)=>{
      const tx=db.transaction("keys",create?"readwrite":"readonly",{durability:"strict"});
      const store=tx.objectStore("keys");
      const lookup=store.get("device");
      let key:CryptoKey|null=null;
      lookup.onsuccess=()=>{
        key=(lookup.result??next) as CryptoKey|null;
        if(lookup.result===undefined&&key)store.put(key,"device");
      };
      tx.onabort=tx.onerror=()=>reject(new Error("復旧用の鍵を確認できません。"));
      tx.oncomplete=()=>{
        if(!key||key.extractable||key.algorithm.name!=="AES-GCM")reject(new Error("復旧用の鍵を確認できません。"));
        else resolve({key,salt:new Uint8Array(SALT)});
      };
    });
  } finally { db.close(); }
}
export async function recoveryFingerprint(source: Bytes): Promise<Bytes> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256",source));
}
export async function sealRecovery(bytes: Bytes, fingerprint: Bytes, secret: RecoverySecret): Promise<Bytes> {
  if (bytes.length < 1 || bytes.length > recoveryLimit || fingerprint.length !== 32) throw new Error("復旧用コピーの範囲外です。");
  const header=new Uint8Array(HEADER);
  header.set(MAGIC);
  header.set(secret.salt,MAGIC.length);
  const nonce=crypto.getRandomValues(new Uint8Array(NONCE));
  header.set(nonce,MAGIC.length+SALT);
  const aad=new Uint8Array(HEADER+32);
  aad.set(header);aad.set(fingerprint,HEADER);
  const body=await crypto.subtle.encrypt({name:"AES-GCM",iv:nonce,additionalData:aad},secret.key,bytes);
  const packet=new Uint8Array(HEADER+body.byteLength);
  packet.set(header);packet.set(new Uint8Array(body),HEADER);
  return packet;
}
export const validRecoverySize=(n:number)=>n>HEADER+TAG && n<=HEADER+TAG+recoveryLimit;
export async function openRecovery(packet: Bytes, fingerprint: Bytes, passphrase: string): Promise<Bytes> {
  if (!validRecoverySize(packet.length) || fingerprint.length!==32 || !MAGIC.every((v,i)=>packet[i]===v)) throw new Error("復旧用コピーを確認できません。");
  const header=packet.subarray(0,HEADER);
  const salt=header.slice(MAGIC.length,MAGIC.length+SALT);
  const secret=salt.every(value=>value===0)?await deviceRecoveryKey(false):await recoveryKey(passphrase,salt);
  const aad=new Uint8Array(HEADER+32);
  aad.set(header);aad.set(fingerprint,HEADER);
  try {
    const out=await crypto.subtle.decrypt({name:"AES-GCM",iv:header.subarray(MAGIC.length+SALT),additionalData:aad},
      secret.key,packet.subarray(HEADER));
    return new Uint8Array(out);
  } catch { throw new Error("元と同じPDFまたは合言葉を確認できません。"); }
}

/** A new mutation may only start after the old record is durably gone.
 * There is no older slot to fall back to. A torn packet is rejected by AEAD. */
export class RecoverySlot {
  private epoch=0;
  private present: boolean;
  private closed=false;
  constructor(private readonly file: FileSystemSyncAccessHandle) { this.present=file.getSize()!==0; }
  get stamp():number { return this.epoch; }
  get hasPacket():boolean { return this.present; }
  invalidate():void {
    if(this.closed)throw new Error("復旧用コピーにアクセスできません。");
    this.epoch++;
    if(!this.present)return;
    this.file.truncate(0);
    this.file.flush();
    this.present=false;
  }
  writeIfCurrent(epoch:number,packet:Bytes):boolean{
    if(this.closed || epoch!==this.epoch || this.present || !validRecoverySize(packet.length))return false;
    // Once writing starts, all later edits must invalidate even a partial write.
    this.present=true;
    if(this.file.write(packet,{at:0})!==packet.length)throw new Error("復旧用コピーを完全に書けませんでした。");
    this.file.truncate(packet.length);
    this.file.flush();
    return true;
  }
  read():Bytes|null{
    if(this.closed)throw new Error("復旧用コピーにアクセスできません。");
    const n=this.file.getSize();
    if(!n)return null;
    if(!validRecoverySize(n))throw new Error("復旧用コピーの書き込みが完了していません。");
    const out=new Uint8Array(n);
    if(this.file.read(out,{at:0})!==n)throw new Error("復旧用コピーを完全に読めませんでした。");
    return out;
  }
  close():void{ if(!this.closed){this.closed=true;this.epoch++;this.file.close();} }
}
export async function recoverySlot():Promise<RecoverySlot>{
  const dir=await navigator.storage.getDirectory();
  // An exclusive synchronous handle prevents another tab from editing this slot.
  const file=await dir.getFileHandle("pdf-editor-recovery-v1",{create:true});
  const handle=await file.createSyncAccessHandle();
  try {return new RecoverySlot(handle);} catch(e) {handle.close();throw e;}
}
