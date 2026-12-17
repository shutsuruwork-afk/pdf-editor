// 似た書体の合わせ方を求める手伝いの worker（文書の worker が起こす）。候補の書体を手本に合わせる計算（core の
// fitSimilar。書体ひとつで最大 70ms、候補 8 つで 100〜200ms）を、文書の worker の流れの外で行う：キャレットを置いた
// 行の書体について先に求めておき、書体にない字の1字目で待たせない。文書も編集器も持たず、渡された手本と書体の
// ファイルだけから求める（結果は、文書の worker で求めたときと同じ）。
import { fitSimilar, type SimilarFit, type SimilarFontFile, type SimilarSamples } from "@pdf-editor/core";

export interface FitRequest {
  readonly id: number;
  readonly samples: SimilarSamples;
  readonly fonts: readonly SimilarFontFile[];
}

/** undefined は、読めない書体があった（文書の worker は覚えない） */
export interface FitAnswer {
  readonly id: number;
  readonly fit: SimilarFit | null | undefined;
}

self.onmessage = (e: MessageEvent<FitRequest>) => {
  const { id, samples, fonts } = e.data;
  let fit: SimilarFit | null | undefined;
  try {
    fit = fitSimilar(samples, fonts);
  } catch {
    fit = undefined;
  }
  self.postMessage({ id, fit } satisfies FitAnswer);
};
