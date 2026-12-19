#!/usr/bin/env node
// Coordinator intake: realtime, no polling.
// Subscribes outbound over WebSocket to Supabase Realtime (jobs UPDATE,
// status=done). The moment a worker's video lands in Storage, this process
// downloads it, verifies it, compresses to 720x1280 ~2-4MB (audio stripped
// except home living keep_audio), sends it to Telegram via the existing
// @arilaffiliate_bot helper, records message_id, marks the job delivered.
// Idempotent: a job with telegram_message_id (or in local delivered.json)
// is never sent twice. One catch-up query at startup covers downtime;
// after that everything is push.

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { loadCoordinatorConfig } from "./config.mjs";

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));

export function compressArgs(input, output, { keepAudio = false } = {}) {
  const args = [
    "-y", "-i", input,
    "-vf", "scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280",
    "-r", "30",
    "-c:v", "libx264", "-crf", "26", "-preset", "medium",
    "-pix_fmt", "yuv420p",
  ];
  if (keepAudio) args.push("-c:a", "aac", "-b:a", "96k");
  else args.push("-an");
  args.push("-movflags", "+faststart", output);
  return args;
}

export function parseTelegramMessageId(stdout) {
  try {
    const parsed = JSON.parse(stdout);
    const id = parsed?.result?.message_id ?? parsed?.message_id;
    return typeof id === "number" ? id : null;
  } catch {
    return null;
  }
}

export function shouldDeliver(job, deliveredIds) {
  if (!job || job.status !== "done") return false;
  if (job.telegram_message_id) return false;
  if (deliveredIds && deliveredIds.has(job.id)) return false;
  if (!job.result_path) return false;
  return true;
}

export function captionFor(job) {
  return `${job.niche} — ${job.product}`;
}

async function main() {
  const cfg = await loadCoordinatorConfig();
  const workDir = path.join(here, "intake-work");
  await fs.mkdir(workDir, { recursive: true });
  const statePath = path.join(here, "delivered.json");
  const delivered = new Set(JSON.parse(await fs.readFile(statePath, "utf8").catch(() => "[]")));
  const supaHeaders = {
    apikey: cfg.SUPABASE_SERVICE_KEY,
    authorization: `Bearer ${cfg.SUPABASE_SERVICE_KEY}`,
  };
  const log = (...a) => console.log(new Date().toISOString(), ...a);
  let chain = Promise.resolve();
  const enqueue = (job) => { chain = chain.then(() => deliver(job)).catch((e) => log("deliver error", job.id, String(e))); };

  async function patchJob(id, fields) {
    const res = await fetch(`${cfg.SUPABASE_URL}/rest/v1/jobs?id=eq.${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { ...supaHeaders, "content-type": "application/json", prefer: "return=representation" },
      body: JSON.stringify(fields),
    });
    if (!res.ok) throw new Error(`patch job ${id} failed: ${res.status}`);
    return (await res.json())[0];
  }

  async function deliver(job) {
    if (!shouldDeliver(job, delivered)) return;
    log("delivering", job.id, job.niche, job.product);
    const rawPath = path.join(workDir, `${job.id}.raw.mp4`);
    const outPath = path.join(workDir, `${job.niche}_${job.id}.mp4`);
    const dl = await fetch(`${cfg.SUPABASE_URL}/storage/v1/object/results/${job.result_path}`, {
      headers: supaHeaders,
    });
    if (!dl.ok) throw new Error(`result download failed: ${dl.status}`);
    await fs.writeFile(rawPath, Buffer.from(await dl.arrayBuffer()));

    const probe = await execFileAsync("ffprobe", [
      "-v", "error", "-show_entries", "format=duration", "-show_entries", "stream=width,height,codec_type",
      "-of", "json", rawPath,
    ]);
    log("probe", job.id, probe.stdout.replace(/\s+/g, " ").slice(0, 300));

    await execFileAsync("ffmpeg", compressArgs(rawPath, outPath, { keepAudio: job.keep_audio === true }));
    const { size } = await fs.stat(outPath);
    log("compressed", job.id, `${(size / 1024 / 1024).toFixed(2)}MB`);

    const sent = await execFileAsync("python3", [
      cfg.TELEGRAM_HELPER, "send-video", cfg.TELEGRAM_CHAT_ID, outPath,
      "--caption", captionFor(job),
    ]);
    const messageId = parseTelegramMessageId(sent.stdout);
    if (!messageId) throw new Error(`telegram send unconfirmed for ${job.id}: ${sent.stdout.slice(0, 300)}`);
    delivered.add(job.id);
    await fs.writeFile(statePath, JSON.stringify([...delivered], null, 2));
    await patchJob(job.id, { status: "delivered", telegram_message_id: messageId });
    log("delivered", job.id, "telegram message", messageId);
  }

  // Startup catch-up (single query), then realtime push only.
  const catchUp = await fetch(
    `${cfg.SUPABASE_URL}/rest/v1/jobs?status=eq.done&telegram_message_id=is.null&order=created_at.asc`,
    { headers: supaHeaders },
  );
  if (catchUp.ok) for (const job of await catchUp.json()) enqueue(job);

  const ref = new URL(cfg.SUPABASE_URL).hostname.split(".")[0];
  let attempt = 0;
  function connect() {
    const ws = new WebSocket(
      `wss://${ref}.supabase.co/realtime/v1/websocket?apikey=${cfg.SUPABASE_SERVICE_KEY}&vsn=1.0.0`,
    );
    let heartbeat = null;
    ws.addEventListener("open", () => {
      attempt = 0;
      log("realtime connected");
      ws.send(JSON.stringify({
        topic: "realtime:public:jobs",
        event: "phx_join",
        payload: {
          config: {
            postgres_changes: [{ event: "UPDATE", schema: "public", table: "jobs", filter: "status=eq.done" }],
          },
          access_token: cfg.SUPABASE_SERVICE_KEY,
        },
        ref: "1",
      }));
      heartbeat = setInterval(() => {
        try { ws.send(JSON.stringify({ topic: "phoenix", event: "heartbeat", payload: {}, ref: String(Date.now()) })); } catch { /* closing */ }
      }, 25_000);
    });
    ws.addEventListener("message", (msg) => {
      let data;
      try { data = JSON.parse(msg.data); } catch { return; }
      const record = data?.payload?.data?.record;
      if (data.event === "postgres_changes" && record) enqueue(record);
    });
    ws.addEventListener("close", () => {
      clearInterval(heartbeat);
      const wait = Math.min(30_000, 1000 * 2 ** attempt++);
      log(`realtime disconnected, reconnect in ${wait}ms`);
      setTimeout(connect, wait);
    });
    ws.addEventListener("error", () => { try { ws.close(); } catch { /* already closed */ } });
  }
  connect();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => { console.error(String(err)); process.exit(1); });
}
