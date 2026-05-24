/**
 * Tomato Smart Irrigation API
 * Google Apps Script backend for:
 * - Serving the dashboard HTML (index.html)
 * - Webapp config reading + editing
 * - ESP32 config reading
 * - Webapp data fetch (?action=getData)
 * - Config update POST (type: config_update)
 * - Command POST (type: command)
 *
 * Sheet tabs expected:
 *   Config    — setting_name | setting_value | unit | data_type | editable | description
 *   Logs_5mins — timestamp | temp | humidity | pressure | soil | rainfall | et0 | etc | nwl | decision | ...
 */

const SHEETS = {
  CONFIG: "Config",
  LOGS:   "Logs_5mins",
};

const DEFAULT_OWNER_PASSWORD = "owner123";
const DEFAULT_ESP32_TOKEN    = "esp32demo123";

// Column order in Logs_5mins (0-based). Adjust if your sheet differs.
// A=record_id B=timestamp C=? D=? E=? F=temp G=humidity H=? I=pressure J=? K=soil L=rainfall M=et0 N=etc O=nwl P=? Q=? R=? S=trigger T=decision U=duration_sec V=? W=irrig_mm
const LOG_COLS = {
  timestamp:    1,
  temp:         5,
  humidity:     6,
  pressure:     8,
  soil:         10,
  rainfall:     11,
  et0:          12,
  etc:          13,
  nwl:          14,
  trigger:      18,
  decision:     19,
  duration_sec: 20,
  irrig_mm:     22,
};

// ─────────────────────────────────────────────────────────────
// SETUP
// ─────────────────────────────────────────────────────────────
function setupDemoSecrets() {
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty("OWNER_PASSWORD")) props.setProperty("OWNER_PASSWORD", DEFAULT_OWNER_PASSWORD);
  if (!props.getProperty("ESP32_TOKEN"))    props.setProperty("ESP32_TOKEN",    DEFAULT_ESP32_TOKEN);
  return "Demo secrets created. OWNER_PASSWORD=owner123, ESP32_TOKEN=esp32demo123";
}

// ─────────────────────────────────────────────────────────────
// doGet — serves the dashboard HTML or JSON endpoints
// ─────────────────────────────────────────────────────────────
function doGet(e) {
  try {
    const params = e && e.parameter ? e.parameter : {};
    const action = params.action || "";

    // No action param → serve the dashboard UI
    if (!action) {
      return HtmlService
        .createHtmlOutputFromFile("index")
        .setTitle("Tomato Smart Irrigation Dashboard")
        .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
    }

    if (action === "health") {
      return outputResponse({
        success: true,
        message: "Tomato Smart Irrigation API is running",
        timestamp: new Date().toISOString(),
      }, params.callback);
    }

    // Webapp fetches sensor logs + config in one call
    if (action === "getData") {
      const data   = getLogsPayload();
      const cfg    = getConfigPayload();
      return outputResponse({
        status: "ok",
        data:   data,
        config: cfg.config,
        timestamp: new Date().toISOString(),
      }, params.callback);
    }

    if (action === "getConfig") {
      const result = getConfigPayload();
      return outputResponse({
        success: true,
        role:    "viewer",
        config:  result.config,
        rows:    result.rows,
        timestamp: new Date().toISOString(),
      }, params.callback);
    }

    if (action === "getEspConfig") {
      const token = params.token || "";
      if (!isValidEsp32Token(token)) {
        return outputResponse({ success: false, error: "Invalid ESP32 token" }, params.callback);
      }
      const result = getConfigPayload();
      return outputResponse({
        success: true,
        role:    "esp32",
        config:  result.config,
        timestamp: new Date().toISOString(),
      }, params.callback);
    }

    return outputResponse({ success: false, error: "Unknown GET action: " + action }, params.callback);

  } catch (error) {
    return outputResponse({ success: false, error: error.message });
  }
}

