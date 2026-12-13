// Keep the PDF sources used for editable text identical to those of the CLI.
// Each of these OFL fonts already ships in independently subset pieces for
// ordinary PDF editing. Only the authoring worker requests the complete face.
export const studioFonts = [
  ["body", "bizudgothic/BIZUDGothic-Regular.ttf"],
  ["bold", "bizudgothic/BIZUDGothic-Bold.ttf"],
  ["serif", "bizudpmincho/BIZUDPMincho-Regular.ttf"],
] as const;
