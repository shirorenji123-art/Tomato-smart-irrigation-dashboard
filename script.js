/**
 * Tomato Smart Irrigation API
 * Google Apps Script backend for:
 * - Serving the dashboard HTML
 * - Webapp config reading + editing
 * - ESP32 config reading + command execution
 * - Webapp data fetch (?action=getData)
 * - Config update POST (type: config_update)
 * - Command POST (type: command)
 *
 * Sheet tabs expected:
 *   Config    — setting_name | setting_value | unit | data_type | editable | description
 *   Logs_5mins — record_id | timestamp | device_id | plot_id | crop_stage | temperature_C | humidity_percent | ...
 *   Commands — pending_command | issued_at
 */

const SHEETS = {
  CONFIG: "Config",
  LOGS:   "Logs_5mins",
  COMMANDS: "Commands",
};

const DEFAULT_OWNER_PASSWORD = "owner123";
const DEFAULT_ESP32_TOKEN    = "esp32demo123";

// Column order in Logs_5mins (0-based). Matches your header row.
const LOG_COLS = {
  record_id:                    0,
  timestamp:                    1,
  device_id:                    2,
  plot_id:                      3,
  crop_stage:                   4,
  temperature_C:                5,
  humidity_percent:             6,
  wind_speed_kmh:               7,
  pressure_hPa:                 8,
  solar_radiance_Wm2:           9,
  soil_moisture_percent:        10,
  rainfall_mm:                  11,
  et0_mm:                       12,
  etc_mm:                       13,
  net_water_loss_mm:            14,
  previous_solid_state_mm:      15,
  solid_state_before_irrigation_mm: 16,
  solid_state_after_irrigation_mm:  17,
  trigger:                      18,
  decision:                     19,
  irrigation_duration_sec:      20,
  irrigation_volume_L:          21,
  irrigation_applied_mm:        22,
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
        .createHtmlOutputFromFile("index (1)")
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
// ─────────────────────────────────────────────────────────────
function doPost(e) {
  try {
    const body   = parsePostBody(e);
    const type   = body.type   || "";
    const action = body.action || "";

    // ── Config update from webapp (saveConfig) ──
    if (type === "config_update") {
      const configObj = {};
      (body.updates || []).forEach(function(u) {
        configObj[u.key] = u.value;
      });

      // Map webapp keys → sheet setting_name
      const keyMap = {
        soil_threshold:     "soil_moisture_percent",
        net_loss_threshold: "net_water_loss_mm",
        max_irrigation_sec: "max_irrigation_sec",
        kc_value:           "kc_value",
        flow_rate_lpm:      "flow_rate_lpm",
        plot_area_m2:       "plot_area_m2",
        system_mode:        "system_mode",
        manual_pump_secs:   "manual_pump_secs",
        manual_status:      "manual_status",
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

    // ── Command from webapp ──
    // { type: "command", command: "START_PUMP"|"STOP_PUMP"|"SYNC_CONFIG"|"SET_MANUAL_MODE"|"SET_AUTO_MODE" }
    if (type === "command") {
      const cmd = String(body.command || "").toUpperCase();
      const allowed = ["START_PUMP", "STOP_PUMP", "SYNC_CONFIG", "SET_MANUAL_MODE", "SET_AUTO_MODE"];
      if (!allowed.includes(cmd)) {
        return outputResponse({ status: "error", message: "Unknown command: " + cmd });
      }
      
      // Handle manual/auto mode commands
      if (cmd === "SET_MANUAL_MODE") {
        const manualSecs = body.manual_pump_secs || 30;
        updateConfigValues({
          "system_mode": "MANUAL",
          "manual_status": "ON",
          "manual_pump_secs": Number(manualSecs),
        });
      } else if (cmd === "SET_AUTO_MODE") {
        updateConfigValues({
          "system_mode": "AUTO",
          "manual_status": "OFF",
        });
      }
      
      writeCommand(cmd);
      return outputResponse({
        status:  "ok",
        message: cmd + " written to sheet — ESP32 will pick it up on next poll",
        timestamp: new Date().toISOString(),
      });
    }

    // ── Legacy updateConfig ──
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
      // Return as array matching LOG_COLS indices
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
    return [];
  }
}

// ─────────────────────────────────────────────────────────────
// COMMAND — writes a command cell for ESP32 to poll
// ─────────────────────────────────────────────────────────────
function writeCommand(cmd) {
  try {
    const ss    = SpreadsheetApp.getActiveSpreadsheet();
    let sheet   = ss.getSheetByName(SHEETS.COMMANDS);
    if (!sheet) {
      sheet = ss.insertSheet(SHEETS.COMMANDS);
      sheet.getRange("A1").setValue("pending_command");
      sheet.getRange("B1").setValue("issued_at");
    }
    sheet.getRange("A2").setValue(cmd);
    sheet.getRange("B2").setValue(new Date());
    SpreadsheetApp.flush();
  } catch (err) {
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
    if (/duration|interval|flow_rate|threshold|kc|secs/.test(settingName) && n < 0) throw new Error(settingName + " cannot be negative");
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
  if (settingName === "manual_status") {
    const upper = text.toUpperCase();
    if (!["ON","OFF"].includes(upper)) throw new Error("manual_status must be ON or OFF");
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
  return text === "TRUE" || text === "YES" || text === "1" || text === "ON";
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
