// Rebuilds statement tables from PDF text positions. Pure (no DOM, no pdf.js), so it runs in the
// browser and in tests. Input: pages of text items {str, x, y, w} in PDF units (y grows upwards).
// Output: rows of cells, the same shape the CSV reader produces, so the tested statement parser
// (src/statements/parse.ts) does the rest: header detection, amounts, dates, references.

const DATE = /^(\d{1,2}[\s/.-](?:\d{1,2}|[A-Za-z]{3,9})[\s/.-]\d{2,4}|\d{4}-\d{2}-\d{2})/;
const NUMERIC = /^-?₹?\s*[\d,]+\.\d{2}(\s*(dr|cr)\.?)?$/i;
const HEADER = {
  date: /\bdate\b/i,
  money: /\b(debit|withdrawal|credit|deposit|amount)\b/i,
  text: /\b(description|narration|particulars|details|transaction|remarks|merchant)\b/i,
};

/** Groups items into visual lines (top to bottom), each line's items sorted left to right. */
export function toLines(pages, tolerance = 2.5) {
  const lines = [];
  for (const page of pages) {
    const sorted = page.items.filter((i) => i.str && i.str.trim()).slice().sort((a, b) => b.y - a.y || a.x - b.x);
    let cur = null;
    for (const it of sorted) {
      if (cur && Math.abs(cur.y - it.y) <= tolerance) cur.items.push(it);
      else { cur = { y: it.y, items: [it] }; lines.push(cur); }
    }
  }
  for (const l of lines) l.items.sort((a, b) => a.x - b.x);
  return lines;
}

/** Joins items that sit close together into words/phrases ("Txn" "Date" → "Txn Date"). */
function phrases(items, gap = 6) {
  const out = [];
  for (const it of items) {
    const last = out.at(-1);
    if (last && it.x - (last.x + last.w) <= gap) { last.str += (it.x - (last.x + last.w) > 1 ? " " : "") + it.str; last.w = it.x + it.w - last.x; }
    else out.push({ str: it.str, x: it.x, w: it.w });
  }
  return out.map((p) => ({ ...p, str: p.str.replace(/\s+/g, " ").trim() })).filter((p) => p.str);
}

const lineText = (l) => phrases(l.items).map((p) => p.str).join("  ");
const overlaps = (a, b) => a.x <= b.right + 2 && a.x + a.w >= b.left - 2;
const FOOTER = /\b(total|opening balance|closing balance|balance b\/f|carried forward|statement summary|page \d+|important|note:)/i;

/**
 * Header = the line naming date + description + money columns, plus up to two following lines that
 * continue it within the same columns ("Txn" / "Date", "Ref" / "No./Cheque" / "No.").
 */
function findHeader(lines) {
  for (let i = 0; i < lines.length; i++) {
    const cols = phrases(lines[i].items).map((p) => ({ label: p.str, left: p.x, right: p.x + p.w }));
    let j = i + 1;
    for (; j < Math.min(lines.length, i + 3); j++) {
      const ps = phrases(lines[j].items);
      if (ps.some((p) => /\d/.test(p.str.replace(/no\.?/i, ""))) || !ps.every((p) => cols.some((c) => overlaps(p, c)))) break;
      for (const p of ps) {
        const c = cols.find((c) => overlaps(p, c));
        c.label = `${c.label} ${p.str}`; c.left = Math.min(c.left, p.x); c.right = Math.max(c.right, p.x + p.w);
      }
    }
    const text = cols.map((c) => c.label).join("  ");
    if (HEADER.date.test(text) && HEADER.money.test(text) && HEADER.text.test(text)) return { start: i, end: j, cols };
  }
  return null;
}

/**
 * Returns rows: preamble lines as single cells (so account number / period are still found),
 * then the header row, then one row per transaction with cells aligned to the header columns.
 * A transaction starts on a line with an amount or a full date; following lines (wrapped
 * descriptions, dates split over lines) are merged into it column by column.
 */
