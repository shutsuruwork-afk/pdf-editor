// 対象の文書（test/corpus/documents.json）での、行の中の編集。中身は helpers/edit-corpus.ts。基準は test/corpus/documents-edit-0.tsv
import { DOCUMENTS_CORPUS } from "./helpers/corpus";
import { editCorpusShard } from "./helpers/edit-corpus";

editCorpusShard(0, 1, DOCUMENTS_CORPUS);
