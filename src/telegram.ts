export type FetchFn = typeof fetch;

export interface SendResult { ok: boolean; error?: string; retryable?: boolean; result?: unknown }
export interface Button { text: string; data: string }
export type Keyboard = Button[][];

export const markupOf = (kb?: Keyboard | null) =>
  kb && kb.length ? { inline_keyboard: kb.map((row) => row.map((b) => ({ text: b.text, callback_data: b.data }))) } : undefined;

/** Any Bot API method. Never throws. */
export async function tgCall(fetchFn: FetchFn, token: string, method: string, payload: Record<string, unknown>): Promise<SendResult> {
  try {
    const res = await fetchFn(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
    });
    const body = await res.text();
    if (res.ok) {
      let result: unknown;
      try { result = (JSON.parse(body) as { result?: unknown }).result; } catch { /* non-JSON ok body */ }
      return { ok: true, result };
    }
    return { ok: false, error: `HTTP ${res.status}: ${body.slice(0, 200)}`, retryable: res.status === 429 || res.status >= 500 };
  } catch (e) {
    return { ok: false, error: String((e as Error).message ?? e), retryable: true };
  }
}

/** Plain-text send (no parse_mode, so merchant names can't break formatting). `silent` = no sound on the phone. */
export function sendTelegram(fetchFn: FetchFn, token: string, chatId: string, text: string, silent: boolean, kb?: Keyboard | null): Promise<SendResult> {
  return tgCall(fetchFn, token, "sendMessage", {
    chat_id: chatId, text, disable_notification: silent, link_preview_options: { is_disabled: true }, reply_markup: markupOf(kb),
  });
}

/** Downloads a file the user sent to the bot (Bot API limit 20 MB; we cap lower). */
export async function downloadTelegramFile(fetchFn: FetchFn, token: string, fileId: string, maxBytes: number): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; error: string }> {
  const meta = await tgCall(fetchFn, token, "getFile", { file_id: fileId });
  const path = (meta.result as { file_path?: string; file_size?: number } | undefined);
  if (!meta.ok || !path?.file_path) return { ok: false, error: "Couldn't fetch the file from Telegram." };
  if ((path.file_size ?? 0) > maxBytes) return { ok: false, error: "File too large." };
  try {
    const res = await fetchFn(`https://api.telegram.org/file/bot${token}/${path.file_path}`);
    if (!res.ok) return { ok: false, error: `Download failed (HTTP ${res.status}).` };
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > maxBytes) return { ok: false, error: "File too large." };
    return { ok: true, bytes };
  } catch (e) {
    return { ok: false, error: `Download failed: ${(e as Error).message}` };
  }
}
