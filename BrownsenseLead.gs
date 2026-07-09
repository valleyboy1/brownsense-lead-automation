// ============================================================
// BROWNSENSE IMAGING - Lead Automation Script (Brevo + Oracle ATP)
// ============================================================
// Watches Gmail for CVB leads from Visit Detroit
// Sends customer intro email via Brevo API
// Logs every send to Google Sheet AND Oracle Autonomous Database
// BCCs your Gmail on every outgoing email
// Generates a unique design per lead using the design_templates table,
// rotating through all 5 styles so leads don't look identical.
//
// SETUP: All secrets below are read from Script Properties
// (Project Settings > Script Properties in the Apps Script editor).
// Required keys: BREVO_API_KEY, OPENAI_API_KEY, IMGBB_API_KEY,
// ORACLE_CLIENT_ID, ORACLE_CLIENT_SECRET, OCI_PAR_BASE_URL,
// SQUARE_ACCESS_TOKEN, SQUARE_LOCATION_ID_BROWNSENSE,
// SQUARE_LOCATION_ID_VALDEZBROWN
// ============================================================

// ---------- CONFIGURATION ----------
var props = PropertiesService.getScriptProperties();

var BREVO_API_KEY = props.getProperty("BREVO_API_KEY");
var FROM_EMAIL    = "info@brownsenseimaging.com";
var FROM_NAME     = "Brownsense Imaging";
var BCC_EMAIL     = "your-bcc-email@example.com";
var MY_PHONE_SMS  = "your-carrier-sms-gateway@example.com"; // e.g. 5551234567@tmomail.net
var LOG_SHEET     = "Brownsense Imaging Leads";

// ---------- ORACLE ATP CONFIGURATION ----------
var ORACLE_BASE_URL      = "https://YOUR-ATP-INSTANCE.adb.us-ashburn-1.oraclecloudapps.com";
// ORACLE_CLIENT_ID / ORACLE_CLIENT_SECRET live in Script Properties
// (Project Settings > Script Properties), never hardcoded.
var ORACLE_TOKEN_URL     = ORACLE_BASE_URL + "/ords/admin/oauth/token";
var ORACLE_LEADS_URL     = ORACLE_BASE_URL + "/ords/admin/leads/";
var ORACLE_DESIGN_URL    = ORACLE_BASE_URL + "/ords/admin/design_assets/";
var ORACLE_TAX_URL       = ORACLE_BASE_URL + "/ords/admin/tax_quarters/";
var ORACLE_TEMPLATE_URL  = ORACLE_BASE_URL + "/ords/admin/design_templates/";
var ORACLE_REUNIONS_URL  = ORACLE_BASE_URL + "/ords/admin/reunions/";

// ---------- AI / IMAGE CONFIGURATION ----------
var OPENAI_API_KEY = props.getProperty("OPENAI_API_KEY");
var IMGBB_API_KEY  = props.getProperty("IMGBB_API_KEY");

// ---------- BACKFILL CONFIGURATION ----------
var BACKFILL_BATCH_SIZE   = 6;
var BACKFILL_QUEUE_KEY    = "BACKFILL_QUEUE";
var TEMPLATE_ROTATION_KEY = "TEMPLATE_ROTATION_INDEX";

var FALLBACK_QUOTES = [
  "Family Forever, Memories for a Lifetime",
  "Same Blood, Different Branches",
  "Rooted in Love, Growing Together",
  "Family Ties That Never Break",
  "One Family, One Love, One Reunion",
  "Together Is Our Favorite Place to Be",
  "Blessed to Call Each Other Family"
];
// ---------------------------------------------------


// ============================================================
// ORACLE - GET OAUTH TOKEN
// ============================================================
function getOracleToken() {
  var props = PropertiesService.getScriptProperties();
  var clientId = props.getProperty("ORACLE_CLIENT_ID");
  var clientSecret = props.getProperty("ORACLE_CLIENT_SECRET");

  if (!clientId || !clientSecret) {
    Logger.log("Missing ORACLE_CLIENT_ID or ORACLE_CLIENT_SECRET in Script Properties.");
    return null;
  }

  var credentials = Utilities.base64Encode(clientId + ":" + clientSecret);

  var options = {
    method: "post",
    headers: {
      "Authorization": "Basic " + credentials,
      "Content-Type": "application/x-www-form-urlencoded"
    },
    payload: "grant_type=client_credentials",
    muteHttpExceptions: true
  };

  try {
    var response = UrlFetchApp.fetch(ORACLE_TOKEN_URL, options);
    var responseCode = response.getResponseCode();
    var responseText = response.getContentText();

    if (responseCode === 200) {
      var tokenData = JSON.parse(responseText);
      Logger.log("Oracle token obtained successfully.");
      return tokenData.access_token;
    } else {
      Logger.log("Oracle token error " + responseCode + ": " + responseText);
      return null;
    }
  } catch (e) {
    Logger.log("Oracle token exception: " + e.toString());
    return null;
  }
}


// ============================================================
// ORACLE - POST LEAD TO ATP VIA ORDS
// ============================================================
function postLeadToOracle(leadInfo, leadSource, status) {
  var token = getOracleToken();
  if (!token) {
    Logger.log("Skipping Oracle insert — could not obtain token.");
    return "ORACLE_TOKEN_FAILED";
  }

  var reunionDate = null;
  if (leadInfo.eventYear) {
    // leadInfo.eventYear might be a plain year ("2027") or free text
    // like "July 25-28, 2027" from leads.html. Try to parse it for
    // real; if it's not parseable, skip the date rather than send
    // Oracle a broken string and fail the whole insert.
    if (/^\d{4}$/.test(String(leadInfo.eventYear).trim())) {
      // Plain 4-digit year - keep the old placeholder-date behavior
      reunionDate = leadInfo.eventYear + "-07-04T00:00:00Z";
    } else {
      var parsed = new Date(leadInfo.eventYear);
      if (!isNaN(parsed.getTime())) {
        reunionDate = parsed.toISOString();
      } else {
        Logger.log("Could not parse reunion date '" + leadInfo.eventYear +
          "' - leaving reunion_date null for this insert.");
      }
    }
  }

  var payload = {
    email:        leadInfo.customerEmail || "",
    first_name:   leadInfo.plannerName ? leadInfo.plannerName.split(" ")[0] : "",
    last_name:    leadInfo.plannerName ? leadInfo.plannerName.split(" ").slice(1).join(" ") : "",
    phone:        leadInfo.customerPhone || "",
    lead_source:  leadSource || "CVB",
    capture_date: new Date().toISOString(),
    reunion_date: reunionDate,
    reunion_name: leadInfo.reunionName || "",
    status:       status || "new"
  };

  var options = {
    method: "post",
    headers: {
      "Authorization": "Bearer " + token,
      "Content-Type": "application/json"
    },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  };

  try {
    var response = UrlFetchApp.fetch(ORACLE_LEADS_URL, options);
    var responseCode = response.getResponseCode();
    var responseText = response.getContentText();

    if (responseCode === 200 || responseCode === 201) {
      Logger.log("Lead posted to Oracle successfully: " + leadInfo.customerEmail);
      return "ORACLE_INSERTED";
    } else {
      Logger.log("Oracle insert error " + responseCode + ": " + responseText);
      return "ORACLE_FAILED - " + responseCode;
    }
  } catch (e) {
    Logger.log("Oracle insert exception: " + e.toString());
    return "ORACLE_ERROR - " + e.toString();
  }
}


// ============================================================
// ORACLE - GET LEAD ID BY EMAIL
// ============================================================
function getLeadIdByEmail(email) {
  var token = getOracleToken();
  if (!token) return null;

  try {
    var options = {
      method: "get",
      headers: { "Authorization": "Bearer " + token },
      muteHttpExceptions: true
    };

    var query = encodeURIComponent('{"email":{"$eq":"' + email + '"}}');
    var response = UrlFetchApp.fetch(
      ORACLE_BASE_URL + "/ords/admin/leads/?q=" + query,
      options
    );

    if (response.getResponseCode() === 200) {
      var result = JSON.parse(response.getContentText());
      if (result.items && result.items.length > 0) {
        return result.items[0].lead_id;
      }
    }
    Logger.log("getLeadIdByEmail response: " + response.getContentText().substring(0, 200));
    return null;
  } catch (e) {
    Logger.log("getLeadIdByEmail error: " + e.toString());
    return null;
  }
}


