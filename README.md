# Brownsense Lead Automation

A Google Apps Script pipeline that automates CVB (Convention & Visitors Bureau) and website lead intake for **Brownsense Imaging**, a Detroit-area family reunion photography/apparel business. It watches Gmail for incoming leads, sends a branded intro email, logs everything to a spreadsheet, stores structured lead data in **Oracle Autonomous Database (ATP)** via ORDS REST endpoints, and auto-generates a custom AI t-shirt design concept per lead.

Built as a real, in-production automation for my own small business — not a tutorial project. This repo is a sanitized version (all API keys/secrets stripped and replaced with Script Properties references) shared as a portfolio piece demonstrating Google Apps Script, REST API integration, OAuth2 client-credentials flow, event-driven design queues, and PDF/OCR data extraction.

---

## What it does

1. **Watches Gmail** every 15 minutes for new CVB leads from Visit Detroit (`cvsales@visitdetroit.com`), and also accepts leads from:
   - A public website contact form (with UTM capture + honeypot spam protection)
   - A manual entry form (`leads.html`) for leads received through other channels
2. **Parses lead data** — including a structured PDF attachment Visit Detroit sends with the real customer's contact info, since their email body only contains their own rep's contact details.
3. **Sends a branded HTML intro email** to the customer via the Brevo transactional email API.
4. **Inserts the lead into Oracle ATP** via an OAuth2 client-credentials-secured ORDS REST endpoint.
5. **Queues an AI-generated design concept** (event-driven, not polling) — a one-time trigger fires ~60 seconds after a lead lands, generates an image via OpenAI, hosts it on ImgBB, and records the result in Oracle.
6. **Backs up generated designs to Oracle Cloud Infrastructure (OCI) Object Storage** on a recurring sweep, so nothing depends solely on a third-party image host.
7. **Logs every step** (email status + Oracle status) to a Google Sheet for auditing.
8. **Alerts the business owner immediately by SMS + email** if the PDF-parsing step fails to produce a usable customer email — a fail-loud safeguard added after a real incident where a paying customer's lead was silently dropped (see [`docs/incident-pdf-parsing-failure.md`](docs/incident-pdf-parsing-failure.md)).
9. **Tracks quarterly Square sales** against a `tax_quarters` table for basic bookkeeping (not tax advice — just a running tracker).

---

## Architecture

```
Gmail (CVB lead email + PDF)  ──┐
Website contact form          ──┼──► checkForNewLeads() / doPost()
Manual entry (leads.html)     ──┘         │
                                          ▼
                              extractLeadInfo() + PDF parser
                                          │
                     ┌────────────────────┼────────────────────┐
                     ▼                    ▼                    ▼
              Brevo intro email    Oracle ATP (leads)    Google Sheet log
                                          │
                                          ▼
                          queueDesignGeneration_() (event-driven, ~60s delay)
                                          │
                                          ▼
                        OpenAI image gen → ImgBB → Oracle (design_assets)
                                          │
                                          ▼
                       backupMissingOciDesigns() (15-min sweep → OCI Object Storage)
```

Key design decisions:
- **Event-driven, not polling** — the design-generation trigger only exists when there's actually work to do; it deletes itself after running.
- **Fail loud, not silent** — every external call (Oracle, Brevo, OpenAI, ImgBB, Square) is wrapped in `muteHttpExceptions` + explicit logging, and business-critical failures (like the PDF parsing issue) trigger an active SMS/email alert rather than a log line nobody will read.
- **Secrets never hardcoded** — all API keys and credentials live in Apps Script's `PropertiesService` (Script Properties), not in source.

---

## Setup

1. Create a new [Google Apps Script](https://script.google.com) project and paste in `BrownsenseLead.gs`.
2. Enable the **Drive API** advanced service (used for PDF → text OCR conversion).
3. In **Project Settings → Script Properties**, add:

   | Key | Description |
   |---|---|
   | `BREVO_API_KEY` | Brevo (Sendinblue) transactional email API key |
   | `OPENAI_API_KEY` | OpenAI API key (image generation) |
   | `IMGBB_API_KEY` | ImgBB API key (image hosting) |
   | `ORACLE_CLIENT_ID` | Oracle ORDS OAuth2 client ID |
   | `ORACLE_CLIENT_SECRET` | Oracle ORDS OAuth2 client secret |
   | `OCI_PAR_BASE_URL` | Pre-Authenticated Request base URL for OCI Object Storage |
   | `SQUARE_ACCESS_TOKEN` | Square API access token (optional, for tax tracker) |
   | `SQUARE_LOCATION_ID_BROWNSENSE` | Square location ID (optional) |
   | `SQUARE_LOCATION_ID_VALDEZBROWN` | Square location ID (optional) |
   | `LOG_SHEET_URL` | URL of the Google Sheet used for logging |

4. Update the placeholder constants near the top of the script (`ORACLE_BASE_URL`, `BCC_EMAIL`, `MY_PHONE_SMS`, `FROM_EMAIL`) with your own values.
5. Set up the Oracle ATP schema: `leads`, `design_assets`, `design_templates`, `reunions`, `tax_quarters` tables, each exposed via ORDS AutoREST.
6. Run `setupOciBackupTrigger()` and `setupSquareSyncTrigger()` once each to install their recurring triggers.
7. Install a time-driven trigger for `checkForNewLeads()` to run every 15 minutes.

---

## Documentation

- [`docs/incident-pdf-parsing-failure.md`](docs/incident-pdf-parsing-failure.md) — a real production incident where a two-column PDF layout broke OCR-based contact extraction, silently dropping a lead, and the fix that made similar failures surface loudly instead.

---

## Tech stack

Google Apps Script · Oracle Autonomous Database (ATP) · Oracle REST Data Services (ORDS) · Brevo API · OpenAI Images API · ImgBB · Oracle Cloud Infrastructure (OCI) Object Storage · Square API · Google Drive API (OCR)

---

## License

MIT — see [LICENSE](LICENSE).
