import { beforeEach, describe, expect, it } from "vitest";
import { cron, handle, SYNC_CRON, type AppDeps, type Env } from "../src/app";
import { hmacHex } from "../src/auth";
import type { Db } from "../src/db";
import { fundKey } from "../src/investments";
import { parseRaw } from "../src/parsers";
import { parseMfEmail } from "../src/parsers/mfEmail";
import { parseSbiEmail } from "../src/parsers/sbiEmail";
import { recoverOrphans } from "../src/review";
import * as F from "./helpers";

// Wording copied from real emails (Dec 2026); account, folio and reference numbers changed.
const SBI_CBS = (amt: string, ref: string, date = "23/12/26") => `भारतीय स्टेट बैंक की ओर से शुभकामनाएं ! Greetings from SBI ! Your A/C XXXXX760001 has credit for UPI/DRC/${ref}/22122026/ of Rs ${amt} on ${date}. Avl Bal Rs 25,085.68.-SBI प्रिय ग्राहक, खाते XXXXX760001 में`;
const SBI_NEFT = `Dear Customer, Thank you for banking with State Bank of India. Your account has been credited for NEFT received as per the details given below Credited to Your A/c:  XX0001 Amount: INR 1.00 UTR No.: HDFCH00000000001 Date: 16/12/2026 Sent by: BSE CLEARING LIMITED Sender Bank IFSC: HDFC0000240`;
const IND_PAID = (amt: string, n: string, fund: string, due: string) => ` sip_autopayment_success_final\n\n| |\n| Congrats! SIP Auto Payment of ₹${amt} is successful. | |\n\n| The auto payment of ₹${amt} for your ${n} SIP instalment in ${fund} has been received successfully by BSE. |\n\n| |\n| Folio ID | 11111111 |\n| SIP Amount | ₹${amt} |\n| Frequency | DAILY |\n| SIP Due Date | ${due} |\n| Instalment Number | ${n} |\n| Plan | 0% commission direct fund |\n| Attached Bank a/c | STATE BANK OF INDIA (******0001) |\n`;
const IND_PAID_V2 = (amt: string, fund: string, due: string) => `INDmoney SIP Auto Payment Successful! Auto payment for your 7th SIP installment of ₹${amt} in ${fund} is successful. ⏳The allotment of units is in-progress! | SIP Due Date | ${due} |`;
const CAMS = `ICIC\n\n| Dear Test User, Greetings from ICICI Prudential Mutual Fund! We confirm that your investment application is processed in your folio. The allotment details for your transaction are furnished below: |\n| Folio No | *11111111* |\n| Scheme Name | *ICICI Prudential Technology Fund - Direct Plan - Growth* |\n| Amount(Rs.) | *400.00* |\n| Stamp Duty(Rs.) | *0.02* |\n| Net Amount (Rs.) | *399.98* |\n| Value Date | *24-Dec-2026* |\n| Net Asset Value (Rs.) | *206.31* |\n| Units | *1.939* |\n\nPlease`;
const KF_QUANT = (date: string) => `Dear TEST USER,\n\nGreetings from Quant Mutual Fund!\n\nThis is to update you that your Additional Purchase transaction in Folio Number XXXXXXXX0001 has been processed.\n\nFollowing are the details of your transaction:\n\n| Transaction Reference Number | 1100000001 |\n| Transaction Mode | Exchange - Physical |\n| Scheme Details | quant ELSS Tax Saver Fund - Direct Plan |\n| NAV Date | ${date} |\n| NAV (Rs. per unit) | 465.3142 |\n| Units (Nos.) Allotted | 1.074 |\n| Amount (Rs.) / units | 499.98 |\n| Direct / ARN details | 000000-0 / DIRECT |\n`;
const KF_MOTILAL = (date: string) => `| | Dear Test User, | |\n| | Greetings from Motilal Oswal Mutual Fund! | |\n| | Your request for Systematic Investment Purchase of units in Motilal Oswal Midcap Fund - Direct Plan Growth for transaction date ${date}, at a NAV of 121.5489 has been processed in folio no: 900000000001 However, please note`;

