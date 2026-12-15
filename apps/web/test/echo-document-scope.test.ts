import {expect,it} from "vitest";
import type {EditableLine, PageViewData, ViewChar} from "@pdf-editor/core";
import {OutlineStore, PageView} from "../src/edit/client";
import {drawEcho} from "../src/edit/echo";
import {lineKey} from "../src/edit/lines";
import type {Echo} from "../src/edit/session";
import type {PageGeometry} from "../src/view/PdfView";

const line:EditableLine={
  line:{chars:[],text:"x",rtl:false,direction:[1,0],size:10,start:10,end:20,position:20,gaps:[]},
  elements:[{kind:"cell",chars:[],text:"x",start:10,advance:10,lead:0,blank:false}],
  locked:null,direction:[1,0],normal:[0,-1],baseline:20,ascent:8,descent:2,stops:[10,20],
};
const char:ViewChar = {
  text:"x",outline:0,matrix:[1,0,0,1,10,20],renderMode:0,fillAlpha:1,hidden:false,
  fill:{space:"DeviceGray",resource:null,values:[0]},
};
const echo:Echo={page:0,since:0,fresh:new Map([[lineKey(line),1]]),covers:[],moves:[],marks:[]};
const canvas={width:100,clientWidth:100} as HTMLCanvasElement;
const geometry:PageGeometry = {rendered:0,canvas:()=>canvas,toView:[1,0,0,-1,0,100]};

function view(x:number) {
  const data:PageViewData={
    index:0,bounds:[0,0,100,100],lines:[line],paragraphs:[[0]],cells:[[0,[[char]]]],
    outlines:[[0,Float64Array.from([0,0,0,1,x,3,1,0,0])]],
  };
  return new PageView(data,1,new OutlineStore());
}

it("同じ位置・同じ輪郭番号でも、文書を切り替えたあとの異なる字形を消しも置き換えもしない",()=>{
  const a=view(3),b=view(9);
  const asPath=(v:PageView)=>drawEcho(v,echo,geometry)?.glyphs[0]?.d;
  expect(asPath(a)).toBe("M10.00 80.00L13.00 77.00L10.00 80.00");
  expect(asPath(b)).toBe("M10.00 80.00L19.00 77.00L10.00 80.00");
  expect(asPath(a)).toBe("M10.00 80.00L13.00 77.00L10.00 80.00");
});
