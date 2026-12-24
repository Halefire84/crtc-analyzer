import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createVerify } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { verifyPlay, purchaseSession } from "../play.js";
import { planFor, userFor } from "../quota.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const SECRET = JSON.stringify({ client_email: "test@example.invalid", private_key: privateKey });
const NOW = Date.UTC(2026, 11, 23);
const TOKEN = "purchase-token-0001";

function d1(db) {
  return { prepare(sql) {
    let args = [];
    const call = (m) => { const q = db.prepare(sql); return args.length ? q[m](Object.fromEntries(args.map((v, i) => ["?" + (i + 1), v]))) : q[m](); };
    return { bind(...a) { args = a; return this; }, async first() { return call("get") ?? null; }, async all() { return { results: call("all") }; }, async run() { return { meta: { changes: Number(call("run").changes) } }; } };
  } };
}
function setup() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../migrations/001_quota.sql", import.meta.url), "utf8"));
  db.exec("CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);" +
    "CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);" +
    "INSERT INTO users SELECT column1, column1, 0 FROM (VALUES ('u'), ('first'), ('second'), ('a'), ('b'))");
  const google = { sku: "appraze_pro_monthly", state: "SUBSCRIPTION_STATE_ACTIVE", expiry: "2027-01-23T00:00:00Z", voided: [], status: 200, asked: [] };
  const fetcher = async (url, init) => {
    google.asked.push(url);
    if (url.endsWith("/token")) {
      const [h, c, sig] = new URLSearchParams(init.body).get("assertion").split(".");
      assert.ok(createVerify("RSA-SHA256").update(h + "." + c).verify(publicKey, Buffer.from(sig, "base64url")), "signature");
      return Response.json({ access_token: "at" });
    }
    if (url.includes("voidedpurchases")) return Response.json({ voidedPurchases: google.voided.map((purchaseToken) => ({ purchaseToken })) });
    return Response.json({ linkedPurchaseToken: google.linked, subscriptionState: google.state, lineItems: [{ productId: google.sku, expiryTime: google.expiry }] }, { status: google.status });
  };
  const env = { DB: d1(db), PLAY_SERVICE_ACCOUNT: SECRET };
  const verify = (user = "u", sku = "appraze_pro_monthly", token = TOKEN) => verifyPlay(env, user, sku, token, NOW, fetcher);
  const rows = () => db.prepare("SELECT COUNT(*) n FROM entitlements").get().n;
  return { env, db, google, verify, rows, plan: (user = "u") => planFor(env.DB, user, NOW) };
}
const refused = (status) => (e) => e.status === status;

