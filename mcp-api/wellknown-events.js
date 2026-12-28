// Relays Wellknown (wellknown.network) webhook events to Slack.
//
// Wellknown POSTs agent.status_changed and agent.tool_surface_changed when the
// observed status or tool list of our record changes. Slack incoming webhooks
// only accept Slack's own message format, so this turns an event into a message
// and keeps the Slack URL private.
//
// Wellknown does not publish a signature scheme, so the secret token in the URL
// is what authenticates a request. Its field names are not published either, so
// the event is shown as JSON rather than picked apart. The contents are third
// party data: they are escaped and kept in a code block so they cannot mention
// anyone or add links.

"use strict";

const crypto = require("crypto");

const PATH_PREFIX = "/api/webhooks/wellknown/";
const MAX_BODY_BYTES = 64 * 1024;
const MAX_JSON_CHARS = 2500;
const POST_TIMEOUT_MS = 5000;

function matches(reqUrl) {
  return String(reqUrl || "").split("?")[0].startsWith(PATH_PREFIX);
}

function _digest(value) {
  return crypto.createHash("sha256").update(String(value)).digest();
}

function _tokenIsValid(reqUrl, env) {
  const expected = env.WELLKNOWN_WEBHOOK_TOKEN;
  if (!expected) return false;
  const given = String(reqUrl).split("?")[0].slice(PATH_PREFIX.length);
  return crypto.timingSafeEqual(_digest(given), _digest(expected));
}

function _escapeForSlack(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function formatSlackText(event) {
  const name = [event.type, event.event, event.kind]
    .find((v) => typeof v === "string" && v) || "unknown event";
  let json = JSON.stringify(event, null, 2);
  if (json.length > MAX_JSON_CHARS) json = json.slice(0, MAX_JSON_CHARS) + "\n… (truncated)";
  const title = _escapeForSlack(name.slice(0, 100)).replace(/[*`\n]/g, " ");
  const block = _escapeForSlack(json).replace(/`/g, "'");
  return `:satellite_antenna: *Wellknown: ${title}*\n\`\`\`${block}\`\`\``;
}

function _readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
    });
    req.on("end", () => resolve(size > MAX_BODY_BYTES ? null : Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function _reply(res, status, body, headers) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  for (const [key, value] of Object.entries(headers || {})) res.setHeader(key, value);
  res.end(JSON.stringify(body));
}

async function handle(req, res, env) {
  env = env || process.env;
  // A wrong token looks the same as a path that does not exist.
  if (!_tokenIsValid(req.url, env)) return _reply(res, 404, { error: "not_found" });
  if (req.method !== "POST") return _reply(res, 405, { error: "method_not_allowed" }, { Allow: "POST" });

  const webhook = env.MCP_ALERT_WEBHOOK_URL || env.SLACK_FEEDBACK_WEBHOOK_URL;
  if (!webhook) return _reply(res, 503, { error: "not_configured" });

  const body = await _readBody(req);
  if (body === null) return _reply(res, 413, { error: "too_large" });
  let event;
  try {
    event = JSON.parse(body.toString("utf8"));
  } catch (_) {
    return _reply(res, 400, { error: "invalid_json" });
  }
  if (!event || typeof event !== "object" || Array.isArray(event)) {
    return _reply(res, 400, { error: "expected_object" });
  }

  // Answer 502 when Slack fails, so the sender can see the event was not delivered.
  try {
    const resp = await fetch(webhook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: formatSlackText(event) }),
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    });
    if (!resp.ok) {
      console.warn(`wellknown relay: Slack returned ${resp.status}`);
      return _reply(res, 502, { error: "delivery_failed" });
    }
  } catch (e) {
    console.warn("wellknown relay: Slack request failed:", e && e.name ? e.name : "error");
    return _reply(res, 502, { error: "delivery_failed" });
  }
  return _reply(res, 200, { ok: true });
}

module.exports = { handle, matches, formatSlackText, PATH_PREFIX, MAX_BODY_BYTES };
