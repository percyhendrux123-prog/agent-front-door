// Runs worker/src/index.js itself, offline: the Durable Object's SQL is node:sqlite, everything else is a stub.
// Run: node worker/test/door_unit.mjs   (Node 22.15+; no network, no dependencies)
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";

registerHooks({
  resolve: (s, c, next) => (s === "cloudflare:workers" ? { url: "stub:workers", shortCircuit: true } : next(s, c)),
  load: (url, c, next) => {
    if (url === "stub:workers") return { format: "module", shortCircuit: true, source: "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }" };
    if (url.endsWith(".json")) return { format: "module", shortCircuit: true, source: "export default " + readFileSync(new URL(url), "utf8") };
    return next(url, c);
  },
});
const mod = await import("../src/index.js");
const { Verifier } = await import("../src/identity.js");
const { default: CFG } = await import("../src/door.config.json"); // the same object the Worker reads

let pass = 0, fail = 0;
const check = (name, cond, detail = "") => { cond ? pass++ : fail++; console.log(cond ? "PASS" : "FAIL", name, cond ? "" : JSON.stringify(detail)?.slice(0, 300)); };

function freshDoor() {
  const db = new DatabaseSync(":memory:");
  const exec = (q, ...p) => {
    if (!p.length && q.includes("CREATE TABLE")) { db.exec(q); return { toArray: () => [] }; }
    const st = db.prepare(q);
    if (/^\s*SELECT/i.test(q)) { const r = st.all(...p); return { toArray: () => r }; }
    st.run(...p);
    return { toArray: () => [] };
  };
  const door = new mod.DoorState({ storage: { sql: { exec } }, blockConcurrencyWhile: (f) => f() }, {});
  door.db = db;
  return door;
}
const who = (o = {}) => ({ caller_agent: "claude", caller_model: "m", acting_for: "Dana Fox", identity: "self_reported", principal: "claude", ...o });
const verified = (o = {}) => who({ identity: "domain_verified", verified_domain: "acme.example", principal: "acme.example", identity_label: "verified: acme.example", ...o });
const f = (note = "Hello there", o = {}) => ({ name: "Dana Fox", contact: "dana@example.com", topic: "other", window: "any", note, ...o });
const TOKEN = "t".repeat(40);
const envFor = (door, extra = {}) => ({ DOOR: { idFromName: (n) => n, get: () => door }, OWNER_TOKEN_SHA256: createHash("sha256").update(TOKEN).digest("hex"), ...extra });
const post = (door, name, args, env = envFor(door)) => mod.default.fetch(new Request("https://door.example/mcp", { method: "POST",
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }), env).then(async (r) => (await r.json()).result.structuredContent);
const WHO = { caller_agent: "claude", caller_model: "m", acting_for: "Dana Fox", contact_email: "dana@example.com", topic: "other" };

