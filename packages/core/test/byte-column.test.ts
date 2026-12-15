import { expect, it } from "vitest";
import { ByteWriter } from "../src";

it("reports the same byte column for mixed text, streams and CR or LF across calls and growth", () => {
  const w = new ByteWriter(128);
  let reference = "";
  for (let i = 0; i < 350; i++) {
    const str = (i % 17 === 0 ? "\r" : "") + "a".repeat((i * 13) % 181) +
      (i % 19 === 0 ? "\n" : "") + "\x00\xff".repeat(i % 5);
    if (i % 2) w.bytes(Buffer.from(str, "latin1"));
    else w.text(str);
    reference += str;
    const size = reference.length - Math.max(reference.lastIndexOf("\n"), reference.lastIndexOf("\r")) - 1;
    if (i % 3 === 0) {
      expect(w.column).toBe(size);
      expect(w.column).toBe(size);
    }
    if (i % 5 === 0) {
      w.separator();
      reference += size >= 200 ? "\n" : " ";
    }
    expect(w.position).toBe(128 + reference.length);
  }
  expect(Buffer.from(w.toBytes()).toString("latin1")).toBe(reference);
});

it("keeps an explicitly set column until a line ends; contents are bytes copied at write time", () => {
  const w = new ByteWriter();
  const bytes = new Uint8Array(5000);
  w.text("line\r\n");
  w.column = 199;
  w.bytes(Uint8Array.of(5)).separator();
  expect(w.column).toBe(0);
  w.bytes(bytes);
  bytes[bytes.length - 1] = 10;
  expect(w.column).toBe(5000);
  w.bytes(bytes).text("xyz");
  expect(w.column).toBe(3);
});
