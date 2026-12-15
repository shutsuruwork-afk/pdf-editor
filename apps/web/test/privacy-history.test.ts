import { expect, test } from "vitest";
import { PdfDocument } from "@pdf-editor/core";
import { EditSession } from "../src/edit/session";
import { book, readBook } from "./helpers/privacy";

function edit(options?: Parameters<typeof book>[0]) {
  const session = new EditSession(PdfDocument.load(book(options)));
  session.similar = false;
  return session;
}

function saved(session: EditSession) {
  const plan = session.prepareSave();
  if (plan.status !== "ready") throw new Error(JSON.stringify(plan.audit));
  session.saved(session.getSnapshot().revision);
  return readBook(plan.bytes);
}

function check(session: EditSession, first: string, gone = true) {
  expect(saved(session)).toEqual({
    title: gone ? null : "Orchid", author: "Keep", subject: "Public",
    pages: [{ visible: first + "Keep", invisible: gone ? "" : "Orchid", images: 0 },
      { visible: "Public", invisible: "", images: 0 }],
  });
}

test("取り消した削除を含めず、置き換えは元の選択全体。保存後も、同じ文は復活しない", () => {
  const s = edit();
  s.press(0, [32, 154], 3, "word");
  s.insert("Orbit");
  check(s, "Orbit");
  check(s, "Orbit");
  s.undo();
  check(s, "Orchid", false);
  s.redo();
  check(s, "Orbit");
  s.undo();
  s.press(0, [32, 154], 3, "caret");
  s.moveToEdge("end", false);
  s.insert("s");
  expect(s.getSnapshot().canRedo).toBe(false);
  check(s, "Orchids", false);
});

test("最後の一字だけ別の取り消し単位でも、一続きに消した文を調べる。空の行の打ち直しも同様", () => {
  for (const direction of [-1, 1] as const) {
    const s = edit();
    s.press(0, [32, 154], 3, "caret");
    s.moveToEdge(direction < 0 ? "end" : "start", false);
    for (let i = 0; i < 6; i++) s.remove(direction);
    check(s, "");
    s.insert("Sun");
    check(s, "Sun");
    s.undo();
    s.undo();
    check(s, "Orchid", false);
    s.redo();
    s.redo();
    check(s, "Sun");
  }
});

test("空の行に元の文を入れ直す・入力しただけの語を消す・断られた入力では、同じ文書情報を消さない", () => {
  const s = edit();
  s.press(0, [32, 154], 3, "word");
  s.remove(-1);
  s.insert("Orchid");
  check(s, "Orchid", false);
  s.press(0, [32, 154], 3, "word");
  s.insert("🍀");
  check(s, "Orchid", false);
  s.press(0, [32, 154], 3, "caret");
  s.moveToEdge("end", false);
  s.insert(" Public");
  s.remove(-1, "word");
  expect(saved(s).subject).toBe("Public");
  expect(saved(s).title).toBe("Orchid");
});

test("同名文書の別セッション・違うページの履歴を混ぜず、途中の挿入を後から消しても元の範囲まで辿る", () => {
  const a = edit();
  const b = edit();
  a.press(0, [32, 154], 3, "caret");
  a.insert("XX");
  a.press(1, [32, 154], 3, "word");
  a.insert("Other");
  a.press(0, [32, 154], 3, "word");
  a.remove(-1);
  const result = saved(a);
  expect(result.title).toBeNull();
  expect(result.subject).toBeNull();
  expect(result.pages.map(p => p.visible)).toEqual(["Keep", "Other"]);
  check(b, "Orchid", false);
  a.undo();
  const first = saved(a);
  expect(first.title).toBe("Orchid");
  expect(first.subject).toBeNull();
  expect(first.pages[0]?.invisible).toBe("Orchid");
});

test("署名を含む場合、入力も保存も拒否する。見える同文や画像と、具体的に一致する未解決の文を区別", () => {
  const signed = edit({ signed: true });
  signed.press(0, [32, 154], 3, "word");
  signed.insert("Changed");
  expect(signed.getSnapshot().readOnly?.reason).toBe("signature");
  expect(signed.getSnapshot().revision).toBe(0);
  expect(() => signed.prepareSave()).toThrow();
  for (const options of [{ second: "Orchid" }, { image: true }, { title: "Name Orchid" }]) {
    const s = edit(options);
    s.press(0, [32, 154], 3, "word");
    s.remove(-1);
    const plan = s.prepareSave();
    expect(plan.status).toBe("title" in options ? "blocked" : "confirm");
    expect(plan).not.toHaveProperty("bytes");
    expect(JSON.stringify(plan)).not.toContain("Orchid");
    if (plan.status === "confirm") {
      const file = readBook(plan.acceptNotices());
      expect(file.pages[0]?.invisible).toBe("");
      expect(file.pages[1]?.visible).toBe(options.second ?? "Public");
      expect(file.pages[0]?.images).toBe(options.image ? 1 : 0);
    }
  }
});

