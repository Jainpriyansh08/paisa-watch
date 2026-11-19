import { describe, expect, it } from "vitest";
import { assignOneToOne, scoreMatch, type Candidate, type Incoming } from "../src/reconcile";

const cand = (id: string, over: Partial<Candidate> = {}): Candidate => ({
  id, accountId: "idfc_cc_0001", direction: "debit", amountPaise: 80000, txnDate: "2026-11-10", merchant: "SWIGGY", reference: null, sources: ["gmail"], ...over });
const inc = (over: Partial<Incoming> = {}): Incoming => ({
  accountId: "idfc_cc_0001", direction: "debit", amountPaise: 80000, txnDate: "2026-11-10", merchant: "SWIGGY BANGALORE", reference: null, source: "statement", ...over });

describe("reconciliation", () => {
  it("same purchase from alert + statement matches (scenario 12)", () => {
    expect(scoreMatch(inc(), cand("a"), 3)?.confidence).toBe("high");
  });
  it("statement posting date differs by a couple of days (scenario 16)", () => {
    expect(scoreMatch(inc({ txnDate: "2026-11-12" }), cand("a"), 3)).not.toBeNull();
    expect(scoreMatch(inc({ txnDate: "2026-11-15" }), cand("a"), 3)).toBeNull();
  });
  it("never matches within the same source (scenario 11)", () => {
    expect(scoreMatch(inc({ source: "gmail" }), cand("a"), 3)).toBeNull();
  });
  it("different amounts, accounts or references never match", () => {
    expect(scoreMatch(inc({ amountPaise: 80001 }), cand("a"), 3)).toBeNull();
    expect(scoreMatch(inc({ accountId: "x" }), cand("a"), 3)).toBeNull();
    expect(scoreMatch(inc({ reference: "111111111111" }), cand("a", { reference: "222222222222" }), 3)).toBeNull();
  });
  it("conflicting merchants are only medium (goes to review, not auto-merged)", () => {
    expect(scoreMatch(inc({ merchant: "ZOMATO", txnDate: "2026-11-11" }), cand("a"), 3)?.confidence ?? null).not.toBe("high");
  });
  it("two identical purchases + two statement rows pair one-to-one (scenario 11 + 12)", () => {
    const r = assignOneToOne([inc(), inc()], [cand("a"), cand("b")], 3);
    expect(r.pairs.map((p) => p.candidateId).sort()).toEqual(["a", "b"]);
    expect(r.unmatched).toEqual([]);
  });
  it("three statement rows vs two alerts: the extra row stays unmatched (missed alert)", () => {
    const r = assignOneToOne([inc(), inc(), inc()], [cand("a"), cand("b")], 3);
    expect(r.pairs).toHaveLength(2);
    expect(r.unmatched).toEqual([2]);
  });
});
