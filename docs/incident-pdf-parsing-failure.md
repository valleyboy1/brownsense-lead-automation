# Brownsense Imaging — CVB Lead PDF Parsing Failure
**Project:** BrownsenseLead (Google Apps Script + Oracle ATP)
**Date of incident:** July 8, 2026, 12:11 PM
**Date resolved:** July 9, 2026
**Affected lead:** Eleby Family Reunion (Shante Hamm), Visit Detroit Lead ID 39997

---

## 1. Summary

A CVB lead sent by Visit Detroit (Shante Hamm, Eleby Family Reunion, 2027) was received via email at 12:05 PM on July 8, 2026, but never appeared in the `leads` table in Oracle ATP, never triggered the Brevo intro email, and never generated a design. The lead was discovered missing the next day while checking the app at work. Root cause: a PDF parsing failure in the Apps Script pipeline caused the lead to be silently dropped rather than flagged.

---

## 2. Symptoms Observed

- Lead email arrived from `cvsales@visitdetroit.com` at 12:05 PM, July 8.
- No design appeared in the app after 2+ hours (expected turnaround: a few minutes via the event-driven design queue trigger).
- No error was visible anywhere in the UI — the failure was completely silent.

---

## 3. Troubleshooting Process

### Step 1 — Check Apps Script Executions
Opened the wrong project first (`BrownsenseCVBOutreach`), then correctly switched to **BrownsenseLead**, the project that actually owns lead intake and design generation.

Found `checkForNewLeads` (time-driven, runs every 15 min) had executed at **12:11:12 PM**, ~6 minutes after the lead email arrived — so the trigger *did* fire and completed in 3.387 seconds. No execution logs were available for that specific run (a known Apps Script limitation for older executions).

### Step 2 — Query Oracle ATP `leads` table directly
```sql
SELECT column_name FROM user_tab_columns WHERE table_name = 'LEADS';
```
Confirmed actual column names (`CAPTURE_DATE`, not `CREATED_DATE` — first query attempt failed with `ORA-00904: invalid identifier`).

```sql
SELECT LEAD_ID, EMAIL, FIRST_NAME, LAST_NAME, LEAD_SOURCE, CAPTURE_DATE, STATUS
FROM leads
ORDER BY LEAD_ID DESC
FETCH FIRST 10 ROWS ONLY;
```
Result: highest real LEAD_ID was 306, dated July 6. **No row existed for the Eleby Family Reunion lead at all.** (Two unrelated test rows — LEAD_ID 281/282, "Michelle Jones" — were manual test entries via `leads.html`, not part of this bug.)

### Step 3 — Check the Google Sheet log (`Brownsense Imaging Leads`)
Found row 381:

| Timestamp | Reunion | Year | Planner | Email | Phone | Email Status | Oracle Status |
|---|---|---|---|---|---|---|---|
| 7/8/2026 12:11 | Eleby Family Reunion | 2027 | Shante Hamm | N/A | N/A | NO EMAIL PROVIDED | SKIPPED - NO EMAIL |

This confirmed the script *did* process the email, but ended up with no usable customer email address, which short-circuited both the Brevo send and the Oracle insert (both are gated on `leadInfo.customerEmail` being non-empty).

### Step 4 — Inspect the actual PDF attachment
Visit Detroit's lead PDF (`LeadDocument.pdf`) uses a **two-column layout**:
- Left column: real customer info under "Event Contact:" — Shante Hamm, phone `205-310-5737`, email `s.v.hamm@gmail.com`.
- Right column: Visit Detroit's own rep info — Yolanda Empson, phone `313-202-1953`, email `YEmpson@visitdetroit.com`.

---

## 4. Root Cause

The original `parseLeadPdfText_()` function extracted the customer's contact block using a positional regex slice: everything between the literal strings `"Event Contact:"` and `"Respond To:"`. This assumes the OCR'd text preserves left-to-right, top-to-bottom column order.

Google Drive's OCR conversion (`extractPdfText_()`, via `Drive.Files.create(..., {ocr: true})`) does not reliably preserve two-column layouts — it can interleave the left and right columns line-by-line. When that happened on this document, the positional slice no longer isolated Shante's info cleanly, and the regex returned an empty `contactEmail`.

Additionally, the original `checkForNewLeads()` had no failure path for this case:
- A PDF-parsing exception was only logged via `Logger.log()` — invisible unless someone manually opens the Executions log.
- Whether parsing threw an exception OR silently returned no email, the outcome was identical: the lead died with `"NO EMAIL PROVIDED"` / `"SKIPPED - NO EMAIL"`, and the message was still starred (`msg.star()`), which caused `checkForNewLeads()` to skip it on every future run (`if (msg.isStarred()) continue;`).