const inv = (r: ReturnType<typeof parseMfEmail>) => { if (r.type !== "investment") throw new Error(`expected investment, got ${JSON.stringify(r)}`); return r.inv; };

describe("SBI emails", () => {
  it("UPI credit alert (CBSSBI ALERT)", () => {
    const r = parseSbiEmail("CBSSBI ALERT", SBI_CBS("400.00", "111100002222"));
    expect(r).toMatchObject({ type: "txn", txn: { institution: "SBI", accountKind: "savings", accountMask: "0001", direction: "credit",
      amountPaise: 40000, txnDate: "2026-12-23", reference: "111100002222" } });
  });
  it("NEFT credit", () => {
    expect(parseSbiEmail("NEFT Transaction", SBI_NEFT)).toMatchObject({ type: "txn", txn: { accountMask: "0001", direction: "credit",
      amountPaise: 100, txnDate: "2026-12-16", reference: "HDFCH00000000001", counterparty: "BSE CLEARING LIMITED" } });
  });
  it("only SBI alert senders are read; marketing mail is not", () => {
    const raw = (sender: string, subject: string, body: string) => parseRaw({ source: "gmail", sourceEventId: "x", sender, subject, body, receivedAt: "2026-12-23T00:00:00Z", live: true });
    expect(raw("cbsalerts.sbi@alerts.sbi.bank.in", "CBSSBI ALERT", SBI_CBS("1.00", "111100003333")).type).toBe("txn");
    expect(raw("SBI <sbi@communications.sbi.co.in>", "Your Bills Could Be Paid", "Add your billers").type).toBe("ignored");
    expect(raw("SBI Rewardz <no-reply@alerts.sbi.bank.in>", "E-statement: points", "points").type).toBe("ignored");
  });
});

describe("mutual-fund emails", () => {
  it("INDmoney payment confirmation (both wordings)", () => {
    expect(inv(parseMfEmail("'Transactions INDmoney' <transactions@transactions.indmoney.com>", "Congrats!", IND_PAID("250.00", "7th", "HDFC Multi Cap Fund Direct Growth", "24 Dec 26"))))
      .toEqual({ fund: "HDFC Multi Cap Fund Direct Growth", amountPaise: 25000, txnDate: "2026-12-24", platform: "INDmoney", folio: "11111111", bankMask: "0001", reference: null });
    expect(inv(parseMfEmail("transactions@transactions.indmoney.com", "Your SIP Auto Payment for ₹500 successful!", IND_PAID_V2("500", "Quant ELSS Tax Saver Growth Option Direct Plan", "23 Dec 26"))))
      .toMatchObject({ amountPaise: 50000, txnDate: "2026-12-23" });
  });
  it("INDmoney reminders and holiday notices are not purchases", () => {
    expect(parseMfEmail("transactions@transactions.indmoney.com", "Reminder! Your Upcoming SIP Installment for ₹3,000", "Your 3rd SIP installment of ₹3000 … is due on 28 December 2026").type).toBe("ignored");
    expect(parseMfEmail("transactions@transactions.indmoney.com", "Daily SIP Installment due on non-business day", "due on 25 December").type).toBe("ignored");
  });
  it("CAMS allotment (ICICI Prudential)", () => {
    expect(inv(parseMfEmail("enq_P@camsonline.com", "Folio 11111111 - Processing of systematic Purchase", CAMS)))
      .toMatchObject({ fund: "ICICI Prudential Technology Fund - Direct Plan - Growth", amountPaise: 40000, txnDate: "2026-12-24", platform: "CAMS", folio: "11111111" });
    expect(parseMfEmail("enq_sbimf@camsonline.com", "SBI Mutual Fund - Portfolio Disclosure", "Monthly Portfolio").type).toBe("ignored");
  });
  it("KFintech: Quant (with amount) and Motilal (no amount — never invented)", () => {
    expect(inv(parseMfEmail("customercare_quant@kfintech.com", "Your Additional Purchase transaction in Folio No.XXXXXXXX0001 is processed", KF_QUANT("24/12/2026"))))
      .toMatchObject({ fund: "quant ELSS Tax Saver Fund - Direct Plan", amountPaise: 49998, txnDate: "2026-12-24", reference: "1100000001" });
    expect(inv(parseMfEmail("mfservice@kfintech.com", "SIP Transaction confirmation", KF_MOTILAL("23/12/2026"))))
      .toMatchObject({ fund: "Motilal Oswal Midcap Fund - Direct Plan Growth", amountPaise: null, txnDate: "2026-12-23" });
  });
  it("one scheme, different wordings → one key", () => {
    expect(fundKey("Quant ELSS Tax Saver Growth Option Direct Plan")).toBe(fundKey("quant ELSS Tax Saver Fund - Direct Plan"));
    expect(fundKey("Motilal Oswal Midcap Direct Growth")).toBe(fundKey("Motilal Oswal Midcap Fund - Direct Plan Growth"));
    expect(fundKey("HDFC Multi Cap Fund Direct Growth")).not.toBe(fundKey("HDFC Mid Cap Fund Direct Growth"));
  });
});

