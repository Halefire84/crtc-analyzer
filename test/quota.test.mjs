import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import worker from "../worker.js";
import { sha256Hex, reserve, commit, identified } from "../quota.js";

// The parts of D1 the worker uses, on a real SQLite database.
function d1(db) {
  return { prepare(sql) {
    let args = [];
    const q = () => db.prepare(sql);
    const named = () => Object.fromEntries(args.map((v, i) => ["?" + (i + 1), v]));
    const call = (m) => (args.length ? q()[m](named()) : q()[m]());
    return {
      bind(...a) { args = a; return this; },
      async first() { return call("get") ?? null; },
      async all() { return { results: call("all") }; },
      async run() { return { meta: { changes: Number(call("run").changes) } }; },
    };
  } };
}
function open(file = ":memory:") {
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT, created_at INTEGER, expires_at INTEGER)");
  db.exec(readFileSync(new URL("../migrations/001_quota.sql", import.meta.url), "utf8"));
  return db;
}
let ip = 0;
async function setup({ db = open(), user = "u" + ++ip, plan, planExpires = Date.now() + 1e9, category = "lamp", fail = false } = {}) {
  const token = (await sha256Hex("t" + user + Math.random()));
  db.prepare("INSERT INTO sessions VALUES (?, ?, 0, ?)").run(await sha256Hex(token), user, Date.now() + 1e9);
  if (plan) db.prepare("INSERT OR REPLACE INTO entitlements VALUES (?, 'play', ?, ?, ?)").run(user, plan, planExpires, "ref-" + user);
  const env = { DB: d1(db), AUTH_MODE: "transition", calls: 0, category, fail };
  env.AI = { run: async () => { env.calls++; if (env.fail) throw new Error("provider down"); return { response: JSON.stringify({ category: env.category, confidence: 0.8 }) }; } };
  const send = async (photo, headers = { authorization: "Bearer " + token }) => {
    const image_b64 = Buffer.from(String(photo).padEnd(400, "x")).toString("base64");
    const r = await worker.fetch(new Request("https://a/analyze", { method: "POST", headers, body: JSON.stringify({ image_b64 }) }), env);
    return r.status;
  };
  const used = () => db.prepare("SELECT COUNT(*) n FROM ai_usage WHERE user_id = ?").get(user).n;
  return { env, send, used, db, user };
}

