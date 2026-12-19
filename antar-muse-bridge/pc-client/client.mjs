#!/usr/bin/env node
// Antar-Muse bridge v2 — PC client (runs on the user's PC, Node >= 18, no deps).
//
// Realtime, no polling: connects to the Cloudflare Worker over WebSocket,
// receives job_available the instant the coordinator creates a job, claims
// it atomically (max 2 in flight for this PC), downloads the still photo,
// and hands the job to the local worker accounts.
//
// Hand-off contract (this is the one seam that touches the multi-agent app):
//   inbox/<job-id>/job.json   full job incl. prompt + rules
//   inbox/<job-id>/still.jpg  product still photo (real attachment file)
//   If WORKER_CMD is set it is run with env JOB_ID, JOB_DIR, STILL_PATH,
//   PROMPT. The command / worker account must then produce ONE of:
//   outbox/<job-id>.mp4    finished video  -> uploaded, job done
//   outbox/<job-id>.limit  text reason     -> job requeued to another worker
//   outbox/<job-id>.fail   text reason     -> job requeued to another worker
// The client watches outbox/ with fs.watch and uploads immediately.
// It never sees Supabase keys; only WORKER_URL + BRIDGE_TOKEN.

import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import { watch } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_IN_FLIGHT_PER_WORKER, COORDINATOR_WORKER_ID } from "../shared/protocol.mjs";

export function nextBackoff(attempt) {
  return Math.min(30_000, 1000 * 2 ** attempt);
}

export function classifyOutboxFile(name) {
  const m = name.match(/^(.+)\.(mp4|limit|fail)$/i);
  if (!m) return null;
  return { jobId: m[1], kind: m[2].toLowerCase() === "mp4" ? "result" : m[2].toLowerCase() };
}

export function buildJobPacket(job, stillPath) {
  return {
    ...job,
    still_path: stillPath,
    instruction:
      "Buat video dari foto still terlampir (still.jpg) sesuai prompt. " +
      "Simpan hasil sebagai outbox/<id>.mp4, atau tulis outbox/<id>.limit bila kena limit generate.",
  };
}

export function parseEnv(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (m && !line.trim().startsWith("#")) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

async function loadConfig() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  let fileEnv = {};
  try { fileEnv = parseEnv(await fs.readFile(path.join(here, ".env"), "utf8")); } catch { /* env only */ }
  const cfg = { ...fileEnv, ...process.env };
  for (const key of ["WORKER_URL", "BRIDGE_TOKEN", "WORKER_ID"]) {
    if (!cfg[key]) throw new Error(`missing ${key} (set in pc-client/.env)`);
  }
  if (cfg.WORKER_ID === COORDINATOR_WORKER_ID) {
    throw new Error("WORKER_ID is the coordinator account; it must never take jobs");
  }
  cfg.WORKER_URL = cfg.WORKER_URL.replace(/\/$/, "");
  cfg.INBOX = cfg.INBOX || path.join(here, "inbox");
  cfg.OUTBOX = cfg.OUTBOX || path.join(here, "outbox");
  return cfg;
}