// ---- end to end through the Worker ----
const SECRETS: Env = {
  TELEGRAM_BOT_TOKEN: "123:fake", TELEGRAM_CHAT_ID: "999", TELEGRAM_WEBHOOK_SECRET: "tg-secret-0123456789abcdef",
  SMS_INGEST_TOKEN: "sms-token-0123456789abcdef", GMAIL_HMAC_SECRET: "gmail-hmac-0123456789abcdef", API_TOKEN: "api-token-0123456789abcdef",
};
let inner: Db, d: AppDeps, used: number, sends: Array<Record<string, unknown>>;
let now = new Date("2026-12-24T15:20:00Z");
beforeEach(() => {
  inner = F.makeDb(); sends = []; used = 0; now = new Date("2026-12-24T15:20:00Z");
  const tick = () => { used++; };
  const db: Db = {
    run: (s, ...p) => { tick(); return inner.run(s, ...p); },
    all: (s, ...p) => { tick(); return inner.all(s, ...p); },
    first: (s, ...p) => { tick(); return inner.first(s, ...p); },
    batch: (st) => { used += st.length; return inner.batch(st); },
  };
  const fetchFn = (async (url: string, init?: RequestInit) => {
    if (url.endsWith("/sendMessage")) sends.push(JSON.parse(String(init?.body ?? "{}")));
    return Response.json({ ok: true, result: {} });
  }) as unknown as typeof fetch;
  d = { db, env: SECRETS, fetchFn, now: () => now, newId: F.seqId };
});
const post = (path: string, body: string, headers: Record<string, string>) => handle(new Request(`https://pw.test${path}`, { method: "POST", headers, body }), d);
let gid = 0;
async function gmail(from: string, subject: string, body: string) {
  const payload = JSON.stringify({ live: true, messages: [{ id: `m${++gid}`, from, subject, body, receivedAt: now.toISOString() }] });
  const ts = String(Math.floor(now.getTime() / 1000));
  const r = await post("/v1/ingest/gmail", payload, { "x-pw-timestamp": ts, "x-pw-signature": await hmacHex(SECRETS.GMAIL_HMAC_SECRET!, `${ts}.${payload}`) });
  expect(r.status).toBe(200);
  return r.json() as Promise<{ counts: Record<string, number> }>;
}
const IND = "transactions@transactions.indmoney.com";

