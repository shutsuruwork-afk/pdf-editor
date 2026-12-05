// テスト用の暗号化PDFを qpdf（独立した実装）で作る。中身は自作の短い文書なので再配布に問題はない。
// 使い方：node make.mjs（qpdf 11 以上が必要）。乱数は qpdf の --static-id・--static-aes-iv で固定する。
import { execFileSync } from "node:child_process";
import { writeFileSync, rmSync } from "node:fs";

const objs = [
  "<< /Type /Catalog /Pages 2 0 R /Metadata 6 0 R >>",
  "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
  "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
  null, // 4: 内容ストリーム
  "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  null, // 6: メタデータ
  "<< /Title (Fixture Title) /Producer (pdf-editor fixtures) >>",
];
const content = "BT /F1 24 Tf 72 700 Td (Hello, encrypted world) Tj ET";
const xmp = '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/">pdf-editor-fixture</x:xmpmeta><?xpacket end="w"?>';
let out = "%PDF-1.7\n";
const offsets = [];
objs.forEach((body, i) => {
  offsets.push(out.length);
  if (i === 3) out += `4 0 obj\n<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\n`;
  else if (i === 5) out += `6 0 obj\n<< /Type /Metadata /Subtype /XML /Length ${xmp.length} >>\nstream\n${xmp}\nendstream\nendobj\n`;
  else out += `${i + 1} 0 obj\n${body}\nendobj\n`;
});
const xref = out.length;
out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Info 7 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
writeFileSync("base.pdf", out, "latin1");

const fixed = ["--static-id", "--static-aes-iv"];
const make = (name, args) => execFileSync("qpdf", [...fixed, ...args, "base.pdf", name]);
const enc = (user, bits, ...rest) => ["--allow-weak-crypto", "--encrypt", user, "owner", String(bits), ...rest, "--"];

make("plain.pdf", []);
make("rc4-40.pdf", enc("", 40));
make("rc4-128.pdf", enc("", 128, "--use-aes=n"));
make("aes-128.pdf", enc("", 128, "--use-aes=y"));
make("aes-256-r5.pdf", enc("", 256, "--force-R5"));
make("aes-256.pdf", enc("", 256));
make("rc4-40-user.pdf", enc("secret", 40));
make("aes-128-user.pdf", enc("secret", 128, "--use-aes=y"));
make("aes-256-user.pdf", enc("pässwörd", 256));
make("aes-256-objstm.pdf", ["--object-streams=generate", ...enc("", 256)]);
make("aes-128-cleartext-metadata.pdf", enc("", 128, "--use-aes=y", "--cleartext-metadata"));
// R6 のパスワードは SASLprep（RFC 4013）をかけてから使う。qpdf はかけない。
// 利用者が "Ⅸ"（U+2168）と打ったとき、前者は "IX" を、後者は "Ⅸ" をそのまま鍵の材料にする。
make("aes-256-saslprep.pdf", enc("IX", 256)); // 仕様どおりに作られた文書：SASLprep で開く
make("aes-256-raw-password.pdf", enc("Ⅸ", 256)); // SASLprep をかけない作成ソフト：元の文字列でも試して開く
// aes-256-edge.pdf は作り直さない（qpdf は R5・R6 の salt を固定できず、作り直すと境界から外れるため）。
// これは Algorithm 2.B の終了条件の境界（64回目の後の E の最後のバイトがちょうど 32）に当たるファイルで、
// 利用者パスワード "edge-<n>" で qpdf に暗号化させては調べることを、当たるまで繰り返して得た（今のファイルは edge-7）。
// 終了条件を1つずらした実装はこれを開けない（test/encryption.test.ts）。
// 注意：AES-256 の他のファイルも同じ理由でバイト単位では再現しない（中身と開き方は同じ）。
// 変更を許さない文書（§7.6.4.2 の /P のビット4が0）。利用者パスワード（ここでは空）で開くと編集させず、所有者パスワードなら
// 編集できる。注釈とフォームの欄だけを許すもの（ビット6・9は1）も、内容の変更は許していない
make("aes-256-no-modify.pdf", enc("", 256, "--modify=none"));
make("rc4-40-no-modify.pdf", enc("", 40, "--modify=n"));
make("aes-128-annotate-only.pdf", enc("", 128, "--use-aes=y", "--modify=annotate"));
rmSync("base.pdf");
