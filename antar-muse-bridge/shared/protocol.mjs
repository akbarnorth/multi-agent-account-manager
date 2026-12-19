// Shared protocol for antar-Muse bridge v2.
// Runs in Cloudflare Worker, PC client (Node >= 18) and coordinator (Node).
// No dependencies. No polling anywhere: events move over WebSocket / webhook.

export const STATUSES = ["queued", "claimed", "generating", "done", "delivered", "failed"];

// The coordinator (main Muse) must never receive generate jobs: its quota
// is the one that ran out. Hard-coded default, cannot be removed by config.
export const COORDINATOR_WORKER_ID = "f57b7c2d-f74b-419d-ab05-f4b8fe8cf532";
export const MAX_IN_FLIGHT_PER_WORKER = 2;
export const CLAIM_LEASE_MINUTES = 15;

const TRANSITIONS = {
  queued: ["claimed", "failed"],
  claimed: ["generating", "done", "queued", "failed"], // queued = limit/fail/timeout requeue
  generating: ["done", "queued", "failed"],
  done: ["delivered"],
  delivered: [],
  failed: ["queued"],
};

export function canTransition(from, to) {
  return (TRANSITIONS[from] || []).includes(to);
}

export function isEligible(job, workerId, inFlightCount, excludedIds = []) {
  if (!job || job.status !== "queued") return false;
  if (!workerId) return false;
  if (workerId === COORDINATOR_WORKER_ID) return false;
  if (excludedIds.includes(workerId)) return false;
  if ((job.attempts || []).includes(workerId)) return false;
  if (inFlightCount >= MAX_IN_FLIGHT_PER_WORKER) return false;
  return true;
}

export function validateJobInput(input) {
  const errors = [];
  if (!input || typeof input !== "object") return ["body must be an object"];
  for (const field of ["id", "niche", "product", "prompt", "still_url"]) {
    if (!input[field] || typeof input[field] !== "string") errors.push(`${field} is required (string)`);
  }
  if (input.id && !/^[A-Za-z0-9._-]+$/.test(input.id)) errors.push("id may only contain letters, digits, dot, dash, underscore");
  if (input.rules !== undefined && !Array.isArray(input.rules)) errors.push("rules must be an array");
  if (input.keep_audio !== undefined && typeof input.keep_audio !== "boolean") errors.push("keep_audio must be boolean");
  return errors;
}

export function jobRowFromInput(input) {
  return {
    id: input.id,
    niche: input.niche,
    product: input.product,
    prompt: input.prompt,
    still_url: input.still_url,
    rules: input.rules || ["9:16", "10s", "no-voice"],
    keep_audio: input.keep_audio === true,
    status: "queued",
    attempts: [],
  };
}

// HMAC-SHA256 webhook signing (WebCrypto: available in Workers and Node 18+).
const enc = new TextEncoder();

async function hmacKey(secret) {
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export async function signPayload(secret, bodyString) {
  const key = await hmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(bodyString));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function verifyPayload(secret, bodyString, signatureHex) {
  if (!signatureHex || !/^[0-9a-f]+$/i.test(signatureHex)) return false;
  const expected = await signPayload(secret, bodyString);
  if (expected.length !== signatureHex.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signatureHex.toLowerCase().charCodeAt(i);
  return diff === 0;
}