// ============================================================
// ORACLE - GET FULL LEAD RECORD (for customer_id, color prefs, etc.)
// ============================================================
function getLeadRecord(leadId, token) {
  try {
    var options = {
      method: "get",
      headers: { "Authorization": "Bearer " + token },
      muteHttpExceptions: true
    };

    var response = UrlFetchApp.fetch(ORACLE_LEADS_URL + leadId, options);

    if (response.getResponseCode() === 200) {
      return JSON.parse(response.getContentText());
    }
    Logger.log("getLeadRecord: lead " + leadId + " returned " + response.getResponseCode());
    return null;
  } catch (e) {
    Logger.log("getLeadRecord error for lead " + leadId + ": " + e.toString());
    return null;
  }
}


// ============================================================
// ORACLE - GENERIC PAGINATED GET (handles ORDS AutoREST paging)
// ============================================================
function getAllOracleRecords(baseUrl, token) {
  var allItems = [];
  var offset = 0;
  var limit = 100;
  var hasMore = true;

  while (hasMore) {
    var options = {
      method: "get",
      headers: { "Authorization": "Bearer " + token },
      muteHttpExceptions: true
    };

    var url = baseUrl + "?limit=" + limit + "&offset=" + offset;
    var response = UrlFetchApp.fetch(url, options);

    if (response.getResponseCode() !== 200) {
      Logger.log("getAllOracleRecords error " + response.getResponseCode() + " at offset " + offset + ": " + response.getContentText());
      break;
    }

    var result = JSON.parse(response.getContentText());
    allItems = allItems.concat(result.items || []);
    hasMore = result.hasMore === true;
    offset += limit;
  }

  return allItems;
}


// ============================================================
// DESIGN TEMPLATES - fetch active templates, rotate through them
// ============================================================
function getActiveDesignTemplates(token) {
  var all = getAllOracleRecords(ORACLE_TEMPLATE_URL, token);
  var active = [];
  for (var i = 0; i < all.length; i++) {
    if (all[i].active === "Y") active.push(all[i]);
  }
  // Keep a stable order by template_id so rotation is predictable
  active.sort(function(a, b) { return a.template_id - b.template_id; });
  return active;
}

// Round-robins through the template list using a persistent counter,
// so consecutive leads get different styles instead of always the same one.
function getNextTemplateIndex(count) {
  var props = PropertiesService.getScriptProperties();
  var current = parseInt(props.getProperty(TEMPLATE_ROTATION_KEY) || "0", 10);
  var next = (current + 1) % count;
  props.setProperty(TEMPLATE_ROTATION_KEY, String(next));
  return current % count;
}


// ============================================================
// QUOTE - pull from reunions.theme_quote if available, else rotate fallback
// ============================================================
function getQuoteForLead(lead, token) {
  if (lead.customer_id && token) {
    try {
      var query = encodeURIComponent('{"customer_id":{"$eq":' + lead.customer_id + '}}');
      var options = {
        method: "get",
        headers: { "Authorization": "Bearer " + token },
        muteHttpExceptions: true
      };
      var response = UrlFetchApp.fetch(ORACLE_REUNIONS_URL + "?q=" + query, options);
      if (response.getResponseCode() === 200) {
        var result = JSON.parse(response.getContentText());
        if (result.items && result.items.length > 0 && result.items[0].theme_quote) {
          return result.items[0].theme_quote;
        }
      }
    } catch (e) {
      Logger.log("getQuoteForLead error: " + e.toString() + " — using fallback quote.");
    }
  }

  var idx = Math.abs(Number(lead.lead_id) || 0) % FALLBACK_QUOTES.length;
  return FALLBACK_QUOTES[idx];
}


// ============================================================
// BUILD PROMPT FROM TEMPLATE - substitutes all placeholders
// (uses split/join instead of regex so special characters in
// family names or quotes don't break the substitution)
// ============================================================
function buildPromptFromTemplate(template, familyName, reunionDates, quote, shirtColor, printColor) {
  var prompt = template.prompt;
  prompt = prompt.split("[SHIRT_COLOR]").join(shirtColor);
  prompt = prompt.split("[PRINT_COLOR]").join(printColor);
  prompt = prompt.split("[FAMILY_NAME]").join(familyName);
  prompt = prompt.split("[REUNION_DATES]").join(reunionDates || "");
  prompt = prompt.split("[QUOTE]").join(quote);
  return prompt;
}


// ============================================================
// PICK A TEMPLATE + BUILD THE FINAL PROMPT FOR ONE LEAD
// Preferred colors on the lead (if set) override the template's
// default colors; otherwise the template's own colors are used.
// ============================================================
function pickTemplateAndBuildPrompt(lead, templates, token) {
  var idx = getNextTemplateIndex(templates.length);
  var template = templates[idx];

  var shirtColor = lead.preferred_shirt_color || template.shirt_color;
  var printColor = lead.preferred_print_color || template.print_color;
  var quote = getQuoteForLead(lead, token);
  var reunionDates = lead.reunion_date ? String(lead.reunion_date).substring(0, 10) : "";

  var finalPrompt = buildPromptFromTemplate(template, lead.reunion_name || "Your Family", reunionDates, quote, shirtColor, printColor);

  return {
    template_id: template.template_id,
    template_name: template.template_name,
    prompt: finalPrompt
  };
}


// ============================================================
// DESIGN GENERATION - EVENT-DRIVEN QUEUE
// Only runs when a lead actually comes in - no polling, nothing
// scheduled when the pipeline is idle. When a lead is queued, a
// ONE-TIME trigger fires ~60 seconds later, processes whatever's
// in the queue (naturally batches multiple leads landing in the
// same minute), then deletes its own trigger. If several leads
// arrive within that same 60-second window, they all ride the
// same trigger fire instead of creating duplicates.
// ============================================================
var DESIGN_QUEUE_KEY = "PENDING_DESIGN_QUEUE";

// Call this right after a successful Oracle insert - NOT a polling
// function, just queues one lead and arms a one-time trigger.
function queueDesignGeneration_(leadId) {
  var props = PropertiesService.getScriptProperties();
  var queueRaw = props.getProperty(DESIGN_QUEUE_KEY);
  var queue = queueRaw ? JSON.parse(queueRaw) : [];

  if (queue.indexOf(leadId) === -1) {
    queue.push(leadId);
    props.setProperty(DESIGN_QUEUE_KEY, JSON.stringify(queue));
  }

  // Only arm a new trigger if one isn't already pending - keeps
  // multiple leads arriving close together on ONE fire instead of
  // stacking several triggers.
  var alreadyScheduled = ScriptApp.getProjectTriggers().some(function(t) {
    return t.getHandlerFunction() === "processDesignQueue";
  });

  if (!alreadyScheduled) {
    ScriptApp.newTrigger("processDesignQueue")
      .timeBased()
      .after(60 * 1000) // fires ONCE, ~60 seconds from now
      .create();
    Logger.log("Design queue trigger armed - will fire in ~60 seconds.");
  }
}

