// Error classes for Translate's failures, so each kind can be told apart by
// class (for the plain-language reason in Chat) rather than by message text,
// and which Google API failures are worth a retry.

const { StatusCodes } = require("http-status-codes");

// Google API errors (Drive, Sheets, Docs) worth a Pub/Sub retry: the service
// was temporarily unavailable, or the network failed
const TEMPORARY_GOOGLE_API_STATUSES = new Set([
  StatusCodes.TOO_MANY_REQUESTS, StatusCodes.INTERNAL_SERVER_ERROR, StatusCodes.BAD_GATEWAY,
  StatusCodes.SERVICE_UNAVAILABLE, StatusCodes.GATEWAY_TIMEOUT,
]);
const TEMPORARY_NETWORK_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN"]);

/**
 * Whether a Google API failure (loading the extraction, prompt doc, glossary
 * or Model Config) is temporary and worth a Pub/Sub retry. Anything else (not
 * found, no access, a malformed sheet) will fail the same way every time.
 */
function isTemporaryGoogleError(err) {
  const status = Number(err?.status ?? err?.response?.status);
  if (TEMPORARY_GOOGLE_API_STATUSES.has(status)) return true;
  const code = err?.code ?? err?.cause?.code;
  return TEMPORARY_NETWORK_CODES.has(code);
}


/** A Model Config sheet problem (missing columns, no rows, sheet ID unset). */
class ModelConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "ModelConfigError";
  }
}

/** A required environment variable isn't set on the service. */
class MissingSettingError extends Error {
  constructor(envVar) {
    super(`${envVar} not set in .env`);
    this.name = "MissingSettingError";
  }
}

/** The model's output wasn't valid JSON. */
class InvalidOutputError extends Error {
  constructor(message) {
    super(message);
    this.name = "InvalidOutputError";
  }
}

/** The model's output was valid JSON but skipped blocks. */
class IncompleteTranslationError extends Error {
  constructor(message) {
    super(message);
    this.name = "IncompleteTranslationError";
  }
}

/**
 * A failure after model work was already done and billed: saving a successful
 * call's output (savingFailed), or one chunk failing after others finished
 * (cause is the chunk's error). Never retried, since a retry would redo (and
 * re-bill) that work.
 */
class AlreadyBilledError extends Error {
  constructor(message, { cause, savingFailed = false } = {}) {
    super(message, { cause });
    this.name = "AlreadyBilledError";
    this.savingFailed = savingFailed;
  }
}

module.exports = {
  ModelConfigError, MissingSettingError, InvalidOutputError, IncompleteTranslationError, AlreadyBilledError,
  isTemporaryGoogleError,
};
