import type { ParseResult, RawInput } from "../types";
import { parseIdfcEmail } from "./idfcEmail";
import { MF_SENDER, parseMfEmail } from "./mfEmail";
import { parseSbiEmail } from "./sbiEmail";
import { parseSms } from "./sms";

export function parseRaw(raw: RawInput): ParseResult {
  try {
    if (raw.source === "gmail") {
      const from = raw.sender ?? "";
      if (/@idfcfirstbank\.com/i.test(from)) return parseIdfcEmail(raw.subject ?? "", raw.body);
      if (/^(?:.*<)?(?:cbsalerts\.sbi|neftinfo\.itps)@alerts\.sbi\.bank\.in/i.test(from)) return parseSbiEmail(raw.subject ?? "", raw.body);
      if (MF_SENDER.test(from)) return parseMfEmail(from, raw.subject ?? "", raw.body);
      return { type: "ignored", parser: "router", reason: "sender_not_allowlisted" };
    }
    if (raw.source === "sms") return parseSms(raw.sender, raw.body);
    return { type: "unparsed", parser: "router", reason: `no_parser_for_${raw.source}` };
  } catch (e) {
    return { type: "unparsed", parser: "router", reason: `parser_error: ${(e as Error).message}` };
  }
}
