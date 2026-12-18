#!/usr/bin/env node
// Koordinator: siapkan job di queue/ untuk di-push ke repo (via connector
// GitHub teks). Still ditulis sebagai base64 .txt karena connector teks saja;
// aplikasi di HP mengubahnya jadi .jpg asli di repo sebelum dispatch.
// Pakai: node scripts/bridge-publish-job.mjs --id tes-001 --niche gelang \
//   --product gelang_rantai_gold --still /path/still.jpg --prompt "..." \
//   --rules 9:16,10s,no-voice [--queue-dir queue]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const a = process.argv.slice(2);
const get = (k) => { const i = a.indexOf(k); return i === -1 ? null : a[i + 1]; };
const [id, niche, product, still, prompt] =
  [get("--id"), get("--niche"), get("--product"), get("--still"), get("--prompt")];
if (!id || !niche || !product || !still || !prompt) {
  console.error("wajib: --id --niche --product --still --prompt"); process.exit(2);
}
const dir = get("--queue-dir") || "queue";
mkdirSync(join(dir, "stills"), { recursive: true });
writeFileSync(join(dir, "stills", `${id}.b64.txt`),
  readFileSync(still).toString("base64"));
const queuePath = join(dir, "jobs.json");
const queue = existsSync(queuePath)
  ? JSON.parse(readFileSync(queuePath, "utf8")) : { v: 1, jobs: [] };
const now = Date.now();
const job = { v: 1, kind: "video_job", id, niche, product,
  still: "", stillB64: `queue/stills/${id}.b64.txt`, prompt,
  rules: (get("--rules") || "").split(",").filter(Boolean),
  status: "queued", assignee: null, attempts: [], resultFile: null,
  telegramMessageId: null, createdAtMs: now, updatedAtMs: now,
  dispatchedAtMs: null };
queue.jobs = [...queue.jobs.filter((j) => j.id !== id), job];
writeFileSync(queuePath, JSON.stringify(queue, null, 1));
console.log(`job ${id} siap di ${queuePath} + still base64. Push queue/ ke repo, aplikasi akan dispatch otomatis.`);
