// The Reel Desk copy's service worker (reelkit/pages_sw.js, published as sw.js beside index.html by desk_pages.build).
// One job: finish sending the takes filmed on this phone when the page can't (his report, 11-29: recordings hung at 93%
// once he left the page). The browser wakes it through Background Sync while the page is off screen or closed, and it
// sends what the desk is missing, for a couple of minutes at a time, then asks to be woken again.
// It has no fetch handler, so it never touches how the site loads. The takes, the desk's address and its upload token
// are in this browser's IndexedDB: pages_shell.html keeps them there only while takes are waiting, and the page and this
// worker take turns through the lease beside them, so only one of them sends at a time (the page, when it's on screen).
"use strict";
const PIECE = 4 << 20, BUDGET = 150000, DEAD = /no upload with that id|no recording with that id|already gone to Claude|no such take/;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("sync", e => { if (e.tag === "reel-takes") e.waitUntil(run()); });

function db() {
  return new Promise((ok, bad) => {
    const r = indexedDB.open("reel-desk-up", 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains("takes")) d.createObjectStore("takes", { keyPath: "key" });
      if (!d.objectStoreNames.contains("cfg")) d.createObjectStore("cfg", { keyPath: "id" });
    };
    r.onsuccess = () => ok(r.result);
    r.onerror = () => bad(r.error);
  });
}
function tx(d, store, mode, fn) {
  return new Promise((ok, bad) => {
    const t = d.transaction(store, mode), r = fn(t.objectStore(store));
    let out;
    if (r) r.onsuccess = () => { out = r.result; };
    t.oncomplete = () => ok(out); t.onerror = t.onabort = () => bad(t.error);
  });
}
function lease(d, who) {  // our turn: free, expired or already ours (never taken from a page that's sending)
  return new Promise(ok => {
    const t = d.transaction("cfg", "readwrite"), s = t.objectStore("cfg"), r = s.get("lease");
    let got = false;
    r.onsuccess = () => {
      const l = r.result;
      if (!l || l.who === who || l.until < Date.now()) { s.put({ id: "lease", who, until: Date.now() + 30000 }); got = true; }
    };
    t.oncomplete = () => ok(got); t.onerror = t.onabort = () => ok(false);
  });
}
function free(d, who) {
  return new Promise(ok => {
    const t = d.transaction("cfg", "readwrite"), s = t.objectStore("cfg"), r = s.get("lease");
    r.onsuccess = () => { if (r.result && r.result.who === who) s.delete("lease"); };
    t.oncomplete = t.onerror = t.onabort = () => ok();
  });
}
async function onScreen() {  // a page of the desk is on screen: it sends them itself
  const cs = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  return cs.some(c => c.visibilityState === "visible");
}
async function call(cfg, path, opts) {
  opts = opts || {};
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), opts.timeout || 30000);
  try {
    const r = await fetch(cfg.url + path, { method: opts.method || "GET", signal: ctl.signal, cache: "no-store",
      headers: Object.assign({ Authorization: "Bearer " + cfg.token }, opts.json ? { "Content-Type": "application/json" } : {}),
      body: opts.json ? JSON.stringify(opts.json) : opts.body });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "the desk answered " + r.status);
    return j;
  } catch (e) {
    throw e.name === "AbortError" ? new Error("the desk didn't answer") : e instanceof TypeError ? new Error("no connection to the desk") : e;
  } finally { clearTimeout(t); }
}
async function fresh(d, cfg) {  // the desk's newest address (the phone link changes when the PC sleeps), from desk.bin
  if (!cfg.k) return false;
  try {
    const r = await fetch("desk.bin?t=" + Date.now(), { cache: "no-store" });
    if (!r.ok) return false;
    const buf = await r.arrayBuffer(), raw = new Uint8Array(cfg.k.match(/../g).map(h => parseInt(h, 16)));
    const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);
    const doc = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: buf.slice(0, 12) }, key, buf.slice(12))));
    if (!doc || !doc.desk || (doc.t || 0) < (cfg.t || 0) || doc.desk.url === cfg.url) return false;
    Object.assign(cfg, { url: doc.desk.url, token: doc.desk.token, t: doc.t || 0 });
    await tx(d, "cfg", "readwrite", s => s.put(cfg));
    return true;
  } catch (e) { return false; }
}
async function take(d, cfg, r, me, t0) {  // one take: what the desk is missing, piece by piece
  // true: it moved on; "busy": out of time, or the page took its turn back; "fail": the desk didn't answer
  let s;
  try { s = await call(cfg, "/up/job?id=" + encodeURIComponent(r.job), { timeout: 20000 }); }
  catch (e) {
    if (DEAD.test(e.message)) {  // gone from the desk: only if it says so again 15 s later (never on one answer)
      if (r.deadAt && Date.now() - r.deadAt > 15000) { await tx(d, "takes", "readwrite", x => x.delete(r.key)); return true; }
      if (!r.deadAt) { r.deadAt = Date.now(); await tx(d, "takes", "readwrite", x => x.put(r)); }
      return "fail";
    }
    if (/no connection/.test(e.message) && await fresh(d, cfg)) return true;
    return "fail";
  }
  const k = (s.takes || [])[r.t];
  if (k && k.done) {  // it's there
    if (!r.sent) { r.done = true; await tx(d, "takes", "readwrite", x => x.put(r)); }
    else await tx(d, "takes", "readwrite", x => x.delete(r.key));
    return true;
  }
  if (!s.state || (s.state === "uploading" && !k)) return "fail";  // an incomplete answer: ask again, never throw it away (11-29)
  if (s.state !== "uploading") { await tx(d, "takes", "readwrite", x => x.delete(r.key)); return true; }  // the edit went ahead
  for (const p of k.missing || []) {
    if (Date.now() - t0 > BUDGET || await onScreen() || !await lease(d, me)) return "busy";
    const at = p * PIECE;
    try {
      await call(cfg, "/up/chunk?id=" + encodeURIComponent(r.job) + "&at=" + at + "&t=" + r.t,
        { method: "PUT", body: r.blob.slice(at, Math.min(r.size, at + PIECE)), timeout: 120000 });
    } catch (e) { return "fail"; }
  }
  try { await call(cfg, "/up/done?id=" + encodeURIComponent(r.job) + "&t=" + r.t, { method: "POST", json: {} }); }
  catch (e) { return "fail"; }
  if (r.sent) await tx(d, "takes", "readwrite", x => x.delete(r.key));
  else { r.done = true; await tx(d, "takes", "readwrite", x => x.put(r)); }
  return true;
}
const nap = ms => new Promise(ok => setTimeout(ok, ms));
async function run() {
  // One wake-up lasts about 2.5 minutes. While a page of the desk is on screen it sends them, and this stands by, so the
  // moment that page is closed or frozen this carries on. At the end: takes still waiting, ask to be woken again; the
  // desk not answering, fail, so the browser tries later on its own back-off (a PC that's off isn't asked every second).
  const t0 = Date.now(), d = await db(), me = "sw-" + Math.random().toString(36).slice(2);
  let again = false, failing = false;
  try {
    while (Date.now() - t0 < BUDGET) {
      const cfg = await tx(d, "cfg", "readonly", s => s.get("desk"));
      const left = (await tx(d, "takes", "readonly", s => s.getAll())).filter(r => !r.done).sort((a, b) => a.created - b.created);
      if (!cfg || !left.length) { again = failing = false; break; }
      again = true;
      if (await onScreen()) { failing = false; await nap(10000); continue; }  // the page is sending them
      const r = left.find(x => x.job && x.t != null);
      if (!r || !await lease(d, me)) { await nap(10000); continue; }  // the page still has its turn, or hasn't told the desk yet
      failing = await take(d, cfg, r, me, t0) === "fail";
      if (failing) await nap(20000);
    }
  } finally {
    await free(d, me);
    d.close();
  }
  if (failing) throw new Error("the desk didn't answer: the browser tries again later");
  if (again) { try { await self.registration.sync.register("reel-takes"); } catch (e) {} }
}