// The one-time trigger handler. Processes the queue, deletes itself,
// and re-queues anything that failed so it isn't silently lost.
function processDesignQueue() {
  var lock = LockService.getScriptLock();
  var gotLock = lock.tryLock(1000);
  if (!gotLock) {
    Logger.log("Another processDesignQueue run is already in progress - skipping.");
    return;
  }

  var log = getOrCreateLogSheet();
  var ts = new Date();

  try {
    // Clean up this one-time trigger immediately - it only ever
    // needs to fire once per arm.
    ScriptApp.getProjectTriggers().forEach(function(t) {
      if (t.getHandlerFunction() === "processDesignQueue") {
        ScriptApp.deleteTrigger(t);
      }
    });

    var props = PropertiesService.getScriptProperties();
    var queueRaw = props.getProperty(DESIGN_QUEUE_KEY);
    var queue = queueRaw ? JSON.parse(queueRaw) : [];

    if (queue.length === 0) {
      log.appendRow([ts, "DESIGN_QUEUE", "SKIPPED", "Queue was empty"]);
      return;
    }

    var token = getOracleToken();
    if (!token) {
      log.appendRow([ts, "DESIGN_QUEUE", "ERROR", "Could not obtain Oracle token - leaving queue intact for retry"]);
      return;
    }

    var templates = getActiveDesignTemplates(token);
    if (templates.length === 0) {
      log.appendRow([ts, "DESIGN_QUEUE", "ERROR", "No active design templates found - leaving queue intact"]);
      return;
    }

    var successCount = 0;
    var stillPending = [];

    queue.forEach(function(leadId) {
      try {
        var leadRecord = getLeadRecord(leadId, token) || {};
        leadRecord.lead_id = leadId;
        leadRecord.reunion_name = leadRecord.reunion_name || "Your Family Reunion";

        var picked = pickTemplateAndBuildPrompt(leadRecord, templates, token);
        var result = generateDesignForLead(leadId, picked.template_id, picked.prompt, leadRecord.reunion_name);

        if (result) {
          successCount++;
        } else {
          stillPending.push(leadId); // generation failed - keep for next time
        }
      } catch (e) {
        Logger.log("Exception generating design for lead " + leadId + ": " + e.toString());
        stillPending.push(leadId);
      }
    });

    // Only failures stay in the queue - they'll ride the next lead's
    // trigger fire rather than being silently dropped.
    if (stillPending.length > 0) {
      props.setProperty(DESIGN_QUEUE_KEY, JSON.stringify(stillPending));
    } else {
      props.deleteProperty(DESIGN_QUEUE_KEY);
    }

    log.appendRow([ts, "DESIGN_QUEUE", "SUCCESS",
      "Generated " + successCount + " of " + queue.length +
      " (" + stillPending.length + " re-queued for retry)"]);
    Logger.log("Design queue processed: " + successCount + "/" + queue.length +
      " succeeded. " + stillPending.length + " re-queued.");
  } catch (e) {
    log.appendRow([ts, "DESIGN_QUEUE", "ERROR", String(e)]);
    Logger.log("DESIGN_QUEUE error: " + e);
  } finally {
    lock.releaseLock();
  }
}

// ============================================================
// QUARTERLY TAX TRACKER - SQUARE SYNC (Stage 7b)
// Pulls this quarter's completed payments from Square, sums gross
// sales / fees / refunds, and updates the matching row in
// tax_quarters. This is a TRACKER, not tax advice - the "do I owe
// quarterlies" threshold is a question for a CPA, not this script.
//
// Requires Script Properties: SQUARE_ACCESS_TOKEN, SQUARE_LOCATION_ID
// (never hardcoded here, same pattern as every other credential
// in this project).
// ============================================================

function getCurrentQuarterInfo_() {
  var now = new Date();
  var year = now.getFullYear();
  var month = now.getMonth(); // 0-indexed: 0=Jan ... 11=Dec
  var quarter = Math.floor(month / 3) + 1; // 1-4

  var quarterStartMonth = (quarter - 1) * 3; // 0, 3, 6, or 9
  var startDate = new Date(year, quarterStartMonth, 1, 0, 0, 0);
  var endDate = new Date(year, quarterStartMonth + 3, 1, 0, 0, 0); // exclusive upper bound

  return {
    quarterId: year + "-Q" + quarter,
    beginTime: startDate.toISOString(),
    endTime: endDate.toISOString()
  };
}

// Fetches totals for ONE Square location for the given quarter.
// Returns {grossCents, feesCents, refundsCents, txnCount} or null
// if the API call fails (caller decides how to handle that).
function fetchSquareTotalsForLocation_(accessToken, locationId, quarterInfo, log, ts) {
  var grossCents = 0;
  var feesCents = 0;
  var refundsCents = 0;
  var txnCount = 0;
  var cursor = null;

  do {
    var url = "https://connect.squareup.com/v2/payments" +
      "?begin_time=" + encodeURIComponent(quarterInfo.beginTime) +
      "&end_time=" + encodeURIComponent(quarterInfo.endTime) +
      "&location_id=" + encodeURIComponent(locationId) +
      "&sort_order=ASC" +
      (cursor ? "&cursor=" + encodeURIComponent(cursor) : "");

    var resp = UrlFetchApp.fetch(url, {
      method: "get",
      headers: {
        "Authorization": "Bearer " + accessToken,
        "Square-Version": "2026-05-20",
        "Content-Type": "application/json"
      },
      muteHttpExceptions: true
    });

    var code = resp.getResponseCode();
    if (code !== 200) {
      log.appendRow([ts, "SQUARE_SYNC", "ERROR",
        "Square API HTTP " + code + " for location " + locationId + ": " +
        resp.getContentText().substring(0, 300)]);
      return null;
    }

    var result = JSON.parse(resp.getContentText());
    var payments = result.payments || [];

    payments.forEach(function(p) {
      if (p.status !== "COMPLETED") return; // skip pending/failed/canceled

      txnCount++;
      if (p.total_money && p.total_money.amount) {
        grossCents += p.total_money.amount;
      }
      if (p.processing_fee && p.processing_fee.length > 0) {
        p.processing_fee.forEach(function(fee) {
          if (fee.amount_money && fee.amount_money.amount) {
            feesCents += fee.amount_money.amount;
          }
        });
      }
      if (p.refunded_money && p.refunded_money.amount) {
        refundsCents += p.refunded_money.amount;
      }
    });

    cursor = result.cursor || null;
  } while (cursor);

  return {
    grossCents: grossCents,
    feesCents: feesCents,
    refundsCents: refundsCents,
    txnCount: txnCount
  };
}

function syncSquareToTaxQuarters() {
  var log = getOrCreateLogSheet();
  var ts = new Date();

  try {
    var props = PropertiesService.getScriptProperties();
    var accessToken = props.getProperty("SQUARE_ACCESS_TOKEN");
    var locationBrownsense = props.getProperty("SQUARE_LOCATION_ID_BROWNSENSE");
    var locationValdezBrown = props.getProperty("SQUARE_LOCATION_ID_VALDEZBROWN");

    if (!accessToken || (!locationBrownsense && !locationValdezBrown)) {
      log.appendRow([ts, "SQUARE_SYNC", "ERROR",
        "Missing SQUARE_ACCESS_TOKEN or both location IDs in Script Properties"]);
      return;
    }

    var quarterInfo = getCurrentQuarterInfo_();

    // Pull totals from both locations separately, then combine -
    // it's all your income either way, regardless of which Square
    // location a given sale ran through.
    var grossCents = 0;
    var feesCents = 0;
    var refundsCents = 0;
    var txnCount = 0;

    if (locationBrownsense) {
      var brownsenseTotals = fetchSquareTotalsForLocation_(
        accessToken, locationBrownsense, quarterInfo, log, ts);
      if (brownsenseTotals) {
        grossCents += brownsenseTotals.grossCents;
        feesCents += brownsenseTotals.feesCents;
        refundsCents += brownsenseTotals.refundsCents;
        txnCount += brownsenseTotals.txnCount;
      }
    }

    if (locationValdezBrown) {
      var valdezBrownTotals = fetchSquareTotalsForLocation_(
        accessToken, locationValdezBrown, quarterInfo, log, ts);
      if (valdezBrownTotals) {
        grossCents += valdezBrownTotals.grossCents;
        feesCents += valdezBrownTotals.feesCents;
        refundsCents += valdezBrownTotals.refundsCents;
        txnCount += valdezBrownTotals.txnCount;
      }
    }

    var grossSales = grossCents / 100;
    var squareFees = feesCents / 100;
    var refunds = refundsCents / 100;
    var netSales = grossSales - squareFees - refunds;

    // Fetch the existing tax_quarters row (full-row-replace pattern -
    // echo every field back, only changing the Square ones).
    var token = getOracleToken();
    if (!token) {
      log.appendRow([ts, "SQUARE_SYNC", "ERROR", "Could not obtain Oracle token"]);
      return;
    }

    var rowResp = UrlFetchApp.fetch(ORACLE_TAX_URL + quarterInfo.quarterId, {
      headers: { Authorization: "Bearer " + token },
      muteHttpExceptions: true
    });

    if (rowResp.getResponseCode() !== 200) {
      log.appendRow([ts, "SQUARE_SYNC", "ERROR",
        "No tax_quarters row found for " + quarterInfo.quarterId +
        " - has it been seeded for this year yet?"]);
      return;
    }

    var row = JSON.parse(rowResp.getContentText());
    var payload = {};
    Object.keys(row).forEach(function(key) {
      if (key === "links") return;
      payload[key] = row[key];
    });

    payload.gross_sales = grossSales;
    payload.square_fees = squareFees;
    payload.refunds = refunds;
    payload.net_sales = netSales;
    payload.transaction_count = txnCount;
    payload.last_synced = new Date().toISOString();

    var putResp = UrlFetchApp.fetch(ORACLE_TAX_URL + quarterInfo.quarterId, {
      method: "put",
      contentType: "application/json",
      headers: { Authorization: "Bearer " + token },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    });

    if (putResp.getResponseCode() === 200 || putResp.getResponseCode() === 201) {
      log.appendRow([ts, "SQUARE_SYNC", "SUCCESS",
        quarterInfo.quarterId + ": gross=$" + grossSales.toFixed(2) +
        " fees=$" + squareFees.toFixed(2) + " refunds=$" + refunds.toFixed(2) +
        " net=$" + netSales.toFixed(2) + " (" + txnCount + " transactions)"]);
      Logger.log("Synced " + quarterInfo.quarterId + ": net sales $" + netSales.toFixed(2));
    } else {
      log.appendRow([ts, "SQUARE_SYNC", "ERROR",
        "Failed to save synced totals. HTTP " + putResp.getResponseCode() +
        " URL=" + ORACLE_TAX_URL + quarterInfo.quarterId +
        " Response: " + putResp.getContentText().substring(0, 300)]);
    }
  } catch (e) {
    log.appendRow([ts, "SQUARE_SYNC", "ERROR", String(e)]);
    Logger.log("SQUARE_SYNC error: " + e);
  }
}