describe("investments pipeline", () => {
  it("platform + fund-house emails for one SIP become one purchase; daily SIPs stay separate; nothing enters spending", async () => {
    await gmail(IND, "Congrats!", IND_PAID("400.00", "6th", "Motilal Oswal Midcap Direct Growth", "23 Dec 26"));
    await gmail("mfservice@kfintech.com", "SIP Transaction confirmation", KF_MOTILAL("23/12/2026"));          // same purchase, no amount
    await gmail(IND, "Congrats!", IND_PAID("400.00", "7th", "Motilal Oswal Midcap Direct Growth", "24 Dec 26")); // next day's SIP
    await gmail("customercare_quant@kfintech.com", "Additional Purchase processed", KF_QUANT("24/12/2026"));  // fund house first …
    await gmail(IND, "Your SIP Auto Payment for ₹500 successful!", IND_PAID_V2("500", "Quant ELSS Tax Saver Growth Option Direct Plan", "24 Dec 26")); // … platform later
    const rows = await inner.all<{ fund_key: string; amount_paise: number | null; txn_date: string; platforms: string }>(
      "SELECT fund_key, amount_paise, txn_date, platforms FROM investments ORDER BY fund_key, txn_date");
    expect(rows).toEqual([
      { fund_key: "motilaloswalmidcap", amount_paise: 40000, txn_date: "2026-12-23", platforms: "INDmoney,KFintech" },
      { fund_key: "motilaloswalmidcap", amount_paise: 40000, txn_date: "2026-12-24", platforms: "INDmoney" },
      { fund_key: "quantelss", amount_paise: 50000, txn_date: "2026-12-24", platforms: "KFintech,INDmoney" }, // the amount that left the bank
    ]);
    expect(await inner.first<{ n: number }>("SELECT COUNT(*) AS n FROM transactions")).toEqual({ n: 0 });
    // The same email re-sent by the twice-daily resync changes nothing.
    gid--; const again = await gmail(IND, "Your SIP Auto Payment for ₹500 successful!", IND_PAID_V2("500", "Quant ELSS Tax Saver Growth Option Direct Plan", "24 Dec 26"));
    expect(again.counts).toEqual({ duplicate_event: 1 });
    expect(await inner.first<{ n: number }>("SELECT COUNT(*) AS n FROM investments")).toEqual({ n: 3 });
    // Investment emails are never picked up as "orphans" and re-processed.
    now = new Date(now.getTime() + 3600_000);
    expect(await recoverOrphans({ db: inner, cfg: F.testConfig(), now: () => now, newId: F.seqId }, 10)).toBe(0);
  });

  it("SBI credit by email and the same credit by SMS are one transaction", async () => {
    await gmail("cbsalerts.sbi@alerts.sbi.bank.in", "CBSSBI ALERT", SBI_CBS("400.00", "512345678901", "24/12/26"));
    const r = await post("/v1/ingest/sms", JSON.stringify({ text: "Dear SBI UPI User, ur A/cX0001 credited by Rs400 on 24Dec26 by (Ref no 512345678901)", sender: "VM-SBIUPI" }),
      { authorization: `Bearer ${SECRETS.SMS_INGEST_TOKEN}` });
    expect(await r.json()).toMatchObject({ status: "linked" });
    expect(await inner.first<{ n: number }>("SELECT COUNT(*) AS n FROM transactions")).toEqual({ n: 1 });
  });
});

describe("twice-daily sync check", () => {
  it("reports what arrived, flags the missing SMS pipeline and dead notifications, once per half-day, under the D1 budget", async () => {
    await gmail("noreply@idfcfirstbank.com", "Debit Alert", F.idfcSpend("265.00", "SHOP", "24 DEC 2026"));
    await gmail(IND, "Congrats!", IND_PAID("250.00", "7th", "HDFC Multi Cap Fund Direct Growth", "24 Dec 26"));
    sends = []; used = 0;
    await cron(d, SYNC_CRON);
    expect(used).toBeLessThan(50);
    expect(sends).toHaveLength(1);
    const text = String(sends[0]!.text);
    expect(text).toContain("Sync check (evening)");
    expect(text).toContain("1 card payment(s) ₹265");
    expect(text).toContain("1 SIP purchase(s) ₹250");
    expect(text).toContain("No bank SMS has ever arrived");
    expect(text).toContain("No phone is subscribed");
    await cron(d, SYNC_CRON);
    expect(sends).toHaveLength(1); // deduped
    now = new Date("2026-12-25T09:20:00Z"); // any other 10-minute run: no report
    await cron(d, SYNC_CRON);
    expect(sends.filter((x) => String(x.text).includes("Sync check"))).toHaveLength(1);
  });
});

