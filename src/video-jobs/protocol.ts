// Protokol tugas video antar-Muse — format pendek terstruktur, hemat token.
// Koordinator (Muse utama) memposting SATU baris JSON per tugas ke grup;
// worker membalas SATU baris JSON status. Tidak ada obrolan bebas di grup.

export type VideoJobStatus =
  | "queued" // menunggu worker
  | "claimed" // diambil worker
  | "generating"
  | "done" // video jadi, file terlampir di grup / path hasil
  | "limit" // worker kena limit generate -> failover ke akun lain
  | "failed"
  | "delivered"; // sudah terkirim ke Telegram oleh koordinator

export interface VideoJob {
  v: 1;
  kind: "video_job";
  id: string; // mis. "20261218-gelang-rantai_gold"
  niche: string; // gelang | snack | fishing | tumbler | home_living | ...
  product: string;
  still: string; // path/referensi still yang dilampirkan di grup
  prompt: string; // prompt image-to-video niche, apa adanya
  rules: string[]; // aturan singkat, mis. ["9:16","10-15s","no-voice","no-zoom"]
  status: VideoJobStatus;
  assignee: string | null; // uuid akun worker
  attempts: string[]; // uuid akun yang sudah mencoba (untuk failover)
  resultFile: string | null;
  telegramMessageId: number | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export type VideoJobReply =
  | { v: 1; kind: "claim"; id: string; by: string }
  | { v: 1; kind: "done"; id: string; by: string; file: string }
  | { v: 1; kind: "limit"; id: string; by: string }
  | { v: 1; kind: "fail"; id: string; by: string; why: string };

export function makeJob(input: {
  id: string;
  niche: string;
  product: string;
  still: string;
  prompt: string;
  rules: string[];
  nowMs?: number;
}): VideoJob {
  const now = input.nowMs ?? Date.now();
  return {
    v: 1,
    kind: "video_job",
    id: input.id,
    niche: input.niche,
    product: input.product,
    still: input.still,
    prompt: input.prompt,
    rules: input.rules,
    status: "queued",
    assignee: null,
    attempts: [],
    resultFile: null,
    telegramMessageId: null,
    createdAtMs: now,
    updatedAtMs: now,
  };
}

/** Satu baris untuk diposting ke grup. Lampirkan file still bersama pesan ini. */
export function encodeJobMessage(job: VideoJob): string {
  return "JOB " + JSON.stringify(job);
}

export function encodeReply(reply: VideoJobReply): string {
  return "REPLY " + JSON.stringify(reply);
}

export function decodeJobMessage(text: string): VideoJob | null {
  if (!text.startsWith("JOB ")) return null;
  try {
    const parsed = JSON.parse(text.slice(4)) as VideoJob;
    return parsed.kind === "video_job" && parsed.v === 1 ? parsed : null;
  } catch {
    return null;
  }
}

export function decodeReply(text: string): VideoJobReply | null {
  if (!text.startsWith("REPLY ")) return null;
  try {
    const parsed = JSON.parse(text.slice(6)) as VideoJobReply;
    if (parsed.v === 1 && ["claim", "done", "limit", "fail"].includes(parsed.kind)) {
      return parsed;
    }
  } catch {
    /* bukan JSON: coba format manusia di bawah */
  }
  // Format manusia yang benar-benar dikirim worker, mis.:
  // "REPLY done — job tes-001 (gelang_rantai_gold) selesai: ..."
  // "REPLY claim — job tes-001 mulai gw generate ..."
  // by dikosongkan; scan mengisinya dari sender pesan / assignee job.
  const m = text.match(
    /^REPLY\s+(claim|done|limit|fail)\b[^\n]*?\bjob\s+([A-Za-z0-9][A-Za-z0-9._-]*)/i,
  );
  if (!m) return null;
  const kind = m[1].toLowerCase() as VideoJobReply["kind"];
  const id = m[2];
  if (kind === "done") return { v: 1, kind, id, by: "", file: "" };
  if (kind === "fail") return { v: 1, kind, id, by: "", why: text.slice(0, 200) };
  return { v: 1, kind, id, by: "" };
}

/** Terapkan balasan worker ke job. Mengembalikan job baru (immutable). */
export function applyReply(job: VideoJob, reply: VideoJobReply, nowMs = Date.now()): VideoJob {
  if (reply.id !== job.id || job.status === "delivered") return job;
  const next: VideoJob = { ...job, updatedAtMs: nowMs };
  switch (reply.kind) {
    case "claim":
      if (job.status !== "queued") return job;
      next.status = "claimed";
      next.assignee = reply.by;
      if (!next.attempts.includes(reply.by)) next.attempts = [...next.attempts, reply.by];
      return next;
    case "done":
      next.status = "done";
      next.assignee = reply.by;
      next.resultFile = reply.file;
      return next;
    case "limit":
      // Failover: lepas assignment, antre lagi untuk akun lain.
      next.status = "queued";
      next.assignee = null;
      if (!next.attempts.includes(reply.by)) next.attempts = [...next.attempts, reply.by];
      return next;
    case "fail":
      next.status = "failed";
      next.assignee = null;
      if (!next.attempts.includes(reply.by)) next.attempts = [...next.attempts, reply.by];
      return next;
  }
}
