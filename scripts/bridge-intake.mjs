#!/usr/bin/env node
// Koordinator: polling queue di repo publik, ambil job done, unduh
// results/<id>.mp4, kompres + kirim Telegram (via video-coordinator.mjs),
// tandai delivered di queue lokal untuk di-push balik. Anti kirim ulang:
// job delivered / ber-telegramMessageId dilewati.
// Pakai: node scripts/bridge-intake.mjs [--repo akbarnorth/multi-agent-account-manager]
//        [--once] [--interval 30] [--dry-run]
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const a = process.argv.slice(2);
const get = (k, d) => { const i = a.indexOf(k); return i === -1 ? d : a[i + 1]; };
const repo = get("--repo", "akbarnorth/multi-agent-account-manager");
const dryRun = a.includes("--dry-run");
const raw = (p) => `https://raw.githubusercontent.com/${repo}/main/${p}`;
const workDir = get("--work-dir", "queue");
mkdirSync(join(workDir, "intake"), { recursive: true });

async function tick() {
  const res = await fetch(raw("queue/jobs.json"));
  if (!res.ok) { console.log(`queue belum ada (HTTP ${res.status})`); return; }
  const queue = await res.json();
  // pertahankan status delivered lokal (belum tentu ter-push balik)
  const localPath = join(workDir, "jobs.json");
  const local = existsSync(localPath) ? JSON.parse(readFileSync(localPath, "utf8")) : { jobs: [] };
  for (const lj of local.jobs) {
    const q = queue.jobs.find((j) => j.id === lj.id);
    if (q && lj.status === "delivered") Object.assign(q, lj);
  }
  let changed = false;
  for (const job of queue.jobs) {
    if (job.status !== "done" || job.telegramMessageId) continue;
    if (!job.resultFile?.startsWith("results/")) continue;
    const localVideo = join(workDir, "intake", `${job.id}.mp4`);
    if (!existsSync(localVideo)) {
      const v = await fetch(raw(job.resultFile));
      if (!v.ok) { console.error(`[${job.id}] unduh hasil HTTP ${v.status}`); continue; }
      writeFileSync(localVideo, Buffer.from(await v.arrayBuffer()));
    }
    job.resultFile = localVideo; changed = true;
  }
  writeFileSync(localPath, JSON.stringify(queue, null, 1));
  // video-coordinator membaca array job; beri manifest sementara
  const manifest = join(workDir, "intake-manifest.json");
  writeFileSync(manifest, JSON.stringify(queue.jobs, null, 1));
  execFileSync("node", ["scripts/video-coordinator.mjs", "--queue", manifest,
    ...(dryRun ? ["--dry-run"] : [])], { stdio: "inherit" });
  const after = JSON.parse(readFileSync(manifest, "utf8"));
  for (const aj of after) {
    const q = queue.jobs.find((j) => j.id === aj.id);
    if (q && aj.status === "delivered") {
      q.status = "delivered"; q.telegramMessageId = aj.telegramMessageId;
      q.resultFile = `results/${aj.id}.mp4`; q.updatedAtMs = Date.now(); changed = true;
    }
  }
  writeFileSync(localPath, JSON.stringify(queue, null, 1));
  console.log(changed
    ? "queue lokal diperbarui — push queue/jobs.json balik ke repo"
    : "tidak ada job done baru");
}
await tick();
if (!a.includes("--once")) {
  const sec = Number(get("--interval", "30"));
  setInterval(() => tick().catch((e) => console.error(e)), sec * 1000);
}
