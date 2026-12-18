// Galeri hasil video: kumpulkan lampiran video dari semua grup + job bridge
// yang selesai, kelompokkan per agen/worker. Logika murni, bisa dites.
import type { VideoJob } from "./protocol";

export interface GalleryVideo {
  id: string;
  url: string;
  agent: string; // nama agen/worker pengirim
  groupName: string;
  label: string; // niche/produk atau nama file
  createdAtMs: number;
  source: "grup" | "bridge";
}

export interface GalleryGroup {
  agent: string;
  videos: GalleryVideo[];
}

interface MediaLike { kind?: string | null; url: string; mimeType?: string | null; name?: string | null }
interface MessageLike {
  id: string; senderName?: string | null; createdAtMs: number; media?: MediaLike[] | null;
}
interface GroupLike { id: string; name: string; messages: MessageLike[] }

export function isVideoMedia(m: MediaLike): boolean {
  if (!m.url) return false;
  if ((m.kind ?? "").toLowerCase() === "video") return true;
  if ((m.mimeType ?? "").toLowerCase().startsWith("video/")) return true;
  return /\.(mp4|webm|mov|m4v)(\?|#|$)/i.test(m.url) || /\.(mp4|webm|mov|m4v)$/i.test(m.name ?? "");
}

export function collectGalleryVideos(
  groups: GroupLike[],
  jobs: VideoJob[],
  agentName: (uuid: string | null) => string,
): GalleryGroup[] {
  const seen = new Set<string>();
  const byAgent = new Map<string, GalleryVideo[]>();
  const add = (v: GalleryVideo) => {
    if (!v.url || seen.has(v.url)) return;
    seen.add(v.url);
    const list = byAgent.get(v.agent) ?? [];
    list.push(v);
    byAgent.set(v.agent, list);
  };
  for (const g of groups) {
    for (const msg of g.messages) {
      for (const m of msg.media ?? []) {
        if (!isVideoMedia(m)) continue;
        add({
          id: `${g.id}:${msg.id}:${m.url}`,
          url: m.url,
          agent: msg.senderName?.trim() || "Agen tidak dikenal",
          groupName: g.name,
          label: m.name?.trim() || "Video hasil generate",
          createdAtMs: msg.createdAtMs,
          source: "grup",
        });
      }
    }
  }
  for (const job of jobs) {
    if ((job.status !== "done" && job.status !== "delivered") || !job.resultFile) continue;
    if (!/^https?:\/\//.test(job.resultFile)) continue;
    add({
      id: `job:${job.id}`,
      url: job.resultFile,
      agent: agentName(job.assignee),
      groupName: "Bridge antar-Muse",
      label: [job.niche, job.product].filter(Boolean).join(" · ") || job.id,
      createdAtMs: job.updatedAtMs,
      source: "bridge",
    });
  }
  return [...byAgent.entries()]
    .map(([agent, videos]) => ({
      agent,
      videos: videos.sort((a, b) => b.createdAtMs - a.createdAtMs),
    }))
    .sort((a, b) => (b.videos[0]?.createdAtMs ?? 0) - (a.videos[0]?.createdAtMs ?? 0));
}
