// node --test mcp-api/feedback.test.js
//
// The send_feedback pipeline on its own: what a report keeps and drops,
// the per-client limits, and the two sinks. No network: fetch is replaced.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const Feedback = require("./feedback.js");
const Analytics = require("./analytics.js");

const HEADERS = { "x-forwarded-for": "203.0.113.9, 10.0.0.1", "user-agent": "claude-ai/1.0", "x-vercel-ip-country": "US" };
const ENV = { SUPABASE_URL: "https://db.example", SUPABASE_SERVICE_ROLE_KEY: "service", SLACK_FEEDBACK_WEBHOOK_URL: "https://hooks.example/f" };
const ARGS = { category: "missing_capability", message: "No tool converts a schedule to an iCal file.", tool: "visualize_schedule", goal: "Put a dinner plan on a calendar." };

function fakeFetch(answers) {
  const calls = [];
  const real = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push({ url: String(url), body: opts && opts.body ? JSON.parse(opts.body) : null, headers: (opts && opts.headers) || {} });
    const a = (answers || {})[String(url).includes("hooks.example") ? "slack" : "db"];
    if (a instanceof Error) throw a;
    const status = a || 200;
    return { ok: status < 300, status, text: async () => "" };
  };
  return { calls, restore() { global.fetch = real; } };
}

function quiet(t) {
  for (const m of ["log", "warn"]) {
    const real = console[m];
    console[m] = () => {};
    t.after(() => { console[m] = real; });
  }
}

test.beforeEach(() => { Feedback._resetLimits(); Feedback.setSink(null); });

test("a report keeps the model's words and the request facts, and no IP or account", () => {
  const r = Feedback.buildReport(ARGS, { vertical: "kitchen", headers: HEADERS, signedIn: true }, ENV);
  assert.match(r.id, /^[0-9a-f-]{36}$/);
  assert.equal(r.endpoint, "kitchen");
  assert.equal(r.category, "missing_capability");
  assert.equal(r.message, ARGS.message);
  assert.equal(r.tool, "visualize_schedule");
  assert.equal(r.goal, ARGS.goal);
  assert.equal(r.signed_in, true);
  assert.equal(r.user_agent, "claude-ai/1.0");
  assert.equal(r.country, "US");
  // The same hash analytics.js writes, so a report joins to mcp_events.
  assert.equal(r.client_hash, Analytics.clientHash("203.0.113.9", "claude-ai/1.0", "service"));
  assert.deepEqual(Object.keys(r).sort(),
    ["category", "client_hash", "country", "endpoint", "goal", "id", "message", "signed_in", "tool", "user_agent"]);
  assert.ok(!JSON.stringify(r).includes("203.0.113.9"));
});

test("an unknown category becomes other, and a tool name is reduced to a name", () => {
  const r = Feedback.buildReport({ category: "rant", message: "x", tool: "Visualize Schedule <!channel>" }, {}, {});
  assert.equal(r.category, "other");
  assert.equal(r.tool, "visualizeschedulechannel");
  assert.equal(r.endpoint, "generic");
  assert.equal(r.client_hash, null);
});

test("tokens, keys and e-mail addresses are taken out of the text", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123_-xyz";
  const s = Feedback.scrub(
    `login failed for jo@example.com with ${jwt}; header was Bearer abcdefghijklmnop1234 and key sk-proj-ABCDEFGHIJKLMNOPQRSTUV`, 1500);
  assert.ok(!s.includes(jwt));
  assert.ok(!s.includes("jo@example.com"));
  assert.ok(!s.includes("abcdefghijklmnop1234"));
  assert.ok(!s.includes("ABCDEFGHIJKLMNOPQRSTUV"));
  assert.match(s, /\[email\]/);
  assert.match(s, /\[token\]/);
  assert.match(s, /\[key\]/);
});

test("scrub trims to the limit and returns null for nothing", () => {
  assert.equal(Feedback.scrub("   ", 100), null);
  assert.equal(Feedback.scrub(undefined, 100), null);
  const long = Feedback.scrub("a".repeat(5000), Feedback.MAX_MESSAGE);
  assert.equal(long.length, Feedback.MAX_MESSAGE);
  assert.ok(long.endsWith("…"));
});

