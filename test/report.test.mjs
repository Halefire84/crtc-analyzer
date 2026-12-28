import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";

const store = () => { const m = new Map(); return { m, put: async (k, v, o) => { m.set(k, { v: JSON.parse(v), o }); } }; };
const send = (env, body, ip = "203.0.113.50") => worker.fetch(new Request("https://x/report", { method: "POST", headers: { "cf-connecting-ip": ip }, body: typeof body === "string" ? body : JSON.stringify(body) }), env);

test("a report is saved with the answer and reason, and nothing about the person", async () => {
  const REPORTS = store();
  const r = await send({ REPORTS }, { reason: "offensive", category: "brass lamp", guess: "x".repeat(900), photo: "SECRET", email: "me@example.com" });
  assert.equal(r.status, 200);
  const [[key, { v, o }]] = [...REPORTS.m];
  assert.match(key, /^offensive:/);
  assert.deepEqual(Object.keys(v), ["at", "reason", "category", "guess", "notes", "app"]);
  assert.equal(v.category, "brass lamp"); assert.equal(v.guess.length, 200); assert.equal(o.expirationTtl, 180 * 86400);
  assert.doesNotMatch(JSON.stringify([key, v]), /SECRET|example\.com|203\.0/);
});
test("bad reports are refused", async () => {
  const env = { REPORTS: store() };
  for (const b of ["not json", "null", { reason: "spam" }, {}]) assert.equal((await send(env, b)).status, 400);
  assert.equal((await send(env, { reason: "wrong", notes: "x".repeat(5000) })).status, 413);
  assert.equal(env.REPORTS.m.size, 0);
});
test("one connection cannot flood reports, and others still can report", async () => {
  const env = { REPORTS: store() };
  for (let i = 0; i < 10; i++) assert.equal((await send(env, { reason: "wrong" }, "203.0.113.51")).status, 200);
  assert.equal((await send(env, { reason: "wrong" }, "203.0.113.51")).status, 429);
  assert.equal((await send(env, { reason: "wrong" }, "203.0.113.52")).status, 200);
});
test("with no storage, or broken storage, it says so instead of pretending", async () => {
  assert.equal((await send({}, { reason: "wrong" })).status, 503);
  assert.equal((await send({ REPORTS: { put: async () => { throw new Error("down"); } } }, { reason: "wrong" }, "203.0.113.53")).status, 503);
});