test("a wrong or expired token is refused before the model runs", async () => {
  const s = await setup();
  assert.equal(await s.send(1, { authorization: "Bearer " + "0".repeat(64) }), 401);
  s.db.exec("UPDATE sessions SET expires_at = 1");
  assert.equal(await s.send(1), 401);
  assert.equal(s.env.calls, 0);
});
test("without sign-in: allowed only in the explicit transition mode", async () => {
  const s = await setup();
  assert.equal(await s.send(1, { "cf-connecting-ip": "1.1.1.1" }), 200);
  delete s.env.AUTH_MODE;
  assert.equal(await s.send(1, { "cf-connecting-ip": "1.1.1.1" }), 401);
});
test("a caller cannot dodge the anonymous cap by changing device id", async () => {
  const s = await setup();
  s.env.ANALYZER_DAILY_LIMIT = "2";
  const codes = [];
  for (let i = 0; i < 3; i++) codes.push(await s.send(i, { "cf-connecting-ip": "9.9.9.9", "x-device-id": "d" + i }));
  assert.deepEqual(codes, [200, 200, 429]);
});
test("free allowance runs out at five", async () => {
  const s = await setup();
  for (let i = 0; i < 5; i++) assert.equal(await s.send(i), 200);
  assert.equal(await s.send(5), 402);
  assert.equal(s.env.calls, 5);
});
test("eight at once cannot take more than five", async () => {
  const s = await setup();
  const codes = await Promise.all([...Array(8).keys()].map((i) => s.send(i)));
  assert.equal(codes.filter((c) => c === 200).length, 5);
  assert.equal(s.used(), 5);
});
test("a retry of the same photo is charged once, even at the limit", async () => {
  const s = await setup();
  for (let i = 0; i < 5; i++) await s.send(i);
  assert.equal(await s.send(4), 200);
  assert.equal(s.used(), 5);
});
test("provider errors and unrecognised photos cost nothing", async () => {
  const s = await setup({ fail: true });
  assert.equal(await s.send(1), 502);
  s.env.fail = false;
  s.env.category = "not_an_item";
  assert.equal(await s.send(2), 200);
  assert.equal(s.used(), 0);
});
test("a paid plan raises the limit; expiry or refund drops back to free", async () => {
  const s = await setup({ plan: "starter" });
  for (let i = 0; i < 6; i++) assert.equal(await s.send(i), 200);
  s.db.exec("UPDATE entitlements SET expires_at = 1");
  assert.equal(await s.send(7), 402);
});
test("usage and plan survive a restart and follow the account to a new sign-in", async () => {
  const file = join(tmpdir(), "quota-" + process.pid + ".db");
  const first = await setup({ db: open(file), user: "keep" });
  for (let i = 0; i < 5; i++) await first.send(i);
  first.db.close();
  const again = await setup({ db: open(file), user: "keep" });
  assert.equal(await again.send(9), 402);
  again.db.prepare("INSERT INTO entitlements VALUES ('keep', 'play', 'pro', ?, 'r')").run(Date.now() + 1e9);
  assert.equal(await again.send(9), 200);
  again.db.close();
  rmSync(file);
});
test("a request that died does not hold a check for ever", async () => {
  const db = d1(open());
  assert.equal(await reserve(db, "x", "k", 1, 1_000_000), "held");
  assert.equal(await reserve(db, "x", "k2", 1, 1_000_001), "full");
  assert.equal(await reserve(db, "x", "k2", 1, 1_000_000 + 3 * 60 * 1000), "held");
});
test("missing or broken database refuses signed-in requests without running the model", async () => {
  const s = await setup();
  const good = s.env.DB;
  delete s.env.DB;
  assert.equal(await s.send(1), 503);
  s.env.DB = { prepare() { throw new Error("database down"); } };
  assert.equal(await s.send(1), 503);
  delete s.env.AUTH_MODE;
  assert.equal(await s.send(1, {}), 401);
  assert.equal(s.env.calls, 0);
  s.env.DB = good;
  assert.equal(await s.send(1), 200);
});
test("the same photo from a second device on the account is not charged again", async () => {
  const db = open();
  const phone = await setup({ db, user: "two" });
  const tablet = await setup({ db, user: "two" });
  assert.equal(await phone.send(7), 200);
  assert.equal(await tablet.send(7), 200);
  assert.equal(phone.used(), 1);
});
test("the allowance starts again next calendar month", async () => {
  const db = d1(open());
  const dec = Date.UTC(2026, 11, 31, 23, 59), jan = Date.UTC(2027, 0, 1, 0, 1);
  assert.equal(await reserve(db, "m", "a", 1, dec), "held");
  await commit(db, "m", "a", dec);
  assert.equal(await reserve(db, "m", "b", 1, dec), "full");
  assert.equal(await reserve(db, "m", "b", 1, jan), "held");
});
test("every way of saying nothing was found is free", () => {
  for (const c of ["", "not_an_item", "not an item", "Not an item.", "unknown", "unknown object", "Unknown item", "unidentified object", "N/A"])
    assert.equal(identified(c), false, c);
  for (const c of ["metal frame chair with woven seat", "lamp", "unknown maker ceramic vase"])
    assert.equal(identified(c), true, c);
});
test("the server states the result: model flag, malformed reply, timeout, chair, allowance", async () => {
  const s = await setup();
  const run = async (photo, response) => {
    s.env.AI = { run: response === null ? async () => { throw new Error("timeout"); } : async () => ({ response }) };
    const image_b64 = Buffer.from(String(photo).padEnd(400, "x")).toString("base64");
    const token = "a".repeat(64);
    s.db.prepare("INSERT OR IGNORE INTO sessions VALUES (?, ?, 0, ?)").run(await sha256Hex(token), s.user, Date.now() + 1e9);
    const r = await worker.fetch(new Request("https://a/analyze", { method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify({ image_b64 }) }), s.env);
    return r.json();
  };
  assert.equal((await run(1, '{"identified":false,"category":"object"}')).identified, false);
  assert.equal((await run(2, "I cannot help with that")).identified, false);
  assert.equal((await run(3, null)).ok, false);
  assert.equal(s.used(), 0);
  const chair = await run(4, '{"identified":true,"category":"a chair"}');
  assert.equal(chair.identified, true);
  assert.deepEqual(chair.allowance, { limit: 5, remaining: 4 });
  assert.equal(s.used(), 1);
});
