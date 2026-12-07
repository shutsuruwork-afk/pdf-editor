#!/usr/bin/env node
// 機械で確かめられる約束（以前は CLAUDE.md の文章だったもの）。依存なし・1秒未満。
// `pnpm check` と `pnpm gate` の最初に走る。破れていれば、どの約束かを書いて終了コード 1。
// 使い方：node scripts/rules.mjs [--self-test]
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";

const root = join(dirname(new URL(import.meta.url).pathname), "..");
const read = (p) => readFileSync(join(root, p), "utf8");
const walk = (dir, keep) => {
  const out = [];
  const go = (d) => {
    for (const name of readdirSync(join(root, d))) {
      if (name === "node_modules" || name === ".git" || name === "dist" || name === ".corpus") continue;
      const p = join(d, name);
      if (statSync(join(root, p)).isDirectory()) go(p);
      else if (keep(p)) out.push(p);
    }
  };
  if (existsSync(join(root, dir))) go(dir);
  return out;
};
const importsOf = (src) =>
  [...src.matchAll(/(?:^|\n)\s*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']|(?:^|\n)\s*import\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1] ?? m[2] ?? m[3]);

/** 約束：名前と、破れている箇所の一覧を返す関数 */
export const rules = [
  {
    name: "core は外部ライブラリに頼らない（依存なし・src は相対 import だけ）",
    check() {
      const bad = [];
      const pkg = JSON.parse(read("packages/core/package.json"));
      if (pkg.dependencies && Object.keys(pkg.dependencies).length) bad.push(`packages/core/package.json: dependencies ${Object.keys(pkg.dependencies).join(", ")}`);
      for (const f of walk("packages/core/src", (p) => p.endsWith(".ts")))
        for (const spec of importsOf(read(f))) if (!spec.startsWith(".")) bad.push(`${f}: import "${spec}"`);
      return bad;
    },
  },
  {
    name: "画面で pdf.js を使うのは src/view/pdfjs.ts だけ（描くことだけに閉じ込める）",
    check() {
      return walk("apps/web/src", (p) => /\.tsx?$/.test(p))
        .filter((f) => f !== join("apps/web/src/view/pdfjs.ts") && importsOf(read(f)).some((s) => s === "pdfjs-dist" || s.startsWith("pdfjs-dist/")))
        .map((f) => `${f}: imports pdfjs-dist`);
    },
  },
  {
    name: "画面は文書を直接書き換えない（DocumentEditor を通す）",
    check() {
      return walk("apps/web/src", (p) => /\.tsx?$/.test(p)).flatMap((f) =>
        read(f)
          .split("\n")
          .flatMap((line, i) => (/\.(setObject|createObject)\s*\(|\bpatchContent\b/.test(line) ? [`${f}:${i + 1}: ${line.trim()}`] : [])),
      );
    },
  },
  {
    name: "CI の外部の Action はコミットのハッシュで固定する",
    check() {
      return walk(".github/workflows", (p) => /\.ya?ml$/.test(p)).flatMap((f) =>
        read(f)
          .split("\n")
          .flatMap((line, i) => {
            const m = line.match(/^\s*-?\s*uses:\s*([^\s#]+)/);
            return m && !m[1].startsWith("./") && !/@[0-9a-f]{40}$/.test(m[1]) ? [`${f}:${i + 1}: ${m[1]}`] : [];
          }),
      );
    },
  },
  {
    name: "gate は ubuntu-24.04 で走り、監査役の run.sh を最後に実行する（外さない・弱めない）",
    check() {
      const y = read(".github/workflows/promote.yml");
      const gate = y.split(/\n  (?=\S)/).find((j) => j.startsWith("gate:")) ?? "";
      const bad = [];
      if (!/\n\s+runs-on:\s*ubuntu-24\.04\b/.test(gate)) bad.push("promote.yml: job gate is not on ubuntu-24.04");
      if (!/repository:\s*shutsuruwork-afk\/pdf-editor-audit,\s*ref:\s*main/.test(gate)) bad.push("promote.yml: gate does not check out pdf-editor-audit@main");
      if (!/\n\s+- run: bash audit-suite\/run\.sh \.\s*\n/.test(gate + "\n")) bad.push("promote.yml: gate does not run audit-suite/run.sh");
      if (!/\n\s+- run: pnpm gate\s*\n/.test(gate)) bad.push("promote.yml: gate does not run pnpm gate");
      if (/continue-on-error|\|\|\s*true/.test(gate)) bad.push("promote.yml: gate ignores a failure (continue-on-error / || true)");
      return bad;
    },
  },
  {
    name: "検査の道具の版を固定する（playwright は完全な版、Python はハッシュ付き）",
    check() {
      const bad = [];
      const v = JSON.parse(read("apps/web/package.json")).devDependencies?.playwright;
      if (!/^\d+\.\d+\.\d+$/.test(v ?? "")) bad.push(`apps/web/package.json: playwright "${v}"`);
      const req = read("packages/core/test/tools/requirements.txt").replace(/\\\n/g, " ");
      for (const line of req.split("\n")) {
        const s = line.replace(/#.*/, "").trim();
        if (!s) continue;
        if (!/^[A-Za-z0-9_.\-\[\]]+==[^\s]+/.test(s) || !/--hash=sha256:[0-9a-f]{64}/.test(s)) bad.push(`requirements.txt: ${s.slice(0, 60)}`);
      }
      return bad;
    },
  },
  {
    name: "読み手の答え・記録に、読み手のモデルの名前を書かない（a・b と呼ぶ）",
    check() {
      const names = /\b(claude|gpt-?\d|gemini|opus|sonnet|haiku|fable|llama|mistral)\b/i;
      return [...walk("packages/core/test/corpus/reading", () => true), ...walk("packages/core/test/reading", (p) => !p.endsWith("README.md"))].flatMap((f) => {
        const m = read(f).match(names);
        return m ? [`${f}: "${m[0]}"`] : [];
      });
    },
  },
  {
    name: "CLAUDE.md・README.md が指すファイルは存在する（文書が古びたら知らせる）",
    check() {
      const bad = [];
      // 道具が作るもの・ほかのリポジトリのもの
      const elsewhere = new Set(["report.txt", "run.sh"]);
      const names = new Set(walk(".", () => true).map((p) => p.split("/").pop()));
      for (const md of walk(".", (p) => /(^|\/)(CLAUDE|README)\.md$/.test(p))) {
        const dir = dirname(md);
        for (const [, ref] of read(md).matchAll(/`([\w./-]+\.(?:ts|tsx|mts|mjs|json|md|sh|yml|txt|py))`/g)) {
          if (ref.includes("*") || elsewhere.has(ref)) continue;
          if (!ref.includes("/")) {
            if (!names.has(ref)) bad.push(`${md}: \`${ref}\``);
            continue;
          }
          const candidates = [join(dir, ref), join(dir, "src", ref), ref];
          if (!candidates.some((c) => existsSync(join(root, c)))) bad.push(`${md}: \`${ref}\``);
        }
      }
      return bad;
    },
  },
  {
    name: "main に入れるコミット：Claude-Session 行なし・noreply のメール・マージコミットなし",
    check() {
      const base = process.env.BASE_REF ?? "origin/main";
      let range;
      try {
        range = `${execFileSync("git", ["merge-base", base, "HEAD"], { cwd: root, encoding: "utf8" }).trim()}..HEAD`;
      } catch {
        return []; // main を取っていない clone（浅い clone など）では見ない
      }
      const log = execFileSync("git", ["log", "--format=%H%x00%ae%x00%ce%x00%P%x00%B%x01", range], { cwd: root, encoding: "utf8" });
      return log
        .split("\x01")
        .filter((e) => e.trim())
        .flatMap((e) => {
          const [hash, ae, ce, parents, body] = e.replace(/^\n/, "").split("\x00");
          const id = hash.slice(0, 7);
          const bad = [];
          if (/^Claude-Session:/m.test(body)) bad.push(`${id}: Claude-Session line`);
          for (const m of [ae, ce]) if (!/noreply/.test(m)) bad.push(`${id}: email ${m}`);
          if (parents.trim().split(" ").length > 1) bad.push(`${id}: merge commit`);
          return bad;
        });
    },
  },
];

function run() {
  let failed = 0;
  for (const rule of rules) {
    const bad = rule.check();
    if (bad.length) {
      failed++;
      console.error(`✗ ${rule.name}\n${bad.map((b) => `    ${b}`).join("\n")}`);
    }
  }
  if (failed) process.exit(1);
  console.log(`rules: ${rules.length} ok`);
}

if (process.argv.includes("--self-test")) {
  // 約束の判定そのものの確かめ（違反の見本を判定に通す）
  const cases = [
    [importsOf('import { a } from "fs";\nimport b from "./b";'), ["fs", "./b"]],
    [importsOf('export * from "./x";\nconst m = await import("node:path");\nimport "pdfjs-dist/web";'), ["./x", "node:path", "pdfjs-dist/web"]],
  ];
  for (const [got, want] of cases) if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`importsOf: ${JSON.stringify(got)}`);
  console.log("self-test ok");
} else run();
