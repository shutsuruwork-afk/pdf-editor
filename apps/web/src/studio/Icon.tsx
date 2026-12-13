import type { ButtonHTMLAttributes, ReactNode } from "react";

const paths = {
  search:"M20 20l-5-5m2-5A7 7 0 1 1 3 10a7 7 0 1 1 14 0Z",
  add:"M5 12h14M12 5v14", minus:"M5 12h14", close:"M6 6l12 12M6 18 18 6", check:"m4 12 5 5L20 6",
  down:"m6 9 6 6 6-6", up:"m6 15 6-6 6 6", prev:"m15 5-7 7 7 7", next:"m9 5 7 7-7 7",
  left:"M20 12H4m7-7-7 7 7 7", go:"M4 12h16m-7-7 7 7-7 7",
  open:"M3 18V5h6l2 3h9v3M3 19h15l3-8H6Z",
  save:"M5 15v5h14v-5M12 3v12m-5-5 5 5 5-5", export:"M12 16V3M7 8l5-5 5 5M5 14v6h14v-6",
  undo:"M4 10h10c8 0 8 10 0 10H9M9 5l-5 5 5 5", redo:"M20 10H10c-8 0-8 10 0 10h5m0-15 5 5-5 5",
  pages:"M7 3h13v15H7ZM4 6v15h13",
  paper:"M6 3h8l5 5v13H6ZM14 3v6h5M9 13h7m-7 4h5",
  new:"M6 3h8l5 5v13H6ZM14 3v6h5M9 14h6m-3-3v6",
  list:"M4 6h1m-1 6h1m-1 6h1M9 6h11M9 12h11M9 18h11",
  paragraph:"M13 20V5m4 15V5M7 5h13M12 5H9a4 4 0 0 0 0 8h3M10 6v6M8 6v6",
  heading:"M5 4v16M19 4v16M5 12h14",
  table:"M3 4h18v16H3ZM3 9h18M3 14h18M10 9v11",
  image:"M3 4h18v16H3ZM3 17l5-5 4 4 3-3 6 6M17 9a2 2 0 1 1-4 0 2 2 0 1 1 4 0Z",
  equation:"M18 8V5H6l7 7-7 7h12v-3",
  shape:"M3 3h12v9H3ZM20 16a5 5 0 1 1-10 0 5 5 0 1 1 10 0Z",
  contents:"M3 5h12m4 0h2M3 12h12m4 0h2M3 19h12m4 0h2",
  break:"M5 3v5h14V3M5 21v-5h14v5M3 12h2m3 0h3m3 0h2m3 0h2",
  mark:"M3 8V4h5m8 0h5v4M3 16v4h5m8 0h5v-4M8 12h8m-4-4v8",
  extra:"M5 12h.1m6.9 0h.1m6.9 0h.1",
  trash:"M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7",
  copy:"M8 8h12v13H8ZM4 16V3h12",
  lock:"M5 10h14v11H5ZM8 10V7a4 4 0 0 1 8 0v3m-4 4v3",
  focus:"M4 10V4h6m4 0h6v6m0 4v6h-6m-4 0H4v-6",
  change:"M4 8h14m-4-4 4 4-4 4M20 16H6m4-4-4 4 4 4",
  edit:"m4 16 12-12 4 4L8 20l-5 1ZM13 7l4 4",
  note:"M4 4h16v13H9l-5 4V4ZM8 9h8m-8 4h5",
  verify:"m12 3 8 3v5q0 6-8 10-8-4-8-10V6Zm-4 9 3 3 5-6",
  grid:"M3 4h18v16H3ZM10 4v16M6 8h1m-1 4h1",
  eye:"M2 12q10-15 20 0-10 15-20 0ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z",
  menu:"M4 6h16M4 12h16M4 18h16",
  clock:"M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 6v6l4 2",
  anchor:"M5 3h14M12 3v18m-7-7h14M8 4 6 14m10-10 2 10",
  help:"M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM9 9a3 3 0 1 1 5 2l-2 2v1m0 3h.1",
} as const;
export type SymbolName = keyof typeof paths;
export function Icon({name, size=17}: {name:SymbolName; size?:number}) {
  return <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth={name==="extra" ? 3 : 1.7}><path d={paths[name]} /></svg>;
}
export function Mark() {
  return <svg viewBox="0 0 32 34" width="28" height="30" aria-hidden="true">
    <path d="M3 6 21 2l7 5v22L10 33l-7-4Z" fill="#1e5a50"/>
    <path d="m10 9 18-2v22l-18 4Z" fill="#133f39"/>
    <path d="M3 6 21 2l7 5-18 3Z" fill="#89b19c"/>
    <path d="m14 16 10-2M14 20l7-1.4" stroke="#fff6e2" strokeWidth="1.7"/>
  </svg>;
}
type ToolProps = ButtonHTMLAttributes<HTMLButtonElement> & { icon?: SymbolName; label?: string; children?: ReactNode };
export function Tool({icon,label,children,...props}: ToolProps) {
  return <button type="button" title={label} aria-label={label} {...props}>
    {icon && <Icon name={icon} />}{children}
  </button>;
}
