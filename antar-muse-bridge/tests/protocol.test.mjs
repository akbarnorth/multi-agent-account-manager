import { test } from "node:test";
import assert from "node:assert/strict";
import {
  canTransition, isEligible, validateJobInput, jobRowFromInput,
  signPayload, verifyPayload, COORDINATOR_WORKER_ID,
} from "../shared/protocol.mjs";

test("status transitions", () => {
  assert.equal(canTransition("queued", "claimed"), true);
  assert.equal(canTransition("claimed", "queued"), true); // limit/fail requeue
  assert.equal(canTransition("done", "delivered"), true);
  assert.equal(canTransition("delivered", "queued"), false); // never resend
  assert.equal(canTransition("queued", "delivered"), false);
});

test("coordinator can never take a job", () => {
  const job = { status: "queued", attempts: [] };
  assert.equal(isEligible(job, COORDINATOR_WORKER_ID, 0), false);
  assert.equal(isEligible(job, "worker-1", 0), true);
});

test("max 2 in flight and attempts excluded", () => {
  const job = { status: "queued", attempts: ["worker-1"] };
  assert.equal(isEligible(job, "worker-1", 0), false);
  assert.equal(isEligible(job, "worker-2", 2), false);
  assert.equal(isEligible(job, "worker-2", 1), true);
});

test("job input validation", () => {
  assert.deepEqual(validateJobInput({ id: "a-1", niche: "gelang", product: "x", prompt: "p", still_url: "https://x/y.jpg" }), []);
  assert.ok(validateJobInput({ id: "bad id!" }).length > 1);
  assert.equal(jobRowFromInput({ id: "a", niche: "n", product: "p", prompt: "x", still_url: "u" }).status, "queued");
});

test("webhook HMAC sign/verify", async () => {
  const body = JSON.stringify({ type: "job_done", id: "x" });
  const sig = await signPayload("secret", body);
  assert.equal(await verifyPayload("secret", body, sig), true);
  assert.equal(await verifyPayload("secret", body + " ", sig), false);
  assert.equal(await verifyPayload("wrong", body, sig), false);
});
