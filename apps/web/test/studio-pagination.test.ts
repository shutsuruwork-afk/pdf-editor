import {describe,expect,it} from "vitest";
import {pagePositions} from "../src/studio/pagePositions";

describe("continuous paper",()=>{
  it("the requested page fits the scroll range and is current, even in landscape and below one-page zoom",()=>{
    for(const [h,viewport,gutter] of [[70.5,1250,24],[303,760,12],[500,390,12],[675.1,719,24],[1452,532,12],[4700,980,24]] as const) {
      const n=512;
      const pos=pagePositions(h,viewport,n,gutter);
      const end=pos.total+2*gutter-viewport;
      for(const p of [1,2,3,259,511,512]){
        expect(pos.top(p)).toBeLessThanOrEqual(end+.001);
        expect(pos.active(Math.round(pos.top(p)))).toBe(p);
      }
      expect(pos.active(-500)).toBe(1);
      expect(pos.active(end)).toBe(n);
      expect(pos.active(end+500)).toBe(n);
    }
  });
  it("tall sheets switch at the middle of the gap, with no visible sheet outside the drawing window",()=>{
    const tall=pagePositions(1200,600,10,20);
    // 20 px of outside margin + 1200 px of paper + 10 px of gap.
    expect(tall.active(929)).toBe(1);
    expect(tall.active(931)).toBe(2);
    for(const h of [19.2,100,393.71,811,1840]){
      const pos=pagePositions(h,831,55,24);
      for(let y=0;y<pos.total;y+=47){
        const shown=pos.visible(pos.active(y));
        if(shown[0]!>1)expect(pos.top(shown[0]!-1)+24+h).toBeLessThanOrEqual(y);
        if(shown.at(-1)!<55)expect(pos.top(shown.at(-1)!+1)+24).toBeGreaterThanOrEqual(y+831);
      }
    }
  });
  it("allocation depends on viewport coverage, not document length",()=>{
    expect(pagePositions(1000,660,1,24).visible(1)).toEqual([1]);
    const list=pagePositions(1000,660,512,24);
    expect(list.visible(300)).toEqual([299,300,301,302]);
    expect(list.visible(512)).toEqual([511,512]);
  });
});
