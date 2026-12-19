import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyOutboxFile, nextBackoff, parseEnv, buildJobPacket } from "../pc-client/client.mjs";
import { compressArgs, parseTelegramMessageId, shouldDeliver, captionFor } from "../coordinator/intake.mjs";
import { parseArgs, buildJobPayload } from "../coordinator/publish.mjs";

test("outbox classification", () => {
  assert.deepEqual(classifyOutboxFile("job-1.mp4"), { jobId: "job-1", kind: "result" });
  assert.deepEqual(classifyOutboxFile("job-1.limit"), { jobId: "job-1", kind: "limit" });
  assert.deepEqual(classifyOutboxFile("job-1.fail"), { jobId: "job-1", kind: "fail" });
  assert.equal(classifyOutboxFile("notes.txt"), null);
});

test("reconnect backoff caps at 30s", () => {
  assert.equal(nextBackoff(0), 1000);
  assert.equal(nextBackoff(10), 30_000);
});

test("env parsing", () => {
  assert.deepEqual(parseEnv("A=1\n# comment\nB=\"two\"\n"), { A: "1", B: "two" });
});

test("job packet carries still path and instruction", () => {
  const packet = buildJobPacket({ id: "j1", prompt: "p" }, "/inbox/j1/still.jpg");
  assert.equal(packet.still_path, "/inbox/j1/still.jpg");
  assert.match(packet.instruction, /outbox/);
});

test("compress args: 720x1280, crf26, faststart, audio stripped by default", () => {
  const args = compressArgs("in.mp4", "out.mp4");
  assert.ok(args.includes("scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280"));
  assert.ok(args.includes("26"));
  assert.ok(args.includes("-an"));
  assert.ok(args.includes("+faststart"));
  const withAudio = compressArgs("in.mp4", "out.mp4", { keepAudio: true });
  assert.ok(!withAudio.includes("-an"));
  assert.ok(withAudio.includes("aac"));
});

test("telegram message id parsing + idempotent delivery gate", () => {
  assert.equal(parseTelegramMessageId(JSON.stringify({ ok: true, result: { message_id: 123 } })), 123);
  assert.equal(parseTelegramMessageId("garbage"), null);
  const job = { id: "j1", status: "done", result_path: "j1.mp4", telegram_message_id: null };
  assert.equal(shouldDeliver(job, new Set()), true);
  assert.equal(shouldDeliver({ ...job, telegram_message_id: 5 }, new Set()), false);
  assert.equal(shouldDeliver(job, new Set(["j1"])), false);
  assert.equal(shouldDeliver({ ...job, status: "claimed" }, new Set()), false);
  assert.equal(captionFor({ niche: "gelang", product: "gelang_rantai_gold" }), "gelang — gelang_rantai_gold");
});

test("publish args + payload rules per niche", () => {
  const args = parseArgs(["--id", "j1", "--niche", "snack", "--product", "x", "--still", "s.jpg", "--prompt", "p"]);
  assert.equal(args.id, "j1");
  assert.deepEqual(buildJobPayload(args, "https://u").rules, ["9:16", "10s", "no-voice"]);
  const home = parseArgs(["--id", "j2", "--niche", "home_living", "--product", "y", "--still", "s.jpg", "--prompt", "p", "--keep-audio"]);
  assert.equal(buildJobPayload(home, "https://u").keep_audio, true);
});
