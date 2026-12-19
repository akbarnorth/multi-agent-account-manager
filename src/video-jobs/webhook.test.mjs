import assert from "node:assert/strict";
import { relayJobToVideoJob, parseRelayEvent, RelayClient } from "./webhook.ts";

const row = { id:"j1", niche:"gelang", product:"gelang_x", prompt:"p",
  still_url:"https://x/still.jpg", rules:["9:16"], status:"queued",
  assignee:null, attempts:["a"], created_at:"2026-12-19T00:00:00Z",
  updated_at:"2026-12-19T01:00:00Z" };
const job = relayJobToVideoJob(row);
assert.equal(job.still, row.still_url);
assert.equal(job.status, "queued");
assert.deepEqual(job.attempts, ["a"]);

assert.equal(parseRelayEvent('{"type":"job_available","job":{"id":"j1"}}').type, "job_available");
assert.equal(parseRelayEvent('{"type":"job_available"}'), null);
assert.equal(parseRelayEvent("bukan json"), null);

const calls = [];
const client = new RelayClient(
  { relayUrl:"https://relay.example/", bridgeToken:"tok", groupId:"g", workerId:"pc-1" },
  async (url, init) => { calls.push([url, init]);
    return { ok:true, status:200, json: async () => ({ ok:true, job:{...row,status:"claimed",assignee:"pc-1"}, jobs:[{id:"j1",url:"https://x/v.mp4",filename:"j1.mp4"}] }) }; });
const claimed = await client.claim("j1");
assert.equal(claimed.assignee, "pc-1");
assert.equal(calls[0][0], "https://relay.example/jobs/j1/claim");
assert.equal(calls[0][1].headers.authorization, "Bearer tok");
assert.equal((await client.gallery())[0].filename, "j1.mp4");
assert.ok(client.wsUrl().startsWith("wss://relay.example/ws?token=tok&worker_id=pc-1"));
console.log("webhook tests ok");
