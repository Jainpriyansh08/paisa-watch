import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
import type { Db } from "../src/db";
import { DEFAULT_CONFIG, type Config } from "../src/config";

export function makeDb(): Db {
  const sql = new DatabaseSync(":memory:");
  sql.exec(readFileSync(`${import.meta.dirname}/../migrations/0001_init.sql`, "utf8"));
  const norm = (ps: unknown[]) => ps.map((p) => (p === undefined ? null : p)) as (string | number | null)[];
  return {
    async run(q, ...ps) { return { changes: Number(sql.prepare(q).run(...norm(ps)).changes) }; },
    async all<T>(q: string, ...ps: unknown[]) { return sql.prepare(q).all(...norm(ps)) as T[]; },
    async first<T>(q: string, ...ps: unknown[]) { return (sql.prepare(q).get(...norm(ps)) as T | undefined) ?? null; },
    async batch(stmts) {
      sql.exec("BEGIN");
      try {
        const out = stmts.map((s) => ({ changes: Number(sql.prepare(s.sql).run(...norm(s.params)).changes) }));
        sql.exec("COMMIT");
        return out;
      } catch (e) { sql.exec("ROLLBACK"); throw e; }
    },
  };
}

export const testConfig = (over: Partial<Config> = {}): Config => ({
  ...DEFAULT_CONFIG,
  ownNames: ["TEST USER"],
  employerPatterns: ["ACME CORP"],
  rentPatterns: ["LANDLORD SHARMA"],
  ...over,
});

let n = 0;
export const seqId = () => `id-${String(++n).padStart(5, "0")}`;
export const fixedNow = (iso: string) => () => new Date(iso);

// ---- Synthetic fixtures (formats mirror real alerts; all numbers and names are fake) ----
export const idfcSpend = (amt: string, merchant: string, date = "19 NOV 2026", card = "0001") =>
  `Dear Cardmember, Happy Shopping! INR ${amt} spent on your IDFC FIRST BANK Credit Card ending XX${card} at ${merchant} on ${date}. Available Limit: INR 50000.00 . For any dispute, call 1800000000. Team IDFC FIRST Bank`;
export const idfcRefund = (amt: string, date = "18-11-2026", card = "0001") =>
  `Dear Cardmember, Transaction of INR ${amt} made at on ${date} has been refunded to your IDFC FIRST Bank Credit Card ending XX${card}. As per RBI guidelines`;
export const idfcPayment = (amt: string, date = "20 Nov 2026", card = "0001") =>
  `Dear Customer, Payment of Rs. ${amt} was received on your FIRST Millennia Credit Card ending with XX${card} on ${date}. Do not share your Card Number`;
export const idfcSavingsCredit = (amt: string, ref: string, from = "ACME CORP PVT LTD", date = "29-11-2026") =>
  `Dear Test User, Greetings from IDFC FIRST Bank. Your A/C XXXXXXX0002 has been credited with INR ${amt} on ${date} 06:31:15 vide NEFT payment reference ${ref} received from ${from}. Team IDFC FIRST Bank`;
export const sbiDebit = (amt: string, to: string, ref: string, date = "19Nov26") =>
  `Dear UPI user A/C X0003 debited by ${amt} on date ${date} trf to ${to} Refno ${ref}. If not u? call 1800111109. -SBI`;
export const sbiDebitOld = (amt: string, to: string, ref: string, date = "19Nov26") =>
  `Dear SBI UPI User, ur A/cX0003 debited by Rs${amt} on ${date} transfer to ${to} Ref No ${ref}. If not done by u, fwd this SMS to 9000000000 -SBI`;
export const sbiCredit = (amt: string, ref: string, date = "19Nov26") =>
  `Dear SBI UPI User, ur A/cX0003 credited by Rs${amt} on ${date} by (Ref no ${ref})`;
export const idfcSavingsSms = (dir: "debited" | "credited", amt: string, rest: string) =>
  `Your A/C XXXXXXX0002 is ${dir} with INR ${amt} on 01/12/26 ${rest}. Avl Bal INR 1,00,000.00 - IDFC FIRST Bank`;
