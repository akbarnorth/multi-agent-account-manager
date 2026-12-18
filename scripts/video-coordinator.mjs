#!/usr/bin/env node
// Koordinator intake hasil video dari worker Muse lain.
// Alur: baca antrean job (JSON) -> untuk job status "done" yang belum
// terkirim: kompres 720x1280 (~2-4MB, tanpa audio kecuali --keep-audio),
// kirim via helper Telegram yang sudah ada, catat message_id, tandai
// "delivered". Job yang sudah delivered TIDAK pernah dikirim ulang.
//
// Pakai:
//   node scripts/video-coordinator.mjs --queue jobs.json [--dry-run] [--keep-audio]
//
// jobs.json: array VideoJob (lihat src/video-jobs/protocol.ts).
// resultFile = path file video hasil worker di mesin koordinator.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const keepAudio = args.includes("--keep-audio");
const queueIdx = args.indexOf("--queue");
if (queueIdx === -1 || !args[queueIdx + 1]) {
  console.error("wajib: --queue <jobs.json>");
  process.exit(2);
}
const queuePath = args[queueIdx + 1];
const CHAT_ID = process.env.TELEGRAM_CHAT_ID || "6713847668";
const HELPER =
  process.env.TELEGRAM_HELPER ||
  join(process.env.HOME, "workspace/custom-connectors/custom.telegram-bot/bin/telegram.py");

const jobs = JSON.parse(readFileSync(queuePath, "utf8"));
let changed = false;

for (const job of jobs) {
  if (job.status === "delivered" || job.telegramMessageId) continue; // anti dobel
  if (job.status !== "done" || !job.resultFile) continue;
  // resultFile boleh path lokal atau URL media grup (unduh ke intake/).
  if (/^https?:\/\//.test(job.resultFile)) {
    const dir = join(dirname(queuePath), "intake");
    mkdirSync(dir, { recursive: true });
    const local = join(dir, `${job.id}.mp4`);
    if (!existsSync(local)) {
      if (dryRun) { console.log(`[dry-run] ${job.id}: unduh ${job.resultFile} -> ${local}`); continue; }
      const res = await fetch(job.resultFile);
      if (!res.ok) { console.error(`[${job.id}] unduh gagal HTTP ${res.status}`); continue; }
      writeFileSync(local, Buffer.from(await res.arrayBuffer()));
    }
    job.resultFile = local; changed = true;
  }
  if (!existsSync(job.resultFile)) {
    console.error(`[${job.id}] file hasil tidak ada: ${job.resultFile}`);
    continue;
  }
  const out = join(dirname(job.resultFile), basename(job.resultFile, ".mp4") + "_kirim.mp4");
  const ff = ["-y", "-v", "error", "-i", job.resultFile,
    "-vf", "scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2",
    "-c:v", "libx264", "-crf", "26", "-preset", "medium", "-pix_fmt", "yuv420p",
    "-movflags", "+faststart"];
  if (!keepAudio) ff.push("-an"); else ff.push("-c:a", "aac");
  ff.push(out);
  if (dryRun) {
    console.log(`[dry-run] ${job.id}: ffmpeg ${ff.join(" ")}`);
    console.log(`[dry-run] ${job.id}: kirim ${out} ke chat ${CHAT_ID} caption "${job.product}"`);
    continue;
  }
  execFileSync("ffmpeg", ff, { stdio: "inherit" });
  const stdout = execFileSync(
    "python3",
    [HELPER, "send-video", CHAT_ID, out, "--caption", job.product],
    { encoding: "utf8" },
  );
  const res = JSON.parse(stdout);
  const messageId = res?.result?.message_id;
  if (!messageId) throw new Error(`[${job.id}] kirim gagal: ${stdout}`);
  job.status = "delivered";
  job.telegramMessageId = messageId;
  job.updatedAtMs = Date.now();
  changed = true;
  console.log(`[${job.id}] terkirim, message_id=${messageId}`);
}

if (changed) writeFileSync(queuePath, JSON.stringify(jobs, null, 2) + "\n");
console.log("selesai");
