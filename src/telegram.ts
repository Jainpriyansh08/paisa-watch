export type FetchFn = typeof fetch;

export interface SendResult { ok: boolean; error?: string; retryable?: boolean }

/** Plain-text send (no parse_mode, so merchant names can't break formatting). `silent` = no sound on the phone. */
export async function sendTelegram(fetchFn: FetchFn, token: string, chatId: string, text: string, silent: boolean): Promise<SendResult> {
  try {
    const res = await fetchFn(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, disable_notification: silent, link_preview_options: { is_disabled: true } }),
    });
    if (res.ok) return { ok: true };
    const body = await res.text();
    return { ok: false, error: `HTTP ${res.status}: ${body.slice(0, 200)}`, retryable: res.status === 429 || res.status >= 500 };
  } catch (e) {
    return { ok: false, error: String((e as Error).message ?? e), retryable: true };
  }
}
