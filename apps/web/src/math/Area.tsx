import { useRef, useState, type PointerEvent } from "react";
import type { Box } from "@pdf-editor/core";
import type { PageGeometry } from "../view/PdfView";

type Point = readonly [number, number];
type Props = {
  geometry: PageGeometry;
  onFinish: (bounds: Box, placeAbove: boolean) => void;
};

function rectangle(p: Point, q: Point): Box {
  return [Math.min(p[0], q[0]), Math.min(p[1], q[1]), Math.max(p[0], q[0]), Math.max(p[1], q[1])];
}

function Frame({ bounds, caution = false }: { bounds: Box; caution?: boolean }) {
  const [left, top, right, bottom] = bounds;
  return <div className={caution ? "formula-frame formula-spot" : "formula-frame"} aria-hidden="true" style={{ left, top, width: right - left, height: bottom - top }} />;
}

/** ページの回転と拡大縮小は、描画と同じ変換を逆に辿る。ドラッグの向きによらない。 */
export function SelectedArea({ geometry, box, caution = false }: { geometry: PageGeometry; box: Box; caution?: boolean }) {
  const [a, b, c, d, e, f] = geometry.toView;
  const at = (x: number, y: number): Point => [a * x + c * y + e, b * x + d * y + f];
  return <Frame caution={caution} bounds={rectangle(at(box[0], box[1]), at(box[2], box[3]))} />;
}

export function Area({ geometry, onFinish }: Props) {
  const start = useRef<{ id: number; point: Point; matrix: string } | null>(null);
  const [frame, setFrame] = useState<Box | null>(null);
  const key = geometry.toView.join(",");
  const point = (ev: PointerEvent<HTMLDivElement>): Point => {
    const rect = ev.currentTarget.getBoundingClientRect();
    return [Math.max(0, Math.min(rect.width, ev.clientX - rect.left)), Math.max(0, Math.min(rect.height, ev.clientY - rect.top))];
  };
  const end = () => {
    start.current = null;
    setFrame(null);
  };
  return (
    <div className="formula-area" data-formula-area=""
      onPointerDown={(ev) => {
        ev.stopPropagation();
        if (!ev.isPrimary || ev.button !== 0 || start.current) return;
        ev.preventDefault();
        ev.currentTarget.setPointerCapture(ev.pointerId);
        start.current = { id: ev.pointerId, point: point(ev), matrix: key };
      }}
      onPointerMove={(ev) => {
        if (start.current?.id === ev.pointerId) setFrame(rectangle(start.current.point, point(ev)));
      }}
      onPointerCancel={end}
      onLostPointerCapture={end}
      onPointerUp={(ev) => {
        const first = start.current;
        if (!first || first.id !== ev.pointerId) return;
        end();
        if (first.matrix !== key) return;
        const [left, top, right, bottom] = rectangle(first.point, point(ev));
        if (right - left < 2 || bottom - top < 2) return;
        const [a, b, c, d, e, f] = geometry.toView;
        const det = a * d - b * c;
        const toUser = (x: number, y: number): Point => [(d * (x - e) - c * (y - f)) / det, (a * (y - f) - b * (x - e)) / det];
        const box = rectangle(toUser(left, top), toUser(right, bottom));
        const center = ev.currentTarget.getBoundingClientRect().top + (top + bottom) / 2;
        onFinish(box, center > window.innerHeight * 0.6);
      }}
    >
      {frame && <Frame bounds={frame} />}
    </div>
  );
}
