import type { AuthorResult, AuthorRow } from "./types";
import { attempt, id, need, text } from "./validate";

/** A local CSV is data, never a formula, a path, a URL to retrieve or markup.
 * Column 1 names each row; the others are column IDs. Preserve leading zeros. */
export function importAuthorRows(csv: string): AuthorResult<AuthorRow[]> {
  return attempt(() => {
    const next = "先頭列を id、その右を列名にし、各行に重複しない名前と同じ数の値を並べてください。";
    need(typeof csv === "string" && csv.length <= 1_000_000, "CSV は100万字までです。", "limit", next);
    const input = csv.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    let header: string[] | undefined;
    const rows: AuthorRow[] = [], ids = new Set<string>();
    let line = 1, col = "", quoted = false, closed = false;
    let fields: string[] = [];
    const finish = () => {
      need(fields.length < 49, "CSV の列数が上限を超えました。", "limit", next);
      text(col, 4096, true);
      fields.push(col);
      col = ""; closed = false;
    };
    const row = () => {
      finish();
      if (!header) {
        need(fields[0] === "id" && fields.length > 1, "CSV の見出しを確認してください。", "csv", next);
        header = fields.slice(1);
        for (const key of header) id(key);
        need(new Set(header).size === header.length, "CSV に同名の列があります。", "csv", next);
      } else {
        need(fields.length === header.length + 1, line + "件目の列数が違います。", "csv", next);
        const name = fields[0]!;
        id(name);
        need(!ids.has(name), "行が重複しています: " + name, "duplicate", next);
        need(rows.length < 5000, "表は5,000行以内です。", "limit", next);
        ids.add(name);
        rows.push({ id: name, cells: Object.fromEntries(header.map((k, i) => [k, fields[i + 1]!])) });
      }
      fields = [];
      line++;
    };
    for (let i = 0; i < input.length; i++) {
      const c = input[i]!;
      if (quoted) {
        if (c !== '"') col += c;
        else if (input[i + 1] === '"') { col += '"'; i++; }
        else { quoted = false; closed = true; }
      } else if (c === ",") finish();
      else if (c === "\n") row();
      else {
        need(!closed && (c !== '"' || !col), line + "件目の引用符を確認してください。", "csv", next);
        if (c === '"') quoted = true;
        else col += c;
      }
      need(col.length <= 4096, "値は4,096字以内です。", "limit", next);
    }
    need(!quoted, "CSV の引用符が閉じていません。", "csv", next);
    if (!input.endsWith("\n")) row();
    need(rows.length, "データがありません。", "csv", next);
    return rows;
  });
}
