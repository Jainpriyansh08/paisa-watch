/** Money is always integer paise. Never use floats for amounts. */

/** Parse "1,779.00", "20.0", "Rs.20", "343081.67" into integer paise. Throws on anything ambiguous. */
export function parseRupeesToPaise(input: string): number {
  const s = input.replace(/(?:INR|Rs\.?|₹)/gi, "").replace(/,/g, "").trim();
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) throw new Error(`Unparseable amount: "${input}"`);
  const rupees = Number(m[1]);
  const paise = Number((m[2] ?? "").padEnd(2, "0"));
  if (!Number.isSafeInteger(rupees)) throw new Error(`Amount too large: "${input}"`);
  return rupees * 100 + paise;
}

const inr = new Intl.NumberFormat("en-IN");

/** Format paise as "₹1,51,235" (drops ".00") or "₹269.90". */
export function formatPaise(paise: number): string {
  const sign = paise < 0 ? "-" : "";
  const abs = Math.abs(paise);
  const rupees = Math.floor(abs / 100);
  const rem = abs % 100;
  return `${sign}₹${inr.format(rupees)}${rem ? "." + String(rem).padStart(2, "0") : ""}`;
}

/** 1 → "1st", 2 → "2nd", 11 → "11th", 22 → "22nd". */
export function ordinal(n: number): string {
  const v = n % 100;
  return `${n}${v >= 11 && v <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th"}`;
}