export function pdfToRows(pages) {
  const lines = toLines(pages);
  const h = findHeader(lines);
  if (!h) return { rows: lines.map((l) => [lineText(l)]), headerFound: false };
  const { cols } = h;
  const dateCol = cols.findIndex((c) => HEADER.date.test(c.label) && !/value/i.test(c.label));
  const headerKey = cols.map((c) => c.label.toLowerCase()).join("|");
  const rows = lines.slice(0, h.start).map((l) => [lineText(l)]);
  rows.push(cols.map((c) => c.label));

  const nearest = (p) => {
    const numeric = NUMERIC.test(p.str);
    let best = 0, bestD = Infinity;
    cols.forEach((c, i) => {
      // Numbers are right-aligned under their header; text is left-aligned within its column.
      const d = numeric ? Math.abs((p.x + p.w) - c.right) : Math.abs(p.x - c.left) + (p.x < c.left - 4 ? 1000 : 0);
      if (d < bestD) { bestD = d; best = i; }
    });
    return best;
  };

  let open = null, lastY = null;
  const gaps = [];
  for (let k = h.end; k < lines.length; k++) {
    const l = lines[k];
    if (lastY !== null && lastY > l.y) gaps.push(lastY - l.y);
    const typical = gaps.length ? gaps.slice().sort((a, b) => a - b)[Math.floor(gaps.length / 2)] : 14;
    const bigGap = lastY !== null && (lastY < l.y || lastY - l.y > typical * 2.2); // new page or paragraph break
    lastY = l.y;
    const ps = phrases(l.items);
    const text = ps.map((p) => p.str).join("  ");
    const cells = cols.map(() => "");
    for (const p of ps) { const i = nearest(p); cells[i] = cells[i] ? `${cells[i]} ${p.str}` : p.str; }
    if (cells.map((c) => c.toLowerCase()).join("|") === headerKey || findHeader([l])) { open = null; continue; } // header repeated per page
    const hasMoney = cells.some((c, i) => i !== dateCol && NUMERIC.test(c.trim()));
    const hasDate = dateCol >= 0 && DATE.test(cells[dateCol] ?? "");
    if (FOOTER.test(text) && !hasDate) { open = null; rows.push([text]); continue; }
    if (hasMoney || hasDate) { open = cells; rows.push(cells); continue; }
    if (open && !bigGap) {
      cells.forEach((c, i) => { if (c) open[i] = open[i] ? `${open[i]} ${c}` : c; });
      continue;
    }
    open = null;
    rows.push([text]); // notes between or after the table
  }
  return { rows, headerFound: true };
}

/** Rows → TSV text the server's statement importer reads (tabs never occur in bank text). */
export const rowsToTsv = (rows) => rows.map((r) => r.map((c) => String(c).replace(/[\t\r\n]+/g, " ")).join("\t")).join("\n");

/**
 * Reads text positions from a PDF with pdf.js (passed in, so this file stays dependency-free).
 * The password is only handed to pdf.js in memory — never stored or sent anywhere.
 * Returns { pages } or { needsPassword: true, wrongPassword: boolean }.
 */
export async function extractPages(pdfjs, data, password) {
  let doc;
  try {
    doc = await pdfjs.getDocument({ data, password: password || undefined, isEvalSupported: false, disableFontFace: true, useSystemFonts: false, stopAtErrors: false }).promise;
  } catch (e) {
    if (e && e.name === "PasswordException") return { needsPassword: true, wrongPassword: e.code === 2 };
    throw e;
  }
  const pages = [];
  try {
    for (let n = 1; n <= Math.min(doc.numPages, 50); n++) {
      const page = await doc.getPage(n);
      const tc = await page.getTextContent();
      pages.push({ items: tc.items.filter((i) => "str" in i).map((i) => ({ str: i.str, x: i.transform[4], y: i.transform[5], w: i.width })) });
      page.cleanup();
    }
  } finally {
    await doc.destroy();
  }
  return { pages };
}