// ---- Google Pay statement (read in the browser) ----
import { gpayAccountId, gpayFromPages, GPAY_TSV_HEADER, rowsToTsv } from "../web/pdfrows.js";
import { commitJob, createImport } from "../src/importer";
import { ingest } from "../src/ingest";

/** Builds pdf.js-like pages from text lines: each line is [x, text] cells at decreasing y. */
function pages(...ps: Array<Array<Array<[number, string]>>>) {
  return ps.map((lines) => ({ items: lines.flatMap((cells, i) => cells.map(([x, str]) => ({ str, x, y: 800 - i * 16, w: str.length * 4 }))) }));
}
const GP_PAGE1 = [
  [[300, "Transaction statement"]], [[100, "Transaction statement period"], [400, "Sent"], [600, "Received"]],
  [[100, "01 June 2026 - 30 November 2026"], [400, "₹785.00"], [600, "₹5,000.00"]],
  [[40, "Date & time"], [150, "Transaction details"], [700, "Amount"]],
  [[40, "01 Jun, 2026"], [150, "Paid to SUJAY B R"], [700, "₹185"]],
  [[40, "09:38 PM"], [150, "UPI Transaction ID: 124057288527"]],
  [[160, "Paid by State Bank of India 0001"]],
  [[40, "02 Jun, 2026"], [150, "Received from Friend One"], [700, "₹5,000"]],
  [[40, "12:08 PM"], [150, "UPI Transaction ID: 615335895101"]],
  [[160, "Paid to Yes Bank 0002"]],
  [[40, "Page 1 of 2"]],
] as Array<Array<[number, string]>>;
const GP_PAGE2 = [
  [[300, "Transaction statement"]],
  [[40, "02 Jun, 2026"], [150, "Paid to Swish"], [700, "₹142"]],
  [[40, "03:03 PM"], [150, "UPI Transaction ID: 651928227074"]],
  [[160, "Paid by IDFC Bank XX01"], [320, "RuPay credit card"]],
  [[40, "03 Jun, 2026"], [150, "Paid to APPLE MEDIA SERVICES"], [700, "₹458"]],
  [[40, "02:48 PM"], [150, "UPI Transaction ID: 103407436359"]],
  [[160, "Paid by State Bank of India 0001"]],
  [[40, "04 Jun, 2026"], [150, "Self transfer to Slice"], [700, "₹20,000"]],
  [[40, "02:48 PM"], [150, "UPI Transaction ID: 103407436360"]],
  [[160, "Paid by State Bank of India 0001"]],
] as Array<Array<[number, string]>>;

