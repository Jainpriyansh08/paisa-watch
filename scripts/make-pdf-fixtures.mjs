// Dev-only: renders synthetic (fake) statements to PDF with Chromium for tests in test/pdf.test.ts.
// Encrypted copy: python -m pip install pypdf && python scripts/encrypt-fixture.py
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH ?? "playwright");
const out = new URL("../test/fixtures/", import.meta.url).pathname;
const css = `body{font-family:Helvetica,Arial,sans-serif;font-size:10px;margin:24px} table{border-collapse:collapse;width:100%} th,td{padding:4px 6px;text-align:left;vertical-align:top} td.n,th.n{text-align:right} thead{display:table-header-group} tr{break-inside:avoid}`;

const card = (() => {
  const rows = [];
  for (let i = 0; i < 40; i++) {
    const d = String((i % 28) + 1).padStart(2, "0");
    rows.push([`${d}/11/2026`, i === 3 ? "AMAZON SELLER SERVICES PRIVATE LIMITED BANGALORE KARNATAKA ORDER 402-1234567" : `MERCHANT ${i} BANGALORE`, `${(i + 1) * 10}.00 Dr`]);
  }
  rows.push(["15/11/2026", "PAYMENT RECEIVED - THANK YOU", "5,000.00 Cr"]);
  rows.push(["18/11/2026", "REFUND MERCHANT 7", "80.00 Cr"]);
  return `<h2>IDFC FIRST Bank Credit Card Statement</h2><p>Card Number: XXXX XXXX XXXX 0001</p><p>Statement Period: 01/11/2026 to 30/11/2026</p>
  <table><thead><tr><th>Transaction Date</th><th>Transaction Details</th><th class="n">Amount (₹)</th></tr></thead><tbody>
  ${rows.map((r) => `<tr><td>${r[0]}</td><td style="max-width:220px">${r[1]}</td><td class="n">${r[2]}</td></tr>`).join("")}</tbody></table><p>Total Amount Due: 8,200.00</p>`;
})();

const sbi = `<h2>State Bank of India</h2><p>Account Number : 00000000003</p><p>Statement from 01 Nov 2026 to 30 Nov 2026</p>
  <table><thead><tr><th>Txn Date</th><th>Value Date</th><th>Description</th><th>Ref No./Cheque No.</th><th class="n">Debit</th><th class="n">Credit</th><th class="n">Balance</th></tr></thead><tbody>
  <tr><td>18 Nov 2026</td><td>18 Nov 2026</td><td>TO TRANSFER-UPI/DR/512345678901/CHAI POINT/YESB/x@ybl/UPI--</td><td></td><td class="n">20.00</td><td class="n"></td><td class="n">10,000.00</td></tr>
  <tr><td>19 Nov 2026</td><td>19 Nov 2026</td><td>TO TRANSFER-UPI/DR/512345678920/MOCK MART/HDFC/y@okhdfc/UPI--</td><td></td><td class="n">1,250.50</td><td class="n"></td><td class="n">8,749.50</td></tr>
  <tr><td>19 Nov 2026</td><td>19 Nov 2026</td><td>BY TRANSFER-UPI/CR/512345678921/FRIEND NAME/SBIN/z@oksbi/UPI--</td><td></td><td class="n"></td><td class="n">500.00</td><td class="n">9,249.50</td></tr>
  </tbody></table>`;

const browser = await chromium.launch();
const page = await browser.newPage();
for (const [name, body] of [["idfc-card.pdf", card], ["sbi-savings.pdf", sbi]]) {
  await page.setContent(`<html><head><style>${css}</style></head><body>${body}</body></html>`);
  await page.pdf({ path: out + name, format: "A4", printBackground: false });
}
await browser.close();
console.log("fixtures written");
