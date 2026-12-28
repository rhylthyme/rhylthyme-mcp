// Feedback from the model, for the send_feedback tool.
//
// An assistant using this server is the first to know when something the
// person needed is not here (no tool for it, nothing in the catalog), when a
// tool failed for no reason in the request, or when a result was wrong.
// send_feedback is how it tells us. index.js points at it from the server
// instructions, from every tool error that is not the caller's doing, and
// from the "nothing matched" results.
//
// Where a report goes:
//   * one `[mcp-feedback]` JSON line in the function log, always;
//   * one row in the Supabase `mcp_feedback` table (sql/mcp_feedback.sql),
//     written with the service-role key, when SUPABASE_URL and
//     SUPABASE_SERVICE_ROLE_KEY are set;
//   * one Slack message to MCP_FEEDBACK_WEBHOOK_URL (falling back to
//     SLACK_FEEDBACK_WEBHOOK_URL), throttled so a burst is one message.
// MCP_FEEDBACK_DISABLED turns the table and Slack off; the log line stays.
//
// What is recorded: the category, the model's own words (message, goal),
// the tool it names, the endpoint, the client's User-Agent, the country
// Vercel derives from the IP, whether a login token was present, and
// `client_hash`, the same salted SHA-256 of IP + User-Agent that
// analytics.js writes to mcp_events, so a report can be read beside the
// requests that led to it.
//
// What is NOT recorded: IP addresses, the account id, tokens, or anything
// the model did not put in the report. Before anything is written the text
// is scrubbed of things that look like tokens, keys and e-mail addresses,
// because a model asked to leave them out will sometimes paste them anyway.
//
// The tool is anonymous and public, so reports are limited per client
// (best effort: counters live in one function instance) and an identical
// report sent again within the window is acknowledged with the first
// report's id rather than stored twice.
//
// Standalone apart from analytics.js (for clientHash); no imports from
// index.js.

"use strict";

const crypto = require("crypto");
const { AsyncLocalStorage } = require("async_hooks");
const Analytics = require("./analytics.js");

const TOOL_NAME = "send_feedback";
const ISSUES_URL = "https://github.com/rhylthyme/rhylthyme-mcp/issues";

// One line each, for the long tool description.
const CATEGORIES = {
  missing_capability: "no tool here does what the person needed",
  missing_content: "nothing matched in the catalog or the importers",
  tool_error: "a tool failed, and not because of the request",
  wrong_result: "a tool's answer was wrong",
  unclear: "a description, guide or error message misled",
  other: "anything else",
};

// What tools/list carries for `category`: short, because every host pastes
// it into the model's context on every turn. The table above is the long form
// (rhylthyme://guide/tools).
const CATEGORY_HINT =
  "missing_capability (no tool does it), missing_content (not in the catalog or importers), tool_error, wrong_result, unclear (a description misled), other.";

const MAX_MESSAGE = 1500;
const MAX_GOAL = 400;
const MAX_TOOL = 64;
const INSERT_TIMEOUT_MS = 5000;
const RELAY_TIMEOUT_MS = 4000;
const CLIENT_WINDOW_MS = 10 * 60 * 1000;
const CLIENT_MAX = 6;                    // reports per client per window
const DUPLICATE_WINDOW_MS = 30 * 60 * 1000;
const RELAY_MIN_GAP_MS = 15 * 1000;      // Slack messages never closer than this

// ---- request context ---------------------------------------------------

const store = new AsyncLocalStorage();

// Run `fn` with the request's headers available to the send_feedback handler.
function withRequest(ctx, fn) {
  return store.run(ctx || {}, fn);
}

function requestContext() {
  return store.getStore() || {};
}

// ---- scrubbing ---------------------------------------------------------

const SCRUB = [
  // JWTs (Rhylthyme access tokens are these).
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g, "[token]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, "Bearer [token]"],
  // Provider keys: sk-..., sk_live_..., ghp_..., xoxb-..., AKIA...
  [/\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{16,}/g, "[key]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "[key]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, "[key]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[key]"],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]"],
];