test("submit writes one row with the service key and one Slack message", async (t) => {
  quiet(t);
  const f = fakeFetch();
  t.after(() => f.restore());
  const out = await Feedback.submit(ARGS, { vertical: "lab", headers: HEADERS }, ENV);
  assert.equal(out.status, "sent");
  assert.equal(out.stored, true);
  assert.equal(out.relayed, true);
  const db = f.calls.find((c) => c.url === "https://db.example/rest/v1/mcp_feedback");
  assert.ok(db, "no insert");
  assert.equal(db.headers.Authorization, "Bearer service");
  assert.equal(db.body.length, 1);
  assert.equal(db.body[0].id, out.id);
  assert.equal(db.body[0].category, "missing_capability");
  const slack = f.calls.find((c) => c.url === "https://hooks.example/f");
  assert.ok(slack, "no Slack message");
  assert.match(slack.body.text, /MCP feedback/);
  assert.match(slack.body.text, /missing_capability/);
  assert.match(slack.body.text, /`\/lab\/mcp`/);
  assert.match(slack.body.text, /iCal/);
  assert.ok(slack.body.text.includes(out.id));
});

test("the Slack message cannot mention a channel or carry a link", () => {
  const text = Feedback.slackText(
    Feedback.buildReport({ category: "other", message: "<!channel> see <https://evil.example|here> & there" }, {}, {}), 0);
  assert.ok(!text.includes("<!channel>"));
  assert.ok(!text.includes("<https://"));
  assert.match(text, /&lt;!channel&gt;/);
  assert.match(text, /&amp; there/);
});

test("the feedback webhook wins over the shared Slack hook", () => {
  assert.equal(Feedback.relayUrl({ MCP_FEEDBACK_WEBHOOK_URL: "https://a", SLACK_FEEDBACK_WEBHOOK_URL: "https://b" }), "https://a");
  assert.equal(Feedback.relayUrl({ SLACK_FEEDBACK_WEBHOOK_URL: "https://b" }), "https://b");
  assert.equal(Feedback.relayUrl({ SLACK_FEEDBACK_WEBHOOK_URL: "https://b", MCP_FEEDBACK_DISABLED: "1" }), null);
  assert.equal(Feedback.storeEnabled(Object.assign({}, ENV, { MCP_FEEDBACK_DISABLED: "1" })), false);
});

test("with no table and no webhook the report is logged and still acknowledged", async (t) => {
  const lines = [];
  const real = console.log;
  console.log = (l) => lines.push(String(l));
  t.after(() => { console.log = real; });
  const f = fakeFetch();
  t.after(() => f.restore());
  const out = await Feedback.submit(ARGS, { headers: HEADERS }, {});
  assert.equal(out.status, "logged");
  assert.equal(f.calls.length, 0);
  const line = lines.find((l) => l.startsWith("[mcp-feedback] "));
  assert.ok(line, "no log line");
  assert.equal(JSON.parse(line.slice("[mcp-feedback] ".length)).id, out.id);
});

test("a table that refuses the row is covered by Slack; both failing is a failure that can be retried", async (t) => {
  quiet(t);
  let f = fakeFetch({ db: 404 });
  const first = await Feedback.submit(ARGS, { headers: HEADERS }, ENV);
  f.restore();
  assert.equal(first.status, "sent");
  assert.equal(first.stored, false);
  assert.equal(first.relayed, true);

  Feedback._resetLimits();
  f = fakeFetch({ db: 500, slack: new TypeError("fetch failed") });
  const second = await Feedback.submit(ARGS, { headers: HEADERS }, ENV);
  f.restore();
  assert.equal(second.status, "failed");

  // The failed one did not count as taken, so the retry is not a duplicate.
  f = fakeFetch();
  t.after(() => f.restore());
  const third = await Feedback.submit(ARGS, { headers: HEADERS }, ENV, Date.now() + 60000);
  assert.equal(third.status, "sent");
});

