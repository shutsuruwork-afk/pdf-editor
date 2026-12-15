// 二度の走査で、紙面の画像に含まれる背景の色・インクの色を決める。
// 色の丸め・同数なら先に現れた段・色の平均は従来と同じ。
export type PixelColors = {background:string;ink:string};
const UNIFORM=0.5;
const INK_DISTANCE=120;

const allCounts=new Uint32Array(4096);
const allOrder=new Uint16Array(4096);
const sums=new Float64Array(4096*3);
const farCounts=new Uint32Array(4096);
const farOrder=new Uint16Array(4096);

function most(counts:Uint32Array, order:Uint16Array, length:number):number {
  let greatest=0,key=-1;
  // 先に見つけた順なので、同数ならそのまま。
  for(let j=0;j<length;j++){
    const k=order[j]!,n=counts[k]!;
    if(n>greatest){greatest=n;key=k;}
  }
  return key;
}
const css=(r:number,g:number,b:number)=>"rgb("+Math.round(r)+","+Math.round(g)+","+Math.round(b)+")";

export function pixelColors(all:Uint8ClampedArray,width:number,x0:number,y0:number,x1:number,y1:number):PixelColors|null{
  const total=(x1-x0)*(y1-y0);
  allCounts.fill(0);
  let count=0;
  for(let y=y0;y<y1;y++){
    for(let i=(y*width+x0)*4,end=(y*width+x1)*4;i<end;i+=4){
      const r=all[i]!,g=all[i+1]!,b=all[i+2]!;
      const k=((r>>4)<<8)|((g>>4)<<4)|(b>>4);
      const n=allCounts[k]!,j=k*3;
      if(n===0){allOrder[count++]=k;sums[j]=r;sums[j+1]=g;sums[j+2]=b;}
      else{sums[j]=sums[j]!+r;sums[j+1]=sums[j+1]!+g;sums[j+2]=sums[j+2]!+b;}
      allCounts[k]=n+1;
    }
  }
  const bgKey=most(allCounts,allOrder,count);
  if(bgKey<0||allCounts[bgKey]!/total<UNIFORM)return null;
  const j=bgKey*3,n=allCounts[bgKey]!;
  const r0=sums[j]!/n,g0=sums[j+1]!/n,b0=sums[j+2]!/n;
  const background=css(r0,g0,b0);
  // 16段の同じ升の色の距離は最大45。同じ升しかないときは別のインク色がない。
  if(count===1)return {background,ink:"rgb(0,0,0)"};
  farCounts.fill(0);
  count=0;
  for(let y=y0;y<y1;y++){
    for(let i=(y*width+x0)*4,end=(y*width+x1)*4;i<end;i+=4){
      const r=all[i]!,g=all[i+1]!,b=all[i+2]!;
      if(Math.abs(r-r0)+Math.abs(g-g0)+Math.abs(b-b0)<=INK_DISTANCE)continue;
      const k=((r>>4)<<8)|((g>>4)<<4)|(b>>4);
      const n=farCounts[k]!;
      if(n===0)farOrder[count++]=k;
      farCounts[k]=n+1;
    }
  }
  const inkKey=most(farCounts,farOrder,count);
  if(inkKey<0)return {background,ink:"rgb(0,0,0)"};
  const q=inkKey*3,c=allCounts[inkKey]!;
  return {background,ink:css(sums[q]!/c,sums[q+1]!/c,sums[q+2]!/c)};
}
