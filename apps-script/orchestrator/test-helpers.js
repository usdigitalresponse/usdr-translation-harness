// Manual test functions — run from the Apps Script Editor via Run > [function name].
// These verify configuration, Drive/Sheet access, and the full watcher flow
// using a stub instead of the real Extract endpoint.
//
// Run testAll() to execute all checks in order, or run each function individually.

function testAll() {
  Logger.log("=== 1/4: Config ===");
  testConfig();
  Logger.log("");

  Logger.log("=== 2/4: Folder Access ===");
  testFolderAccess();
  Logger.log("");

  Logger.log("=== 3/4: Processing Log ===");
  testProcessingLog();
  Logger.log("");

  Logger.log("=== 4/4: Watch with Stub ===");
  testWatchWithStub();
  Logger.log("");

  Logger.log("=== All checks complete ===");
}

function testConfig() {
  try {
    var config = getConfig();
    Logger.log("Config OK:");
    Logger.log("  EXTRACT_URL: %s", config.EXTRACT_URL);
    Logger.log("  PLAIN_LANGUAGE_EVAL_URL: %s", config.PLAIN_LANGUAGE_EVAL_URL);
    Logger.log("  PROCESSING_LOG_SHEET_ID: %s", config.PROCESSING_LOG_SHEET_ID);
    Logger.log("  ROUTING_SHEET_ID: %s", config.ROUTING_SHEET_ID || "(not set: watching INPUT_FOLDER_ID only)");
  } catch (e) {
    Logger.log("Config ERROR: %s", e.message);
  }

  var props = PropertiesService.getScriptProperties();
  Logger.log("  %s: %s", LEGACY_INPUT_FOLDER_KEY, props.getProperty(LEGACY_INPUT_FOLDER_KEY) || "(not set)");
}

/**
 * Check a routing sheet before turning routing on: lists the routes it
 * resolves to (with the name of every linked folder, doc and glossary, as you
 * can see them) and every problem, without sending anything.
 * Checks, in order: the sheetId argument, the ROUTING_SHEET_ID_TO_TEST Script
 * Property (set it to test a sheet from the Run button without turning
 * routing on), then ROUTING_SHEET_ID.
 * Run from the editor: select testRouting, Run, then View > Logs.
 */
function testRouting(sheetId) {
  var props = PropertiesService.getScriptProperties();
  var id = sheetId || props.getProperty("ROUTING_SHEET_ID_TO_TEST") || props.getProperty("ROUTING_SHEET_ID");
  if (!id) {
    Logger.log("No routing sheet: set ROUTING_SHEET_ID_TO_TEST (or ROUTING_SHEET_ID), or call testRouting(\"<sheet ID>\")");
    return;
  }
  Logger.log("Checking routing sheet %s", id);
  var parsed;
  try {
    parsed = loadRoutes_(id);
  } catch (e) {
    Logger.log("Routing sheet can't be used (routing would fail every run): %s", e.message);
    return;
  }
  Logger.log("%s route(s):", String(parsed.routes.length));
  // Names, not just IDs, so a wrong link stands out ("why is FAMLI using the rubric?")
  var nameOf = function (open, id) {
    try { return open(id).getName(); } catch (e) { return "NOT READABLE (" + e.message + ")"; }
  };
  var folder = function (id) { return DriveApp.getFolderById(id); };
  var file = function (id) { return DriveApp.getFileById(id); };
  var DEFAULT = "(the service's default)";
  var docName = function (docRef) { return docRef ? nameOf(file, docRef.docId) : DEFAULT; };
  var glossaryName = function (glossary) {
    if (glossary === NO_GLOSSARY) return "none (N/A)";
    if (!glossary) return DEFAULT;
    return nameOf(file, glossary.sheetId) + " (tabs: " + (glossary.tabs.join(", ") || "first tab") + ")";
  };
  var warningCount = 0;
  parsed.routes.forEach(function (route) {
    Logger.log("  %s (statutes %s)", route.path, route.statutes === null ? DEFAULT : route.statutes ? "YES" : "NO");
    Logger.log("    input folder: %s", nameOf(folder, route.inputFolderId));
    Logger.log("    output folder: %s", route.outputFolderId ? nameOf(folder, route.outputFolderId) : DEFAULT);
    Logger.log("    extraction prompt: %s", docName(route.extractionPrompt));
    Logger.log("    translation prompt: %s", docName(route.translationPrompt));
    Logger.log("    rubric: %s", docName(route.rubric));
    Logger.log("    glossary: %s", glossaryName(route.glossary));
    route.warnings.forEach(function (w) { Logger.log("    WARNING: %s", w); });
    warningCount += route.warnings.length;
  });
  parsed.rowProblems.forEach(function (p) {
    Logger.log("PROBLEM (row not watched until fixed) row %s (%s): %s", p.rowNumber, p.path, p.messages.join("; "));
  });
  var defaultFolderId = props.getProperty(LEGACY_INPUT_FOLDER_KEY);
  if (defaultFolderId) {
    var routed = parsed.routes.concat(parsed.rowProblems).some(function (r) { return r.inputFolderId === defaultFolderId; });
    Logger.log("Default folder (%s): %s, %s", LEGACY_INPUT_FOLDER_KEY, nameOf(folder, defaultFolderId),
      routed ? "used by a routing row (that row's settings apply)" : "watched as the catch-all, with default settings");
  }
  if (!parsed.rowProblems.length && !warningCount) Logger.log("No problems or warnings found.");
}