// One-time setup - run this once to schedule a daily sync
function setupSquareSyncTrigger() {
  ScriptApp.getProjectTriggers().forEach(function(t) {
    if (t.getHandlerFunction() === "syncSquareToTaxQuarters") {
      ScriptApp.deleteTrigger(t);
    }
  });

  ScriptApp.newTrigger("syncSquareToTaxQuarters")
    .timeBased()
    .everyDays(1)
    .atHour(6)
    .create();

  Logger.log("Square tax sync scheduled to run once daily around 6 AM.");
}

// ============================================================
// OCI BACKUP SWEEP
// Runs as a SEPARATE background sweep (not inline during lead
// submission) - keeps leads.html and the website form fast for
// the person actually waiting on the page. A time-driven trigger
// calls backupMissingOciDesigns() every ~15 minutes; it finds any
// design_assets row with an imgbb_url but no oci_object_name yet,
// downloads that same image, and uploads it to OCI.
//
// Uses a Pre-Authenticated Request (PAR) URL stored in Script
// Properties as OCI_PAR_BASE_URL - never hardcoded here. Fails
// closed: if the PAR is missing or a single upload fails, that one
// row just stays unbacked-up and gets retried next sweep - it never
// throws in a way that could affect the live lead pipeline.
// ============================================================

function uploadBytesToOci_(bytes, objectName) {
  try {
    var parBaseUrl = PropertiesService.getScriptProperties().getProperty("OCI_PAR_BASE_URL");
    if (!parBaseUrl) {
      Logger.log("OCI_PAR_BASE_URL not set in Script Properties - skipping OCI backup.");
      return null;
    }

    var uploadUrl = parBaseUrl + encodeURIComponent(objectName);

    var resp = UrlFetchApp.fetch(uploadUrl, {
      method: "put",
      contentType: "image/png",
      payload: bytes,
      muteHttpExceptions: true
    });

    var code = resp.getResponseCode();
    if (code === 200 || code === 201) {
      Logger.log("OCI backup uploaded: " + objectName);
      return objectName;
    } else {
      Logger.log("OCI upload failed. HTTP " + code + ": " + resp.getContentText().substring(0, 200));
      return null;
    }
  } catch (e) {
    Logger.log("Exception uploading to OCI (non-fatal): " + e.toString());
    return null;
  }
}

// Background sweep - wire this to a time-driven trigger (~every 15 min)
function backupMissingOciDesigns() {
  var log = getOrCreateLogSheet();
  var ts = new Date();
  var token = getOracleToken();

  if (!token) {
    log.appendRow([ts, "OCI_BACKUP", "ERROR", "Could not obtain Oracle token"]);
    return;
  }

  // Find rows that have an ImgBB image but no OCI backup yet.
  // Limited to 10 per run so this stays light and doesn't collide
  // with other triggers.
  var url = ORACLE_DESIGN_URL + "?limit=10";
  var resp = UrlFetchApp.fetch(url, {
    headers: { Authorization: "Bearer " + token },
    muteHttpExceptions: true
  });

  if (resp.getResponseCode() !== 200) {
    log.appendRow([ts, "OCI_BACKUP", "ERROR",
      "design_assets fetch failed HTTP " + resp.getResponseCode()]);
    return;
  }

  var allRows = JSON.parse(resp.getContentText()).items || [];
  var needsBackup = allRows.filter(function(row) {
    return row.imgbb_url && !row.oci_object_name;
  });

  if (needsBackup.length === 0) {
    log.appendRow([ts, "OCI_BACKUP", "SKIPPED", "Nothing pending"]);
    return;
  }

  var successCount = 0;
  needsBackup.forEach(function(row) {
    try {
      var imgResp = UrlFetchApp.fetch(row.imgbb_url, { muteHttpExceptions: true });
      if (imgResp.getResponseCode() !== 200) {
        Logger.log("Could not fetch ImgBB image for asset_id " + row.asset_id);
        return;
      }

      var objectName = "design_lead" + row.lead_id + "_asset" + row.asset_id + ".png";
      var ociResult = uploadBytesToOci_(imgResp.getBlob().getBytes(), objectName);

      if (ociResult) {
        // Full-row replace pattern (ORDS PUT overwrites the whole row) -
        // echo every existing field back, only changing oci_object_name.
        var payload = {};
        Object.keys(row).forEach(function(key) {
          if (key === "links" || key === "asset_id") return;
          payload[key] = row[key];
        });
        payload.oci_object_name = ociResult;

        var putResp = UrlFetchApp.fetch(ORACLE_DESIGN_URL + row.asset_id, {
          method: "put",
          contentType: "application/json",
          headers: { Authorization: "Bearer " + token },
          payload: JSON.stringify(payload),
          muteHttpExceptions: true
        });

        if (putResp.getResponseCode() === 200 || putResp.getResponseCode() === 201) {
          successCount++;
        } else {
          Logger.log("Failed to save oci_object_name for asset_id " + row.asset_id +
            ": HTTP " + putResp.getResponseCode());
        }
      }
    } catch (e) {
      Logger.log("Exception backing up asset_id " + row.asset_id + ": " + e.toString());
    }
  });

  log.appendRow([ts, "OCI_BACKUP", "SUCCESS",
    "Backed up " + successCount + " of " + needsBackup.length + " pending designs"]);
  Logger.log("OCI backup sweep: " + successCount + "/" + needsBackup.length + " succeeded.");
}

// One-time setup - run this once to schedule the sweep
function setupOciBackupTrigger() {
  ScriptApp.getProjectTriggers().forEach(function(t) {
    if (t.getHandlerFunction() === "backupMissingOciDesigns") {
      ScriptApp.deleteTrigger(t);
    }
  });

  ScriptApp.newTrigger("backupMissingOciDesigns")
    .timeBased()
    .everyMinutes(15)
    .create();

  Logger.log("OCI backup sweep scheduled to run every 15 minutes.");
}

