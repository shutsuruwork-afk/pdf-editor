/** The bundled typefaces of the authoring path: role name → file under the
 * fonts folder that scripts/fonts.mts fetches (OFL, pinned by version and hash).
 *
 * One list for every place that builds or reopens an authored PDF: the Web
 * studio, the CLI (scripts/author.mjs), the local bridge (scripts/bridge/vault.mjs)
 * and the single-file example. Reopening rebuilds the PDF from its source with
 * these faces and compares every byte, so a tool that used other faces would
 * make PDFs the others refuse. Changing a face (even its version) does the same
 * to every PDF made before: the editor then opens them as ordinary PDFs. */
export const authorFonts = [
  ["body", "bizudgothic/BIZUDGothic-Regular.ttf"],
  ["bold", "bizudgothic/BIZUDGothic-Bold.ttf"],
  ["serif", "bizudpmincho/BIZUDPMincho-Regular.ttf"],
] as const;
export type AuthorFontRole = typeof authorFonts[number][0];
/** Licence files that travel with the faces. */
export const authorFontLicenses = ["bizudgothic/OFL.txt", "bizudpmincho/OFL.txt"] as const;
