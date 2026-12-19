// 紙面の記入欄（core の edit/form.ts）に、人が値を入れる口：欄の上に、見えない入力（文字・チェック・ラジオ・選択）を
// 重ねる。値の見た目はページの画（core が作った欄の外観）が描く：入力は、押す・打つ間だけ見せる。入れるのは
// EditSession.fill（AI の直しと同じ入口・1つの取り消しの単位。断れば上の帯に理由）。
import type { FormField } from "@pdf-editor/core";
import type { Vector } from "@pdf-editor/core";
import { imeOwnsKey } from "./ime-key";
import type { SessionClient } from "./client";

/** 欄の名前の、人に見せる形（/TU がなければ、完全な名前の最後の部分名から [0] などを除いたもの） */
function fieldName(f: FormField): string {
  return f.label ?? f.name.split(".").pop()!.replace(/\[\d+\]$/, "");
}

/** 押した・打った操作を、紙面の層（キャレット・選択）に渡さない */
const own = {
  onPointerDown: (ev: React.PointerEvent) => ev.stopPropagation(),
  onMouseDown: (ev: React.MouseEvent) => ev.stopPropagation(),
  onPointerMove: (ev: React.PointerEvent) => ev.stopPropagation(),
};

export function FormFields({ fields, page, toView, unit, session }: { fields: readonly FormField[]; page: number; toView: (p: Vector) => Vector; unit: number; session: SessionClient }) {
  const placed = fields.flatMap((f) => (f.refusal ? [] : f.widgets.filter((w) => w.page === page).map((w, i) => ({ f, w, key: `${f.name}#${i}` }))));
  if (placed.length === 0) return null;
  return (
    <div className="form-fields" data-form-fields="">
      {placed.map(({ f, w, key }) => {
        const [x0, y0, x1, y1] = w.rect;
        const corners = [toView([x0, y0]), toView([x1, y0]), toView([x1, y1]), toView([x0, y1])];
        const left = Math.min(...corners.map((c) => c[0])), top = Math.min(...corners.map((c) => c[1]));
        const width = Math.max(...corners.map((c) => c[0])) - left, height = Math.max(...corners.map((c) => c[1])) - top;
        const size = Math.max(8, Math.min(12 * unit, (y1 - y0) * 0.7 * unit));
        const style = { left, top, width, height, fontSize: size };
        const name = fieldName(f);
        switch (f.kind) {
          case "checkbox":
            return <input key={key} {...own} type="checkbox" className="form-field toggle" data-field={f.name} aria-label={name} style={style}
              checked={f.value === true} onChange={(ev) => session.fill(f.name, ev.target.checked)} />;
          case "radio":
            return <input key={key} {...own} type="radio" className="form-field toggle" data-field={f.name} name={`${page}:${f.name}`} aria-label={`${name}：${w.on ?? ""}`} style={style}
              checked={!!w.on && f.value === w.on} onChange={() => w.on && session.fill(f.name, w.on)} />;
          case "choice": {
            const value = f.value;
            return (
              <select key={`${key}:${JSON.stringify(value)}`} {...own} className="form-field" data-field={f.name} aria-label={name} style={style}
                multiple={f.multiple} defaultValue={Array.isArray(value) ? [...value] : (value as string)}
                onChange={(ev) => session.fill(f.name, f.multiple ? [...ev.target.selectedOptions].map((o) => o.value) : ev.target.value)}>
                {!f.multiple && !f.options?.some((o) => o.value === value) && <option value={value as string}>{value as string}</option>}
                {f.options?.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            );
          }
          case "text": {
            const value = f.value as string;
            // 打ち終えた（欄を離れた・1行の欄で Enter）ときに入れる。Escape は打った字を捨てる
            const done = (el: HTMLInputElement | HTMLTextAreaElement) => {
              if (el.value !== value) session.fill(f.name, el.value);
              // 離れた欄は見せない：入らなかった（断った）字を残さず、文書の値に戻す（入れば、新しい値で作り直す）
              el.value = value;
            };
            const keys = (ev: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
              ev.stopPropagation();
              // 変換候補を選ぶ Enter・Escape は IME の操作。欄を離れず、未確定の字を文書に入れない。
              if (imeOwnsKey(ev.nativeEvent)) return;
              if (ev.key === "Escape") {
                ev.currentTarget.value = value;
                ev.currentTarget.blur();
              } else if (ev.key === "Enter" && (!f.multiline || ev.ctrlKey || ev.metaKey)) {
                ev.preventDefault();
                ev.currentTarget.blur();
              }
            };
            const common = {
              ...own, className: "form-field text", "data-field": f.name, "aria-label": name, style, defaultValue: value,
              maxLength: f.maxLength, spellCheck: false, onKeyDown: keys,
              onBlur: (ev: React.FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => done(ev.currentTarget),
            };
            // 値が変わったら作り直す（外の記入・取り消しで変わった値を見せる）
            return f.multiline ? <textarea key={`${key}:${value}`} {...common} /> : <input key={`${key}:${value}`} type="text" {...common} />;
          }
          default:
            return null;
        }
      })}
    </div>
  );
}
