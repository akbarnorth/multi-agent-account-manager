import { test } from "node:test";
import assert from "node:assert/strict";
import { createHandler } from "../worker/src/index.js";
import { COORDINATOR_WORKER_ID } from "../shared/protocol.mjs";

const env = {
  SUPABASE_URL: "https://proj.supabase.co",
  SUPABASE_SERVICE_KEY: "service-key",
  BRIDGE_TOKEN: "bridge-token",
};

// In-memory fake Supabase (PostgREST + Storage subset the Worker uses).
function fakeSupabase() {
  const jobs = new Map();
  const storage = new Map();
  const requests = [];
  const fetchFn = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || "GET";
    requests.push({ method, pathname: u.pathname, search: u.search, body: init.body ?? null });
    const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (u.pathname === "/rest/v1/rpc/requeue_stale") return reply(200, []);
    if (u.pathname === "/rest/v1/jobs" && method === "POST") {
      const row = JSON.parse(init.body);
      if (jobs.has(row.id)) return reply(201, []);
      const job = {
        ...row, assignee: null, result_path: null, telegram_message_id: null,
        created_at: "2026-12-19T00:00:00.000Z", updated_at: "2026-12-19T00:00:00.000Z",
      };
      jobs.set(row.id, job);
      return reply(201, [job]);
    }
    if (u.pathname === "/rest/v1/rpc/claim_job") {
      const { p_job_id, p_worker_id, p_max_in_flight } = JSON.parse(init.body);
      const job = jobs.get(p_job_id);
      const inFlight = [...jobs.values()].filter((j) => j.assignee === p_worker_id && ["claimed", "generating"].includes(j.status)).length;
      if (!job || job.status !== "queued" || job.attempts.includes(p_worker_id) || inFlight >= p_max_in_flight) {
        return reply(200, [null]);
      }
      job.status = "claimed"; job.assignee = p_worker_id;
      return reply(200, [job]);
    }
    if (u.pathname === "/rest/v1/rpc/report_failure") {
      const { p_job_id, p_worker_id, p_kind, p_why } = JSON.parse(init.body);
      const job = jobs.get(p_job_id);
      if (!job || job.assignee !== p_worker_id) return reply(200, [null]);
      job.status = "queued"; job.assignee = null;
      if (!job.attempts.includes(p_worker_id)) job.attempts.push(p_worker_id);
      job.error = p_why || p_kind;
      return reply(200, [job]);
    }
    if (u.pathname === "/rest/v1/jobs" && method === "GET") {
      const idEq = u.searchParams.get("id");
      if (idEq?.startsWith("eq.")) {
        const job = jobs.get(idEq.slice(3));
        return reply(200, job ? [job] : []);
      }
      // PostgREST status filter: eq.<s> or in.(<s>,<s>), plus order/limit.
      let rows = [...jobs.values()];
      const status = u.searchParams.get("status") || "";
      if (status.startsWith("eq.")) rows = rows.filter((j) => j.status === status.slice(3));
      else if (status.startsWith("in.(")) {
        const wanted = status.slice(4, -1).split(",");
        rows = rows.filter((j) => wanted.includes(j.status));
      }
      const order = u.searchParams.get("order") || "";
      const [field, dir] = order.split(".");
      if (field) rows.sort((a, b) => String(a[field]).localeCompare(String(b[field])) * (dir === "desc" ? -1 : 1));
      const limit = u.searchParams.get("limit");
      if (limit) rows = rows.slice(0, Number(limit));
      return reply(200, rows);
    }
    if (u.pathname === "/rest/v1/jobs" && method === "PATCH") {
      const id = u.searchParams.get("id").slice(3);
      const job = jobs.get(id);
      Object.assign(job, JSON.parse(init.body));
      return reply(200, [job]);
    }
    if (u.pathname.startsWith("/storage/v1/object/results/") && method === "POST") {
      storage.set(u.pathname, init.body);
      return reply(200, { Key: u.pathname });
    }
    // Storage sign API: POST /storage/v1/object/sign/results/<path>
    // -> {"signedURL": "/object/sign/results/<path>?token=..."} (relative).
    if (u.pathname.startsWith("/storage/v1/object/sign/results/") && method === "POST") {
      const objectPath = decodeURIComponent(u.pathname.slice("/storage/v1/object/sign/results/".length));
      if (!storage.has(`/storage/v1/object/results/${objectPath}`)) {
        return reply(404, { error: "Object not found" });
      }
      return reply(200, { signedURL: `/object/sign/results/${objectPath}?token=fake-token` });
    }
    return reply(404, { error: `unhandled ${method} ${u.pathname}` });
  };
  return { jobs, storage, requests, fetchFn };
}