test("the same report from the same client is taken once", async (t) => {
  quiet(t);
  const rows = [];
  Feedback.setSink(async (r) => { rows.push(r); });
  const now = 1_000_000;
  const a = await Feedback.submit(ARGS, { headers: HEADERS }, {}, now);
  const b = await Feedback.submit(ARGS, { headers: HEADERS }, {}, now + 5000);
  assert.equal(a.status, "sent");
  assert.equal(b.status, "duplicate");
  assert.equal(b.id, a.id);
  assert.equal(rows.length, 1);
  // Another client saying the same thing is its own report.
  const c = await Feedback.submit(ARGS, { headers: Object.assign({}, HEADERS, { "user-agent": "other/2" }) }, {}, now + 6000);
  assert.equal(c.status, "sent");
  assert.equal(rows.length, 2);
});

test("a client is limited per window, and let back in after it", async (t) => {
  quiet(t);
  const rows = [];
  Feedback.setSink(async (r) => { rows.push(r); });
  const now = 5_000_000;
  for (let i = 0; i < Feedback.CLIENT_MAX; i++) {
    const out = await Feedback.submit(Object.assign({}, ARGS, { message: `gap ${i}` }), { headers: HEADERS }, {}, now + i);
    assert.equal(out.status, "sent");
  }
  const over = await Feedback.submit(Object.assign({}, ARGS, { message: "one more" }), { headers: HEADERS }, {}, now + 100);
  assert.equal(over.status, "limited");
  assert.equal(rows.length, Feedback.CLIENT_MAX);
  const later = await Feedback.submit(Object.assign({}, ARGS, { message: "one more" }), { headers: HEADERS }, {}, now + 11 * 60 * 1000);
  assert.equal(later.status, "sent");
});

test("a burst is one Slack message, and the next one says how many were held back", async (t) => {
  quiet(t);
  const f = fakeFetch();
  t.after(() => f.restore());
  const env = { SLACK_FEEDBACK_WEBHOOK_URL: "https://hooks.example/f" };
  const now = 9_000_000;
  const a = await Feedback.submit(Object.assign({}, ARGS, { message: "one" }), { headers: HEADERS }, env, now);
  const b = await Feedback.submit(Object.assign({}, ARGS, { message: "two" }), { headers: HEADERS }, env, now + 1000);
  assert.equal(a.relayed, true);
  assert.equal(b.relayed, false);
  assert.equal(b.status, "logged");
  await Feedback.submit(Object.assign({}, ARGS, { message: "three" }), { headers: HEADERS }, env, now + 20000);
  assert.equal(f.calls.length, 2);
  assert.match(f.calls[1].body.text, /1 more since the last message/);
});

test("the CLI's mcp-test traffic is never relayed to Slack", async (t) => {
  quiet(t);
  const f = fakeFetch();
  t.after(() => f.restore());
  const out = await Feedback.submit(ARGS, { headers: { "user-agent": "rhylthyme-cli mcp-test/0.5" } },
    { SLACK_FEEDBACK_WEBHOOK_URL: "https://hooks.example/f" });
  assert.equal(out.relayed, false);
  assert.equal(f.calls.length, 0);
});

test("a blank message is refused as empty", async () => {
  const out = await Feedback.submit({ category: "other", message: "   " }, {}, {});
  assert.equal(out.status, "empty");
});

test("errorHint points a real fault at send_feedback and stays quiet otherwise", () => {
  const err = (text, meta) => Object.assign({ content: [{ type: "text", text }], isError: true }, meta ? { _meta: meta } : {});
  assert.match(Feedback.errorHint("save_program", err("Save failed (500): boom")), /send_feedback.*tool_error.*save_program/);
  assert.equal(Feedback.errorHint("save_program", { content: [{ type: "text", text: "Saved" }] }), null);
  assert.equal(Feedback.errorHint("save_program", err("needs `query`", { [Analytics.ERROR_KIND_META]: "input" })), null);
  assert.equal(Feedback.errorHint("save_program", err("save_program requires the user's Rhylthyme account. …")), null);
  assert.equal(Feedback.errorHint("load_program", err("Could not load program: not authorized (401). The token may have expired; call **login** again for a fresh one.")), null);
  assert.equal(Feedback.errorHint("send_feedback", err("The report could not be delivered.")), null);
});

test("the request context reaches a handler and is empty outside a request", async () => {
  assert.deepEqual(Feedback.requestContext(), {});
  const seen = await Feedback.withRequest({ headers: HEADERS }, async () => {
    await new Promise((r) => setImmediate(r));
    return Feedback.requestContext();
  });
  assert.equal(seen.headers["user-agent"], "claude-ai/1.0");
});
