import {describe,expect,it} from "vitest";
import {changedSpan} from "../src/studio/changes";
describe("change boundaries",()=>{
  it("keeps repeated context, supplementary characters and composed accents intact",()=>{
    expect(changedSpan("午前9時　午前9時","午前9時　午前10時")?.was).toEqual(["午前9時　午前","9","時"]);
    expect(changedSpan("先生：🌼か\u3099。","先生：🌸か。")?.next).toEqual(["先生：","🌸か","。"]);
    expect(changedSpan("先生：🌼か\u3099。","先生：🌸か。")?.was).toEqual(["先生：","🌼か\u3099","。"]);
  });
  it("does not guess which copy was removed, and never hides the text",()=>{
    expect(changedSpan("来週来週","来週")).toBeUndefined();
    expect(changedSpan("a".repeat(9000),"b".repeat(9000))).toBeUndefined();
    const s=changedSpan("ABC","A増BC")!;
    expect(s.was.join("")).toBe("ABC");
    expect(s.next.join("")).toBe("A増BC");
  });
});