function setup() {
  const fake = fakeSupabase();
  const broadcasts = [];
  const handler = createHandler({ fetchFn: fake.fetchFn, broadcast: async (e) => broadcasts.push(e) });
  const call = (path, init = {}) =>
    handler(new Request(`https://bridge.example${path}`, {
      ...init,
      headers: { authorization: "Bearer bridge-token", "content-type": "application/json", ...(init.headers || {}) },
    }), env);
  return { fake, broadcasts, handler, call };
}

const jobInput = {
  id: "20261219-gelang_rantai_gold", niche: "gelang", product: "gelang_rantai_gold",
  prompt: "Buatkan video 9:16 10 detik", still_url: "https://proj.supabase.co/storage/v1/object/sign/stills/x.jpg",
};

test("health is public, everything else needs token", async () => {
  const { handler } = setup();
  assert.equal((await handler(new Request("https://b/health"), env)).status, 200);
  assert.equal((await handler(new Request("https://b/jobs/queued"), env)).status, 401);
});

test("create job broadcasts job_available; duplicate is idempotent", async () => {
  const { call, broadcasts } = setup();
  const res = await call("/jobs", { method: "POST", body: JSON.stringify(jobInput) });
  assert.equal(res.status, 201);
  assert.equal(broadcasts.at(-1).type, "job_available");
  const dup = await call("/jobs", { method: "POST", body: JSON.stringify(jobInput) });
  assert.equal((await dup.json()).duplicate, true);
});

test("claim: coordinator rejected, one winner, loser gets 409", async () => {
  const { call } = setup();
  await call("/jobs", { method: "POST", body: JSON.stringify(jobInput) });
  const coord = await call(`/jobs/${jobInput.id}/claim`, { method: "POST", body: JSON.stringify({ worker_id: COORDINATOR_WORKER_ID }) });
  assert.equal(coord.status, 403);
  const win = await call(`/jobs/${jobInput.id}/claim`, { method: "POST", body: JSON.stringify({ worker_id: "pc-1" }) });
  assert.equal(win.status, 200);
  const lose = await call(`/jobs/${jobInput.id}/claim`, { method: "POST", body: JSON.stringify({ worker_id: "pc-2" }) });
  assert.equal(lose.status, 409);
});

test("limit report requeues, records attempt, rebroadcasts", async () => {
  const { call, broadcasts, fake } = setup();
  await call("/jobs", { method: "POST", body: JSON.stringify(jobInput) });
  await call(`/jobs/${jobInput.id}/claim`, { method: "POST", body: JSON.stringify({ worker_id: "pc-1" }) });
  const res = await call(`/jobs/${jobInput.id}/report`, {
    method: "POST", body: JSON.stringify({ worker_id: "pc-1", kind: "limit", why: "quota" }),
  });
  assert.equal(res.status, 200);
  assert.equal(fake.jobs.get(jobInput.id).status, "queued");
  assert.deepEqual(fake.jobs.get(jobInput.id).attempts, ["pc-1"]);
  assert.equal(broadcasts.at(-1).type, "job_available");
  // Same worker cannot reclaim; another can.
  assert.equal((await call(`/jobs/${jobInput.id}/claim`, { method: "POST", body: JSON.stringify({ worker_id: "pc-1" }) })).status, 409);
  assert.equal((await call(`/jobs/${jobInput.id}/claim`, { method: "POST", body: JSON.stringify({ worker_id: "pc-2" }) })).status, 200);
});

test("result upload only by assignee, marks done, broadcasts job_done", async () => {
  const { call, broadcasts, fake } = setup();
  await call("/jobs", { method: "POST", body: JSON.stringify(jobInput) });
  await call(`/jobs/${jobInput.id}/claim`, { method: "POST", body: JSON.stringify({ worker_id: "pc-1" }) });
  const wrong = await call(`/jobs/${jobInput.id}/result`, {
    method: "POST", headers: { "x-worker-id": "pc-2", "content-type": "video/mp4" }, body: new Uint8Array([1, 2, 3]),
  });
  assert.equal(wrong.status, 409);
  const ok = await call(`/jobs/${jobInput.id}/result`, {
    method: "POST", headers: { "x-worker-id": "pc-1", "content-type": "video/mp4" }, body: new Uint8Array([1, 2, 3]),
  });
  assert.equal(ok.status, 200);
  assert.equal(fake.jobs.get(jobInput.id).status, "done");
  assert.equal(fake.jobs.get(jobInput.id).result_path, `${jobInput.id}.mp4`);
  assert.equal(broadcasts.at(-1).type, "job_done");
});