describe("Google Pay statement", () => {
  it("reads every block across pages, groups by paying account, and checks totals like Google Pay does (self transfers excluded)", () => {
    const g = gpayFromPages(pages(GP_PAGE1, GP_PAGE2))!;
    expect(g.count).toBe(5);
    expect(g.unread).toBe(0);
    expect({ sent: g.sentPaise, received: g.receivedPaise }).toEqual({ sent: 78500, received: 500000 });
    expect(g.stated).toEqual({ sentPaise: 78500, receivedPaise: 500000 });
    expect(g.groups.map((x) => [x.label, x.rows.length])).toEqual([["State Bank of India 0001", 3], ["Yes Bank 0002", 1], ["IDFC Bank card 01", 1]]);
    expect(g.groups[0]!.rows[0]).toEqual(["01-Jun-2026", "UPI/124057288527/SUJAY B R/Paid to", "124057288527", "185.00", ""]);
    const accts = [{ id: "sbi_sb_0001", kind: "savings", institution: "SBI", mask: "0001" }, { id: "idfc_cc_0001", kind: "credit_card", institution: "IDFC FIRST", mask: "0001" }];
    expect(g.groups.map((x) => gpayAccountId(x, accts))).toEqual(["sbi_sb_0001", null, "idfc_cc_0001"]);
  });
  it("is not mistaken for a bank statement", () => {
    expect(gpayFromPages(pages([[[40, "Txn Date"], [150, "Description"], [400, "Debit"], [500, "Credit"]]]))).toBeNull();
  });
  it("import links the SMS-recorded payment by UPI id, adds the missed one, and flags nothing as 'not in statement'", async () => {
    const cfg = F.testConfig();
    const deps = { db: inner, cfg, now: () => new Date("2026-06-10T00:00:00Z"), newId: F.seqId };
    // SMS caught one payment (same UPI id as the statement); a card swipe on SBI's debit card is not in Google Pay at all.
    await ingest({ source: "sms", sourceEventId: "s1", sender: "VM-SBIUPI", body: F.sbiDebit("185", "SUJAY B R", "124057288527", "01Jun26"), receivedAt: "2026-06-01T16:08:00Z", live: false }, deps);
    await ingest({ source: "sms", sourceEventId: "s2", sender: "VM-SBIUPI", body: F.sbiDebit("999", "SOME SHOP", "999999999999", "02Jun26"), receivedAt: "2026-06-02T10:00:00Z", live: false }, deps);
    const g = gpayFromPages(pages(GP_PAGE1, GP_PAGE2))!;
    const tsv = rowsToTsv([GPAY_TSV_HEADER, ...g.groups[0]!.rows]);
    const r = await createImport(deps, { bytes: new TextEncoder().encode(tsv), fileName: "Google Pay · State Bank of India 0003 · s.pdf", channel: "api", accountId: "sbi_sb_0003" });
    expect(r.status).toBe("preview");
    if (r.status !== "preview") return;
    expect(r.summary).toMatchObject({ matched: 1, newRows: 2, notInStatement: 0 });
    const c = await commitJob(deps, r.jobId);
    expect(c).toMatchObject({ ok: true, done: true });
    expect(await inner.first("SELECT COUNT(*) AS n FROM transactions WHERE account_id = 'sbi_sb_0003'")).toEqual({ n: 4 });
    expect(await inner.first("SELECT COUNT(*) AS n FROM review_items WHERE reason = 'not_in_statement'")).toEqual({ n: 0 });
  });
});

