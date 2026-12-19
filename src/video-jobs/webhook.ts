// Bridge v2 realtime: aplikasi (Windows/Android) <-> Cloudflare Worker relay
// <-> Supabase (project antar-muse). Tanpa polling GitHub: job di-push lewat
// WebSocket, aplikasi claim atomik, dispatch ke worker grup (targetedOnly),
// hasil video di-upload balik ke relay -> Supabase Storage -> koordinator
// kompres + kirim Telegram. Token hanya BRIDGE_TOKEN di localStorage;
// service_role Supabase tidak pernah ada di aplikasi.
import type { VideoJob } from "./protocol.ts";

export interface WebhookConfig {
  relayUrl: string; // https://antar-muse-bridge.<sub>.workers.dev
  bridgeToken: string;
  groupId: string;
  workerId: string; // id perangkat ini, mis. pc-aril-1 / android-aril-1
  excludedWorkerIds?: string[];
}

export interface RelayJobRow {
  id: string; niche: string; product: string; prompt: string;
  still_url: string; rules?: string[]; keep_audio?: boolean;
  status: string; assignee?: string | null; attempts?: string[];
  result_path?: string | null; telegram_message_id?: number | null;
  created_at?: string; updated_at?: string;
}

export interface RelayGalleryItem {
  id: string; niche: string; product: string; assignee?: string | null;
  status: string; telegram_message_id?: number | null;
  created_at?: string; updated_at?: string; url: string; filename: string;
}

const CFG_KEY = "maam.videoWebhook.v1";
export function loadWebhookConfig(): WebhookConfig | null {
  try {
    const raw = localStorage.getItem(CFG_KEY);
    const cfg = raw ? (JSON.parse(raw) as WebhookConfig) : null;
    if (!cfg?.relayUrl || !cfg?.bridgeToken || !cfg?.groupId) return null;
    return { ...cfg, relayUrl: cfg.relayUrl.replace(/\/+$/, ""),
      workerId: cfg.workerId || defaultWorkerId() };
  } catch { return null; }
}
export function saveWebhookConfig(cfg: WebhookConfig | null): void {
  try {
    if (cfg) localStorage.setItem(CFG_KEY, JSON.stringify({
      ...cfg, relayUrl: cfg.relayUrl.replace(/\/+$/, ""),
      workerId: cfg.workerId || defaultWorkerId() }));
    else localStorage.removeItem(CFG_KEY);
  } catch { /* abaikan */ }
}
export function defaultWorkerId(): string {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const kind = /android/i.test(ua) ? "android" : /windows/i.test(ua) ? "pc" : "app";
  let suffix = "";
  try {
    suffix = localStorage.getItem("maam.videoWebhook.device") || "";
    if (!suffix) {
      suffix = Math.random().toString(36).slice(2, 8);
      localStorage.setItem("maam.videoWebhook.device", suffix);
    }
  } catch { suffix = "1"; }
  return `${kind}-${suffix}`;
}

/** Baris jobs Supabase -> VideoJob lokal aplikasi. */
export function relayJobToVideoJob(row: RelayJobRow): VideoJob {
  const ts = (s?: string) => (s ? Date.parse(s) || Date.now() : Date.now());
  const status = (["queued","claimed","generating","done","delivered","failed"]
    .includes(row.status) ? row.status : "queued") as VideoJob["status"];
  return {
    v: 1, kind: "video_job", id: row.id, niche: row.niche,
    product: row.product, still: row.still_url, prompt: row.prompt,
    rules: row.rules?.length ? row.rules : ["9:16", "10s", "no-voice"],
    status, assignee: row.assignee ?? null, attempts: row.attempts ?? [],
    resultFile: row.result_path ?? null,
    telegramMessageId: row.telegram_message_id ?? null,
    createdAtMs: ts(row.created_at), updatedAtMs: ts(row.updated_at),
  };
}

export class RelayClient {
  cfg: WebhookConfig;
  fetchFn: typeof fetch;
  constructor(cfg: WebhookConfig, fetchFn: typeof fetch = (...a) => fetch(...a)) {
    this.cfg = { ...cfg, relayUrl: cfg.relayUrl.replace(/\/+$/, "") };
    this.fetchFn = fetchFn;
  }
  private async call(path: string, init: RequestInit = {}): Promise<any> {
    const res = await this.fetchFn(`${this.cfg.relayUrl}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${this.cfg.bridgeToken}`,
        "content-type": "application/json", ...(init.headers || {}) },
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`relay ${path} gagal (${res.status}): ${body?.error || ""}`);
    return body;
  }
  async health(): Promise<boolean> {
    const res = await this.fetchFn(`${this.cfg.relayUrl}/health`);
    return res.ok;
  }
  async queued(): Promise<VideoJob[]> {
    const body = await this.call("/jobs/queued");
    return (body.jobs ?? []).map(relayJobToVideoJob);
  }
  /** Claim atomik atas nama perangkat ini; null = kalah/penuh/tidak eligible. */
  async claim(jobId: string): Promise<VideoJob | null> {
    try {
      const body = await this.call(`/jobs/${encodeURIComponent(jobId)}/claim`, {
        method: "POST", body: JSON.stringify({ worker_id: this.cfg.workerId }) });
      return body.job ? relayJobToVideoJob(body.job) : null;
    } catch (e) {
      if (String(e).includes("(409)")) return null;
      throw e;
    }
  }
  async report(jobId: string, kind: "limit" | "fail", why?: string): Promise<void> {
    await this.call(`/jobs/${encodeURIComponent(jobId)}/report`, {
      method: "POST",
      body: JSON.stringify({ worker_id: this.cfg.workerId, kind, why: why || null }) });
  }
  /** Upload hasil video; relay simpan ke Supabase + tandai done. */
  async uploadResult(jobId: string, bytes: Uint8Array): Promise<any> {
    const res = await this.fetchFn(
      `${this.cfg.relayUrl}/jobs/${encodeURIComponent(jobId)}/result`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.cfg.bridgeToken}`,
          "content-type": "video/mp4", "x-worker-id": this.cfg.workerId },
        body: bytes as unknown as BodyInit,
      });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`upload hasil ${jobId} gagal (${res.status}): ${body?.error || ""}`);
    return body;
  }
  async gallery(): Promise<RelayGalleryItem[]> {
    const body = await this.call("/gallery");
    return (body.jobs ?? body.videos ?? body.items ?? [])
      .filter((v: RelayGalleryItem) => v.url);
  }
  wsUrl(): string {
    const base = this.cfg.relayUrl.replace(/^http/, "ws");
    return `${base}/ws?token=${encodeURIComponent(this.cfg.bridgeToken)}` +
      `&worker_id=${encodeURIComponent(this.cfg.workerId)}`;
  }
}

export type RelayEvent =
  | { type: "job_available"; job: RelayJobRow }
  | { type: "job_claimed" | "job_done"; job: RelayJobRow }
  | { type: "hello" | "pong"; [k: string]: unknown };

export function parseRelayEvent(text: string): RelayEvent | null {
  try {
    const data = JSON.parse(text);
    if (!data || typeof data.type !== "string") return null;
    if (data.type.startsWith("job_") && !data.job?.id) return null;
    return data as RelayEvent;
  } catch { return null; }
}