// Seed a job straight into the fake DB + Storage, as if already finished.
function seedJob(fake, overrides) {
  const job = {
    id: "job-x", niche: "gelang", product: "gelang_rantai_gold", prompt: "p",
    still_url: "https://proj.supabase.co/still.jpg", status: "done",
    assignee: "pc-1", attempts: [], result_path: null, telegram_message_id: null,
    created_at: "2026-12-19T01:00:00.000Z", updated_at: "2026-12-19T02:00:00.000Z",
    ...overrides,
  };
  if (job.result_path && overrides.withObject !== false) {
    fake.storage.set(`/storage/v1/object/results/${job.result_path}`, new Uint8Array([1]));
  }
  delete job.withObject;
  fake.jobs.set(job.id, job);
  return job;
}

test("gallery: token required, empty when nothing finished", async () => {
  const { call, handler } = setup();
  assert.equal((await handler(new Request("https://b/gallery"), env)).status, 401);
  const res = await call("/gallery");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, expires_in: 604800, jobs: [] });
});

test("gallery: done+delivered only, newest first, signed urls, exact fields", async () => {
  const { call, fake } = setup();
  seedJob(fake, { id: "job-queued", status: "queued", assignee: null });
  seedJob(fake, { id: "job-claimed", status: "claimed", updated_at: "2026-12-19T05:00:00.000Z" });
  seedJob(fake, {
    id: "job-done", status: "done", result_path: "job-done.mp4",
    updated_at: "2026-12-19T03:00:00.000Z",
  });
  seedJob(fake, {
    id: "job-delivered", niche: "snack", product: "snack_vika", status: "delivered",
    assignee: "pc-2", result_path: "job-delivered.mp4", telegram_message_id: 12345,
    created_at: "2026-12-19T01:30:00.000Z", updated_at: "2026-12-19T04:00:00.000Z",
  });

  const res = await call("/gallery");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.expires_in, 604800);
  assert.deepEqual(body.jobs.map((j) => j.id), ["job-delivered", "job-done"]);
  assert.deepEqual(body.jobs[0], {
    id: "job-delivered", niche: "snack", product: "snack_vika", assignee: "pc-2",
    status: "delivered", telegram_message_id: 12345,
    created_at: "2026-12-19T01:30:00.000Z", updated_at: "2026-12-19T04:00:00.000Z",
    url: "https://proj.supabase.co/storage/v1/object/sign/results/job-delivered.mp4?token=fake-token",
    filename: "job-delivered.mp4",
  });
  assert.equal(body.jobs[1].telegram_message_id, null);
  assert.match(body.jobs[1].url, /\/storage\/v1\/object\/sign\/results\/job-done\.mp4\?token=/);

  // Worker asked PostgREST for done+delivered and signed each with 7 days.
  const query = fake.requests.find((r) => r.method === "GET" && r.pathname === "/rest/v1/jobs");
  assert.match(decodeURIComponent(query.search), /status=in\.\(done,delivered\)/);
  const signs = fake.requests.filter((r) => r.pathname.startsWith("/storage/v1/object/sign/results/"));
  assert.deepEqual(signs.map((r) => r.pathname).sort(), [
    "/storage/v1/object/sign/results/job-delivered.mp4",
    "/storage/v1/object/sign/results/job-done.mp4",
  ]);
  for (const s of signs) assert.deepEqual(JSON.parse(s.body), { expiresIn: 604800 });

  // ?limit caps the list; invalid limits are rejected.
  const limited = await (await call("/gallery?limit=1")).json();
  assert.deepEqual(limited.jobs.map((j) => j.id), ["job-delivered"]);
  assert.equal((await call("/gallery?limit=0")).status, 400);
  assert.equal((await call("/gallery?limit=abc")).status, 400);
});

test("gallery: missing object / result_path yields url null, job still listed", async () => {
  const { call, fake } = setup();
  seedJob(fake, { id: "job-gone", result_path: "job-gone.mp4", withObject: false });
  seedJob(fake, { id: "job-nopath", result_path: null, updated_at: "2026-12-19T01:00:00.000Z" });
  const { jobs } = await (await call("/gallery")).json();
  assert.deepEqual(jobs.map((j) => [j.id, j.url, j.filename]), [
    ["job-gone", null, "job-gone.mp4"],
    ["job-nopath", null, null],
  ]);
});

test("result-url: fresh signed url for one job; 404 unknown, 409 unfinished", async () => {
  const { call, fake, handler } = setup();
  seedJob(fake, { id: "job-done", result_path: "job-done.mp4" });
  seedJob(fake, { id: "job-queued", status: "queued", assignee: null });

  assert.equal((await handler(new Request("https://b/jobs/job-done/result-url"), env)).status, 401);
  const res = await call("/jobs/job-done/result-url");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.expires_in, 604800);
  assert.equal(body.job.filename, "job-done.mp4");
  assert.match(body.job.url, /^https:\/\/proj\.supabase\.co\/storage\/v1\/object\/sign\/results\/job-done\.mp4\?token=/);
  assert.equal((await call("/jobs/nope/result-url")).status, 404);
  assert.equal((await call("/jobs/job-queued/result-url")).status, 409);
});
