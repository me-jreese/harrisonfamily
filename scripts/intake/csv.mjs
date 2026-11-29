// RFC 4180 CSV parser and writer. No dependencies. Values stay in memory; nothing here logs or throws a cell.
import { IntakeError } from "./errors.mjs";

/** Parses CSV or TSV text (`delim`) into an array of string arrays. Handles quoted fields, doubled quotes, embedded newlines, CRLF and a BOM. */
export function parseDelimited(text, delim = ",") {
  if (typeof text !== "string") throw new IntakeError("csv_not_text");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows = [];
  let row = [], field = "", inQ = false, i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQ = false; i++; continue;
      }
      field += c; i++; continue;
    }
    if (c === '"' && field === "") { inQ = true; i++; continue; }
    if (c === delim) { row.push(field); field = ""; i++; continue; }
    if (c === "\r" || c === "\n") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); rows.push(row); row = []; field = ""; i++; continue;
    }
    field += c; i++;
  }
  if (inQ) throw new IntakeError("csv_unterminated_quote");
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows;
}

export const parseCsv = (t) => parseDelimited(t, ",");
export const parseTsv = (t) => parseDelimited(t, "\t");

/** One CSV cell. A leading = + @ tab or CR is prefixed with an apostrophe so a spreadsheet never runs it as a formula. */
export function cell(v) {
  let s = v == null ? "" : String(v);
  if (/^[=+@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

export function toCsv(rows) {
  return rows.map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}
