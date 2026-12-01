import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { pairLines, activeMeetingAsr, listMeetingAsr } from "../src/meeting-asr.js";
import { pcmToWav, tencentQuery, tencentSign } from "../src/meeting-asr-tencent.js";
import type { Tx } from "../src/db.js";

test("tencent query is sorted and the signature covers that exact text", () => {
  const query = tencentQuery({ b: "a b", a: 1 });
  assert.equal(query, "a=1&b=a%20b");
  const source = `asr.cloud.tencent.com/asr/v2/100?${query}`;
  assert.equal(tencentSign("secret", source), createHmac("sha1", "secret").update(source).digest("base64"));
});

test("pcm becomes a 16 kHz mono wav", () => {
  const wav = pcmToWav(Buffer.from([1, 2]));
  assert.equal(wav.length, 46);
  assert.equal(wav.subarray(0, 4).toString(), "RIFF");
  assert.equal(wav.readUInt32LE(40), 2);
  assert.equal(wav.readUInt32LE(24), 16000);
});

test("bilingual lines stay stacked paragraphs", () => {
  assert.equal(pairLines(" Hello ", " 你好 "), "Hello\n\n你好");
});

test("no enabled provider means meeting asr is off", async () => {
  const tx = {
    one: async () => null,
    rows: async () => [],
  } as unknown as Tx;
  assert.equal(await activeMeetingAsr(tx, {} as never), null);
  const listed = await listMeetingAsr(tx);
  assert.deepEqual(listed.map((item) => item.provider), ["tencent"]);
  assert.equal(listed[0]?.enabled, false);
  assert.equal(listed[0]?.configured, false);
});