// ─────────────────────────────────────────────────────────────
// doPost — handles config_update and command POSTs from webapp
// Also handles legacy updateConfig action for compatibility
// ─────────────────────────────────────────────────────────────
function doPost(e) {
  try {
    const body   = parsePostBody(e);
    const type   = body.type   || "";   // webapp uses "type"
    const action = body.action || "";   // legacy uses "action"

    // ── Config update from webapp (saveConfig) ──
    // Webapp sends: { type: "config_update", updates: [{key, value}, ...] }
    if (type === "config_update") {
      // Convert [{key, value}] array into a flat object
      const configObj = {};
      (body.updates || []).forEach(function(u) {
        configObj[u.key] = u.value;
      });

      // Map webapp keys → sheet setting_name (add more mappings if your sheet uses different names)
      const keyMap = {
        soil_threshold:     "soil_moisture_threshold_percent",
        net_loss_threshold: "net_water_loss_threshold_mm",
        max_irrigation_sec: "irrigation_duration_sec",
        kc_value:           "kc_value",
        flow_rate_lpm:      "flow_rate_lpm",
        plot_area_m2:       "plot_area_m2",
        system_mode:        "system_mode",
      };

      const mappedConfig = {};
      Object.keys(configObj).forEach(function(k) {
        const sheetKey = keyMap[k] || k;
        mappedConfig[sheetKey] = configObj[k];
      });

      const updated = updateConfigValues(mappedConfig);
      return outputResponse({
        status:  "success",
        updated: (body.updates || []).length,
        config:  updated.config,
        timestamp: new Date().toISOString(),
      });
    }

    // ── Command from webapp (sendCommand) ──
    // Webapp sends: { type: "command", command: "START_PUMP"|"STOP_PUMP"|"SYNC_CONFIG" }
    if (type === "command") {
      const cmd = String(body.command || "").toUpperCase();
      const allowed = ["START_PUMP", "STOP_PUMP", "SYNC_CONFIG"];
      if (!allowed.includes(cmd)) {
        return outputResponse({ status: "error", message: "Unknown command: " + cmd });
      }
      writeCommand(cmd);
      return outputResponse({
        status:  "ok",
        message: cmd + " written to sheet — ESP32 will pick it up on next poll",
        timestamp: new Date().toISOString(),
      });
    }

    // ── Legacy updateConfig (owner password flow) ──
    if (action === "updateConfig") {
      if (!isValidOwnerPassword(body.ownerPassword || "")) {
        return outputResponse({ success: false, error: "Invalid owner password" });
      }
      if (!body.config || typeof body.config !== "object") {
        return outputResponse({ success: false, error: "Missing config object" });
      }
      const updated = updateConfigValues(body.config);
      return outputResponse({
        success: true,
        message: "Config updated successfully",
        config:  updated.config,
        rows:    updated.rows,
        timestamp: new Date().toISOString(),
      });
    }

    return outputResponse({ success: false, error: "Unknown POST body (no type or action)" });

  } catch (error) {
    return outputResponse({ success: false, error: error.message });
  }
}

// ─────────────────────────────────────────────────────────────
// LOGS — reads Logs_5mins and returns array of arrays for webapp
// ─────────────────────────────────────────────────────────────
function getLogsPayload() {
  try {
    const sheet = getSheetOrThrow(SHEETS.LOGS);
    const values = sheet.getDataRange().getValues();
    if (values.length < 2) return [];

    // Skip header row (row 0), return last 100 rows max
    const dataRows = values.slice(1);
    const last100  = dataRows.slice(-100);

    return last100.map(function(row) {
      // Return as array matching LOG_COLS indices so webapp COL mapping works
      // We pad short rows with empty strings to avoid index errors
      const out = [];
      const maxCol = Math.max.apply(null, Object.values(LOG_COLS));
      for (let i = 0; i <= maxCol; i++) {
        const v = row[i];
        if (v instanceof Date) {
          out.push(v.toLocaleString("en-PH"));
        } else {
          out.push(v !== undefined && v !== null ? v : "");
        }
      }
      return out;
    });
  } catch (err) {
    // If Logs tab doesn't exist yet, return empty gracefully
    return [];
  }
}

// ─────────────────────────────────────────────────────────────
// COMMAND — writes a command cell for ESP32 to poll
// Expects a "Commands" tab with a single cell A1 for the pending command.
// If you use a different mechanism, adjust this function.
// ─────────────────────────────────────────────────────────────
function writeCommand(cmd) {
  try {
    const ss    = SpreadsheetApp.getActiveSpreadsheet();
    let sheet   = ss.getSheetByName("Commands");
    if (!sheet) {
      sheet = ss.insertSheet("Commands");
      sheet.getRange("A1").setValue("pending_command");
      sheet.getRange("B1").setValue("issued_at");
    }
    sheet.getRange("A2").setValue(cmd);
    sheet.getRange("B2").setValue(new Date());
    SpreadsheetApp.flush();
  } catch (err) {
    // Non-fatal — log it but don't break the response
    console.error("writeCommand error:", err.message);
  }
}

// ─────────────────────────────────────────────────────────────
// CONFIG — read
// ─────────────────────────────────────────────────────────────
function getConfigPayload() {
  const sheet  = getSheetOrThrow(SHEETS.CONFIG);
  const values = sheet.getDataRange().getValues();

  if (values.length < 2) return { config: {}, rows: [] };

  const headerMap = getHeaderMap(values[0]);
  requireHeaders(headerMap, ["setting_name", "setting_value", "unit", "data_type", "editable", "description"]);

  const rows   = [];
  const config = {};

  for (let i = 1; i < values.length; i++) {
    const row         = values[i];
    const settingName = String(row[headerMap.setting_name] || "").trim();
    if (!settingName) continue;

    const dataType       = String(row[headerMap.data_type] || "string").trim().toLowerCase();
    const rawValue       = row[headerMap.setting_value];
    const convertedValue = convertValue(rawValue, dataType);
    const editable       = toBoolean(row[headerMap.editable]);

    rows.push({
      setting_name:  settingName,
      setting_value: convertedValue,
      unit:          String(row[headerMap.unit]        || ""),
      data_type:     dataType,
      editable:      editable,
      description:   String(row[headerMap.description] || ""),
    });
    config[settingName] = convertedValue;
  }

  return { config, rows };
}