// ---- Real plain-text layouts Gmail delivers (folios and names made up) ----
const PT = {
  indV1: ` sip_autopayment_success_final \n\nCongrats! SIP Auto Payment of ₹250.00 is successful. \n\nThe auto payment of ₹250.00 for your 7th SIP instalment in HDFC Multi Cap \nFund Direct Growth has been received successfully by BSE. \n\nFolio ID 11111111 \nSIP Amount ₹250.00 \nFrequency DAILY \nSIP Due Date 24 Dec 26 \nInstalment Number 7th \nPlan 0% commission direct fund \nAttached Bank a/c STATE BANK OF INDIA (******0001) \n`,
  indV2: ` sip_auto_pay_done_v2 \n\nAuto payment for your *8th* SIP installment of *₹500* in *Quant ELSS Tax \nSaver Growth Option Direct Plan* is successful. \n\n⏳The allotment of units is in-progress! (Expected latest by 28 Dec 2026). \nExpected NAV Date: 24 Dec 2026 \n\nFolio Number 500000000001 \nOrder ID 80000001 \nInstallment Number 8th \nInstallment Date 24/12/2026 \nSIP Amount received ₹500 \nAttached Bank a/c STATE BANK OF INDIA \n`,
  icici: ` ICIC \n\nThank you for choosing to invest in ICICI Prudential Technology Fund - \nDirect Plan - Growth.We confirm that your investment application is \nprocessed in your folio.\nFolio No *11111111* \nScheme Name *ICICI Prudential Technology Fund - Direct Plan - Growth* \nAmount(Rs.) *400.00* \nStamp Duty(Rs.) *0.02* \nNet Amount (Rs.) *399.98* \nValue Date *24-Dec-2026* \nNet Asset Value (Rs.) *206.31* \n`,
  bandhan: `We are glad to confirm that the same has been processed for trade date of \n02-Dec-2026 and request you to note the details of your transaction: \nScheme Bandhan Income Plus Arbitrage Active FOF-Regular Plan-Growth \n(Formerly Bandhan Income Plus Arbitrage Fund of Funds-Regular Plan-Growth ) \nAmount 1,000.00 \nStamp Duty 0.05 \nNAV 47.1356 \n`,
  kotak: "Dear Test User, Thank you for your investment in Kotak Mutual fund!\r\r\n\r\r\nYour purchase request in Kotak Equity Savings Fund - Growth (Regular Plan) for Rs. 999.95 has been processed at the NAV of 27.9432 on 02-Dec-2026 for 35.785 Units. \r\r\n",
  whiteoak: `We are pleased to inform you that 53.025 units have been allotted for your \nPurchase request in WhiteOak Capital - Flexi Cap Fund - Regular Plan Growth \nfor Rs. 1,000.00 at NAV of Rs. 18.8580 (NAV Date: 02-Dec-2026) under Folio \nno 1000000001.\n`,
  quant: `This is to update you that your Additional Purchase transaction in Folio \nNumber XXXXXXXX0001 has been processed.\n\nFollowing are the details of your transaction:\nTransaction Reference Number 1100000001\nTransaction Mode Exchange - Physical\nScheme Details quant ELSS Tax Saver Fund - Direct Plan \nNAV Date 24/12/2026 \nNAV (Rs. per unit) 465.3142\nUnits (Nos.) Allotted 1.074 \nAmount (Rs.) / units 499.98 \n`,
  mirae: `We are pleased to inform you that your Systematic Investment purchase of \nunits in MIRAE ASSET AGGRESSIVE HYBRID FUND (FORMERLY MIRAE ASSET \nHYBRID-EQUITY FUND ) - REGULAR PLAN dated 02/12/2026 has been processed.\n`,
};
describe("mutual-fund emails as Gmail delivers them (plain text)", () => {
  const ind = "transactions@transactions.indmoney.com";
  it("reads every purchase layout seen in the mailbox", () => {
    expect(inv(parseMfEmail(ind, "Congrats! SIP Auto Payment of ₹250.00 is successful.", PT.indV1))).toEqual(
      { fund: "HDFC Multi Cap Fund Direct Growth", amountPaise: 25000, txnDate: "2026-12-24", platform: "INDmoney", folio: "11111111", bankMask: "0001", reference: null });
    expect(inv(parseMfEmail(ind, "Your SIP Auto Payment for ₹500 successful!", PT.indV2))).toMatchObject(
      { fund: "Quant ELSS Tax Saver Growth Option Direct Plan", amountPaise: 50000, txnDate: "2026-12-24", folio: "500000000001" });
    expect(inv(parseMfEmail("enq_P@camsonline.com", "Folio 11111111 - Processing of systematic Purchase in ICICI Prudential Mutual Fund", PT.icici))).toMatchObject(
      { fund: "ICICI Prudential Technology Fund - Direct Plan - Growth", amountPaise: 40000, txnDate: "2026-12-24", folio: "11111111" });
    expect(inv(parseMfEmail("enq_g@camsonline.com", "Confirmation of Purchase processed in Folio No 1111111", PT.bandhan))).toMatchObject(
      { fund: "Bandhan Income Plus Arbitrage Active FOF-Regular Plan-Growth", amountPaise: 100000, txnDate: "2026-12-02", folio: "1111111" });
    expect(inv(parseMfEmail("enq_k@camsonline.com", "Folio 11111111 - Processing of Purchase in Kotak Mutual Fund", PT.kotak))).toMatchObject(
      { fund: "Kotak Equity Savings Fund - Growth (Regular Plan)", amountPaise: 99995, txnDate: "2026-12-02" });
    expect(inv(parseMfEmail("enq_woc@camsonline.com", "Processing of Purchase in WhiteOak Capital Mutual Fund - Folio No. 1000000001", PT.whiteoak))).toMatchObject(
      { fund: "WhiteOak Capital - Flexi Cap Fund - Regular Plan Growth", amountPaise: 100000, txnDate: "2026-12-02", folio: "1000000001" });
    expect(inv(parseMfEmail("customercare_quant@kfintech.com", "Your Additional Purchase transaction in Folio No.XXXXXXXX0001 is processed", PT.quant))).toMatchObject(
      { fund: "quant ELSS Tax Saver Fund - Direct Plan", amountPaise: 49998, txnDate: "2026-12-24", reference: "1100000001" });
    expect(inv(parseMfEmail("miraeasset.transaction@kfintech.com", "SIP Transaction confirmation/ Folio no: XXXXXXX0001 - PFRG", PT.mirae))).toMatchObject(
      { fund: "MIRAE ASSET AGGRESSIVE HYBRID FUND - REGULAR PLAN", amountPaise: null, txnDate: "2026-12-02", folio: "XXXXXXX0001" });
  });
  it("skips mails that repeat or aren't purchases, so nothing is counted twice", () => {
    for (const s of ["Your SIP Installment of ₹2,999 successful. Units Allocated!", "Congrats! Your SIP order of ₹500 is successfully registered.",
      "Weekly Statement of INDmoney - Funds & Securities", "Annual Income Updated Successfully", "🔔 PRIYANSH, Dividend Received: $0.11 from X"])
      expect(parseMfEmail(ind, s, "Congrats! Allotment of units for 2nd SIP installment dated 21/12/2026 of ₹2,999 in Quant Small Cap Fund is successful.").type).toBe("ignored");
    expect(parseMfEmail("mfservice@kfintech.com", "Your Systematic Investment request received in Folio No. XXXXXXXX0001", "request received").type).toBe("ignored");
  });
});

