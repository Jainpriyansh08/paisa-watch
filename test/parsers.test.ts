import { describe, expect, it } from "vitest";
import { parseIdfcEmail } from "../src/parsers/idfcEmail";
import { parseSms } from "../src/parsers/sms";
import * as F from "./helpers";

const txn = (r: ReturnType<typeof parseSms>) => { if (r.type !== "txn") throw new Error(`expected txn, got ${JSON.stringify(r)}`); return r.txn; };

describe("IDFC FIRST emails", () => {
  it("card purchase (scenario 1, 17: no time invented)", () => {
    const t = txn(parseIdfcEmail("Debit Alert", F.idfcSpend("1,779.00", "Sprintpro")));
    expect(t).toMatchObject({ accountKind: "credit_card", accountMask: "0001", direction: "debit", amountPaise: 177900,
      txnDate: "2026-11-19", txnTime: null, counterparty: "Sprintpro", reference: null });
  });
  it("merchant names with dots/spaces", () => {
    expect(txn(parseIdfcEmail("", F.idfcSpend("525.00", "TATA STARBUCKS PRIVA", "02 NOV 2026"))).counterparty).toBe("TATA STARBUCKS PRIVA");
  });
  it("refund", () => {
    expect(txn(parseIdfcEmail("Transaction reversal!", F.idfcRefund("145.00")))).toMatchObject({ direction: "credit", amountPaise: 14500, hint: "refund", txnDate: "2026-11-18" });
  });
  it("card bill payment received", () => {
    expect(txn(parseIdfcEmail("Payment received", F.idfcPayment("40,344.79")))).toMatchObject({ direction: "credit", amountPaise: 4034479, hint: "card_payment_received" });
  });
  it("savings NEFT credit carries reference and time", () => {
    expect(txn(parseIdfcEmail("Transaction alert", F.idfcSavingsCredit("100000.00", "NEFTREF00001")))).toMatchObject({
      accountKind: "savings", direction: "credit", amountPaise: 10000000, txnTime: "06:31:15", reference: "NEFTREF00001", counterparty: "ACME CORP PVT LTD" });
  });
  it("declined / login / marketing are ignored, unknown formats are unparsed (never dropped silently)", () => {
    expect(parseIdfcEmail("Your Card Transaction Was Declined", "Your transaction of INR 1840.80 was declined").type).toBe("ignored");
    expect(parseIdfcEmail("Alert: Incorrect login attempt", "There was an attempt").type).toBe("ignored");
    expect(parseIdfcEmail("Something new", "INR 99 moved somewhere strange").type).toBe("unparsed");
  });
});

describe("SMS", () => {
  it("SBI UPI debit, new format (scenario 2)", () => {
    expect(txn(parseSms("VM-SBIUPI", F.sbiDebit("20.0", "CHAI POINT", "512345678901")))).toMatchObject({
      institution: "SBI", accountMask: "0003", direction: "debit", amountPaise: 2000, txnDate: "2026-11-19", reference: "512345678901", counterparty: "CHAI POINT" });
  });
  it("SBI UPI debit, older format", () => {
    expect(txn(parseSms("AD-SBIINB", F.sbiDebitOld("350", "MOCK STORE", "512345678902")))).toMatchObject({ amountPaise: 35000, reference: "512345678902", counterparty: "MOCK STORE" });
  });
  it("SBI credit", () => {
    expect(txn(parseSms("SBI", F.sbiCredit("500", "512345678903")))).toMatchObject({ direction: "credit", amountPaise: 50000, reference: "512345678903" });
  });
  it("UPI reversal is a reversal (scenario 10)", () => {
    const t = txn(parseSms("SBI", "Dear SBI UPI User, ur A/cX0003 credited by Rs20 on 19Nov26 reversal of failed txn (Ref no 512345678904) -SBI"));
    expect(t.hint).toBe("reversal");
  });
  it("failed UPI is ignored (scenario 9)", () => {
    expect(parseSms("SBI", "Dear UPI user, your transaction of Rs.20 from A/C X0003 has failed. Ref 512345678905 -SBI").type).toBe("ignored");
  });
  it("real debits with an OTP/PIN footer or a failure disclaimer are still recorded", () => {
    expect(txn(parseSms("VM-SBIUPI", F.sbiDebit("500.0", "MOCK MART", "512345678930") + " Never share your OTP/PIN with anyone."))).toMatchObject({ amountPaise: 50000, reference: "512345678930" });
    expect(txn(parseSms("JD-IDFCFB", F.idfcSavingsSms("debited", "2,000.00", "IMPS Ref No 612345678931 Report unsuccessful transactions to 1800-10-888")))).toMatchObject({ amountPaise: 200000 });
    expect(parseSms("SBI", "Your UPI payment of Rs 75 to MOCK was declined due to insufficient balance -SBI").type).toBe("ignored");
    expect(parseSms("SBI", "Use OTP 482913 for your transaction of Rs 500 at MOCK. Valid 3 mins -SBI").type).toBe("ignored");
  });
  it("OTP messages are ignored and flagged for redaction", () => {
    const r = parseSms("SBI", "123456 is your OTP for txn of Rs 500 at MOCK. Do not share. -SBI");
    expect(r).toMatchObject({ type: "ignored", reason: "secret_content", redact: true });
  });
  it("IDFC card SMS is ignored (Gmail is the card source, avoids double counting)", () => {
    expect(parseSms("IDFCFB", "INR 500 spent on your IDFC FIRST Bank Credit Card XX0001 at MOCK").type).toBe("ignored");
  });
  it("IDFC savings SMS (generic, medium confidence until real samples are added)", () => {
    expect(txn(parseSms("JD-IDFCFB", F.idfcSavingsSms("debited", "25,000.00", "IMPS Ref No 612345678906")))).toMatchObject({
      institution: "IDFC FIRST", accountMask: "0002", direction: "debit", amountPaise: 2500000, txnDate: "2026-12-01", reference: "612345678906", confidence: "medium" });
  });
  it("unknown senders are ignored", () => {
    expect(parseSms("Mom", "Call me when free").type).toBe("ignored");
  });
});
