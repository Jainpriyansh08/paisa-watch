import { describe, expect, it } from "vitest";
import { extractCounterparty, extractReference, parseStatement, type ParsedStatement } from "../src/statements/parse";
import { readTable } from "../src/statements/table";
import { SBI_CSV } from "./helpers";

const enc = (s: string) => new TextEncoder().encode(s);
const parse = (s: string) => {
  const t = readTable(enc(s));
  if (!t.ok) throw new Error(t.reason);
  const p = parseStatement(t.rows, t.text);
  if ("error" in p) throw new Error(p.error);
  return p as ParsedStatement;
};



describe("table reader", () => {
  it("rejects PDF and binary Excel with a helpful message", () => {
    expect(readTable(enc("%PDF-1.7 ...")).ok).toBe(false);
    expect(readTable(new Uint8Array([0x50, 0x4b, 3, 4])).ok).toBe(false);
    expect(readTable(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0])).ok).toBe(false);
  });
  it("reads quoted CSV with commas inside amounts", () => {
    const t = readTable(enc('a,b\n"1,250.50","x ""y"""')) as { ok: true; rows: string[][] };
    expect(t.rows[1]).toEqual(["1,250.50", 'x "y"']);
  });
  it("reads TSV and HTML-table .xls exports", () => {
    expect((readTable(enc("Date\tDescription\tDebit\tCredit\n01/11/26\tX\t5\t")) as { rows: string[][] }).rows[1]).toEqual(["01/11/26", "X", "5", ""]);
    const html = "<table><tr><th>Txn Date</th><th>Narration</th><th>Withdrawal Amt.</th><th>Deposit Amt.</th></tr><tr><td>01/11/2026</td><td>UPI&amp;X</td><td>1,000.00</td><td>&nbsp;</td></tr></table>";
    expect(parse(html).rows[0]).toMatchObject({ date: "2026-11-01", description: "UPI&X", amountPaise: 100000, direction: "debit" });
  });
});

describe("statement parser", () => {
  it("SBI-style: header detection, preamble account, debit/credit columns, refs, footers skipped, malformed rows reported (scenario 28)", () => {
    const p = parse(SBI_CSV);
    expect(p.detected).toEqual({ institution: "SBI", accountKind: "savings", mask: "0003" });
    expect(p.rows).toHaveLength(3);
    expect(p.rows[0]).toMatchObject({ date: "2026-11-18", direction: "debit", amountPaise: 2000, reference: "512345678901", counterparty: "CHAI POINT" });
    expect(p.rows[1]).toMatchObject({ amountPaise: 125050, counterparty: "MOCK MART" });
    expect(p.rows[2]).toMatchObject({ direction: "credit", amountPaise: 50000 });
    expect(p.errors).toEqual([expect.objectContaining({ reason: expect.stringContaining("Unparseable amount") })]);
    expect(p.period).toEqual({ start: "2026-11-18", end: "2026-11-19" });
  });
  it("card statement: single Amount column with Dr/Cr markers", () => {
    const p = parse([
      "IDFC FIRST Bank Credit Card Statement", "Card Number: XXXX XXXX XXXX 0001", "",
      "Transaction Date,Transaction Details,Amount",
      "17/11/2026,SWIGGY BANGALORE,800.00 Dr", "18/11/2026,PAYMENT RECEIVED THANK YOU,\"5,000.00 Cr\"",
    ].join("\n"));
    expect(p.detected).toEqual({ institution: "IDFC FIRST", accountKind: "credit_card", mask: "0001" });
    expect(p.rows.map((r) => [r.direction, r.amountPaise])).toEqual([["debit", 80000], ["credit", 500000]]);
  });
  it("signed single Amount column: negative = debit", () => {
    const p = parse("Date,Narration,Amount\n01-11-2026,ATM,-500\n02-11-2026,SALARY,1000");
    expect(p.rows.map((r) => r.direction)).toEqual(["debit", "credit"]);
  });
  it("refuses to guess direction when the file gives no signal", () => {
    const p = parse("Date,Narration,Amount\n01-11-2026,SOMETHING,500");
    expect(p.rows).toHaveLength(0);
    expect(p.errors[0]!.reason).toMatch(/can't tell debit from credit/);
  });
  it("extracts references and payees from narrations", () => {
    expect(extractReference("UPI/DR/512345678901/NAME/BANK")).toBe("512345678901");
    expect(extractReference("NEFT-AXISCN0000000001-ACME CORP")).toBe("AXISCN0000000001");
    // reversals and monthly SIP mandates repeat a number that is not unique to the row
    expect(extractReference("UPI/REV/618001730362/9811710/Reversal Request")).toBeNull();
    expect(extractReference("UPI/CREDIT ADJUSTMENT/110679182836/14-09-26")).toBeNull();
    expect(extractReference("010726000227 SIP WOCFlexi Cap Fund-Reg(G)")).toBeNull();
    expect(extractReference("UPI/DR/110679182836/LinkedIn/ICIC/linkedi/MandateRequest")).toBe("110679182836");
    expect(extractReference("ATM WDL")).toBeNull();
    expect(extractCounterparty("TO TRANSFER-UPI/DR/512345678901/CHAI POINT/YESB/x@ybl/UPI--")).toBe("CHAI POINT");
  });
});
