# iPhone: forward bank SMS to Paisa Watch

Uses a Shortcuts **personal automation** with the **Message** trigger. iOS can run it immediately but will always show a small "Running your automation" notification — that's expected. **Not yet verified on your device**; please follow and report what differs on your iOS version.

Create **two** automations (one for "debited", one for "credited"):

1. Shortcuts → **Automation** tab → **+** → **Message**.
2. **Message Contains** → type `debited` (second automation: `credited`). Leave *Sender* empty (bank sender IDs like `VM-SBIUPI` usually can't be picked as contacts).
3. Choose **Run Immediately** → **Next** → **New Blank Automation**.
4. Add action **If** → input *Shortcut Input* → condition **contains** → `OTP` → inside the If add **Stop This Shortcut**. (Defence in depth; the server also discards OTPs.)
5. Add action **Get Contents of URL**:
   - URL: `https://paisa-watch.<you>.workers.dev/v1/ingest/sms`
   - Method: **POST**
   - Headers: `Authorization` = `Bearer <SMS_INGEST_TOKEN>`
   - Request Body: **JSON**
     - `text` → *Shortcut Input* → tap it → choose **Content**
     - `sender` → *Shortcut Input* → **Sender**
     - `received_at` → *Current Date* → tap → Date Format **ISO 8601**
6. Add **If** → *Contents of URL* **does not contain** `"ok":true` → **Show Notification** "Paisa Watch didn't record this SMS".
7. Done. Repeat for `credited`.

## Test
Make a ₹1 UPI payment to yourself or a friend. Expect, within seconds: the iOS automation banner, then a Paisa notification. Send the same test twice? The second is ignored as a duplicate.

## Limits to know
- No historical SMS access on iOS — only messages arriving after setup. Older months come from statements.
- If the phone is offline when the SMS arrives, the request fails (you'll see step 6's notification); that payment is recovered at statement import.
- Phrase filters are case-insensitive on recent iOS versions; if a bank uses "Debited"/"DEBITED" and it doesn't fire, add another automation.
- iMessages containing "debited" will also be forwarded; the server ignores anything not recognisable as a bank alert, but avoid if you care.
