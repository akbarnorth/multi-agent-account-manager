import assert from "node:assert";
import { collectGalleryVideos, isVideoMedia } from "./gallery.ts";

assert.equal(isVideoMedia({ kind: "video", url: "https://x/a" }), true);
assert.equal(isVideoMedia({ kind: "image", url: "https://x/a.mp4" }), true);
assert.equal(isVideoMedia({ kind: "image", url: "https://x/a.jpg" }), false);

const groups = [{
  id: "g1", name: "AI AFFILIATE",
  messages: [
    { id: "m1", senderName: "Abu (Karyawan 14)", createdAtMs: 200,
      media: [{ kind: "video", url: "https://x/1.mp4", name: "gelang.mp4" },
              { kind: "image", url: "https://x/1.jpg" }] },
    { id: "m2", senderName: "Lia (Karyawan 12)", createdAtMs: 300,
      media: [{ kind: "video", url: "https://x/2.mp4" }] },
  ],
}];
const jobs = [
  { id: "tes-001", niche: "gelang", product: "gelang_rantai_gold", status: "done",
    assignee: "uuid-abu", resultFile: "https://x/1.mp4", updatedAtMs: 400 }, // duplikat URL grup
  { id: "tes-002", niche: "snack", product: "vika", status: "delivered",
    assignee: "uuid-lia", resultFile: "https://x/3.mp4", updatedAtMs: 500 },
  { id: "tes-003", niche: "snack", product: "x", status: "queued",
    assignee: null, resultFile: null, updatedAtMs: 600 },
];
const names = { "uuid-abu": "Abu (Karyawan 14)", "uuid-lia": "Lia (Karyawan 12)" };
const gal = collectGalleryVideos(groups, jobs, (u) => names[u] ?? "Worker");
assert.equal(gal.length, 2);
assert.equal(gal[0].agent, "Lia (Karyawan 12)"); // terbaru dulu
assert.equal(gal[0].videos.length, 2);
assert.equal(gal[0].videos[0].label, "snack · vika");
assert.equal(gal[1].videos.length, 1); // duplikat dibuang
console.log("gallery.test OK");
