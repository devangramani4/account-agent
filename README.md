# Account Agent

AI accountant for Indian small businesses:
- **Reads every bill**: photo or PDF in, and AI pulls out the party, GSTIN, invoice no/date, HSN items, taxable value, CGST/SGST/IGST and total
- **Checks GST** on every bill: GSTIN checksum, CGST/SGST vs IGST by state, tax vs item rates, total maths, duplicates, missing supplier GSTIN
- **Matches payments daily**: import your bank statement CSV and payments are matched to bills by amount, invoice no and party name. Unclear ones go to "review"
- **GST-ready ledger**: HSN-wise purchase and sales registers (CSV, opens in Excel/Tally import) plus a monthly GST summary (output tax, ITC, net payable)
- Daily WhatsApp summary: bills read, matched, pending review, payable and receivable

**Stack:** Node.js + Fastify, OpenAI (vision), MySQL.

## Setup
1. `npm i`
2. Create a MySQL DB and import `schema.sql`
3. `cp .env.example .env` and set `OWN_GSTIN`, the keys and the DB details
4. `pm2 start server.js --name account-agent && pm2 save && pm2 startup`
5. Open `https://YOUR_DOMAIN/` on your phone, enter the API key, and upload bills

## API (header `x-api-key`)
| Endpoint | What |
|---|---|
| `POST /bills` | multipart `file` (one or many images/PDFs) → read + check |
| `POST /bank` | multipart `file` (bank CSV, any bank layout) → import + match |
| `POST /match/run` | run matching + summary now |
| `POST /match` | `{txn_id, bill_id}` manual match |
| `GET /transactions?status=review` | payments that need a human |
| `GET /bills?month=2026-11` | bills of a month |
| `GET /ledger.csv?month=2026-11&type=purchase` | GST purchase register (or `type=sales`) |
| `GET /gst-summary?month=2026-11` | output tax, ITC, net payable |

## Notes
- Excel or PDF bank statements: save them as CSV first.
- ITC only counts purchase bills that have a supplier GSTIN. Always reconcile with GSTR-2B before filing.
- This prepares data for filing; have your CA review returns before submitting.