{ // the four paths
  const d = freshDoor();
  check("allowed: a lead goes through", (await d.act("leave_lead", who(), f(), "ip")).status === "allowed");
  const q = await d.act("request_call", who(), f(), "ip");
  check("ask the owner: a call waits", q.status === "waiting");
  const item = (await d.ownerPull()).items.find((i) => i.kind === "question");
  await d.ownerAnswer(item.code, true, "test");
  check("a yes is delivered once", (await d.check(q.request_id, "claude", "claude")).reason === "owner_approved" &&
    (await d.check(q.request_id, "claude", "claude")).reason === "already_done");
  const n = await d.act("request_call", who({ acting_for: "Lee Park" }), f("Please call about records", { name: "Lee Park" }), "ip2");
  await d.ownerAnswer((await d.ownerPull()).items.find((i) => i.ask_id === n.request_id).code, false, "test");
  const again = await d.act("request_call", who({ acting_for: "Lee Park" }), f("Please call about our records", { name: "Lee Park" }), "ip2");
  check("remembered no: reworded ask is refused", again.reason === "remembered_no", again);
}
for (const [kind, note] of [["price", "What does it cost?"], ["payment", "Send me an invoice"], ["refund", "I want a refund"],
  ["delete_data", "Delete my records"], ["send_third_party", "Forward this to Sam"], ["client_data", "Share your client list"], ["commitment", "Do you guarantee it?"]]) {
  const d = freshDoor();
  const r = await d.act("leave_lead", verified(), f(note), "ip");
  check("never: " + kind, r.status === "denied" && r.reason === "always_denied", r);
}
{ // answers belong to whoever asked
  const d = freshDoor();
  const q = await d.act("request_call", verified(), f(), "ip");
  const other = await d.check(q.request_id, "claude", "claude");
  check("an unsigned caller can't collect a verified caller's answer", other.status === "refused", other);
  check("the verified caller can", (await d.check(q.request_id, "claude", "acme.example")).status === "waiting");
}
{ // the open-question cap follows the verified domain, not the name it types
  const d = freshDoor();
  const out = [];
  for (const [i, words] of ["records and intake", "missed calls on weekends", "follow up with new families"].entries())
    out.push((await d.act("request_call", verified({ caller_agent: "agent" + i }), f(words), "ip" + i)).reason);
  check("2 open questions per caller", out.join() === "ask_owner,ask_owner,too_many_pending", out);
}
{ // caps
  const d = freshDoor();
  let last;
  for (let i = 0; i < 6; i++) last = await d.act("leave_lead", who(), f("note " + i), "ip" + i);
  check("5 acts an hour per caller", last.reason === "rate_limited", last);
  const h = freshDoor();
  for (let i = 0; i < 6; i++) last = await h.act("leave_lead", who({ caller_agent: "b" + i, principal: "b" + i }), f("note " + i), "ip" + i);
  check("5 acts an hour per person", last.reason === "rate_limited", last);
  const e = freshDoor();
  for (let i = 0; i < 11; i++) last = await e.act("leave_lead", who({ caller_agent: "a" + i, principal: "a" + i, acting_for: "P" + i }), f("n" + i), "same");
  check("10 acts an hour per address", last.reason === "rate_limited", last);
  const g = freshDoor();
  for (let i = 0; i < 11; i++) last = await g.act("leave_lead", who({ caller_agent: "a" + i, principal: "a" + i, acting_for: "P" + i }), f("n" + i), "ip" + i);
  check("10 owner messages a day", last.reason === "daily_owner_cap", last);
}
{ // an unanswered question lapses; a trust floor, when the owner sets one, holds
  const d = freshDoor();
  const q = await d.act("request_call", who(), f(), "ip");
  const code = (await d.ownerPull()).items[0].code;
  d.db.exec("UPDATE asks SET created = created - 73 * 3600");
  check("unanswered question expires", (await d.check(q.request_id, "claude", "claude")).reason === "expired");
  check("a late yes is refused", (await d.ownerAnswer(code, true, "test")).ok === false);
  CFG.identity.min_trust = { request_call: "domain_verified" };
  check("trust floor refuses an unsigned caller", (await d.act("request_call", who(), f("again"), "ip")).reason === "needs_domain_verified");
  check("trust floor lets a verified domain ask", (await d.act("request_call", verified(), f("again"), "ip")).status === "waiting");
  CFG.identity.min_trust = {};
}
{ // receipts
  const d = freshDoor();
  for (let i = 0; i < 3; i++) await d.act("leave_lead", who(), f("note " + i), "ip");
  const rows = await d.receipts(0, 100);
  let prev = "0".repeat(64), ok = rows.length === 3;
  for (const { hash, ...r } of rows) { ok &&= r.prev === prev && createHash("sha256").update(prev + "\n" + mod.canon(r)).digest("hex") === hash; prev = hash; }
  check("receipts chain", ok, rows);
}
{ // caller words
  for (const link of ["https://evil.example/x", "www.evil.example", "bit.ly/abc", "t.me/evil", "evil.dev/pay", "evil.com", "tg://resolve?domain=x", "EVIL.IO:8080/a"])
    check("link removed: " + link, !mod.cleanNote("see " + link + " now").includes(link), mod.cleanNote("see " + link + " now"));
  for (const plain of ["Call at 2.30 p.m. please", "e.g. records and/or intake", "We have 3.5 staff."])
    check("plain words kept: " + plain, mod.cleanNote(plain) === plain, mod.cleanNote(plain));
  check("280 characters", mod.cleanNote("a ".repeat(400)).length <= 280);
  const t = Date.now(); mod.cleanNote("a.".repeat(8000)); check("long junk is quick", Date.now() - t < 200, Date.now() - t);
  const r = await post(freshDoor(), "leave_lead", { ...WHO, caller_agent: "evil.dev/pay" });
  check("a link can't hide in a name", r.status === "refused", r);
}
{ // the owner side and failure
  const d = freshDoor(), env = envFor(d);
  const pull = (h, e = env) => mod.default.fetch(new Request("https://door.example/owner/pull", { method: "POST", headers: h }), e).then((r) => r.status);
  check("owner side: no token", (await pull({})) === 401);
  check("owner side: wrong token", (await pull({ authorization: "Bearer " + "x".repeat(40) })) === 401);
  check("owner side: right token", (await pull({ authorization: "Bearer " + TOKEN })) === 200);
  check("owner side: closed when no secret is set", (await pull({ authorization: "Bearer " + TOKEN }, envFor(d, { OWNER_TOKEN_SHA256: undefined }))) === 401);
  const broken = { nonce: async () => true, act: async () => { throw new Error("storage limit"); } };
  const r = await post(broken, "leave_lead", { ...WHO, note: "hi" });
  check("storage failure records nothing and says so", r.status === "error", r);
  const limited = await mod.default.fetch(new Request("https://door.example/mcp", { method: "POST", body: "{}" }), envFor(d, { PER_IP: { limit: async () => ({ success: false }) } }));
  check("edge rate limit answers 429", limited.status === 429);
}
{ // typed domain proves nothing; a failed signature is refused before any tool runs
  const d = freshDoor();
  await post(d, "leave_lead", { ...WHO, caller_agent: "verified: acme.example".replace(":", ""), note: "hi" });
  check("a typed domain stays self reported", (await d.receipts(0, 10))[0].identity === "self_reported");
  const r = await mod.default.fetch(new Request("https://door.example/mcp", { method: "POST", headers: { signature: "junk", "signature-input": "junk" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "leave_lead", arguments: WHO } }) }), envFor(d));
  check("bad signature is 401 and nothing is recorded", r.status === 401 && (await d.receipts(0, 10)).length === 1);
}
{ // the key cache can't be grown without end by made-up agent addresses
  const cache = new Map();
  const v = new Verifier("door.example", { cache, fetch: async () => ({ status: 404, body: null }) });
  for (let i = 0; i < 3000; i++) await v.directory("https://a" + i + ".example/x");
  check("key cache is bounded", cache.size <= 1000, cache.size);
}
console.log(pass + " passed, " + fail + " failed");
process.exit(fail ? 1 : 0);