function testFolderAccess() {
  var sources = getInputSources_(getConfig());
  if (!sources.length) Logger.log("  No folders to watch");
  sources.forEach(function(source) {
    try {
      var folder = DriveApp.getFolderById(source.folderId);
      Logger.log("  %s: %s%s", source.label, folder.getName(), source.problems.length ? " (ROUTING PROBLEM: files wait)" : "");
      var allFiles = getInputFiles(folder);
      for (var i = 0; i < allFiles.length; i++) {
        var file = allFiles[i];
        Logger.log("    File: %s (id: %s, type: %s, size: %s bytes)", file.getName(), file.getId(), file.getMimeType(), file.getSize());
      }
      Logger.log("    Total files: %s", allFiles.length);
    } catch (e) {
      Logger.log("  %s: ERROR — %s", source.label, e.message);
    }
  });
}

function testProcessingLog() {
  var config = getConfig();
  var sheet = getProcessingLogSheet(config.PROCESSING_LOG_SHEET_ID);
  var data = sheet.getDataRange().getValues();
  Logger.log("Processing log has %s rows (including header)", data.length);

  var processed = getProcessedFileIds(config.PROCESSING_LOG_SHEET_ID);
  Logger.log("Files with extract status: %s, PL eval status: %s", processed.extract.size, processed.plEval.size);

  if (data.length > HEADER_ROWS) {
    Logger.log("Last 5 rows:");
    var start = Math.max(HEADER_ROWS, data.length - 5);
    for (var i = start; i < data.length; i++) {
      Logger.log("  %s | %s | %s | %s | %sms | %s",
        data[i][COL.FILE_ID],
        data[i][COL.FILE_NAME],
        data[i][COL.PROCESSED_AT],
        data[i][COL.STATUS],
        data[i][COL.DURATION_MS],
        data[i][COL.ERROR_DETAIL]
      );
    }
  }
}

function testWatchWithStub() {
  var config;
  try {
    config = getConfig();
  } catch (e) {
    Logger.log("Configuration error: %s", e.message);
    return;
  }

  var processed;
  try {
    processed = getProcessedFileIds(config.PROCESSING_LOG_SHEET_ID);
  } catch (e) {
    Logger.log("Cannot read processing log sheet %s: %s", config.PROCESSING_LOG_SHEET_ID, e.message);
    return;
  }

  getInputSources_(config).forEach(function(source) {
    if (source.problems.length) {
      Logger.log("  %s: routing problem, skipping: %s", source.label, source.problems.join("; "));
      return;
    }

    var folder;
    try {
      folder = DriveApp.getFolderById(source.folderId);
    } catch (e) {
      Logger.log("Cannot access folder %s (%s): %s", source.label, source.folderId, e.message);
      return;
    }

    Logger.log("Checking folder: %s (%s)", folder.getName(), source.label);
    var allFiles = getInputFiles(folder);
    var newCount = 0;
    var skippedCount = 0;

    for (var i = 0; i < allFiles.length; i++) {
      var file = allFiles[i];
      if (processed.extract.has(file.getId())) {
        skippedCount++;
        continue;
      }

      newCount++;
      var startTime = Date.now();
      Logger.log("  STUB: Would call Extract for %s (id: %s, route: %s)", file.getName(), file.getId(),
        source.route ? source.route.path : "(none)");

      var stubResult = {
        success: true,
        durationMs: Date.now() - startTime,
        error: "",
      };
      logProcessingResult(config.PROCESSING_LOG_SHEET_ID, file, stubResult, STATUS.TRIGGERED, STATUS.FAILED);
      Logger.log("    Logged to processing sheet with status '%s'", STATUS.TRIGGERED);
    }

    Logger.log("  Done. New files: %s, already triggered: %s", newCount, skippedCount);
  });
}
