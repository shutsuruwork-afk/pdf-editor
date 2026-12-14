// Keep the PDF sources used for editable text identical to those of the CLI:
// the one list is in core (authoring/fonts.ts). Each of these OFL fonts already
// ships in independently subset pieces for ordinary PDF editing. Only the
// authoring worker requests the complete face.
export { authorFonts as studioFonts } from "@pdf-editor/core/fonts";