test("an active subscription grants the plan Google names, and restoring repeats it", async () => {
  const s = setup();
  assert.equal((await s.verify()).renews, true);
  assert.equal((await s.verify()).plan, "pro");
  assert.equal(s.rows(), 1);
  assert.equal(await s.plan(), "pro");
});
test("a client cannot claim a bigger plan than it bought", async () => {
  const s = setup();
  await assert.rejects(s.verify("u", "appraze_business_monthly"), refused(402));
  assert.equal(await s.plan(), "free");
});
test("cancelled keeps access; on hold, pending and expired do not", async () => {
  const s = setup();
  s.google.state = "SUBSCRIPTION_STATE_CANCELED";
  assert.equal((await s.verify()).renews, false);
  assert.equal(await s.plan(), "pro");
  for (const state of ["SUBSCRIPTION_STATE_ON_HOLD", "SUBSCRIPTION_STATE_PENDING", "SUBSCRIPTION_STATE_EXPIRED"]) {
    s.google.state = state;
    await assert.rejects(s.verify(), refused(402));
    assert.equal(await s.plan(), "free", state);
  }
});
test("a refund ends the entitlement at the next check", async () => {
  const s = setup();
  await s.verify();
  s.google.voided = [TOKEN];
  await assert.rejects(s.verify(), refused(402));
  assert.equal(await s.plan(), "free");
});
test("an outage keeps what was already verified", async () => {
  const s = setup();
  await s.verify();
  s.google.status = 500;
  await assert.rejects(s.verify(), refused(503));
  assert.equal(await s.plan(), "pro");
});
test("one purchase serves one account", async () => {
  const s = setup();
  await s.verify("first");
  await assert.rejects(s.verify("second"), refused(409));
  assert.equal(await s.plan("second"), "free");
});
test("bad input and missing configuration never reach Google", async () => {
  const s = setup();
  await assert.rejects(s.verify("u", "appraze_pro_monthly", "../../other?x=1"), refused(400));
  await assert.rejects(s.verify("u", "toString"), refused(400));
  delete s.env.PLAY_SERVICE_ACCOUNT;
  await assert.rejects(s.verify(), refused(503));
  assert.equal(s.google.asked.length, 0);
});
test("an earlier purchase stays with its account after a newer one", async () => {
  const s = setup();
  await s.verify("first");
  await s.verify("first", "appraze_pro_monthly", "purchase-token-0002");
  await assert.rejects(s.verify("second"), refused(409));
});
test("two accounts presenting one purchase at once: only one gets it", async () => {
  const s = setup();
  const both = await Promise.allSettled([s.verify("a"), s.verify("b")]);
  assert.equal(both.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(s.rows(), 1);
});
test("a downgrade replaces the old purchase at once", async () => {
  const s = setup();
  await s.verify();
  Object.assign(s.google, { sku: "appraze_starter_monthly", linked: TOKEN });
  await s.verify("u", "appraze_starter_monthly", "purchase-token-0002");
  assert.equal(await s.plan(), "starter");
});
test("after an account is deleted the buyer can restore on a new one", async () => {
  const s = setup();
  await s.verify("first");
  s.db.exec("DELETE FROM users WHERE id = 'first'");
  assert.equal((await s.verify("second")).plan, "pro");
  assert.equal(await s.plan("second"), "pro");
  assert.equal(s.rows(), 1);
});
test("a renewal moves the expiry; an expired purchase stays with its account", async () => {
  const s = setup();
  const first = (await s.verify("first")).expiresAt;
  s.google.expiry = "2027-02-23T00:00:00Z";
  assert.ok((await s.verify("first")).expiresAt > first);
  s.google.state = "SUBSCRIPTION_STATE_EXPIRED";
  await assert.rejects(s.verify("first"), refused(402));
  s.google.state = "SUBSCRIPTION_STATE_ACTIVE";
  await assert.rejects(s.verify("second"), refused(409));
});
test("a buyer without an account is known by the purchase, and keeps that identity on restore and upgrade", async () => {
  const s = setup();
  const first = await s.verify(null);
  assert.match(first.userId, /^play-/);
  assert.equal((await s.verify(null)).userId, first.userId);
  Object.assign(s.google, { sku: "appraze_business_monthly", linked: TOKEN });
  assert.equal((await s.verify(null, "appraze_business_monthly", "purchase-token-0002")).userId, first.userId);
  assert.equal(await s.plan(first.userId), "business");
});
test("a token alone never opens a real account's purchase", async () => {
  const s = setup();
  await s.verify("first");
  await assert.rejects(s.verify(null), refused(409));
});
test("an inactive purchase creates no identity", async () => {
  const s = setup();
  s.google.state = "SUBSCRIPTION_STATE_EXPIRED";
  await assert.rejects(s.verify(null), refused(402));
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM users WHERE id LIKE 'play-%'").get().n, 0);
});
test("purchase sessions work, are capped, and end with the purchase", async () => {
  const s = setup();
  const { userId, expiresAt } = await s.verify(null);
  const tokens = [];
  for (let i = 0; i < 5; i++) tokens.push(await purchaseSession(s.env.DB, userId, expiresAt, NOW + i));
  assert.equal(await userFor(s.env.DB, "Bearer " + tokens[4], NOW + 10), userId);
  assert.equal(await userFor(s.env.DB, "Bearer " + tokens[0], NOW + 10), null);
  assert.equal(await userFor(s.env.DB, "Bearer " + tokens[4], expiresAt + 1), null);
});