// ─────────────────────────────────────────────────────────────
// CONFIG — write
// ─────────────────────────────────────────────────────────────
function updateConfigValues(newConfig) {
  const sheet  = getSheetOrThrow(SHEETS.CONFIG);
  const range  = sheet.getDataRange();
  const values = range.getValues();

  if (values.length < 2) throw new Error("Config sheet has no settings to update");

  const headerMap = getHeaderMap(values[0]);
  requireHeaders(headerMap, ["setting_name", "setting_value", "data_type", "editable"]);

  let currentVersion    = 1;
  let versionRowNumber  = null;
  let updatedAtRowNumber = null;

  for (let i = 1; i < values.length; i++) {
    const settingName  = String(values[i][headerMap.setting_name]  || "").trim();
    const currentValue = values[i][headerMap.setting_value];
    const dataType     = String(values[i][headerMap.data_type]     || "string").trim().toLowerCase();
    const editable     = toBoolean(values[i][headerMap.editable]);
    const rowNumber    = i + 1;

    if (settingName === "config_version") {
      currentVersion   = Number(currentValue) || 1;
      versionRowNumber = rowNumber;
    }
    if (settingName === "updated_at") updatedAtRowNumber = rowNumber;
    if (!editable) continue;
    if (!(settingName in newConfig)) continue;

    const cleanedValue = validateAndFormatValue(settingName, newConfig[settingName], dataType);
    sheet.getRange(rowNumber, headerMap.setting_value + 1).setValue(cleanedValue);
  }

  if (versionRowNumber)  sheet.getRange(versionRowNumber,  headerMap.setting_value + 1).setValue(currentVersion + 1);
  if (updatedAtRowNumber) sheet.getRange(updatedAtRowNumber, headerMap.setting_value + 1).setValue(new Date());

  SpreadsheetApp.flush();
  return getConfigPayload();
}

// ─────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────
function parsePostBody(e) {
  if (!e || !e.postData || !e.postData.contents) throw new Error("No POST body received");
  return JSON.parse(e.postData.contents);
}

function validateAndFormatValue(settingName, value, dataType) {
  if (dataType === "number") {
    const n = Number(value);
    if (isNaN(n)) throw new Error(settingName + " must be a number");
    if (settingName.includes("percent") && (n < 0 || n > 100)) throw new Error(settingName + " must be 0–100");
    if (/duration|interval|flow_rate|threshold|kc/.test(settingName) && n < 0) throw new Error(settingName + " cannot be negative");
    return n;
  }
  if (dataType === "boolean") {
    if (value === true  || String(value).toUpperCase() === "TRUE")  return "TRUE";
    if (value === false || String(value).toUpperCase() === "FALSE") return "FALSE";
    throw new Error(settingName + " must be TRUE or FALSE");
  }
  const text = String(value).trim();
  if (settingName === "system_mode") {
    const upper = text.toUpperCase();
    if (!["AUTO","MANUAL"].includes(upper)) throw new Error("system_mode must be AUTO or MANUAL");
    return upper;
  }
  if (settingName === "hybrid_logic_mode") {
    const upper = text.toUpperCase();
    if (!["EITHER_TRIGGER","BOTH_REQUIRED","WEIGHTED"].includes(upper)) throw new Error("hybrid_logic_mode must be EITHER_TRIGGER, BOTH_REQUIRED, or WEIGHTED");
    return upper;
  }
  return text;
}

function convertValue(value, dataType) {
  if (dataType === "number") { const n = Number(value); return isNaN(n) ? 0 : n; }
  if (dataType === "boolean") return toBoolean(value);
  if (Object.prototype.toString.call(value) === "[object Date]") return value.toISOString();
  return value;
}

function toBoolean(value) {
  if (value === true)  return true;
  if (value === false) return false;
  const text = String(value).trim().toUpperCase();
  return text === "TRUE" || text === "YES" || text === "1";
}

function getHeaderMap(headerRow) {
  const map = {};
  for (let i = 0; i < headerRow.length; i++) {
    const key = String(headerRow[i] || "").trim();
    if (key) map[key] = i;
  }
  return map;
}

function requireHeaders(headerMap, headers) {
  const missing = headers.filter(h => !(h in headerMap));
  if (missing.length) throw new Error("Missing required headers: " + missing.join(", "));
}

function getSheetOrThrow(sheetName) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sheetName);
  if (!sheet) throw new Error("Sheet not found: " + sheetName);
  return sheet;
}

function isValidOwnerPassword(password) {
  return String(password) === String(getSecret("OWNER_PASSWORD", DEFAULT_OWNER_PASSWORD));
}

function isValidEsp32Token(token) {
  return String(token) === String(getSecret("ESP32_TOKEN", DEFAULT_ESP32_TOKEN));
}

function getSecret(key, fallback) {
  return PropertiesService.getScriptProperties().getProperty(key) || fallback;
}

function outputResponse(data, callback) {
  const json = JSON.stringify(data);
  if (callback) {
    const safe = String(callback).replace(/[^a-zA-Z0-9_.$]/g, "");
    return ContentService.createTextOutput(safe + "(" + json + ");").setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(json).setMimeType(ContentService.MimeType.JSON);
}
