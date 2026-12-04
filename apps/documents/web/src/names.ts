/** File types the server shows as documents (see DOCUMENT_EXTENSIONS in documents-server). */
const DOCUMENT =
  /\.(f?od[tspg]|ot[tspg]|doc[xm]?|dot[xm]?|xls[xm]?|xlt[xm]?|ppt[xm]?|pot[xm]?|pps[xm]?|rtf|pdf|txt|text|csv|md|markdown|pages|numbers|key)$/i;

/** Those that can be edited here (see isEditableDocument in documents-server). */
const EDITABLE =
  /\.(od[tspg]|ot[tspg]|fod[tspg]|doc[xm]|dot[xm]|xls[xm]|xlt[xm]|ppt[xm]|pot[xm]|pps[xm]|txt|text|csv)$/i;

export function isEditableName(name: string): boolean {
  return EDITABLE.test(name);
}

export function isDocumentName(name: string): boolean {
  return DOCUMENT.test(name);
}
