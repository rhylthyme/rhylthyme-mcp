"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { Readable } = require("node:stream");
const Relay = require("./wellknown-events");

const TOKEN = "test-token-abc";
const URL_OK = Relay.PATH_PREFIX + TOKEN;
const ENV = { WELLKNOWN_WEBHOOK_TOKEN: TOKEN, SLACK_FEEDBACK_WEBHOOK_URL: "https://hooks.example/x" };
const EVENT = { type: "agent.status_changed", from: "live", to: "unavailable" };

function fakeReq(method, url, body) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(body)]);
  req.method = method;
  req.url = url;
  req.headers = {};
  return req;
}

function fakeRes() {
  return {
    statusCode: 0,
    headers: {},
    body: "",
    setHeader(key, value) { this.headers[key.toLowerCase()] = value; },
    end(text) { this.body = text || ""; },
  };
}

async function send({ method = "POST", url = URL_OK, body = JSON.stringify(EVENT), env = ENV, slack } = {}) {
  const realFetch = global.fetch;
  const realWarn = console.warn;
  const posts = [];
  global.fetch = async (to, init) => {
    posts.push({ to, body: JSON.parse(init.body) });
    if (slack) return slack();
    return { ok: true };
  };
  console.warn = () => {};
  const res = fakeRes();
  try {
    await Relay.handle(fakeReq(method, url, body), res, env);
  } finally {
    global.fetch = realFetch;
    console.warn = realWarn;
  }
  return { res, posts };
}

test("matches only the relay path", () => {
  assert.equal(Relay.matches(URL_OK), true);
  assert.equal(Relay.matches(URL_OK + "?x=1"), true);
  assert.equal(Relay.matches("/api/webhooks/user-created"), false);
  assert.equal(Relay.matches("/mcp"), false);
  assert.equal(Relay.matches(undefined), false);
});

test("a valid event is posted to Slack as a text message", async () => {
  const { res, posts } = await send();
  assert.equal(res.statusCode, 200);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].to, "https://hooks.example/x");
  assert.match(posts[0].body.text, /Wellknown: agent\.status_changed/);
  assert.match(posts[0].body.text, /"to": "unavailable"/);
});

test("the MCP alert hook wins over the feedback hook, as it does for MCP errors", async () => {
  const { posts } = await send({ env: { ...ENV, MCP_ALERT_WEBHOOK_URL: "https://hooks.example/alerts" } });
  assert.equal(posts[0].to, "https://hooks.example/alerts");
});

test("a wrong, missing or partial token gets a 404 and posts nothing", async () => {
  for (const url of [
    Relay.PATH_PREFIX + "wrong",
    Relay.PATH_PREFIX,
    Relay.PATH_PREFIX + TOKEN + "x",
    Relay.PATH_PREFIX + TOKEN + "/x",
  ]) {
    const { res, posts } = await send({ url });
    assert.equal(res.statusCode, 404, url);
    assert.equal(posts.length, 0, url);
  }
});

test("the relay is off until a token is configured", async () => {
  const { res, posts } = await send({ url: Relay.PATH_PREFIX, env: { SLACK_FEEDBACK_WEBHOOK_URL: "https://hooks.example/x" } });
  assert.equal(res.statusCode, 404);
  assert.equal(posts.length, 0);
});

test("a wrong token on a GET cannot be told apart from a wrong token on a POST", async () => {
  const get = await send({ method: "GET", url: Relay.PATH_PREFIX + "wrong", body: undefined });
  const post = await send({ url: Relay.PATH_PREFIX + "wrong" });
  assert.equal(get.res.statusCode, post.res.statusCode);
  assert.equal(get.res.body, post.res.body);
});

test("only POST is accepted", async () => {
  const { res, posts } = await send({ method: "GET", body: undefined });
  assert.equal(res.statusCode, 405);
  assert.equal(res.headers.allow, "POST");
  assert.equal(posts.length, 0);
});

test("bad bodies are refused without posting", async () => {
  for (const [body, status] of [
    ["not json", 400],
    ["[1,2]", 400],
    ["null", 400],
    ["\"text\"", 400],
    ["x".repeat(Relay.MAX_BODY_BYTES + 1), 413],
  ]) {
    const { res, posts } = await send({ body });
    assert.equal(res.statusCode, status, body.slice(0, 20));
    assert.equal(posts.length, 0);
  }
});

test("a missing Slack hook is a 503", async () => {
  const { res } = await send({ env: { WELLKNOWN_WEBHOOK_TOKEN: TOKEN } });
  assert.equal(res.statusCode, 503);
});

test("a Slack failure is a 502 and doesn't reveal the hook", async () => {
  const refused = await send({ slack: () => ({ ok: false, status: 400 }) });
  assert.equal(refused.res.statusCode, 502);
  const thrown = await send({ slack: () => { throw new Error("https://hooks.example/x is down"); } });
  assert.equal(thrown.res.statusCode, 502);
  assert.doesNotMatch(thrown.res.body, /hooks\.example/);
});

test("event contents can't mention anyone, add links or break out of the code block", () => {
  const text = Relay.formatSlackText({
    type: "x*`<!channel>",
    note: "<!channel> <https://evil.example|click> ``` *bold*",
  });
  assert.doesNotMatch(text, /<!channel>/);
  assert.doesNotMatch(text, /<https:/);
  assert.equal((text.match(/```/g) || []).length, 2);
  assert.match(text, /&lt;!channel&gt;/);
});

test("long events are cut down and untyped events still get through", () => {
  const text = Relay.formatSlackText({ note: "y".repeat(10000) });
  assert.ok(text.length < 3000);
  assert.match(text, /truncated/);
  assert.match(text, /Wellknown: unknown event/);
});
