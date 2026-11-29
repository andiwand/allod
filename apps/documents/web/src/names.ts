/** File types the server shows as documents (see DOCUMENT_EXTENSIONS in documents-server). */
const DOCUMENT =
  /\.(f?od[tspg]|ot[tspg]|doc[xm]?|dot[xm]?|xls[xm]?|xlt[xm]?|ppt[xm]?|pot[xm]?|pps[xm]?|rtf|pdf|txt|text|csv|md|markdown|pages|numbers|key)$/i;

export function isDocumentName(name: string): boolean {
  return DOCUMENT.test(name);
}
