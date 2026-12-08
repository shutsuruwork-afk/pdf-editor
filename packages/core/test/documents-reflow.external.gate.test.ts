// 対象の文書（test/corpus/documents.json）での、段落の編集。中身は helpers/reflow-corpus.ts。基準は test/corpus/documents-reflow-0.tsv
import { DOCUMENTS_CORPUS } from "./helpers/corpus";
import { reflowCorpusShard } from "./helpers/reflow-corpus";

reflowCorpusShard(0, 1, DOCUMENTS_CORPUS);