describe("re-reading unreadable messages", () => {
  it("walks past messages that still can't be read instead of stopping at them", async () => {
    const deps = { db: inner, cfg: F.testConfig(), now: () => new Date("2026-12-27T10:00:00Z"), newId: F.seqId };
    // 4 messages nobody can read yet, then one the current parser can.
    for (let i = 0; i < 4; i++)
      await inner.run(`INSERT INTO raw_events (id, source, source_event_id, sender, subject, body, received_at, ingested_at, status, parser) VALUES (?, 'gmail', ?, 'x@kfintech.com', 'SIP Transaction confirmation', 'unknown layout', ?, ?, 'unparsed', 'kfintech_email_v1')`, `u${i}`, `g${i}`, `2026-12-0${i + 1}T00:00:00Z`, `2026-12-0${i + 1}T00:00:00Z`);
    await inner.run(`INSERT INTO raw_events (id, source, source_event_id, sender, subject, body, received_at, ingested_at, status, parser) VALUES ('u9', 'gmail', 'g9', 'customercare_quant@kfintech.com', 'Additional Purchase', ?, '2026-12-24T10:00:00Z', '2026-12-24T10:00:00Z', 'unparsed', 'kfintech_email_v1')`, PT.quant);
    const { replayUnparsed } = await import("../src/review");
    const a = await replayUnparsed(deps, 3);
    expect(a).toMatchObject({ examined: 3, recovered: 0, still: 3 });
    const b = await replayUnparsed(deps, 3, a.next);
    expect(b).toMatchObject({ examined: 2, recovered: 1, still: 1, next: null });
    expect(await inner.first("SELECT amount_paise FROM investments")).toEqual({ amount_paise: 49998 });
  });
});
