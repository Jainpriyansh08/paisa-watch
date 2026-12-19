import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config";
import {
  chatFromUpdates, findD1Id, hasRealDatabaseId, namesInput, parseD1CreateId, parseSecretNames, parseWorkerUrl, rupeesInput, setDatabaseId, settingsSql,
} from "../scripts/setup-lib.mjs";
import { makeDb } from "./helpers";

const ID = "0f3e4b1c-2d5a-4c6b-8e7f-9a0b1c2d3e4f";

describe("setup helpers", () => {
  it("reads the database id from wrangler output (TOML and JSON styles) and from d1 list", () => {
    expect(parseD1CreateId(`✅ Successfully created DB 'paisa-watch'\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "paisa-watch"\ndatabase_id = "${ID}"`)).toBe(ID);
    expect(parseD1CreateId(`{"d1_databases":[{"binding":"DB","database_id": "${ID}"}]}`)).toBe(ID);
    expect(parseD1CreateId("A database with that name already exists")).toBeNull();
    expect(findD1Id(JSON.stringify([{ name: "other", uuid: "x" }, { name: "paisa-watch", uuid: ID }]), "paisa-watch")).toBe(ID);
    expect(findD1Id("not json", "paisa-watch")).toBeNull();
  });
  it("writes the id into the real wrangler.toml without touching anything else", () => {
    // A checkout where setup already ran holds a real id; put the placeholder back for the test.
    const toml = readFileSync(`${import.meta.dirname}/../wrangler.toml`, "utf8")
      .replace(/database_id = "[0-9a-f-]{36}"/, 'database_id = "REPLACE_WITH_ID_FROM_wrangler_d1_create"');
    expect(hasRealDatabaseId(toml)).toBe(false);
    const out = setDatabaseId(toml, ID);
    expect(hasRealDatabaseId(out)).toBe(true);
    expect(out.replace(ID, "REPLACE_WITH_ID_FROM_wrangler_d1_create")).toBe(toml);
    expect(() => setDatabaseId(toml, "nope")).toThrow();
  });
  it("finds the deployed URL and secret names", () => {
    expect(parseWorkerUrl("Uploaded paisa-watch (2.1 sec)\nDeployed paisa-watch triggers\n  https://paisa-watch.someone.workers.dev\n  schedule: * * * * *")).toBe("https://paisa-watch.someone.workers.dev");
    expect(parseSecretNames('[{"name":"API_TOKEN","type":"secret_text"},{"name":"SMS_INGEST_TOKEN","type":"secret_text"}]')).toEqual(["API_TOKEN", "SMS_INGEST_TOKEN"]);
    expect(parseSecretNames("✘ [ERROR] no worker")).toEqual([]);
  });
  it("parses amounts and names the way people type them", () => {
    expect(rupeesInput("1,50,000")).toBe(150_000_00);
    expect(rupeesInput("1.5L")).toBe(150_000_00);
    expect(rupeesInput("3 lakh")).toBe(300_000_00);
    expect(rupeesInput("")).toBeNull();
    expect(namesInput(" priyansh jain, Priyansh J ,x")).toEqual(["PRIYANSH JAIN", "PRIYANSH J"]);
  });
  it("picks the private chat from getUpdates", () => {
    expect(chatFromUpdates([{ message: { chat: { id: -100, type: "group" } } }, { message: { chat: { id: 4242, type: "private", first_name: "P" } } }])).toEqual({ id: "4242", name: "P" });
    expect(chatFromUpdates([])).toBeNull();
  });
  it("settings SQL round-trips through the app's own config loader, quotes escaped", async () => {
    const db = makeDb();
    const sql = settingsSql({ cycleLimitPaise: 140_000_00, salaryDay: 28, ownNames: ["O'BRIEN"], employerPatterns: [], rentPatterns: undefined })!;
    for (const st of sql.split(/;\s*/).filter(Boolean)) await db.run(st);
    const cfg = await loadConfig(db);
    expect(cfg).toMatchObject({ cycleLimitPaise: 140_000_00, salaryDay: 28, ownNames: ["O'BRIEN"], employerPatterns: [] });
    expect(() => settingsSql({ "bad key; DROP": 1 })).toThrow();
    expect(settingsSql({})).toBeNull();
  });
});