// ============================================================
// AI DESIGN GENERATION - OpenAI + ImgBB + Oracle
// Takes a fully-built prompt (from the template), so every
// style/color combo is honored.
// ============================================================
function generateDesignForLead(leadId, templateId, finalPrompt, familyName) {
  try {
    // Step 1: Call OpenAI to generate image
    var openAiPayload = {
      model: "gpt-image-2",
      prompt: finalPrompt,
      n: 1,
      size: "1024x1024"
    };

    var openAiOptions = {
      method: "post",
      contentType: "application/json",
      headers: { "Authorization": "Bearer " + OPENAI_API_KEY },
      payload: JSON.stringify(openAiPayload),
      muteHttpExceptions: true
    };

    var openAiResponse = UrlFetchApp.fetch("https://api.openai.com/v1/images/generations", openAiOptions);
    var openAiCode = openAiResponse.getResponseCode();
    Logger.log("OpenAI response code: " + openAiCode);

    if (openAiCode !== 200) {
      Logger.log("OpenAI error: " + openAiResponse.getContentText());
      return null;
    }

    var openAiResult = JSON.parse(openAiResponse.getContentText());
    var b64Image = openAiResult.data[0].b64_json;
    Logger.log("Image generated successfully — uploading to ImgBB...");

    // Step 2: Upload base64 image to ImgBB
    var imgbbOptions = {
      method: "post",
      payload: {
        key:   IMGBB_API_KEY,
        image: b64Image,
        name:  familyName.replace(/ /g, "_") + "_design"
      },
      muteHttpExceptions: true
    };

    var imgbbResponse = UrlFetchApp.fetch("https://api.imgbb.com/1/upload", imgbbOptions);
    var imgbbCode = imgbbResponse.getResponseCode();
    Logger.log("ImgBB response code: " + imgbbCode);

    if (imgbbCode !== 200) {
      Logger.log("ImgBB error: " + imgbbResponse.getContentText());
      return null;
    }

    var imgbbResult = JSON.parse(imgbbResponse.getContentText());
    var imageUrl = imgbbResult.data.url;
    Logger.log("ImgBB URL: " + imageUrl);

    // NOTE: OCI backup is handled by a separate background sweep
    // (backupMissingOciDesigns), not here - keeps this request fast
    // for the person waiting on leads.html or the website form.

    // Step 3: Store URL + template_id in Oracle design_assets
    var token = getOracleToken();
    if (token) {
      var oraclePayload = {
        lead_id:      leadId,
        imgbb_url:    imageUrl,
        template_id:  templateId,
        design_notes: "Auto-generated for " + familyName
      };

      var oracleOptions = {
        method: "post",
        headers: {
          "Authorization": "Bearer " + token,
          "Content-Type":  "application/json"
        },
        payload: JSON.stringify(oraclePayload),
        muteHttpExceptions: true
      };

      var oracleResponse = UrlFetchApp.fetch(ORACLE_DESIGN_URL, oracleOptions);
      Logger.log("Oracle insert status: " + oracleResponse.getResponseCode());
    }

    return imageUrl;

  } catch (e) {
    Logger.log("Exception in generateDesignForLead: " + e.toString());
    return null;
  }
}


// ============================================================
// MAIN TRIGGER - runs every 15 minutes via Time-driven trigger
// ============================================================
function checkForNewLeads() {
  var searchQuery = 'from:cvsales@visitdetroit.com subject:"New Lead" newer_than:2d';
  var threads = GmailApp.search(searchQuery);

  if (threads.length === 0) {
    Logger.log("No new CVB lead emails found.");
    return;
  }

  var sheet = getOrCreateLogSheet();

  for (var i = 0; i < threads.length; i++) {
    var messages = threads[i].getMessages();
    for (var j = 0; j < messages.length; j++) {
      var msg = messages[j];

      if (msg.isStarred()) continue;

      var subject = msg.getSubject();
      var body    = msg.getPlainBody();

      var leadInfo = extractLeadInfo(subject, body);

      // Check for the PDF attachment Visit Detroit now sends with
      // real contact info in its "Event Contact" section. If present,
      // it overrides the weaker email-body regex guesses above with
      // the actual structured data.
      var attachments = msg.getAttachments();
      var pdfFound = false;
      var pdfParseFailed = false;
      var pdfParseErrorDetail = "";

      for (var a = 0; a < attachments.length; a++) {
        if (attachments[a].getContentType() === "application/pdf") {
          pdfFound = true;
          try {
            var pdfText = extractPdfText_(attachments[a].copyBlob());
            var pdfInfo = parseLeadPdfText_(pdfText);

            if (pdfInfo.contactName)  leadInfo.plannerName   = pdfInfo.contactName;
            if (pdfInfo.contactEmail) leadInfo.customerEmail = pdfInfo.contactEmail;
            if (pdfInfo.contactPhone) leadInfo.customerPhone = pdfInfo.contactPhone;
            if (pdfInfo.fixedDateStart) {
              leadInfo.eventYear = pdfInfo.fixedDateStart + " - " + pdfInfo.fixedDateEnd;
            }

            // Parsing "succeeded" (no exception) but still came back
            // with no usable contact email - just as dangerous as a
            // thrown exception, since the lead will silently die
            // downstream with "NO EMAIL PROVIDED." Treat it the same way.
            if (!pdfInfo.contactEmail) {
              pdfParseFailed = true;
              pdfParseErrorDetail = "PDF parsed without error, but no contact email was found in the Event Contact block. Visit Detroit's PDF layout may have changed.";
              Logger.log(pdfParseErrorDetail);
            } else {
              Logger.log("Parsed PDF attachment successfully for lead ID " + pdfInfo.leadId);
            }
          } catch (e) {
            pdfParseFailed = true;
            pdfParseErrorDetail = e.toString();
            Logger.log("PDF parsing failed for this lead - falling back to email body only: " + pdfParseErrorDetail);
          }
          break; // only expect one PDF per lead email
        }
      }

      sendSelfAlert(leadInfo, subject);

      var emailResult  = "NO EMAIL PROVIDED";
      var oracleResult = "SKIPPED - NO EMAIL";

      if (leadInfo.customerEmail) {
        emailResult  = sendCustomerIntroEmail(leadInfo);
        oracleResult = postLeadToOracle(leadInfo, undefined, emailResult === "SENT" ? "intro_sent" : "new");
        sendSelfAlert(leadInfo, leadInfo.reunionName);

        // Design generation happens ~60 seconds later via a one-time
        // trigger, not here.
        if (oracleResult === "ORACLE_INSERTED") {
          var insertedLeadId = getLeadIdByEmail(leadInfo.customerEmail);
          if (insertedLeadId) {
            queueDesignGeneration_(insertedLeadId);
          }
        }
      } else if (pdfFound && pdfParseFailed) {
        // This is the case that used to die silently: a PDF was
        // attached (so Visit Detroit DID send contact info), but we
        // couldn't extract a usable email from it. Fire an urgent
        // alert instead of letting checkForNewLeads star the message
        // and move on as if nothing happened.
        sendPdfParseFailureAlert_(leadInfo, subject, pdfParseErrorDetail);
      }

      logToSheet(sheet, leadInfo, emailResult, oracleResult);
      msg.star();
    }
  }
}


