import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker, { flatPicture, sawNothing } from "../worker.js";

const SOF = (w, h) => [0xff, 0xc0, 0, 17, 8, h >> 8, h & 255, w >> 8, w & 255, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0];
const jpeg = (w, h, size) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, ...SOF(w, h)]), Buffer.alloc(size, 7)]);
const ask = async (reply, photo = jpeg(640, 480, 40000)) => {
  let calls = 0;
  const req = new Request("https://x/analyze", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ image_b64: photo.toString("base64") }) });
  const env = { AI: { run: async () => { calls++; return { response: JSON.stringify(reply) }; } }, ANALYZER_DAILY_LIMIT: "99" };
  return { ...(await (await worker.fetch(req, env)).json()), calls };
};

test("nothing seen is not an item", async () => {
  for (const seen of ["", "nothing", "a blank photo", "solid gray background", "Blank."]) {
    const { item } = await ask({ seen, category: "teak sideboard", confidence: 0.8 });
    assert.equal(item.category, "", seen);
    assert.equal(item.confidence, 0);
  }
});

test("real items pass through", async () => {
  for (const seen of ["a gold pocket watch", "a black leather bag", "a dark wood table", "white plates on a table", "a blank notebook with leather cover", "a gray sofa on a white background", "blank vinyl records in a box", "a black screen protector", "an empty picture frame"])
    assert.equal((await ask({ seen, category: "thing", confidence: 0.8 })).item.category, "thing", seen);
});

test("a flat picture is answered without asking the model", async () => {
  const r = await ask({ seen: "beads", category: "beads", confidence: 0.9 }, jpeg(640, 480, 2000));
  assert.equal(r.item.category, "");
  assert.equal(r.result.kind, "identification_only");
  assert.equal(r.calls, 0);
});

test("detailed, tiny or unreadable pictures are never called flat", () => {
  assert.equal(flatPicture(jpeg(1568, 1045, 60000)), false);
  assert.equal(flatPicture(jpeg(120, 90, 100)), false);
  assert.equal(flatPicture(jpeg(1568, 1176, 48000)), false);
  assert.equal(flatPicture(Buffer.alloc(4000, 7)), false);
  assert.equal(flatPicture(Buffer.from([0xff, 0xd8, 0xff])), false);
});

test("a reply without the new field still works", () => assert.equal(sawNothing({ category: "watch" }), false));

test("the instructions hold no example item to copy", () => {
  const prompt = readFileSync(new URL("../worker.js", import.meta.url), "utf8").split("const SYSTEM = `")[1].split("`;")[0];
  assert.doesNotMatch(prompt, /teak|sideboard|e\.g\./);
});

test("AI run errors return 502 with a user message", async () => {
  const req = new Request("https://x/analyze", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ image_b64: jpeg(640, 480, 40000).toString("base64") }) });
  const env = { AI: { run: async () => { throw new Error("simulated AI failure"); } }, ANALYZER_DAILY_LIMIT: "99" };
  const res = await worker.fetch(req, env);
  assert.equal(res.status, 502);
  const j = await res.json();
  assert.equal(j.ok, false);
  assert.equal(j.error, "The photo check is not available right now. No check was used. Please try again later.");
});