function scrub(value, max) {
  if (value === undefined || value === null) return null;
  let s = String(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ");
  for (const [re, to] of SCRUB) s = s.replace(re, to);
  s = s.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  if (!s) return null;
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

function toolName(value) {
  if (value === undefined || value === null) return null;
  const s = String(value).toLowerCase().replace(/[^a-z0-9_]/g, "").slice(0, MAX_TOOL);
  return s || null;
}

// ---- building a report -------------------------------------------------

function _header(headers, key) {
  const v = headers && headers[key];
  return Array.isArray(v) ? v.join(", ") : v;
}

// `args` is what the model sent; `ctx` is { vertical, headers, signedIn }.
function buildReport(args, ctx, env) {
  env = env || process.env;
  ctx = ctx || {};
  const a = args || {};
  const headers = ctx.headers || {};
  const ip = (_header(headers, "x-forwarded-for") || _header(headers, "x-real-ip") || "").split(",")[0].trim() || null;
  const uaRaw = _header(headers, "user-agent");
  const ua = uaRaw ? String(uaRaw).slice(0, 300) : null;
  const salt = env.MCP_ANALYTICS_SALT || env.SUPABASE_SERVICE_ROLE_KEY || "";
  const country = _header(headers, "x-vercel-ip-country");
  return {
    id: crypto.randomUUID(),
    endpoint: ctx.vertical || "generic",
    category: Object.prototype.hasOwnProperty.call(CATEGORIES, a.category) ? a.category : "other",
    message: scrub(a.message, MAX_MESSAGE),
    tool: toolName(a.tool),
    goal: scrub(a.goal, MAX_GOAL),
    client_hash: Analytics.clientHash(ip, ua, salt),
    signed_in: Boolean(ctx.signedIn),
    user_agent: ua,
    country: country ? String(country).slice(0, 8) : null,
  };
}

// ---- limits ------------------------------------------------------------

const _byClient = new Map();   // client key -> [timestamps]
const _recent = new Map();     // duplicate signature -> { at, id }
let _lastRelayAt = 0;
let _unrelayed = 0;

function _resetLimits() {
  _byClient.clear();
  _recent.clear();
  _lastRelayAt = 0;
  _unrelayed = 0;
}

function _prune(now) {
  if (_byClient.size + _recent.size < 2000) return;
  for (const [k, times] of _byClient) {
    if (!times.length || now - times[times.length - 1] > CLIENT_WINDOW_MS) _byClient.delete(k);
  }
  for (const [k, v] of _recent) {
    if (now - v.at > DUPLICATE_WINDOW_MS) _recent.delete(k);
  }
}

function _signature(report) {
  return crypto.createHash("sha256")
    .update(`${report.client_hash || "anon"}|${report.category}|${report.tool || ""}|${report.message}`)
    .digest("hex");
}

// ---- sinks -------------------------------------------------------------

let _sink = null; // tests replace the Supabase writer

function setSink(fn) { _sink = fn; }

function storeEnabled(env) {
  env = env || process.env;
  if (_sink) return true;
  return Boolean(env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY && !env.MCP_FEEDBACK_DISABLED);
}

function relayUrl(env) {
  env = env || process.env;
  if (env.MCP_FEEDBACK_DISABLED) return null;
  return env.MCP_FEEDBACK_WEBHOOK_URL || env.SLACK_FEEDBACK_WEBHOOK_URL || null;
}

async function storeReport(report, env) {
  env = env || process.env;
  try {
    if (_sink) { await _sink(report); return true; }
    const resp = await fetch(`${env.SUPABASE_URL}/rest/v1/mcp_feedback`, {
      method: "POST",
      headers: {
        apikey: env.SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
        "Content-Type": "application/json",
        Prefer: "return=minimal",
      },
      body: JSON.stringify([report]),
      signal: AbortSignal.timeout(INSERT_TIMEOUT_MS),
    });
    if (!resp.ok) {
      console.warn(`mcp feedback insert failed: ${resp.status} ${(await resp.text()).slice(0, 200)}`);
      return false;
    }
    return true;
  } catch (e) {
    console.warn("mcp feedback insert failed:", e && e.message ? e.message : e);
    return false;
  }
}

// Slack reads <...> as links and mentions (<!channel>); the report is
// someone else's text, so it goes in as plain characters.
function _slackEscape(s) {
  return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function slackText(report, unrelayed) {
  const path = report.endpoint === "generic" ? "/mcp" : `/${report.endpoint}/mcp`;
  const quote = (s) => _slackEscape(s).split("\n").map((l) => `> ${l}`).join("\n");
  return [
    `:speech_balloon: *MCP feedback* \`${report.category}\` on \`${path}\`${report.tool ? ` about \`${report.tool}\`` : ""}`,
    quote(report.message),
    report.goal ? `*Goal:* ${_slackEscape(report.goal)}` : null,
    `client \`${_slackEscape(report.user_agent || "unknown")}\`${report.client_hash ? " #" + report.client_hash.slice(0, 6) : ""}` +
      `${report.country ? " · " + _slackEscape(report.country) : ""}${report.signed_in ? " · signed in" : ""} · report \`${report.id}\`` +
      (unrelayed ? ` · ${unrelayed} more since the last message (see mcp_feedback)` : ""),
  ].filter(Boolean).join("\n");
}

// Returns true when Slack took the message, false when it failed, and null
// when there was nothing to try (no webhook, throttled, or test traffic).
async function relayReport(report, env, now) {
  env = env || process.env;
  now = now || Date.now();
  const webhook = relayUrl(env);
  if (!webhook) return null;
  if (/mcp-test/i.test(report.user_agent || "")) return null; // the CLI's own checks
  if (now - _lastRelayAt < RELAY_MIN_GAP_MS) { _unrelayed += 1; return null; }
  const unrelayed = _unrelayed;
  _lastRelayAt = now;
  _unrelayed = 0;
  try {
    const resp = await fetch(webhook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: slackText(report, unrelayed) }),
      signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
    });
    if (!resp.ok) console.warn(`mcp feedback webhook returned ${resp.status}`);
    return resp.ok;
  } catch (e) {
    console.warn("mcp feedback webhook failed:", e && e.message ? e.message : e);
    return false;
  }
}

