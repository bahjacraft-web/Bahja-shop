const crypto = require("node:crypto");
const authenticateToken = require("./auth");
const requireSeller = authenticateToken.requireSeller;

function isValidImportWebhookSecret(req, secret = process.env.IMPORT_WEBHOOK_SECRET) {
  const supplied = req.get
    ? req.get("x-import-webhook-secret")
    : req.headers && req.headers["x-import-webhook-secret"];
  if (
    typeof secret !== "string" ||
    Buffer.byteLength(secret, "utf8") < 32 ||
    secret.includes("replace-with") ||
    typeof supplied !== "string"
  ) return false;

  const expectedDigest = crypto.createHash("sha256").update(secret, "utf8").digest();
  const suppliedDigest = crypto.createHash("sha256").update(supplied, "utf8").digest();
  return crypto.timingSafeEqual(expectedDigest, suppliedDigest);
}

function createImportAuth(
  tokenAuthenticator = authenticateToken,
  sellerGuard = requireSeller,
  secretReader = (req) => isValidImportWebhookSecret(req),
) {
  return function requireImportAccess(req, res, next) {
    if (secretReader(req)) {
      req.importAuthenticatedBySecret = true;
      return next();
    }
    return tokenAuthenticator(req, res, () => sellerGuard(req, res, next));
  };
}

module.exports = { createImportAuth, isValidImportWebhookSecret };
