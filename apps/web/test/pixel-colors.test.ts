import {expect,it} from "vitest";
import {pixelColors} from "../src/edit/pixel-colors";

function reference(data:Uint8ClampedArray,w:number,x0:number,y0:number,x1:number,y1:number) {
  type Count={n:number;r:number;g:number;b:number};
  const all=new Map<number,Count>();
  const far=new Map<number,number>();
  const pixel=(x:number,y:number)=>Array.from(data.subarray((y*w+x)*4,(y*w+x)*4+3)) as [number,number,number];
  const bucket=([r,g,b]:[number,number,number])=>((r>>4)<<8)|((g>>4)<<4)|(b>>4);
  for(let y=y0;y<y1;y++)for(let x=x0;x<x1;x++){
    const rgb=pixel(x,y),k=bucket(rgb);
    let c=all.get(k);
    if(!c)all.set(k,c={n:0,r:0,g:0,b:0});
    c.n++;c.r+=rgb[0];c.g+=rgb[1];c.b+=rgb[2];
  }
  const first=[...all.values()].sort((a,b)=>b.n-a.n)[0];
  if(!first||first.n/((x1-x0)*(y1-y0))<.5)return null;
  const r0=first.r/first.n,g0=first.g/first.n,b0=first.b/first.n;
  for(let y=y0;y<y1;y++)for(let x=x0;x<x1;x++){
    const rgb=pixel(x,y),[r,g,b]=rgb;
    if(Math.abs(r-r0)+Math.abs(g-g0)+Math.abs(b-b0)>120){
      const k=bucket(rgb);far.set(k,(far.get(k)??0)+1);
    }
  }
  const ink=[...far].sort((a,b)=>b[1]-a[1])[0];
  const i=ink===undefined?null:all.get(ink[0])!;
  const css=(r:number,g:number,b:number)=>"rgb("+Math.round(r)+","+Math.round(g)+","+Math.round(b)+")";
  return {background:css(r0,g0,b0),ink:i?css(i.r/i.n,i.g/i.n,i.b/i.n):"rgb(0,0,0)"};
}

it("保つ色の平均・単色の切れ目・同数の先着・矩形の境界を画素ごとの実装と完全一致させる",()=>{
  let seed=0xb043d1a7;
  const next=()=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)>>>8);
  for(let k=0;k<800;k++){
    const w=1+next()%75,h=1+next()%38;
    const data=new Uint8ClampedArray(w*h*4);
    const palette=Array.from({length:1+(k%12)},()=>[next()&255,next()&255,next()&255]);
    for(let i=0;i<data.length;i+=4){
      let c=palette[next()%palette.length]!;
      if(k%5===0)c=palette[0]!;
      if(k%7===0)c=[next()&255,next()&255,next()&255];
      data.set(c.map(v=>k%3===0?Math.max(0,Math.min(255,v+(next()%9-4))):v),i);
      data[i+3]=next()&255;
    }
    const x0=next()%w,y0=next()%h,x1=x0+1+next()%(w-x0),y1=y0+1+next()%(h-y0);
    expect(pixelColors(data,w,x0,y0,x1,y1)).toEqual(reference(data,w,x0,y0,x1,y1));
  }
  const pair=new Uint8ClampedArray([245,245,245,255,110,110,110,255]);
  expect(pixelColors(pair,2,0,0,2,1)).toEqual({background:"rgb(245,245,245)",ink:"rgb(110,110,110)"});
  expect(pixelColors(pair,2,1,0,1,1)).toBeNull();
});