// ---- submit ------------------------------------------------------------

// Take one report. Never throws. Returns { status, id, stored, relayed }:
//   sent        the table or Slack (or both) has it
//   logged      neither is configured here; it is in the function log only
//   duplicate   the same report from the same client, already taken (its id)
//   limited     this client has sent too many for now; nothing was recorded
//   empty       nothing was left of the message after scrubbing
//   failed      the table and Slack are configured and both refused it
async function submit(args, ctx, env, now) {
  env = env || process.env;
  now = now || Date.now();
  let report;
  try {
    report = buildReport(args, ctx, env);
  } catch (e) {
    console.warn("mcp feedback error:", e && e.message ? e.message : e);
    return { status: "failed", id: null, stored: false, relayed: false };
  }
  if (!report.message) return { status: "empty", id: null, stored: false, relayed: false };

  _prune(now);
  const signature = _signature(report);
  const seen = _recent.get(signature);
  if (seen && now - seen.at < DUPLICATE_WINDOW_MS) {
    return { status: "duplicate", id: seen.id, stored: false, relayed: false };
  }
  const key = report.client_hash || "anon";
  const times = (_byClient.get(key) || []).filter((t) => now - t < CLIENT_WINDOW_MS);
  if (times.length >= CLIENT_MAX) {
    _byClient.set(key, times);
    return { status: "limited", id: null, stored: false, relayed: false };
  }
  times.push(now);
  _byClient.set(key, times);
  _recent.set(signature, { at: now, id: report.id });

  console.log(`[mcp-feedback] ${JSON.stringify(report)}`);

  const canStore = storeEnabled(env);
  const canRelay = Boolean(relayUrl(env));
  const [stored, relayed] = await Promise.all([
    canStore ? storeReport(report, env) : false,
    canRelay ? relayReport(report, env, now) : null,
  ]);
  let status;
  if (stored || relayed === true) status = "sent";
  else if (!canStore && !canRelay) status = "logged";
  // Stored nowhere, but Slack was only throttled or skipped: the log has it.
  else if (!canStore && relayed === null) status = "logged";
  else status = "failed";
  if (status === "failed") _recent.delete(signature); // let a retry through
  return { status, id: report.id, stored: Boolean(stored), relayed: relayed === true };
}

// ---- pointers from other tools ------------------------------------------

const EXPECTED_REFUSAL = /requires the user's Rhylthyme (access token|account)|not authorized \(40[13]\)|Token verification failed|call \*\*login\*\*/i;

// The sentence index.js appends to a tool error that is not the caller's
// doing, or null when the result is fine, is an input error, is a refusal
// that only needs a login, or comes from send_feedback itself.
function errorHint(tool, result) {
  if (!result || result.isError !== true || tool === TOOL_NAME) return null;
  const meta = result._meta || {};
  if (meta[Analytics.ERROR_KIND_META] === "input") return null;
  const first = (result.content || []).find((c) => c && c.type === "text");
  if (first && EXPECTED_REFUSAL.test(first.text || "")) return null;
  return `If this is a fault in Rhylthyme rather than in the request, **${TOOL_NAME}** (category \`tool_error\`, tool \`${tool}\`) reports it to the team.`;
}

// For a result that found nothing: the catalog or an importer has a gap.
const MISSING_CONTENT_HINT =
  `If the person needed something Rhylthyme should have had, **${TOOL_NAME}** (category \`missing_content\`) tells the team what to add.`;

module.exports = {
  TOOL_NAME,
  ISSUES_URL,
  CATEGORIES,
  CATEGORY_HINT,
  MAX_MESSAGE,
  MAX_GOAL,
  CLIENT_MAX,
  MISSING_CONTENT_HINT,
  withRequest,
  requestContext,
  scrub,
  toolName,
  buildReport,
  storeEnabled,
  relayUrl,
  storeReport,
  slackText,
  relayReport,
  submit,
  errorHint,
  setSink,
  _resetLimits,
};
