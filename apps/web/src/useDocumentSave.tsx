import { useCallback, useEffect, useRef, useState } from "react";
import type { RemovalArea, RemovalLocation } from "@pdf-editor/core";
import type { DocWorker, SessionClient } from "./edit/client";
import type { PreparedSave } from "./edit/protocol";
import type { Snapshot } from "./edit/session";
import { canChooseDestination, requireCurrent, saveFile, SaveChanged, type SaveTargets } from "./save";

const labels: Record<RemovalArea, string> = {
  info: "文書情報", outline: "しおり", annotation: "注釈", form: "フォーム", structure: "読み上げ用の情報",
  "marked-content": "代替テキスト", metadata: "メタデータ", thumbnail: "縮小画像", text: "本文",
  appearance: "注釈の外観", image: "画像", attachment: "添付ファイル", script: "スクリプト",
  link: "リンク", other: "その他の情報", document: "文書全体",
};

type Notice = { text: string; details?: string[] };

function warning(plan: PreparedSave): Notice {
  const a = plan.audit;
  if (!a) return { text: "" };
  const messages: string[] = [];
  const details: string[] = [];
  const where = (label: string, locations: readonly RemovalLocation[]) => {
    const places = new Set<string>();
    for (const location of locations) {
      const page = location.page === undefined ? "" : String(location.page + 1) + "ページの";
      places.add(page + labels[location.area]);
    }
    if (places.size <= 4) return [...places].join("、");
    details.push(label + "：" + [...places].join("、"));
    return [...places].slice(0, 4).join("、") + " ほか" + (places.size - 4) + "か所";
  };
  if (plan.status === "blocked") {
    // 読めなかった画像等で、保存を止めた具体的な一致を押し流さない。
    const unresolved = [...a.hidden, ...a.unverified.filter(x => x.target !== undefined), ...a.unverified.filter(x => x.target === undefined)];
    messages.push("保存を止めました。" + where("未解決", unresolved) +
      "に消した文字が残るおそれがあります。自動で取り除けないため、変更した箇所を確認してください。");
  }
  if (a.visible.length) messages.push(where("見える同文", a.visible) + "に同じ文字が残ります。見える可能性のある文字は消していません。");
  if (plan.status !== "blocked" && a.unverified.length) {
    messages.push(where("未確認", a.unverified) + "は未確認です。消した文字が残っている可能性があります。");
  }
  return { text: messages.join(" "), details };
}

function describe({ text, details }: Notice, next = "") {
  return <div className="save-reason">
    <span role="alert">{text}{next}</span>
    {!!details?.length && <details>
      <summary>場所をすべて見る</summary>
      <div>{details.map(line => <p key={line}>{line}</p>)}</div>
    </details>}
  </div>;
}

type Waiting = {
  plan: Exclude<PreparedSave, { status: "blocked" }>;
  choose: boolean;
  current: () => boolean;
};

/** すべての保存（ショートカット・別名・ダウンロード）が同じ確認を通る。 */
export function useDocumentSave(worker: DocWorker, session: SessionClient | null, snap: Snapshot, files: SaveTargets, name: string) {
  const busy = useRef(false);
  const [saving, setSaving] = useState(false);
  const [waiting, setWaiting] = useState<Waiting | null>(null);
  const [attention, setAttention] = useState<(Notice & { revision: number }) | null>(null);

  const cancel = useCallback(() => {
    if (waiting?.plan.status === "confirm") worker.send({ type: "cancelSave", token: waiting.plan.token });
    setWaiting(null);
  }, [waiting, worker]);
  useEffect(() => {
    if (waiting && (snap.revision !== waiting.plan.revision || !waiting.current())) cancel();
  }, [snap, waiting, cancel]);

  const save = useCallback(async (choose = false, accepted?: Waiting) => {
    if (!session || session.getSnapshot().readOnly || busy.current || (waiting && accepted !== waiting)) return;
    if (document.querySelector(".edit-input.composing")) {
      session.notify("文字の変換を確定してから保存してください。");
      return;
    }
    const guard = accepted?.current ?? worker.saveGuard();
    busy.current = true;
    setSaving(true);
    setWaiting(null);
    setAttention(null);
    try {
      requireCurrent(guard);
      // 書き直しが長く、保存先の窓を開ける時間が過ぎたときは、もう一度押してもらう。
      // 監査や文書を作り直さず、同じ候補だけを渡す。
      const plan = accepted?.plan.status === "ready" ? accepted.plan
        : await worker.prepareSave(accepted?.plan.status === "confirm" ? accepted.plan.token : undefined);
      const current = () => guard() && session.getSnapshot().revision === plan.revision && !document.querySelector(".edit-input.composing");
      requireCurrent(current);
      const notice = warning(plan);
      if (plan.status === "blocked") {
        setAttention({ revision: plan.revision, ...notice });
        return;
      }
      const needsGesture = canChooseDestination() || (!choose && files.handle);
      if (plan.status === "confirm" || (needsGesture && navigator.userActivation?.isActive === false)) {
        setWaiting({ plan, current, choose });
        return;
      }
      const result = await saveFile(plan.data, name, files, current, choose);
      if (result.status === "cancelled") return;
      if (!current()) {
        // close は完了したが、その間に画面側で次の入力が始まった。新しい版を保存済みにしない。
        session.notify("保存した後に変更がありました。今の内容をもう一度保存してください。");
        return;
      }
      session.saved(plan.revision,result.status==="downloaded");
      const done = result.status === "downloaded" ? "「" + name + "」のダウンロードを開始しました。" : "「" + result.name + "」に保存しました。";
      session.notify(done + (plan.removed ? " 非表示の複製などを" + plan.removed + "か所取り除きました。" : ""));
      if (notice.text) setAttention({ revision: plan.revision, ...notice });
    } catch (error) {
      const detail = error instanceof SaveChanged ? error.message :
        error instanceof Error && !(error instanceof DOMException) ? error.message :
        "保存先を確認して、もう一度試してください。";
      setAttention({ revision: session.getSnapshot().revision, text: "保存できませんでした。" + detail });
    } finally {
      setSaving(false);
      busy.current = false;
    }
  }, [worker, session, files, name, waiting]);

  const pick = canChooseDestination() && (waiting?.choose || !files.handle);
  const feedback = waiting ? (
    <div className="save-check" data-overlay="">
      {describe(warning(waiting.plan), waiting.plan.status === "ready" ? (pick ? "保存先を選んでください。" : "書き出しの準備ができました。") : "")}
      <button type="button" onClick={cancel}>保存をやめる</button>
      <button type="button" onClick={() => void save(waiting.choose, waiting)}>
        {waiting.plan.status === "ready" ? (pick ? "保存先を選ぶ" : "この版を保存") : waiting.plan.audit?.unverified.length ? "未確認のまま保存" : "同じ文字を残して保存"}
      </button>
    </div>
  ) : attention?.revision === snap.revision ? (
    <div className="save-check" data-overlay="">
      {describe(attention)}
      <button type="button" onClick={() => setAttention(null)}>閉じる</button>
    </div>
  ) : null;
  return { save, feedback, disabled: !session || !!snap.readOnly || saving || !!waiting };
}
