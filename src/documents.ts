import { sha256Hex } from "./auth";
import type { Db } from "./db";

/** D1 caps a row near 2 MB; base64 adds a third. Real card/bank statements are typically 50–500 KB. */
export const MAX_DOCUMENT_BYTES = 1_400_000;

export interface IncomingDocument { source: "gmail" | "telegram"; fileName: string | null; subject?: string | null; sender?: string | null; bytes: Uint8Array; receivedAt: string }

const isPdf = (b: Uint8Array) => b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46;

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Stores a statement PDF for import from the dashboard. Same file twice → stored once. */
export async function storeDocument(db: Db, newId: () => string, d: IncomingDocument):
  Promise<{ status: "stored"; id: string } | { status: "duplicate" } | { status: "rejected"; reason: string }> {
  if (!isPdf(d.bytes)) return { status: "rejected", reason: "not a PDF" };
  if (d.bytes.length > MAX_DOCUMENT_BYTES) return { status: "rejected", reason: "larger than 1.4 MB" };
  const id = newId();
  const r = await db.run(
    `INSERT INTO pending_documents (id, source, sha256, file_name, subject, sender, size_bytes, content_b64, received_at) VALUES (?,?,?,?,?,?,?,?,?)
     ON CONFLICT(sha256) DO NOTHING`,
    id, d.source, await sha256Hex(toBase64(d.bytes)), d.fileName?.slice(0, 120) ?? null, d.subject?.slice(0, 200) ?? null, d.sender?.slice(0, 120) ?? null,
    d.bytes.length, toBase64(d.bytes), d.receivedAt);
  return r.changes ? { status: "stored", id } : { status: "duplicate" };
}

export function fromBase64(b64: string): Uint8Array {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}