// ============================================================
// EXTRACT LEAD INFO FROM EMAIL
// ============================================================
function extractLeadInfo(subject, body) {
  var info = {
    reunionName:   "",
    plannerName:   "",
    customerEmail: "",
    customerPhone: "",
    eventYear:     "",
    rawSubject:    subject
  };

  var subjectMatch = subject.match(/for\s+(\d{4})\s+(.+?)\s+\((.+?)\)/i);
  if (subjectMatch) {
    info.eventYear   = subjectMatch[1];
    info.reunionName = subjectMatch[2].trim();
    info.plannerName = subjectMatch[3].trim();
  }

  var emailMatch = body.match(/[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/);
  if (emailMatch) {
    if (emailMatch[0].indexOf("visitdetroit") === -1) {
      info.customerEmail = emailMatch[0];
    }
  }

  var phoneMatch = body.match(/(\(?\d{3}\)?[\s\-.]?\d{3}[\s\-.]?\d{4})/);
  if (phoneMatch) {
    info.customerPhone = phoneMatch[1];
  }

  return info;
}


// ============================================================
// SEND CUSTOMER INTRO EMAIL VIA BREVO API
// ============================================================
function sendCustomerIntroEmail(leadInfo) {
  var firstName = leadInfo.plannerName.split(" ")[0];
  var htmlBody  = buildIntroEmailHTML(firstName, leadInfo.reunionName, leadInfo.eventYear);
  var textBody  = buildIntroEmailText(firstName, leadInfo.reunionName, leadInfo.eventYear);

  var payload = {
    sender:      { name: FROM_NAME, email: FROM_EMAIL },
    to:          [{ email: leadInfo.customerEmail, name: leadInfo.plannerName }],
    bcc:         [{ email: BCC_EMAIL, name: "Brownsense Imaging (My Copy)" }],
    subject:     "Let's Make Your " + leadInfo.eventYear + " " + leadInfo.reunionName + " Unforgettable!",
    htmlContent: htmlBody,
    textContent: textBody
  };

  try {
    var options = {
      method: "post",
      contentType: "application/json",
      headers: { "api-key": BREVO_API_KEY },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    };
    Logger.log("About to call Brevo API...");
    var response = UrlFetchApp.fetch("https://api.brevo.com/v3/smtp/email", options);
    var responseCode = response.getResponseCode();
    var responseText = response.getContentText();

    if (responseCode === 201) {
      Logger.log("Email sent successfully to: " + leadInfo.customerEmail);
      return "SENT";
    } else {
      Logger.log("Brevo API error " + responseCode + ": " + responseText);
      return "FAILED - " + responseCode + ": " + responseText;
    }
  } catch (e) {
    Logger.log("Exception sending email: " + e.toString());
    return "ERROR - " + e.toString();
  }
}


// ============================================================
// SEND SELF-ALERT (SMS + EMAIL)
// ============================================================
function sendSelfAlert(leadInfo, subject) {
  var alertMsg = "New CVB Lead!\n" +
    "Reunion: " + leadInfo.reunionName + "\n" +
    "Planner: " + leadInfo.plannerName + "\n" +
    "Year: " + leadInfo.eventYear + "\n" +
    (leadInfo.customerEmail ? "Email: " + leadInfo.customerEmail + "\n" : "No email - check IDSS portal\n") +
    "Log in to visitdetroit.idss.com to accept.";

  try {
    GmailApp.sendEmail(MY_PHONE_SMS, "New Brownsense Lead", alertMsg);
  } catch (e) {
    Logger.log("SMS alert failed: " + e.toString());
  }

  try {
    GmailApp.sendEmail(BCC_EMAIL, "New CVB Lead: " + leadInfo.reunionName, alertMsg);
  } catch (e) {
    Logger.log("Self email alert failed: " + e.toString());
  }
}


// ============================================================
// LOG TO GOOGLE SHEET
// ============================================================
function getOrCreateLogSheet() {
  var ss;
  var sheetUrl = PropertiesService.getScriptProperties().getProperty("LOG_SHEET_URL");
  try {
    ss = SpreadsheetApp.openByUrl(sheetUrl);
  } catch (e) {
    ss = SpreadsheetApp.create(LOG_SHEET);
    Logger.log("Created new sheet: " + ss.getUrl());
  }

  var sheet = ss.getSheets()[0];

  if (sheet.getLastRow() === 0) {
    sheet.appendRow([
      "Timestamp", "Reunion Name", "Event Year", "Planner Name",
      "Customer Email", "Customer Phone", "Email Status", "Oracle Status", "Raw Subject"
    ]);
    sheet.getRange(1, 1, 1, 9).setFontWeight("bold").setBackground("#1a1a1a").setFontColor("#d4a017");
  }

  return sheet;
}

function logToSheet(sheet, leadInfo, emailStatus, oracleStatus) {
  sheet.appendRow([
    new Date(),
    leadInfo.reunionName   || "Unknown",
    leadInfo.eventYear     || "Unknown",
    leadInfo.plannerName   || "Unknown",
    leadInfo.customerEmail || "N/A",
    leadInfo.customerPhone || "N/A",
    emailStatus            || "",
    oracleStatus           || "",
    leadInfo.rawSubject    || ""
  ]);
}


// ============================================================
// WEB APP - Handles manual intake form from leads.html,
// design-send.html, and the website contact form
// ============================================================
function doPost(e) {
  if (e.parameter.formType === "designSend") {
    return designSendDoPost(e);
  }

  if (e.parameter.formType === "websiteContactRequest") {
    return websiteContactDoPost(e);
  }

  try {
    var params;
    if (e.postData && e.postData.type === "application/json") {
      params = JSON.parse(e.postData.contents);
    } else {
      params = e.parameter;
    }

    var leadInfo = {
      plannerName:   (params.firstName || "") + " " + (params.lastName || ""),
      reunionName:   params.reunionName   || "",
      eventYear:     params.reunionDate   || "",
      customerEmail: params.email         || params.customerEmail || "",
      customerPhone: params.phone         || params.customerPhone || "",
      leadId:        params.leadId        || "",
      rawSubject:    "Manual Entry via leads.html - Lead #" + (params.leadId || "N/A")
    };

    var sheet        = getOrCreateLogSheet();
    var emailResult  = "NO EMAIL PROVIDED";
    var oracleResult = "SKIPPED - NO EMAIL";

    if (leadInfo.customerEmail) {
      emailResult  = sendCustomerIntroEmail(leadInfo);
      oracleResult = postLeadToOracle(leadInfo, undefined, emailResult === "SENT" ? "intro_sent" : "new");
      sendSelfAlert(leadInfo, "New Manual Lead: " + leadInfo.reunionName);

      // Design generation happens ~60 seconds later via a one-time
      // trigger, not here - keeps leads.html fast for whoever's
      // entering the lead.
      if (oracleResult === "ORACLE_INSERTED") {
        var insertedLeadId = getLeadIdByEmail(leadInfo.customerEmail);
        if (insertedLeadId) {
          queueDesignGeneration_(insertedLeadId);
        }
      }
    }

    logToSheet(sheet, leadInfo, emailResult, oracleResult);

    return ContentService
      .createTextOutput(JSON.stringify({
        status: "success",
        emailStatus: emailResult,
        oracleStatus: oracleResult
      }))
      .setMimeType(ContentService.MimeType.JSON);

  } catch (err) {
    return ContentService
      .createTextOutput(JSON.stringify({ status: "error", message: err.toString() }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}

// ============================================================
// WEBSITE CONTACT FORM (brownsenseimaging.com/#contact)
// Routes here when e.parameter.formType === "websiteContactRequest"
// ============================================================
function websiteContactDoPost(e) {
  try {
    var params = e.parameter;

    // Honeypot check - if the hidden bot-field got filled in, it's a bot.
    // Return a normal-looking success so the bot doesn't know it was caught,
    // but skip all real processing.
    if (params["bot-field"]) {
      return ContentService
        .createTextOutput(JSON.stringify({ status: "success" }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    var utmSource = params.utm_source || "direct";

    var leadInfo = {
      plannerName:   (params["first-name"] || "") + " " + (params["last-name"] || ""),
      reunionName:   params["family-name"] || "",
      eventYear:     "",
      customerEmail: params.email || "",
      customerPhone: params.phone || "",
      leadId:        "",
      rawSubject:    "Website Contact Form - " + (params["family-name"] || "Unknown Family")
    };

    var sheet        = getOrCreateLogSheet();
    var emailResult  = "NO EMAIL PROVIDED";
    var oracleResult = "SKIPPED - NO EMAIL";

    if (leadInfo.customerEmail) {
      emailResult  = sendCustomerIntroEmail(leadInfo);
      oracleResult = postLeadToOracle(leadInfo, "website:" + utmSource, emailResult === "SENT" ? "intro_sent" : "new");

      sendSelfAlert(leadInfo,
        "New Website Lead: " + leadInfo.reunionName +
        "\nSource: " + utmSource +
        "\nQuantity: " + (params.quantity || "n/a") +
        "\nDetails: " + (params["event-details"] || "(none provided)"));

      // Design generation happens ~60 seconds later via a one-time
      // trigger, not here - keeps the website form responding instantly.
      if (oracleResult === "ORACLE_INSERTED") {
        var insertedLeadId = getLeadIdByEmail(leadInfo.customerEmail);
        if (insertedLeadId) {
          queueDesignGeneration_(insertedLeadId);
        }
      }
    }

    logToSheet(sheet, leadInfo, emailResult, oracleResult);

    return ContentService
      .createTextOutput(JSON.stringify({
        status: "success",
        emailStatus: emailResult,
        oracleStatus: oracleResult
      }))
      .setMimeType(ContentService.MimeType.JSON);

  } catch (err) {
    return ContentService
      .createTextOutput(JSON.stringify({ status: "error", message: err.toString() }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}


// ============================================================
// BRANDED INTRO EMAIL - HTML VERSION
// ============================================================
function buildIntroEmailHTML(firstName, reunionName, eventYear) {
  return '<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>' +
  '<body style="margin:0;padding:0;background:#1a1a1a;font-family:Georgia,serif;">' +
  '<table width="100%" cellpadding="0" cellspacing="0" style="background:#1a1a1a;">' +
  '<tr><td align="center" style="padding:30px 20px;">' +
  '<table width="600" cellpadding="0" cellspacing="0" style="background:#111;border:2px solid #d4a017;border-radius:8px;max-width:600px;overflow:hidden;">' +
  '<tr><td style="background:#000;padding:20px 30px;text-align:center;border-bottom:3px solid #d4a017;">' +
  '<img src="https://brownsenseimaging.com/images/brownsense_logo.jpg" alt="Brownsense Imaging" width="100" style="display:block;margin:0 auto 10px;border-radius:50%;">' +
  '<h1 style="margin:0 0 5px;color:#d4a017;font-size:22px;letter-spacing:2px;">BROWNSENSE IMAGING</h1>' +
  '<p style="margin:0;color:#fff;font-size:11px;letter-spacing:2px;text-transform:uppercase;">Detroit Metro Convention & Visitors Bureau Member</p>' +
  '</td></tr>' +
  '<tr><td style="padding:0;">' +
  '<img src="https://brownsenseimaging.com/images/pxl_20250920_125326150.jpg" alt="Brownsense Imaging Reunion T-Shirts" width="600" style="display:block;width:100%;max-width:600px;">' +
  '</td></tr>' +
  '<tr><td style="padding:35px 30px;color:#f0f0f0;">' +
  '<p style="font-size:17px;margin:0 0 15px;">Hello ' + firstName + ',</p>' +
  '<p style="font-size:15px;line-height:1.7;margin:0 0 15px;">We\'re thrilled to connect with you about the <strong style="color:#d4a017;">' + eventYear + ' ' + reunionName + '</strong>!</p>' +
  '<p style="font-size:15px;line-height:1.7;margin:0 0 15px;">At Brownsense Imaging, we specialize in making Detroit-area family reunions truly unforgettable — from professional photography to custom reunion t-shirts and onsite photo printing your whole family will cherish.</p>' +
  '<p style="font-size:15px;line-height:1.7;margin:0 0 25px;">Check out one of our recent custom designs below — we can create something just as unique for your family!</p>' +
  '<img src="https://brownsenseimaging.com/images/times_family_reunion.png" alt="Sample Reunion T-Shirt Design" width="540" style="display:block;width:100%;max-width:540px;border-radius:8px;margin:0 auto 25px;">' +
  '<table cellpadding="0" cellspacing="0" width="100%"><tr><td align="center">' +
  '<a href="https://brownsenseimaging.com/#contact" style="display:inline-block;padding:16px 36px;background:#d4a017;color:#1a1a1a;font-size:15px;font-weight:bold;text-decoration:none;letter-spacing:1px;border-radius:5px;">Schedule a Free Consultation</a>' +
  '</td></tr></table>' +
  '<p style="font-size:15px;line-height:1.7;margin:25px 0 0;">Looking forward to being part of your celebration!</p>' +
  '<p style="font-size:15px;margin:10px 0 0;color:#d4a017;font-weight:bold;">— The Brownsense Imaging Team</p>' +
  '</td></tr>' +
  '<tr><td style="background:#0a0a0a;padding:20px 30px;text-align:center;border-top:1px solid #d4a017;">' +
  '<p style="margin:0;color:#888;font-size:12px;">Brownsense Imaging · Detroit Metro Area</p>' +
  '<p style="margin:5px 0 0;"><a href="https://brownsenseimaging.com" style="color:#d4a017;font-size:12px;text-decoration:none;">brownsenseimaging.com</a></p>' +
  '</td></tr>' +
  '</table></td></tr></table></body></html>';
}


// ============================================================
// BRANDED INTRO EMAIL - PLAIN TEXT VERSION
// ============================================================
function buildIntroEmailText(firstName, reunionName, eventYear) {
  return "Hello " + firstName + ",\n\n" +
    "We're thrilled to connect with you about the " + eventYear + " " + reunionName + "!\n\n" +
    "At Brownsense Imaging, we specialize in making Detroit-area family reunions truly unforgettable — " +
    "from professional photography to custom reunion t-shirts and a personalized reunion website " +
    "your whole family can cherish.\n\n" +
    "We'd love to learn more about your vision and show you how we can bring it to life.\n\n" +
    "Schedule a free consultation: https://brownsenseimaging.com/#contact\n\n" +
    "Looking forward to being part of your celebration!\n\n" +
    "— The Brownsense Imaging Team\n" +
    "brownsenseimaging.com";
}


// ============================================================
// BACKFILL - STEP 1: Build the queue of leads missing a design
// Run once to seed the queue. Safe to re-run if you want to
// refresh it (it overwrites the saved queue).
// ============================================================
function buildBackfillQueue() {
  var token = getOracleToken();
  if (!token) {
    Logger.log("buildBackfillQueue: could not get Oracle token, aborting.");
    return;
  }

  var allLeads   = getAllOracleRecords(ORACLE_LEADS_URL, token);
  var allDesigns = getAllOracleRecords(ORACLE_DESIGN_URL, token);

  var leadIdsWithDesigns = {};
  for (var d = 0; d < allDesigns.length; d++) {
    leadIdsWithDesigns[allDesigns[d].lead_id] = true;
  }

  var queue = [];
  for (var i = 0; i < allLeads.length; i++) {
    var lead = allLeads[i];
    if (!leadIdsWithDesigns[lead.lead_id]) {
      queue.push({
        lead_id:               lead.lead_id,
        customer_id:           lead.customer_id || null,
        reunion_name:          lead.reunion_name || "Your Family Reunion",
        reunion_date:          lead.reunion_date || "",
        preferred_shirt_color: lead.preferred_shirt_color || null,
        preferred_print_color: lead.preferred_print_color || null
      });
    }
  }

  PropertiesService.getScriptProperties().setProperty(BACKFILL_QUEUE_KEY, JSON.stringify(queue));
  Logger.log("Backfill queue built: " + queue.length + " leads missing a design, out of " + allLeads.length + " total leads.");
}


// ============================================================
// BACKFILL - STEP 2: Process one batch from the queue
// Run repeatedly (manually or via a temporary time trigger every
// 5-10 min) until the log says "Backfill complete."
// Each lead gets a rotated template, so styles/colors vary.
// ============================================================
function backfillMissingDesigns() {
  var lock = LockService.getScriptLock();
  var gotLock = lock.tryLock(1000);

  if (!gotLock) {
    Logger.log("Another run is already in progress — skipping this trigger fire.");
    return;
  }

  try {
    var props = PropertiesService.getScriptProperties();
    var queueRaw = props.getProperty(BACKFILL_QUEUE_KEY);

    if (!queueRaw) {
      Logger.log("No backfill queue found. Run buildBackfillQueue() first.");
      return;
    }

    var queue = JSON.parse(queueRaw);

    if (queue.length === 0) {
      Logger.log("Backfill complete. No leads remaining in the queue.");
      return;
    }

    var token = getOracleToken();
    if (!token) {
      Logger.log("backfillMissingDesigns: could not get Oracle token, aborting this run.");
      return;
    }

    var templates = getActiveDesignTemplates(token);
    if (templates.length === 0) {
      Logger.log("No active design templates found — cannot proceed.");
      return;
    }

    var batch = queue.splice(0, BACKFILL_BATCH_SIZE);
    Logger.log("Processing batch of " + batch.length + " leads. " + queue.length + " will remain after this run.");

    for (var i = 0; i < batch.length; i++) {
      var lead = batch[i];
      var picked = pickTemplateAndBuildPrompt(lead, templates, token);

      Logger.log("Generating design for lead_id " + lead.lead_id + " (" + lead.reunion_name + ") using template: " + picked.template_name + "...");

      var result = generateDesignForLead(lead.lead_id, picked.template_id, picked.prompt, lead.reunion_name);

      if (result) {
        Logger.log("  -> Success: " + result);
      } else {
        Logger.log("  -> FAILED for lead_id " + lead.lead_id + " — check the OpenAI/ImgBB/Oracle error logged above.");
      }
    }

    props.setProperty(BACKFILL_QUEUE_KEY, JSON.stringify(queue));

    if (queue.length === 0) {
      Logger.log("Backfill complete after this run! All leads processed.");
    } else {
      Logger.log(queue.length + " leads still remaining — run backfillMissingDesigns() again to continue.");
    }
  } finally {
    lock.releaseLock();
  }
}


// ============================================================
// UTILITY - Clear out bad backfill data before restarting
// Deletes design_assets rows tagged with a specific template_id
// range or notes pattern, in case earlier (identical) designs
// need to be wiped before regenerating with proper variety.
// Run manually, ONE TIME, only if you need to clear prior bad runs.
// ============================================================
function deleteDesignAssetsByLeadIds(leadIdArray) {
  var token = getOracleToken();
  if (!token) {
    Logger.log("deleteDesignAssetsByLeadIds: could not get Oracle token.");
    return;
  }

  var allDesigns = getAllOracleRecords(ORACLE_DESIGN_URL, token);

  for (var i = 0; i < allDesigns.length; i++) {
    var row = allDesigns[i];
    if (leadIdArray.indexOf(row.lead_id) !== -1) {
      var options = {
        method: "delete",
        headers: { "Authorization": "Bearer " + token },
        muteHttpExceptions: true
      };
      var response = UrlFetchApp.fetch(ORACLE_DESIGN_URL + row.asset_id, options);
      Logger.log("Deleted asset_id " + row.asset_id + " (lead_id " + row.lead_id + "): status " + response.getResponseCode());
    }
  }
}

// ============================================================
// PDF LEAD ATTACHMENT PARSING (Visit Detroit CVB)
// Visit Detroit's CRM can't put contact details in the email body,
// but they attach a structured PDF with an "Event Contact" section
// containing the real customer's name/phone/email. This converts
// that PDF to text via the Drive API's OCR conversion.
// ============================================================

function extractPdfText_(blob) {
  var fileMetadata = {
    name: "temp_lead_pdf_parse",
    mimeType: MimeType.GOOGLE_DOCS
  };

  var convertedFile = Drive.Files.create(fileMetadata, blob, { ocr: true });
  var doc = DocumentApp.openById(convertedFile.id);
  var text = doc.getBody().getText();

  // Clean up - no need to leave a converted copy sitting in Drive
  Drive.Files.remove(convertedFile.id);

  return text;
}

// ============================================================
// PDF LEAD ATTACHMENT PARSING (Visit Detroit CVB) - HARDENED
// Visit Detroit's lead PDF is laid out in two columns: the real
// customer's "Event Contact" info on the left, and Visit Detroit's
// own rep info (sales manager, etc.) on the right. Google Drive's
// OCR conversion doesn't reliably preserve column order - it can
// interleave both columns line-by-line, which broke an earlier
// version of this function that tried to grab everything between
// two column labels positionally.
//
// This version doesn't depend on column order at all. It scans the
// WHOLE document for emails/phones and filters out anything that's
// clearly Visit Detroit's own rep info, rather than trusting a
// positional slice of the text.
// ============================================================

function parseLeadPdfText_(text) {
  var info = {
    leadId: "",
    accountName: "",
    eventName: "",
    contactName: "",
    contactEmail: "",
    contactPhone: "",
    fixedDateStart: "",
    fixedDateEnd: ""
  };

  var leadIdMatch = text.match(/Lead ID:\s*(\d+)/);
  if (leadIdMatch) info.leadId = leadIdMatch[1];

  var accountMatch = text.match(/Account Name:\s*(.+?)\s*Name of Event:/);
  if (accountMatch) info.accountName = accountMatch[1].trim();

  var eventMatch = text.match(/Name of Event:\s*(.+?)\s*Event Contact:/);
  if (eventMatch) info.eventName = eventMatch[1].trim();

  // ---- EMAIL: scan the WHOLE document, not just a positional slice ----
  // Visit Detroit reps always send from/list a @visitdetroit.com address.
  // The customer's real email is reliably the only OTHER domain present
  // anywhere in the PDF, so filtering by domain is far more robust than
  // trusting column order.
  var allEmailMatches = text.match(/[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g) || [];
  var customerEmails = allEmailMatches.filter(function(email) {
    return email.toLowerCase().indexOf("visitdetroit.com") === -1;
  });
  if (customerEmails.length > 0) {
    info.contactEmail = customerEmails[0];
  }

  // ---- PHONE: exclude any phone number sitting on the same line as ----
  // a visitdetroit.com email (that's the rep's own phone/fax).
  var lines = text.split("\n");
  var repLineIndexes = {};
  lines.forEach(function(line, idx) {
    if (/visitdetroit\.com/i.test(line)) repLineIndexes[idx] = true;
  });

  var phoneRegex = /(\d{3}[\s\-.]?\d{3}[\s\-.]?\d{4})/;
  var foundPhone = "";
  for (var li = 0; li < lines.length; li++) {
    var m = lines[li].match(phoneRegex);
    if (m && !repLineIndexes[li]) {
      // Also skip if this line literally says "Fax:" - reps often
      // list phone AND fax back to back near their email.
      if (!/fax:/i.test(lines[li])) {
        foundPhone = m[1];
        break;
      }
    }
  }
  if (foundPhone) info.contactPhone = foundPhone;

  // ---- CONTACT NAME ----
  // Best-effort: look for the line immediately following "Event Contact:"
  // label itself (handles both same-line and next-line placement).
  // This is a bonus/override only - extractLeadInfo() already pulls the
  // planner's name reliably from the email subject line's parentheses,
  // so a miss here is no longer fatal to the lead the way a missing
  // email is.
  var contactLabelMatch = text.match(/Event Contact:\s*([^\n]*)/);
  if (contactLabelMatch) {
    var afterLabel = contactLabelMatch[1].trim();
    if (afterLabel && !/visitdetroit\.com/i.test(afterLabel)) {
      info.contactName = afterLabel;
    }
  }

  var datesMatch = text.match(/Fixed\s+Dates[\s\S]*?(\d{1,2}\/\d{1,2}\/\d{4})\s*-\s*(\d{1,2}\/\d{1,2}\/\d{4})/);
  if (datesMatch) {
    info.fixedDateStart = datesMatch[1];
    info.fixedDateEnd = datesMatch[2];
  } else {
    // Fallback: this PDF format also has an "Event Dates" row.
    var eventDatesMatch = text.match(/Event Dates\s*[\s\S]*?(\d{1,2}\/\d{1,2}\/\d{4})\s*-\s*(\d{1,2}\/\d{1,2}\/\d{4})/);
    if (eventDatesMatch) {
      info.fixedDateStart = eventDatesMatch[1];
      info.fixedDateEnd = eventDatesMatch[2];
    }
  }

  return info;
}

// ============================================================
// PDF PARSE FAILURE ALERT - fires when a Visit Detroit PDF was
// attached but we couldn't pull a usable contact email from it.
// Previously this case died silently as "NO EMAIL PROVIDED" with
// the message just getting starred and skipped forever. Now it
// gets flagged loudly so it can be entered manually the same day.
// ============================================================
function sendPdfParseFailureAlert_(leadInfo, rawSubject, errorDetail) {
  var alertMsg = "PDF PARSE FAILED - Manual entry needed!\n\n" +
    "Subject: " + rawSubject + "\n" +
    "Reunion: " + (leadInfo.reunionName || "Unknown") + "\n" +
    "Planner (from subject line): " + (leadInfo.plannerName || "Unknown") + "\n" +
    "Year: " + (leadInfo.eventYear || "Unknown") + "\n\n" +
    "A PDF attachment was found but the contact email couldn't be extracted.\n" +
    "Error detail: " + errorDetail + "\n\n" +
    "Open the PDF attachment manually and enter this lead via leads.html.\n" +
    "Log in to your CVB portal to view the original lead.";

  try {
    GmailApp.sendEmail(MY_PHONE_SMS, "URGENT: Lead PDF Parse Failed", alertMsg);
  } catch (e) {
    Logger.log("PDF parse failure SMS alert failed: " + e.toString());
  }

  try {
    GmailApp.sendEmail(BCC_EMAIL, "URGENT: PDF Parse Failed - " + (leadInfo.reunionName || "Unknown Lead"), alertMsg);
  } catch (e) {
    Logger.log("PDF parse failure email alert failed: " + e.toString());
  }

  Logger.log("PDF parse failure alert sent for: " + rawSubject);
}
