#!/usr/bin/env node
// Coordinator: publish one video job. Uploads the still to Supabase Storage,
// creates a signed URL, POSTs the job to the Worker, which pushes it to PC
// clients over WebSocket instantly. No GitHub queue, no polling.
//
// Usage:
//   node coordinator/publish.mjs --id 20261219-gelang_rantai_gold \
//     --niche gelang --product gelang_rantai_gold \
//     --still /path/still.jpg --prompt "Buatkan video vertikal 9:16 ..."
//   [--keep-audio]   home living only (voice over)

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateJobInput } from "../shared/protocol.mjs";
import { loadCoordinatorConfig } from "./config.mjs";

export function parseArgs(argv) {
  const out = { keep_audio: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--keep-audio") out.keep_audio = true;
    else if (a.startsWith("--")) out[a.slice(2).replace(/-/g, "_")] = argv[++i];
  }
  return out;
}

export function buildJobPayload(args, stillUrl) {
  return {
    id: args.id,
    niche: args.niche,
    product: args.product,
    prompt: args.prompt,
    still_url: stillUrl,
    rules: args.keep_audio ? ["9:16", "20s", "voice-over"] : ["9:16", "10s", "no-voice"],
    keep_audio: args.keep_audio === true,
  };
}

async function main() {
  const cfg = await loadCoordinatorConfig();
  const args = parseArgs(process.argv.slice(2));
  if (!args.still) throw new Error("--still <path> required");
  const bytes = await fs.readFile(args.still);
  const objectPath = `${args.id}.jpg`;
  const supaHeaders = {
    apikey: cfg.SUPABASE_SERVICE_KEY,
    authorization: `Bearer ${cfg.SUPABASE_SERVICE_KEY}`,
  };
  const up = await fetch(`${cfg.SUPABASE_URL}/storage/v1/object/stills/${objectPath}`, {
    method: "POST",
    headers: { ...supaHeaders, "content-type": "image/jpeg", "x-upsert": "true" },
    body: bytes,
  });
  if (!up.ok) throw new Error(`still upload failed: ${up.status} ${await up.text()}`);

  const sign = await fetch(`${cfg.SUPABASE_URL}/storage/v1/object/sign/stills/${objectPath}`, {
    method: "POST",
    headers: { ...supaHeaders, "content-type": "application/json" },
    body: JSON.stringify({ expiresIn: 7 * 24 * 3600 }),
  });
  if (!sign.ok) throw new Error(`still sign failed: ${sign.status} ${await sign.text()}`);
  const { signedURL } = await sign.json();
  const stillUrl = `${cfg.SUPABASE_URL}/storage/v1${signedURL}`;

  const payload = buildJobPayload(args, stillUrl);
  const errors = validateJobInput(payload);
  if (errors.length) throw new Error(errors.join("; "));

  const res = await fetch(`${cfg.WORKER_URL}/jobs`, {
    method: "POST",
    headers: { authorization: `Bearer ${cfg.BRIDGE_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`worker rejected job: ${res.status} ${JSON.stringify(body)}`);
  console.log(JSON.stringify(body, null, 2));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => { console.error(String(err)); process.exit(1); });
}
