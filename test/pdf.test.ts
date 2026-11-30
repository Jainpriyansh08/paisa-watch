import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseStatement } from "../src/statements/parse";
import { readTable } from "../src/statements/table";
import { extractPages, pdfToRows, rowsToTsv } from "../web/pdfrows.js";

// The same pdf.js build the dashboard ships (legacy build: works on older iOS Safari).
const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
const fixture = (n: string) => new Uint8Array(readFileSync(`${import.meta.dirname}/fixtures/${n}`));

async function parsePdf(name: string, password?: string) {
  const r = await extractPages(pdfjs, fixture(name), password);
  if ("needsPassword" in r) return r;
  const { rows, headerFound } = pdfToRows(r.pages);
  const t = readTable(new TextEncoder().encode(rowsToTsv(rows)));
  if (!t.ok) throw new Error(t.reason);
  const st = parseStatement(t.rows, t.text);
  if ("error" in st) throw new Error(st.error);
  return { headerFound, st, pages: r.pages.length };
}

describe("PDF statements (synthetic fixtures rendered by Chromium)", () => {
  it("card statement across pages: every row, Dr/Cr, wrapped descriptions, account and period", async () => {
    const r = await parsePdf("idfc-card.pdf");
    if ("needsPassword" in r) throw new Error("unexpected password");
    expect(r.pages).toBeGreaterThan(1); // the repeated header on page 2 must not become a row
    expect(r.st.detected).toEqual({ institution: "IDFC FIRST", accountKind: "credit_card", mask: "0001" });
    expect(r.st.period).toEqual({ start: "2026-11-01", end: "2026-11-30" });
    expect(r.st.rows).toHaveLength(42);
    expect(r.st.errors).toEqual([]);
    const debits = r.st.rows.filter((x) => x.direction === "debit");
    expect(debits).toHaveLength(40);
    expect(debits.reduce((a, x) => a + x.amountPaise, 0)).toBe(Array.from({ length: 40 }, (_, i) => (i + 1) * 1000).reduce((a, b) => a + b, 0));
    expect(r.st.rows.find((x) => x.amountPaise === 500000)).toMatchObject({ direction: "credit", description: "PAYMENT RECEIVED - THANK YOU" });
    expect(r.st.rows.find((x) => x.amountPaise === 4000)!.description).toBe("AMAZON SELLER SERVICES PRIVATE LIMITED BANGALORE KARNATAKA ORDER 402- 1234567");
  });

  it("bank statement with separate Debit / Credit / Balance columns: balance is never taken as the amount", async () => {
    const r = await parsePdf("sbi-savings.pdf");
    if ("needsPassword" in r) throw new Error("unexpected password");
    expect(r.st.detected).toEqual({ institution: "SBI", accountKind: "savings", mask: "0003" });
    expect(r.st.rows.map((x) => [x.date, x.direction, x.amountPaise, x.reference])).toEqual([
      ["2026-11-18", "debit", 2000, "512345678901"],
      ["2026-11-19", "debit", 125050, "512345678920"],
      ["2026-11-19", "credit", 50000, "512345678921"],
    ]);
  });

  it("password-protected statement: asks for the password, rejects a wrong one, reads with the right one", async () => {
    expect(await parsePdf("idfc-card-locked.pdf")).toEqual({ needsPassword: true, wrongPassword: false });
    expect(await parsePdf("idfc-card-locked.pdf", "WRONG")).toEqual({ needsPassword: true, wrongPassword: true });
    const ok = await parsePdf("idfc-card-locked.pdf", "TEST1234");
    if ("needsPassword" in ok) throw new Error("should open");
    expect(ok.st.rows).toHaveLength(42);
  });

  it("a PDF without a recognisable table returns its lines instead of inventing rows", () => {
    const r = pdfToRows([{ items: [{ str: "Dear customer, your statement is attached", x: 10, y: 700, w: 200 }] }]);
    expect(r).toEqual({ rows: [["Dear customer, your statement is attached"]], headerFound: false });
  });
});
