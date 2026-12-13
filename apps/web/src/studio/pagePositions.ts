/** Uniform paper, measured in CSS pixels. The document reserves the full
 * scroll height; only its visible span and adjacent pages have a canvas. */
export function pagePositions(height:number, viewport:number, count:number, gutter:number) {
  const step=height+gutter;
  const room=Math.max(1,viewport-2*gutter);
  // For normal pages, switch when the next page occupies more room. When
  // several short pages fit, align the first at the top rather than forcing
  // the first one offscreen to reach the second.
  const mark=(Math.min(height,room)+gutter)/2;
  const top=(page:number)=>(page-1)*step;
  return {
    step, top,
    total:top(count)+Math.max(height,room),
    active:(scrollTop:number)=>Math.max(1,Math.min(count,1+Math.floor((scrollTop+mark)/step))),
    visible:(active:number)=>{
      // The maximum part of the previous page above the mark is half the
      // viewport. Keep an extra sheet at both ends for wheel and touch input.
      const start=Math.max(1,active-1);
      const end=Math.min(count,active+Math.ceil(viewport/step)+1);
      return Array.from({length:end-start+1},(_,i)=>start+i);
    },
  };
}
