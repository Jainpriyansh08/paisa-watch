import { describe, expect, it } from "vitest";
import { formatPaise, ordinal, parseRupeesToPaise } from "../src/money";
import { parseBankDate } from "../src/time";
import { cycleFor } from "../src/cycle";
import { outflowEffect } from "../src/classify";
import { containsTerm } from "../src/text";

describe("money", () => {
  it("parses rupee strings to exact paise", () => {
    expect(parseRupeesToPaise("1,779.00")).toBe(177900);
    expect(parseRupeesToPaise("20.0")).toBe(2000);
    expect(parseRupeesToPaise("269.9")).toBe(26990);
    expect(parseRupeesToPaise("Rs.20")).toBe(2000);
    expect(parseRupeesToPaise("3,43,081.67")).toBe(34308167);
    expect(() => parseRupeesToPaise("12.345")).toThrow();
    expect(() => parseRupeesToPaise("abc")).toThrow();
  });
  it("sums without float error", () => {
    const total = ["0.10", "0.20"].map(parseRupeesToPaise).reduce((a, b) => a + b, 0);
    expect(total).toBe(30);
  });
  it("ordinals", () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 30, 31].map(ordinal)).toEqual(["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "23rd", "30th", "31st"]);
  });
  it("formats Indian grouping", () => {
    expect(formatPaise(15123500)).toBe("₹1,51,235");
    expect(formatPaise(26990)).toBe("₹269.90");
  });
});

describe("dates", () => {
  it("parses bank formats", () => {
    expect(parseBankDate("19 NOV 2026")).toBe("2026-11-19");
    expect(parseBankDate("19Nov26")).toBe("2026-11-19");
    expect(parseBankDate("07-11-2026")).toBe("2026-11-07");
    expect(parseBankDate("01/12/26")).toBe("2026-12-01");
    expect(() => parseBankDate("31 FEB 2026")).toThrow();
  });
});

describe("salary cycle (scenarios 21, 22)", () => {
  const cfg = { salaryDay: 29, shortMonthRule: "last_day" as const };
  it("29th to 28th", () => {
    expect(cycleFor("2026-11-19", cfg)).toMatchObject({ start: "2026-10-29", end: "2026-11-28" });
    expect(cycleFor("2026-11-28", cfg).start).toBe("2026-10-29");
    expect(cycleFor("2026-11-29", cfg)).toMatchObject({ start: "2026-11-29", end: "2026-12-28" });
  });
  it("February without a 29th: last_day rule", () => {
    expect(cycleFor("2027-02-28", cfg)).toMatchObject({ start: "2027-02-28", end: "2027-03-28" });
    expect(cycleFor("2027-02-27", cfg)).toMatchObject({ start: "2027-01-29", end: "2027-02-27" });
    expect(cycleFor("2028-02-29", cfg).start).toBe("2028-02-29"); // leap year
  });
  it("February without a 29th: next_month_first rule", () => {
    const c2 = { salaryDay: 29, shortMonthRule: "next_month_first" as const };
    expect(cycleFor("2027-02-28", c2)).toMatchObject({ start: "2027-01-29", end: "2027-02-28" });
    expect(cycleFor("2027-03-01", c2)).toMatchObject({ start: "2027-03-01", end: "2027-03-28" });
  });
  it("cycles tile with no gaps over two years", () => {
    let d = "2026-01-01";
    let prev = cycleFor(d, cfg);
    for (let i = 0; i < 730; i++) {
      const next = new Date(Date.parse(d + "T00:00:00Z") + 86400000).toISOString().slice(0, 10);
      const c = cycleFor(next, cfg);
      if (c.start !== prev.start) expect(c.start).toBe(new Date(Date.parse(prev.end + "T00:00:00Z") + 86400000).toISOString().slice(0, 10));
      prev = c; d = next;
    }
  });
});

describe("accounting effects", () => {
  it("only expenses/EMIs add; refunds/reversals subtract; everything else neutral", () => {
    expect(outflowEffect("expense", "debit", 100)).toBe(100);
    expect(outflowEffect("debt_payment", "debit", 100)).toBe(100);
    expect(outflowEffect("refund", "credit", 100)).toBe(-100);
    expect(outflowEffect("reversal", "credit", 100)).toBe(-100);
    for (const k of ["transfer", "card_settlement", "investment", "income"] as const) {
      expect(outflowEffect(k, "debit", 100)).toBe(0);
      expect(outflowEffect(k, "credit", 100)).toBe(0);
    }
  });
  it("short terms match whole words only", () => {
    expect(containsTerm("PREMIUM STORE", "EMI")).toBe(false);
    expect(containsTerm("FIBE EMI 12", "EMI")).toBe(true);
    expect(containsTerm("COCA COLA", "OLA")).toBe(false);
    expect(containsTerm("SWIGGY INSTAMART", "INSTAMART")).toBe(true);
  });
});
