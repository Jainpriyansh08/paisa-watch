/** Turns a statement file into a grid of cell strings. Supports CSV/TSV/semicolon/pipe text and HTML-table ".xls" exports. */

export type TableResult = { ok: true; rows: string[][]; text: string } | { ok: false; reason: string };

const decodeEntities = (s: string) => s
  .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">")
  .replace(/&quot;/gi, '"').replace(/&#39;/gi, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));

function parseHtml(html: string): string[][] {
  const rows: string[][] = [];
  for (const tr of html.split(/<tr[\s>]/i).slice(1)) {
    const cells = [...tr.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((m) =>
      decodeEntities(m[1]!.replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim());
    if (cells.length) rows.push(cells);
  }
  return rows;
}

function parseDelimited(text: string, delim: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else inQuotes = false; }
      else cell += ch;
    } else if (ch === '"' && cell.trim() === "") { inQuotes = true; cell = ""; }
    else if (ch === delim) { row.push(cell.trim()); cell = ""; }
    else if (ch === "\n") { row.push(cell.trim()); rows.push(row); row = []; cell = ""; }
    else if (ch !== "\r") cell += ch;
  }
  if (cell.trim() !== "" || row.length) { row.push(cell.trim()); rows.push(row); }
  return rows; // blank lines kept so row numbers match the file
}

export function readTable(bytes: Uint8Array): TableResult {
  if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) {
    return { ok: false, reason: "PDFs are read in the dashboard (More → Import) so their password never reaches the server — upload it there, or send it to the bot." };
  }
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    return { ok: false, reason: "Modern .xlsx files aren't supported yet. Choose CSV (or the .xls option) when downloading the statement." };
  }
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) {
    return { ok: false, reason: "This is a binary Excel 97 file. Re-download the statement as CSV, or open it and save as CSV." };
  }
  const text = new TextDecoder("utf-8").decode(bytes).replace(/^﻿/, "");
  if (/<table[\s>]/i.test(text)) return { ok: true, rows: parseHtml(text), text: decodeEntities(text.replace(/<[^>]+>/g, " ")) };
  const sample = text.split("\n").slice(0, 60).join("\n");
  const delim = [",", "\t", ";", "|"].map((d) => [d, sample.split(d).length] as const).sort((a, b) => b[1] - a[1])[0]![0];
  return { ok: true, rows: parseDelimited(text, delim), text };
}