async function main() {
  const cfg = await loadConfig();
  await fs.mkdir(cfg.INBOX, { recursive: true });
  await fs.mkdir(path.join(cfg.OUTBOX, "done"), { recursive: true });
  const inFlight = new Set();
  const headers = { authorization: `Bearer ${cfg.BRIDGE_TOKEN}`, "content-type": "application/json" };
  const log = (...a) => console.log(new Date().toISOString(), ...a);

  async function api(pathname, init = {}) {
    const res = await fetch(`${cfg.WORKER_URL}${pathname}`, { ...init, headers: { ...headers, ...(init.headers || {}) } });
    const body = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, body };
  }

  async function handleOutboxFile(name) {
    const classified = classifyOutboxFile(name);
    if (!classified) return;
    const { jobId, kind } = classified;
    const file = path.join(cfg.OUTBOX, name);
    try {
      if (kind === "result") {
        const bytes = await fs.readFile(file);
        if (!bytes.length) return; // still being written; watch will fire again
        const res = await fetch(`${cfg.WORKER_URL}/jobs/${encodeURIComponent(jobId)}/result`, {
          method: "POST",
          headers: { authorization: `Bearer ${cfg.BRIDGE_TOKEN}`, "x-worker-id": cfg.WORKER_ID, "content-type": "video/mp4" },
          body: bytes,
        });
        log("upload result", jobId, res.status);
        if (!res.ok) return; // keep file; retry on next watch event / restart scan
      } else {
        const why = (await fs.readFile(file, "utf8").catch(() => "")).trim();
        const r = await api(`/jobs/${encodeURIComponent(jobId)}/report`, {
          method: "POST",
          body: JSON.stringify({ worker_id: cfg.WORKER_ID, kind, why }),
        });
        log("report", kind, jobId, r.status);
        if (!r.ok && r.status !== 409) return;
      }
      await fs.rename(file, path.join(cfg.OUTBOX, "done", name)).catch(() => {});
      inFlight.delete(jobId);
    } catch (err) {
      log("outbox error", name, String(err));
    }
  }

  // Startup scan only (results finished while client was off), then fs.watch.
  for (const name of await fs.readdir(cfg.OUTBOX).catch(() => [])) {
    if (name !== "done") await handleOutboxFile(name);
  }
  let debounce = null;
  watch(cfg.OUTBOX, (_event, name) => {
    if (!name) return;
    clearTimeout(debounce);
    debounce = setTimeout(() => handleOutboxFile(name.toString()), 800);
  });

  async function takeJob(job) {
    if (inFlight.size >= MAX_IN_FLIGHT_PER_WORKER || inFlight.has(job.id)) return;
    const claim = await api(`/jobs/${encodeURIComponent(job.id)}/claim`, {
      method: "POST",
      body: JSON.stringify({ worker_id: cfg.WORKER_ID }),
    });
    if (!claim.ok) { log("claim lost", job.id, claim.status); return; }
    const claimed = claim.body.job;
    inFlight.add(claimed.id);
    log("claimed", claimed.id, claimed.niche, claimed.product);

    const dir = path.join(cfg.INBOX, claimed.id);
    await fs.mkdir(dir, { recursive: true });
    const stillPath = path.join(dir, "still.jpg");
    const stillRes = await fetch(claimed.still_url);
    if (!stillRes.ok) {
      await api(`/jobs/${encodeURIComponent(claimed.id)}/report`, {
        method: "POST",
        body: JSON.stringify({ worker_id: cfg.WORKER_ID, kind: "fail", why: `still download ${stillRes.status}` }),
      });
      inFlight.delete(claimed.id);
      return;
    }
    await new Promise((resolve, reject) => {
      const out = createWriteStream(stillPath);
      stillRes.body.pipeTo(new WritableStream({
        write: (chunk) => new Promise((r) => out.write(chunk, r)),
        close: () => out.end(resolve),
        abort: reject,
      })).catch(reject);
    });
    await fs.writeFile(path.join(dir, "job.json"), JSON.stringify(buildJobPacket(claimed, stillPath), null, 2));
    await api(`/jobs/${encodeURIComponent(claimed.id)}/generating`, {
      method: "POST",
      body: JSON.stringify({ worker_id: cfg.WORKER_ID }),
    });

    if (cfg.WORKER_CMD) {
      log("running WORKER_CMD for", claimed.id);
      const child = spawn(cfg.WORKER_CMD, {
        shell: true,
        stdio: "inherit",
        env: {
          ...process.env,
          JOB_ID: claimed.id, JOB_DIR: dir, STILL_PATH: stillPath,
          PROMPT: claimed.prompt, OUTBOX: cfg.OUTBOX, WORKER_ID: cfg.WORKER_ID,
        },
      });
      child.on("exit", (code) => log("WORKER_CMD exit", claimed.id, code));
    } else {
      log("job packet ready (no WORKER_CMD set):", dir);
    }
  }

  let attempt = 0;
  function connect() {
    const wsUrl = cfg.WORKER_URL.replace(/^http/, "ws") +
      `/ws?worker_id=${encodeURIComponent(cfg.WORKER_ID)}&token=${encodeURIComponent(cfg.BRIDGE_TOKEN)}`;
    const ws = new WebSocket(wsUrl);
    let ping = null;
    ws.addEventListener("open", async () => {
      attempt = 0;
      log("connected to bridge as", cfg.WORKER_ID);
      ping = setInterval(() => { try { ws.send(JSON.stringify({ type: "ping" })); } catch { /* closing */ } }, 25_000);
      // One-shot catch-up of jobs queued while this PC was off.
      const r = await api("/jobs/queued");
      if (r.ok) for (const job of r.body.jobs || []) await takeJob(job);
    });
    ws.addEventListener("message", async (msg) => {
      let event;
      try { event = JSON.parse(msg.data); } catch { return; }
      if (event.type === "job_available" && event.job) await takeJob(event.job);
      else if (event.type === "hello") log("bridge hello, PCs connected:", event.connected);
    });
    ws.addEventListener("close", () => {
      clearInterval(ping);
      const wait = nextBackoff(attempt++);
      log(`disconnected, reconnect in ${wait}ms`);
      setTimeout(connect, wait);
    });
    ws.addEventListener("error", () => { try { ws.close(); } catch { /* already closed */ } });
  }
  connect();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
