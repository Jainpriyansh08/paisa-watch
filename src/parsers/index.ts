import type { ParseResult, RawInput } from "../types";
import { parseIdfcEmail } from "./idfcEmail";
import { parseSms } from "./sms";

export function parseRaw(raw: RawInput): ParseResult {
  try {
    if (raw.source === "gmail") {
      if (!/@idfcfirstbank\.com/i.test(raw.sender ?? "")) {
        return { type: "ignored", parser: "router", reason: "sender_not_allowlisted" };
      }
      return parseIdfcEmail(raw.subject ?? "", raw.body);
    }
    if (raw.source === "sms") return parseSms(raw.sender, raw.body);
    return { type: "unparsed", parser: "router", reason: `no_parser_for_${raw.source}` };
  } catch (e) {
    return { type: "unparsed", parser: "router", reason: `parser_error: ${(e as Error).message}` };
  }
}
