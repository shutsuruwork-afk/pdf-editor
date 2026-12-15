import type { PaperMatches } from "@pdf-editor/core";

export const resultCap = 600;
export type FindChunk = PaperMatches & { pages: number; unreadable: number };