**Net effect:** a real, high-value CVB lead was captured by Gmail, opened, "processed," and then permanently dropped with zero alerting.

---

## 5. Immediate Fix (Same-Day Workaround)

Manually opened the PDF, pulled Shante Hamm's real contact info (`s.v.hamm@gmail.com`, `205-310-5737`), and re-entered the lead through `leads.html` — which re-triggered the normal pipeline (Brevo intro email → Oracle insert → design generation queue) exactly as if it had come in cleanly.

---

## 6. Permanent Fix — Code Changes

Three functions were rewritten and deployed to the **BrownsenseLead** Apps Script project:

### 6a. `checkForNewLeads()` — rewritten
- Tracks `pdfFound` / `pdfParseFailed` / `pdfParseErrorDetail` state per message.
- Treats "PDF parsed without throwing, but no contact email found" as a failure case, not just a thrown exception — both are equally dangerous since both previously resulted in the same silent drop.
- On failure (PDF found but no usable customer email extracted), calls a new alert function instead of letting the lead disappear.

### 6b. `sendPdfParseFailureAlert_()` — new function
- Fires an SMS + email alert (reusing the existing `sendSelfAlert` delivery pattern: `MY_PHONE_SMS` and `BCC_EMAIL`) the moment a PDF fails to yield a contact email.
- Alert includes: raw email subject, reunion name, planner name (from subject line), year, and the specific error detail, plus a reminder to check `leads.html` and the Visit Detroit IDSS portal manually.

### 6c. `parseLeadPdfText_()` — hardened, rewritten
- **Email extraction:** no longer trusts positional slicing between column labels. Instead, scans the *entire* OCR'd document for all email addresses and filters out anything on the `visitdetroit.com` domain — the customer's email is reliably the only other domain present, regardless of how OCR reorders the columns.
- **Phone extraction:** scans line-by-line, excluding any line containing `visitdetroit.com` or the word "Fax" (to avoid grabbing the rep's phone/fax instead of the customer's).
- **Contact name:** kept as best-effort only (grabs the line following the "Event Contact:" label) — no longer treated as critical, since `extractLeadInfo()` already reliably pulls the planner's name straight from the email subject line's parentheses (e.g., `"... 2027 Eleby Family Reunion (Shante Hamm)"`).
- **Date parsing:** added a fallback pattern for `"Event Dates:"` (seen in this real PDF), in addition to the original `"Fixed Dates"` pattern.

---

## 7. Verification / Next Steps

- [ ] Confirm all three replacement functions are saved in the BrownsenseLead Apps Script project.
- [ ] Wait for or manually trigger `checkForNewLeads()` against a real or test CVB lead with a PDF attachment to confirm clean end-to-end parsing.
- [ ] If the hardened parser still misses a field on a future lead, the new alert will surface it same-day instead of it going unnoticed — treat any future alert as a signal to inspect that specific PDF's layout for further edge cases.
- [ ] Consider periodically spot-checking the Google Sheet log for `"SKIPPED - NO EMAIL"` rows even after this fix, as a secondary safety net.

---

## 8. Key Lessons (for study notes / portfolio)

- **Fail loud, not silent.** A `try/catch` that only logs to `Logger.log()` is invisible in a production automation pipeline unless someone is actively watching Executions. Any failure that stops a business-critical action (sending an email, inserting a database row) should trigger an active alert (SMS/email), not just a log line.
- **Don't trust document layout to survive OCR.** Two-column PDF layouts are a common real-world data format, but OCR/text-extraction tools frequently do not preserve reading order across columns. Positional string-slicing (`text.match(/A:(.+?)B:/)`) is fragile against this; filtering by a reliable *property* of the data (e.g., "not a visitdetroit.com email") is far more robust than filtering by *position* in the text.
- **A "successful" function call isn't the same as a useful result.** The original code only checked for thrown exceptions, not for the case where parsing completed without error but returned empty/unusable data. Both failure modes needed the same downstream handling.
- **Debugging path used:** UI symptom → Apps Script Executions log → database query (confirming absence, not presence, of expected data) → spreadsheet audit log (found the exact failure reason: `"NO EMAIL PROVIDED"`) → source document inspection (found the two-column layout as root cause) → targeted code fix. This top-down-then-source-of-truth approach is a reusable pattern for any "why did my automation silently not do the thing" investigation.