test("保存済みの削除に隣の字を足して消しても、前に取り除いた文書情報は復活しない", () => {
  const s = edit({ word: "xOrchid", title: "Orchid", ghost: "Orchid" });
  s.press(0, [32, 154], 3, "caret");
  s.moveToEdge("end", false);
  for (let i = 0; i < 6; i++) s.remove(-1);
  expect(saved(s).title).toBeNull();
  s.remove(-1);
  expect(saved(s).title).toBeNull();
});

test("保存しても入力の取り消し単位は切らない", () => {
  const s = edit();
  s.press(0, [32, 154], 3, "caret");
  s.moveToEdge("end", false);
  s.insert("a");
  check(s, "Orchida", false);
  s.insert("b");
  check(s, "Orchidab", false);
  s.undo();
  check(s, "Orchid", false);
  expect(s.getSnapshot().canUndo).toBe(false);
});

test("隣り合う別々の操作。先に選んで削除した語は、次に隣の一字を削っても見落とさない", () => {
  const s = edit({ word: "xOrchid", title: "Orchid", ghost: "Orchid" });
  s.press(0, [32, 154], 3, "caret");
  s.moveToEdge("start", false);
  s.move(1, false);
  s.moveToEdge("end", true);
  expect(s.selectedText()).toBe("Orchid");
  s.remove(-1);
  s.remove(-1);
  check(s, "");
  s.undo();
  check(s, "x");
  s.undo();
  check(s, "xOrchid", false);
});

test("続く複数の操作で一つの語を消したとき、先に一部を選んでいても全体を調べる", () => {
  const s = edit();
  s.press(0, [32, 154], 3, "caret");
  s.moveToEdge("start", false);
  for (let i = 0; i < 3; i++) s.move(1, true);
  expect(s.selectedText()).toBe("Orc");
  s.remove(1);
  for (let i = 0; i < 3; i++) s.remove(1);
  check(s, "");
});

test("前後のキーを切り替えて消した場合も全文を調べる", () => {
  const s = edit();
  s.press(0, [32, 154], 3, "caret");
  s.moveToEdge("start", false);
  for (let i = 0; i < 3; i++) s.move(1, false);
  for (let i = 0; i < 3; i++) { s.remove(-1); s.remove(1); }
  check(s, "");
});

test("同じ語を別の行に書いても、消した元の位置とは取り違えない", () => {
  const s = edit({ body: "Orchid" });
  s.press(0, [32, 154], 3, "word");
  s.remove(-1);
  s.press(0, [32, 104], 3, "caret");
  s.moveToEdge("end", false);
  s.insert("Orchid");
  const plan = s.prepareSave();
  if (plan.status !== "confirm") throw new Error("別の行の同文を知らせていない");
  const file = readBook(plan.acceptNotices());
  expect(file.pages[0]?.visible).toBe("OrchidOrchid");
  expect(file.title).toBeNull();
  expect(file.pages[0]?.invisible).toBe("");
  expect(plan.audit.visible.length).toBeGreaterThan(0);
});

test("削除した位置と対応の取れないページに対して履歴を再利用しない", () => {
  const s = edit();
  s.press(0, [32, 154], 3, "word");
  s.remove(-1);
  const pages = s.doc.getPages();
  const original = s.doc.getPages.bind(s.doc);
  try {
    s.doc.getPages = () => [...pages].reverse();
    expect(() => s.prepareSave()).toThrow(/位置を確かめられません/);
  } finally {
    s.doc.getPages = original;
  }
  check(s, "");
});

test("消した状態を保存した後に同じ語を打ち直した場合も、保存済みと取り違えない", () => {
  const s = edit();
  s.press(0, [32, 154], 3, "word");
  s.remove(-1);
  check(s, "");
  expect(s.getSnapshot().dirty).toBe(false);
  s.insert("Orchid");
  expect(s.getSnapshot().dirty).toBe(true);
  check(s, "Orchid", false);
  s.redo();
  check(s, "");
});

test("空白の有無だけが異なる置換でも元の表記を調べる", () => {
  const s = edit({ word: "Or chid" });
  s.press(0, [32, 154], 3, "caret");
  s.moveToEdge("start", false);
  s.moveToEdge("end", true);
  expect(s.selectedText()).toBe("Or chid");
  s.insert("Orchid");
  const plan = s.prepareSave();
  if (plan.status !== "confirm") throw new Error("見える表記違いを知らせていない");
  expect(plan.audit.visible.length).toBeGreaterThan(0);
  const file = readBook(plan.acceptNotices());
  expect(file.title).toBeNull();
  expect(file.pages[0]).toEqual({ visible: "OrchidKeep", invisible: "", images: 0 });
});

test("大きい完全一致で消せる一部でも、別の場所の部分一致を見逃さない", () => {
  const s = edit({ title: "Orchestra" });
  s.press(0, [32, 154], 3, "caret");
  s.moveToEdge("start", false);
  for (let i = 0; i < 3; i++) s.move(1, true);
  s.remove(1);
  for (let i = 0; i < 3; i++) s.remove(1);
  const plan = s.prepareSave();
  expect(plan.status).toBe("blocked");
  expect(plan.audit?.unverified).toContainEqual(expect.objectContaining({ area: "info", reason: "partial" }));
  expect(plan).not.toHaveProperty("acceptNotices");
});
