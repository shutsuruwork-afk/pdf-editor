/** Original, local vector drawing. The same composition is used on the small
 * cover and as a deliberately replaceable image inside the example PDF. */
export function garden(canvas: HTMLCanvasElement) {
  const c = canvas.getContext("2d")!;
  c.save();
  c.scale(canvas.width/1000, canvas.height/470);
  c.fillStyle = "#efe8ce"; c.fillRect(0,0,1000,470);
  const dot=(x:number,y:number,r:number,tone:string) => {
    c.fillStyle=tone;c.beginPath();c.arc(x,y,r,0,Math.PI*2);c.fill();
  };
  const ink="#143f35", ochre="#cc702f";
  let n=18109;
  const random=()=>((n=n*16807%2147483647)/2147483647);
  function branch(x: number,y: number,w: number,h: number,a: number,tone: string) {
    c.save();c.translate(x,y);c.rotate(a);c.scale(w/50,h/160);
    c.fillStyle=tone;
    c.beginPath();c.moveTo(0,0);c.bezierCurveTo(-27,-21,-74,-97,6,-160);
    c.bezierCurveTo(30,-112,62,-79,0,0);c.fill();
    c.strokeStyle="#f8e8c493";c.lineWidth=1.6;
    c.beginPath();c.moveTo(0,0);c.quadraticCurveTo(-7,-92,6,-150);c.stroke();
    for(let i=0;i<6;i++){
      c.beginPath();c.moveTo(-2,-18-17*i);c.lineTo(i<4?20:13,-44-18*i);c.stroke();
      c.beginPath();c.moveTo(-2,-22-17*i);c.lineTo(i<4?-26:-17,-49-17*i);c.stroke();
    }
    c.restore();
  }
  function flower(x: number,y: number,r:number,tone:string,accent:string,a:number) {
    c.save();c.translate(x,y);c.rotate(a);c.scale(r/100,r/100);
    for(let j=0;j<5;j++) {
      c.rotate(2*Math.PI/5);
      c.beginPath();c.moveTo(0,0);
      c.bezierCurveTo(-43,-22,-82,-77,-39,-92);
      c.bezierCurveTo(-23,-99,-15,-124,16,-107);
      c.bezierCurveTo(77,-113,77,-64,47,-29);c.lineTo(0,0);
      c.fillStyle=(j%2===0?tone:accent);c.fill();
      c.strokeStyle="#ffddb254";c.lineWidth=1.1;
      for(let i=0;i<12;i++) {
        c.beginPath();c.moveTo(0,0);const t=i/12;
        c.quadraticCurveTo(27-52*t,-39,43-84*t,-83+random()*19);c.stroke();
      }
    }
    for(let i=0;i<46;i++){
      const t=2*Math.PI*random(),d=18+14*random();
      dot(d*Math.sin(t),d*Math.cos(t),3.6,ink);
    }
    dot(0,0,23,ink);dot(2,-2,13,"#d7ae44");
    for(let i=0;i<17;i++)dot(random()*21-9,random()*18-10,1.6,ink);
    c.restore();
  }
  function stem(x1:number,y1:number,x2:number,y2:number,curve:number,width=5) {
    c.beginPath();c.moveTo(x1,y1);c.quadraticCurveTo(curve,y2+120,x2,y2);
    c.lineWidth=width;c.strokeStyle=ink;c.stroke();
  }
  dot(831,138,218,"#e5d8aa");dot(49,487,274,"#e5d8aa");
  for (const [x,y,a] of [[158,456,-1.16],[130,428,.25],[800,468,.23],[678,393,1.3],[277,400,-1.5],[935,240,.9]] as const) {
    branch(x,y,105,239,a,"#839272");
  }
  stem(194,555,278,91,84);stem(536,554,390,294,467);stem(553,580,735,185,570);stem(458,536,528,66,411,4);
  stem(965,550,902,358,929);stem(72,495,42,134,78);
  const leaves: [number,number,number,number,number,string][] = [
    [128,395,77,216,-.85,ink],[155,362,75,195,.55,"#416c51"],
    [531,484,88,236,-.42,ink],[582,434,75,188,.97,"#3a6853"],
    [630,340,73,175,-.34,"#557a59"],[851,493,102,218,-.88,ink],
    [947,462,78,241,-.12,"#617f65"],[270,521,95,228,-.28,"#255947"],
    [325,509,68,143,.9,"#416c51"],[449,260,60,164,-.63,"#285c43"],
    [456,244,58,130,.81,ink],[958,345,52,142,.74,ink],
  ];
  for(const tuple of leaves) branch(...tuple);
  flower(264,117,129,"#cc452a","#e45b30",.33);
  flower(377,308,79,"#de8629","#e9a349",.41);
  flower(740,174,121,"#b33c25","#d65028",.79);
  flower(525,68,53,"#df8e2e","#edb552",.08);
  flower(907,345,62,"#cf4625","#de622f",.61);
  for(const [x,y] of [[53,119],[100,80],[79,163],[569,306],[843,43],[923,112],[219,340]] as const){
    stem(x-22,y+110,x,y,x+9,2.5);
    for(let k=0;k<5;k++)dot(x+Math.cos(1.257*k)*13,y+Math.sin(1.257*k)*13,10,"#faf4dd");
    dot(x,y,7,ochre);
  }
  for(let i=0;i<12500;i++) {
    c.fillStyle=i%2 ? "#fdf2c829" : "#0f312c15";
    c.fillRect(1000*random(),470*random(),1+1.2*random(),1.2);
  }
  c.restore();
}
export async function flowerImage() {
  const c=document.createElement("canvas"); c.width=1400;c.height=658;
  garden(c);
  return new Promise<Blob>((resolve,reject)=>c.toBlob(b=>b?resolve(b):reject(Error("PNG")),"image/png"));
}
