# 🦉 Brownsense Imaging — Lead Automation Pipeline

**Valdez Brown** | Oracle ATP | Google Apps Script | OpenAI | Brevo | Detroit, MI

[![Oracle ATP](https://img.shields.io/badge/Oracle%20ATP-Cloud%20Database-F80000?style=for-the-badge&logo=oracle&logoColor=white)](https://www.oracle.com/autonomous-database/)
[![Google Apps Script](https://img.shields.io/badge/Google%20Apps%20Script-4285F4?style=for-the-badge&logo=google&logoColor=white)](https://developers.google.com/apps-script)
[![OpenAI](https://img.shields.io/badge/OpenAI-412991?style=for-the-badge&logo=openai&logoColor=white)](https://openai.com)
[![Brevo](https://img.shields.io/badge/Brevo-0092FF?style=for-the-badge&logo=sendinblue&logoColor=white)](https://brevo.com)
[![OCI](https://img.shields.io/badge/Oracle%20Cloud-F80000?style=for-the-badge&logo=oracle&logoColor=white)](https://cloud.oracle.com)
[![LinkedIn](https://img.shields.io/badge/LinkedIn-Connect-0077B5?style=for-the-badge&logo=linkedin)](https://www.linkedin.com/in/valdez-brown-10442176/)
[![DBA Portfolio](https://img.shields.io/badge/Oracle%20DBA%20Portfolio-View%20Site-2563eb?style=for-the-badge)](https://valleyboy1.github.io/oracle-dba-portfolio)

---

## 🏢 About the Business

**Brownsense Imaging** is a Detroit-area event marketing business specializing in custom family reunion t-shirts, photography, and group merchandise. The business targets family reunion organizers through Convention & Visitors Bureau (CVB) leads, website inquiries, and referral channels — primarily serving groups planning reunions in 2027–2029 across Midwest drivable markets and destination cities.

This pipeline was built to solve a real problem: inbound leads were arriving through multiple channels (CVB email, website forms, manual entry) at unpredictable times, requiring manual monitoring, manual follow-up, and manual data entry. Every hour of delay in responding to a family reunion lead is an hour a competitor could step in.

**This system closes that gap — leads are processed, acknowledged, and enriched within minutes of arrival, automatically.**

---

## 🧠 What This Is

A fully automated lead capture, qualification, enrichment, and outreach pipeline — built as a real, in-production automation for a live small business. Not a tutorial project.

This repo is a sanitized version (all API keys/secrets stripped and replaced with Script Properties references) shared as a portfolio piece demonstrating:

- Google Apps Script automation and event-driven architecture
- Oracle Autonomous Database (ATP) via REST API with OAuth 2.0
- Multi-API orchestration (OpenAI, Brevo, ImgBB, Square, OCI)
- PDF/OCR data extraction with fail-loud error handling
- Real production incident documentation and resolution

---

## ⚙️ Architecture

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

---

## 🔄 What It Does

- Watches Gmail every 15 minutes for new CVB leads from Visit Detroit (`cvsales@visitdetroit.com`), and also accepts leads from:
  - A public website contact form (with UTM capture + honeypot spam protection)
  - A manual entry form (`leads.html`) for leads received through other channels
- Parses lead data — including a structured PDF attachment Visit Detroit sends with the real customer contact info, since their email body only contains their own rep's contact details
- Sends a branded HTML intro email to the customer via the Brevo transactional email API
- Inserts the lead into Oracle ATP via an OAuth2 client-credentials-secured ORDS REST endpoint
- Queues an AI-generated design concept (event-driven, not polling) — a one-time trigger fires ~60 seconds after a lead lands, generates an image via OpenAI, hosts it on ImgBB, and records the result in Oracle
- Backs up generated designs to Oracle Cloud Infrastructure (OCI) Object Storage on a recurring sweep
- Logs every step (email status + Oracle status) to a Google Sheet for auditing
- Alerts the business owner immediately by SMS + email if the PDF-parsing step fails
- Tracks quarterly Square sales against a `tax_quarters` table for basic bookkeeping

---

## 🗄️ Oracle ATP Database Schema

10 tables managing the full business pipeline:

| Table | Purpose |
|-------|---------|
| `leads` | Primary lead records — family reunion groups |
| `cvb_staff_contacts` | Convention & Visitors Bureau outreach contacts (3-tier system) |
| `design_templates` | AI design prompt templates with placeholder rotation |
| `design_assets` | AI-generated image references (ImgBB + OCI backup) |
| `design_quotes` | Customer design quote tracking |
| `social_post_log` | Social media campaign post history with UTM tracking |
| `campaign_scheduler` | DBMS_SCHEDULER campaign automation config |
| `outreach_log` | CVB and lead outreach activity tracking |
| `reunions` | Family reunion event details linked to leads |
| `tax_quarters` | Square API quarterly tax reconciliation |

---

## 🧩 Key Design Decisions

**Event-driven, not polling** — the design-generation trigger only exists when there's actually work to do; it deletes itself after running.

**Fail loud, not silent** — every external call (Oracle, Brevo, OpenAI, ImgBB, Square) is wrapped in `muteHttpExceptions` + explicit logging, and business-critical failures trigger an active SMS/email alert rather than a log line nobody will read.

**Secrets never hardcoded** — all API keys and credentials live in Apps Script's `PropertiesService` (Script Properties), not in source.

**Why Oracle ATP instead of Firebase/Supabase?** Oracle ATP provides enterprise-grade SQL, PL/SQL stored procedures, DBMS_SCHEDULER for cron-style automation, ORDS for instant REST APIs, and APEX for rapid dashboard development — all in one platform. Production-grade from day one.

**Why Google Apps Script instead of AWS Lambda?** Gmail is the inbound lead channel. Apps Script runs in the same Google ecosystem, has native Gmail access, and requires no separate hosting or VPC configuration.

---

## 🐛 Notable Production Incidents & Fixes

| Incident | Root Cause | Fix |
|----------|-----------|-----|
| Silent lead drop — Visit Detroit PDF | Two-column PDF layout broke positional regex; OCR forced on born-digital PDF mangled `@` characters | Try plain text extraction first; fall back to OCR only if result is empty or too short. Added SMS/email alert on parse failure |
| Design generation blocking lead intake | Synchronous OpenAI calls held up the entire pipeline | Rearchitected to event-driven queue — design generation fully decoupled from lead intake |
| Netlify form submissions not routing | Form action URL misconfigured post-DNS migration | Fixed form action endpoint, validated Brevo webhook delivery |
| APEX ranked subquery returning wrong designs | Subquery not prioritizing customer-approved designs | Fixed with ranked subquery surfacing approved designs first |

Full incident documentation: [`docs/incident-pdf-parsing-failure.md`](docs/incident-pdf-parsing-failure.md)

---

## 🚀 Setup

1. Create a new Google Apps Script project and paste in `BrownsenseLead.gs`
2. Enable the Drive API advanced service (used for PDF → text OCR conversion)
3. In **Project Settings → Script Properties**, add:

| Key | Description |
|-----|-------------|
| `BREVO_API_KEY` | Brevo transactional email API key |
| `OPENAI_API_KEY` | OpenAI API key (image generation) |
| `IMGBB_API_KEY` | ImgBB API key (image hosting) |
| `ORACLE_CLIENT_ID` | Oracle ORDS OAuth2 client ID |
| `ORACLE_CLIENT_SECRET` | Oracle ORDS OAuth2 client secret |
| `OCI_PAR_BASE_URL` | Pre-Authenticated Request base URL for OCI Object Storage |
| `SQUARE_ACCESS_TOKEN` | Square API access token (optional, tax tracker) |
| `SQUARE_LOCATION_ID_BROWNSENSE` | Square location ID (optional) |
| `SQUARE_LOCATION_ID_VALDEZBROWN` | Square location ID (optional) |
| `LOG_SHEET_URL` | URL of the Google Sheet used for logging |

4. Update placeholder constants near the top of the script (`ORACLE_BASE_URL`, `BCC_EMAIL`, `MY_PHONE_SMS`, `FROM_EMAIL`) with your own values
5. Set up the Oracle ATP schema: `leads`, `design_assets`, `design_templates`, `reunions`, `tax_quarters` tables, each exposed via ORDS AutoREST
6. Run `setupOciBackupTrigger()` and `setupSquareSyncTrigger()` once each to install recurring triggers
7. Install a time-driven trigger for `checkForNewLeads()` to run every 15 minutes

---

## 🛠️ Tech Stack

| Technology | Purpose |
|-----------|---------|
| Google Apps Script | Pipeline orchestration, Gmail monitoring, PDF parsing |
| Oracle Autonomous Database (ATP) | Central data store — leads, designs, campaigns |
| Oracle REST Data Services (ORDS) | OAuth 2.0 secured REST API layer |
| Oracle APEX | Design approval dashboard |
| Oracle Cloud Infrastructure (OCI) | Object Storage for AI image backups |
| Brevo API | Transactional email and SMS delivery |
| OpenAI Images API | AI design concept generation |
| ImgBB | Primary AI-generated image hosting |
| Square API | Quarterly sales and tax tracking |
| Google Drive API | PDF OCR conversion |
| Netlify | Website hosting, form endpoints |

---

## 📁 Repository Structure

```
brownsense-lead-automation/
├── BrownsenseLead.gs                        # Main Apps Script pipeline
├── docs/
│   └── incident-pdf-parsing-failure.md      # Production incident writeup
└── README.md
```

---

## 🔐 Security Notes

- All API keys stored in Google Apps Script Script Properties — never in source code
- Oracle ATP connection uses ORDS OAuth 2.0 — no direct DB credentials in client code
- PII (customer names, emails, phone numbers) never appears in this repository
- OCI wallet files stored locally — not committed to version control

---

## 📚 Related Projects

- **[Oracle DBA Portfolio](https://valleyboy1.github.io/oracle-dba-portfolio)** — On-premises Oracle lab: Grid Infrastructure, ASM, Oracle 19c, OEM 13.5. This project uses Oracle ATP (cloud); the DBA portfolio covers the on-premises equivalent stack.
- **Ansible Automation** *(coming)* — Full-stack Oracle environment deployment automation

---

## 📬 Contact

- 📧 brownsense@live.com
- 💼 [LinkedIn](https://www.linkedin.com/in/valdez-brown-10442176/)
- 🌐 [Oracle DBA Portfolio](https://valleyboy1.github.io/oracle-dba-portfolio)
- 🐙 [GitHub](https://github.com/valleyboy1)

---

## 📄 License

MIT — see LICENSE.
