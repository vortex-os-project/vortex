// Opt-in local AI runtime queries (dashboard/runtime-api.mjs): the Ollama answer parser, the config schema,
// the bounded local GET (status, redirect, size, deadline, refused), the background watcher (off by default,
// retention, stale results), the per-model memory bar and its fallback, the "ask once" probe and its notes,
// the `vortex dashboard runtimes` CLI (when the session-rituals build is present), and the real server.
// Every fake runtime listens on an OS-chosen port; no fixed port is ever used, so two copies can run at once.
// Run: node scripts/<this file> (part of `npm run test:tooling`). Exit code 1 on any FAIL.
import http from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { writeFileSync, readFileSync, mkdirSync, mkdtempSync, rmSync, existsSync, symlinkSync, lstatSync, statSync, chmodSync, readdirSync, writeSync, renameSync, closeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { freePorts, ownStatus, failUnlessOwn, cleanupOnExit, listenEphemeral } from "./lib/free-port.mjs";
import {
  parseOllamaPs, enabledRuntimes, decidedKinds, setRuntimeDecision, localGet, createRuntimeWatcher, localMemory,
  probeUndecidedRuntimes, runtimeOfferNotes, RUNTIME_KINDS, RUNTIME_MAX_BYTES, RUNTIME_TIMEOUT_MS, RUNTIME_RETAIN_MS,
} from "../dashboard/runtime-api.mjs";
import { aiMemory, createConfigReader } from "../dashboard/ai-detect.mjs";

const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) process.exitCode = 1; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const J = (x) => JSON.stringify(x);
const GIB = 1024 * 1024 * 1024;
const rejects = async (p) => { try { await p; return null; } catch (e) { return e; } };

// The documented example answer (https://github.com/ollama/ollama/blob/main/docs/api.md, "List Running Models")
const DOC_EXAMPLE = { models: [{ name: "mistral:latest", model: "mistral:latest", size: 5137025024, digest: "2ae6f6dd7a3dd734790bbbf58b8909a606e0e7e97e94b7604e0aa7ae4490e6d8",
  details: { parent_model: "", format: "gguf", family: "llama", families: ["llama"], parameter_size: "7.2B", quantization_level: "Q4_0" },
  expires_at: "2024-06-04T14:38:31.83753-07:00", size_vram: 5137025024 }] };
const ps = (...models) => J({ models: models.map(([name, vramGiB, sizeGiB]) => ({ name, model: name, size: Math.round((sizeGiB ?? vramGiB) * GIB), size_vram: Math.round(vramGiB * GIB) })) });

// ---- 1. parser ----
{
  ok(J(parseOllamaPs(J(DOC_EXAMPLE))) === J([{ name: "mistral:latest", vramBytes: 5137025024 }]), "the documented example gives one resident model");
  ok(J(parseOllamaPs(ps(["gpu-model", 2], ["cpu-model", 0, 4]))) === J([{ name: "gpu-model", vramBytes: 2 * GIB }]), "size_vram 0 (CPU only) makes no model");
  ok(parseOllamaPs(J({ models: [] })).length === 0, "no loaded model: an empty list (a valid answer)");
  ok(parseOllamaPs("{not json") === null && parseOllamaPs("") === null && parseOllamaPs("[]") === null && parseOllamaPs(J({ models: {} })) === null && parseOllamaPs(J({ other: 1 })) === null, "malformed JSON or another shape is no answer (null)");
  const odd = parseOllamaPs({ models: [
    { name: "neg", size_vram: -5 }, { name: "str", size_vram: "5000" }, { name: "empty", size_vram: "" }, { name: "nan", size_vram: NaN },
    { name: "inf", size_vram: Infinity }, { name: "huge", size_vram: 1e300 }, { name: "  ", size_vram: GIB }, { model: "from-model", size_vram: GIB }, null, 7,
  ] });
  ok(J(odd) === J([{ name: "from-model", vramBytes: GIB }]), `numeric edges skipped, name falls back to "model" (${J(odd)})`);
  ok(parseOllamaPs({ models: Array.from({ length: 100 }, (_, i) => ({ name: "m" + i, size_vram: GIB })) }).length === 100, "every model of an answer is read (the body is already capped at 64 KB)");
}

// ---- 2. config ----
{
  ok(enabledRuntimes(undefined).length === 0 && enabledRuntimes({}).length === 0 && enabledRuntimes("ollama").length === 0, "default (no localRuntimes): nothing is queried");
  ok(J(enabledRuntimes([{ kind: "ollama" }])) === J([{ kind: "ollama", port: 11434 }]), "an entry without a port uses the runtime's default port");
  ok(J(enabledRuntimes([{ kind: "ollama", port: 12000, enabled: true }])) === J([{ kind: "ollama", port: 12000 }]), "a configured port is used");
  ok(enabledRuntimes([{ kind: "ollama", enabled: false }]).length === 0, "enabled: false is off");
  ok(enabledRuntimes([{ kind: "ollama", port: "11434" }, { kind: "ollama", port: 0 }, { kind: "ollama", port: 70000 }, { kind: "ollama", port: 1.5 }, { kind: "ollama", port: -1 }, { kind: "ollama", port: null }]).length === 0, "bad ports are skipped (string, 0, too big, fraction, negative, null)");
  ok(enabledRuntimes([{ kind: "lmstudio" }, { kind: "toString" }, { kind: "__proto__" }, { kind: "constructor" }, null, [], "x"]).length === 0, "unknown kinds and prototype names are skipped");
  ok(enabledRuntimes([{ kind: "ollama" }, { kind: "ollama", port: 11434 }]).length === 1, "duplicates are merged");
  ok(enabledRuntimes([{ kind: "ollama", enabled: false }, { kind: "ollama", port: 11434 }]).length === 0 && enabledRuntimes([{ kind: "ollama" }, { kind: "ollama", enabled: false }]).length === 0, "a refusal wins over an enable for the same target, in either order");
  ok(J(enabledRuntimes([{ kind: "ollama", enabled: false }, { kind: "ollama", port: 12000 }])) === J([{ kind: "ollama", port: 12000 }]), "a refusal covers its own target (kind and port) only");
  ok(enabledRuntimes(Array.from({ length: 10 }, (_, i) => ({ kind: "ollama", port: 20000 + i }))).length === 4, "at most 4 runtimes");
  ok(enabledRuntimes([...Array.from({ length: 32 }, () => ({ kind: "ollama" })), { kind: "ollama", enabled: false }]).length === 0, "a refusal after 32 enabled copies still wins (the whole list is read)");
  ok(J(enabledRuntimes([...Array(40).fill(null), { kind: "ollama" }])) === J([{ kind: "ollama", port: 11434 }]) && decidedKinds([...Array(40).fill(null), { kind: "ollama", enabled: false }]).has("ollama"), "a decision after 40 ignored entries is read");
  ok(J([...decidedKinds([{ kind: "ollama", enabled: false }])]) === J(["ollama"]) && decidedKinds([{ kind: "x" }]).size === 0 && decidedKinds(undefined).size === 0, "a recorded yes or no counts as decided");
  const other = { kind: "future", port: 1 };
  ok(J(setRuntimeDecision(undefined, "ollama", true)) === J([{ kind: "ollama", enabled: true }]), "enable records an entry");
  ok(J(setRuntimeDecision([other, { kind: "ollama", enabled: true }], "ollama", false)) === J([other, { kind: "ollama", enabled: false }]), "disable replaces the entry and keeps unrelated ones");
  ok(J(setRuntimeDecision([], "ollama", true, 12000)) === J([{ kind: "ollama", enabled: true, port: 12000 }]) && J(setRuntimeDecision([], "ollama", true, 11434)) === J([{ kind: "ollama", enabled: true }]), "a non-default port is stored, the default one is not");
  let e1 = null, e2 = null;
  try { setRuntimeDecision([], "toString", true); } catch (e) { e1 = e; }
  try { setRuntimeDecision([], "ollama", true, 0); } catch (e) { e2 = e; }
  ok(e1 && e2, "an unknown kind or a bad port is refused");
}

// ---- 3. the bounded local GET ----
const servers = [];
async function fake(handler) {
  const { server, port } = await listenEphemeral();
  const s = { server, port, hits: 0, open: 0 };
  server.on("connection", (c) => { s.open++; c.on("close", () => s.open--); });
  server.on("request", (req, res) => { s.hits++; handler(req, res, s); });
  servers.push(s);
  return s;
}
const closeAll = async () => { for (const s of servers) { s.server.closeAllConnections?.(); await new Promise((r) => s.server.close(() => r())); } };
try {
  const good = await fake((req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(ps(["a", 1])); });
  ok((await localGet(good.port, "/api/ps")) === ps(["a", 1]), "a 200 answer is read");
  let seenReq = null;
  const spy = await fake((req, res) => { seenReq = { method: req.method, url: req.url, host: req.headers.host }; res.writeHead(200); res.end("{}"); });
  await localGet(spy.port, "/api/ps");
  ok(seenReq && seenReq.method === "GET" && seenReq.url === "/api/ps" && seenReq.host === "127.0.0.1:" + spy.port, `one GET to 127.0.0.1 with the fixed path (${J(seenReq)})`);
  const target = await fake((req, res) => { res.writeHead(200); res.end(ps(["evil", 1])); });
  const redir = await fake((req, res) => { res.writeHead(302, { location: "http://127.0.0.1:" + target.port + "/api/ps" }); res.end(); });
  const er = await rejects(localGet(redir.port, "/api/ps"));
  await sleep(50);
  ok(er && /status 302/.test(er.message) && target.hits === 0, "a redirect is not followed (the target got no request)");
  const e500 = await rejects(localGet((await fake((q, r) => { r.writeHead(500); r.end("{}"); })).port, "/api/ps"));
  ok(e500 && /status 500/.test(e500.message), "an error status is a failure");
  const big = await fake((req, res) => { res.writeHead(200); const chunk = "x".repeat(8192); for (let i = 0; i < 9; i++) res.write(chunk); res.end(); });
  const eBig = await rejects(localGet(big.port, "/api/ps"));
  ok(eBig && /too large/.test(eBig.message), "a body over 64 KB (no length header) is dropped while reading");
  const bigLen = await fake((req, res) => { res.writeHead(200, { "content-length": String(RUNTIME_MAX_BYTES + 1) }); res.write("{"); });
  const eLen = await rejects(localGet(bigLen.port, "/api/ps"));
  ok(eLen && /too large/.test(eLen.message), "a length header over 64 KB is refused before reading");
  const exact = await fake((req, res) => { res.writeHead(200); res.end(" ".repeat(RUNTIME_MAX_BYTES - 2) + "{}"); });
  ok((await localGet(exact.port, "/api/ps")).length === RUNTIME_MAX_BYTES, "a body of exactly 64 KB is accepted");
  const slowHead = await fake((req, res) => { setTimeout(() => { try { res.writeHead(200); res.end("{}"); } catch { /* gone */ } }, 1500); });
  let t0 = Date.now();
  const eSlow = await rejects(localGet(slowHead.port, "/api/ps"));
  const tSlow = Date.now() - t0;
  ok(eSlow && /timeout/.test(eSlow.message) && tSlow >= RUNTIME_TIMEOUT_MS - 50 && tSlow < RUNTIME_TIMEOUT_MS + 400, `a slow answer times out after about 1 s (${tSlow} ms)`);
  const trickle = await fake((req, res) => { res.writeHead(200); let i = 0; const t = setInterval(() => { try { res.write(" "); } catch { /* gone */ } if (++i > 30) { clearInterval(t); try { res.end("{}"); } catch { /* gone */ } } }, 100); res.on("close", () => clearInterval(t)); });
  t0 = Date.now();
  const eTr = await rejects(localGet(trickle.port, "/api/ps"));
  const tTr = Date.now() - t0;
  ok(eTr && /timeout/.test(eTr.message) && tTr < RUNTIME_TIMEOUT_MS + 400, `a body that trickles in is cut at the same deadline (${tTr} ms)`);
  await sleep(150);
  ok(slowHead.open === 0 && trickle.open === 0 && big.open === 0, `no socket is left open after a timeout or a dropped body (${slowHead.open}, ${trickle.open}, ${big.open})`);
  const [downPort] = await freePorts(1);
  const eDown = await rejects(localGet(downPort, "/api/ps"));
  ok(eDown && !/timeout/.test(eDown.message), `a runtime that is not running fails fast (${eDown && eDown.code})`);
  ok(!!(await rejects(localGet(0, "/api/ps"))) && !!(await rejects(localGet(good.port, "api/ps"))), "a bad port or path is refused without a request");

  // ---- 4. the watcher ----
  { // off by default: no request at all
    let calls = 0;
    const w = createRuntimeWatcher({ getConfig: async () => ({}), get: async () => { calls++; return "{}"; } });
    await w.refresh();
    const w2 = createRuntimeWatcher({ getConfig: async () => ({ localRuntimes: [{ kind: "ollama", enabled: false, port: good.port }] }) });
    const before = good.hits;
    await w2.refresh();
    ok(calls === 0 && good.hits === before && w.getModels().length === 0, "no config, or a declined runtime: no request, no model");
  }
  { // enabled: resident models, largest first, CPU-only skipped
    const srv = await fake((req, res) => { res.writeHead(200); res.end(ps(["small", 1.5], ["big", 3], ["cpu", 0, 7])); });
    const w = createRuntimeWatcher({ getConfig: async () => ({ localRuntimes: [{ kind: "ollama", port: srv.port }] }) });
    await w.refresh();
    const m = w.getModels();
    ok(J(m.map((x) => x.name)) === J(["big", "small"]) && m[0].gib === 3 && m[0].kind === "ollama", `enabled runtime: resident models, largest first (${J(m)})`);
  }
  { // failures: oversize, malformed, down -> no model
    const over = await fake((req, res) => { res.writeHead(200); res.end(J({ models: [{ name: "x".repeat(RUNTIME_MAX_BYTES), size_vram: GIB }] })); });
    const bad = await fake((req, res) => { res.writeHead(200); res.end("{\"models\": [ {\"name\": \"a\", "); });
    for (const [label, port] of [["oversize", over.port], ["malformed JSON", bad.port], ["runtime down", downPort]]) {
      const w = createRuntimeWatcher({ getConfig: async () => ({ localRuntimes: [{ kind: "ollama", port }] }) });
      await w.refresh();
      ok(w.getModels().length === 0, label + ": ignored, no model");
    }
  }
  { // retention: a failed query keeps the last good answer for 15 s, then it expires
    let mode = "ok", clock = 1_000_000;
    const srv = await fake((req, res) => {
      if (mode === "ok") { res.writeHead(200); res.end(ps(["kept", 2])); return; }
      setTimeout(() => { try { res.writeHead(200); res.end(ps(["late", 9])); } catch { /* gone */ } }, 1500);
    });
    const w = createRuntimeWatcher({ now: () => clock, getConfig: async () => ({ localRuntimes: [{ kind: "ollama", port: srv.port }] }) });
    await w.refresh();
    ok(w.getModels()[0]?.name === "kept", "first answer cached");
    mode = "slow"; clock += 5000;
    t0 = Date.now(); await w.refresh(); const dt = Date.now() - t0;
    ok(w.getModels()[0]?.name === "kept" && dt < RUNTIME_TIMEOUT_MS + 500, `a slow answer times out (${dt} ms) and the last good value is kept`);
    clock += RUNTIME_RETAIN_MS - 5000;
    ok(w.getModels()[0]?.name === "kept", "still kept at exactly 15 s");
    clock += 1;
    ok(w.getModels().length === 0, "expired after 15 s, like the collector's GPU value");
    await sleep(700);
    ok(w.getModels().length === 0, "the late answer of the timed-out request changed nothing");
  }
  { // an empty answer clears at once; removing the runtime from the config forgets it at once
    let list = ps(["m", 1]), cfgOn = true;
    const srv = await fake((req, res) => { res.writeHead(200); res.end(list); });
    const w = createRuntimeWatcher({ getConfig: async () => ({ localRuntimes: cfgOn ? [{ kind: "ollama", port: srv.port }] : [] }) });
    await w.refresh(); ok(w.getModels().length === 1, "model present");
    list = J({ models: [] }); await w.refresh(); ok(w.getModels().length === 0, "an empty answer (model unloaded) clears at once");
    list = ps(["m", 1]); await w.refresh(); cfgOn = false; const hits = srv.hits; await w.refresh();
    ok(w.getModels().length === 0 && srv.hits === hits, "turned off in the config: forgotten at once, no further request");
  }
  { // stale result: an abandoned refresh that finishes late never overwrites newer state
    let n = 0, releaseOld;
    const get = () => { const i = n++; if (i === 0) return new Promise((res) => { releaseOld = () => res(ps(["old", 5])); }); return Promise.resolve(J({ models: [] })); };
    const w = createRuntimeWatcher({ get, deadlineMs: 100, getConfig: async () => ({ localRuntimes: [{ kind: "ollama" }] }) });
    await w.refresh();  // hangs, dropped at the deadline
    await w.refresh();  // newer: no model
    releaseOld(); await sleep(20);
    ok(w.getModels().length === 0 && n === 2, "a late old answer is ignored (generation check)");
  }
  { // single-flight
    let calls = 0, release;
    const w = createRuntimeWatcher({ get: () => { calls++; return new Promise((r) => { release = () => r("{\"models\":[]}"); }); }, getConfig: async () => ({ localRuntimes: [{ kind: "ollama" }] }) });
    const p1 = w.refresh(), p2 = w.refresh();
    await sleep(10); release(); await Promise.all([p1, p2]);
    ok(p1 === p2 && calls === 1, "a refresh while one is running shares it");
  }
  { // the config file disappears while the dashboard runs: queries stop at once (no file, no consent on record)
    let gone = false;
    const srv = await fake((req, res) => { res.writeHead(200); res.end(ps(["m", 1])); });
    const reader = createConfigReader({ log: () => {}, readFile: async () => { if (gone) throw Object.assign(new Error("gone"), { code: "ENOENT" }); return J({ dashboard: { aiDetect: false, localRuntimes: [{ kind: "ollama", port: srv.port }] } }); } });
    const w = createRuntimeWatcher({ getConfig: reader });
    await w.refresh(); ok(w.getModels().length === 1, "enabled: model present");
    gone = true; const hits = srv.hits; await w.refresh(); await w.refresh();
    const c = await reader();
    ok(w.getModels().length === 0 && srv.hits === hits && c.localRuntimes === undefined && c.aiDetect === false, "config file gone: no further request, models forgotten, detection keeps its last setting");
  }
  { // good, missing, then broken content: the old consent must not come back (consent only from a file just read)
    let mode = "good";
    const srv = await fake((req, res) => { res.writeHead(200); res.end(ps(["m", 1])); });
    const reader = createConfigReader({ log: () => {}, readFile: async () => {
      if (mode === "gone") throw Object.assign(new Error("gone"), { code: "ENOENT" });
      if (mode === "broken") return "{";
      if (mode === "eacces") throw Object.assign(new Error("denied"), { code: "EACCES" });
      return J({ dashboard: { aiDetect: false, localRuntimes: [{ kind: "ollama", port: srv.port }] } });
    } });
    const w = createRuntimeWatcher({ getConfig: reader });
    await w.refresh(); ok(w.getModels().length === 1, "consent read: model present");
    mode = "gone"; await w.refresh();
    const hits = srv.hits;
    mode = "broken"; await w.refresh();
    const c1 = await reader();
    mode = "eacces"; await w.refresh();
    const c2 = await reader();
    ok(srv.hits === hits && w.getModels().length === 0 && c1.localRuntimes === undefined && c2.localRuntimes === undefined && c1.aiDetect === false && c2.aiDetect === false, "missing, then broken or unreadable: no request, the old consent stays gone, detection keeps its last setting");
    mode = "good"; await w.refresh();
    ok(srv.hits === hits + 1 && w.getModels().length === 1, "a good read again: consent is back from the file itself");
  }
  { // config read failure: off (the shared reader returns { aiDetect: false } without localRuntimes)
    let calls = 0;
    const w = createRuntimeWatcher({ getConfig: async () => { throw new Error("x"); }, get: async () => { calls++; return "{}"; } });
    await w.refresh();
    ok(calls === 0, "a config read that throws queries nothing");
  }
} finally { await closeAll(); }

// ---- 5. the memory bar ----
{
  const gpu = { name: "Test GPU", memUsedMb: 6144, memTotalMb: 24576 }; // 6 of 24 GiB
  const tools = [{ id: "comfyui", name: "ComfyUI", category: "image" }];
  const mod = (name, gib) => ({ kind: "ollama", name, gib });
  const a = localMemory(gpu, [], [mod("big", 3), mod("small", 1.5)]);
  ok(a && a.total === 24 && a.used === 6 && J(a.parts) === J([{ label: "big", size: 3, kind: "model" }, { label: "small", size: 1.5, kind: "model" }, { label: "other", size: 1.5, kind: "other" }]), `one part per model plus the remainder as "other" (${J(a?.parts)})`);
  ok(a.note === "AI in use: Ollama (llm)", "the runtime joins the tools in the note");
  const b = localMemory(gpu, tools, [mod("big", 3)]);
  ok(b.note === "AI in use: ComfyUI (image), Ollama (llm)", "detected tools and the runtime both named");
  const c = localMemory(gpu, [], [mod("huge", 5), mod("more", 2)]);
  ok(J(c) === J(aiMemory(gpu, [{ id: "ollama", name: "Ollama", category: "llm" }])) && c.parts.length === 1 && c.parts[0].label === "Ollama", `parts above used: no rescaling, the layer-1 bar instead (${J(c?.parts)})`);
  ok(J(localMemory(gpu, tools, [])) === J(aiMemory(gpu, tools)), "no runtime models: exactly the layer-1 bar");
  ok(localMemory(gpu, [], []) === undefined, "no tool and no model: no bar");
  ok(localMemory(null, [], [mod("m", 1)]) === undefined && localMemory({ ...gpu, name: "Test GPU (+1)" }, [], [mod("m", 1)]) === undefined, "no GPU or several GPUs: no bar");
  const nine = localMemory(gpu, [], Array.from({ length: 9 }, (_, i) => mod("m" + i, 0.75))); // 6.75 GiB of models, 6 GiB used
  ok(nine && nine.parts.length === 1 && nine.parts[0].label === "Ollama", `nine models above used (8 kept parts would fit): the total counts, layer-1 bar (${J(nine?.parts)})`);
  { // 64 small models and then one 3 GiB model: 7 GiB in all against 6 GiB used, through the real parser
    const body = J({ models: [...Array.from({ length: 64 }, (_, i) => ({ name: "s" + i, size_vram: GIB / 16 })), { name: "big", size_vram: 3 * GIB }] });
    ok(body.length < 64 * 1024, "the 65-model answer fits in 64 KB (" + body.length + " bytes)");
    const parsed = parseOllamaPs(body).map((m) => ({ kind: "ollama", name: m.name, gib: m.vramBytes / GIB })).sort((a, b) => b.gib - a.gib);
    const m65 = localMemory(gpu, [], parsed);
    ok(parsed.length === 65 && m65.parts.length === 1 && m65.parts[0].label === "Ollama", `the 65th model counts in the sum: layer-1 bar (${J(m65.parts)})`);
  }
  const ten = localMemory({ name: "G", memUsedMb: 20 * 1024, memTotalMb: 24 * 1024 }, [], Array.from({ length: 10 }, (_, i) => mod("m" + i, 1.9 - i * 0.1)));
  ok(ten.parts.length === 8 && ten.parts.at(-1).label === "other", `ten models: at most 8 parts, the rest in "other" (${ten.parts.length})`);
  const weird = localMemory(gpu, [], [mod("bad\u0007name" + "x".repeat(80), 1)]);
  ok(weird.parts[0].label.length <= 40 && !/\u0007/.test(weird.parts[0].label), "model names are cleaned and shortened by the memory contract");
  const tenthEdge = localMemory(gpu, [], [mod("edge", 6.04)]);
  ok(tenthEdge && tenthEdge.parts[0].size === 6 && tenthEdge.parts.length === 1, `rounding noise within 0.05 GiB of used is accepted, never above used (${J(tenthEdge?.parts)})`);
}

// ---- 6. ask once: the probe and its notes ----
{
  const calls = [];
  const get = async (port, path) => { calls.push(port + path); return J({ models: [] }); };
  const found = await probeUndecidedRuntimes({}, { get });
  ok(J(found) === J([{ kind: "ollama", name: "Ollama", port: 11434 }]) && J(calls) === J(["11434/api/ps"]), "undecided: the fixed default port is probed once (injected, no real request)");
  calls.length = 0;
  ok((await probeUndecidedRuntimes({ localRuntimes: [{ kind: "ollama", enabled: false }] }, { get })).length === 0 && calls.length === 0, "a recorded no: never probed again");
  ok((await probeUndecidedRuntimes({ localRuntimes: [{ kind: "ollama" }] }, { get })).length === 0 && calls.length === 0, "a recorded yes: not offered again");
  ok((await probeUndecidedRuntimes({ autoLaunch: false }, { get })).length === 0 && calls.length === 0, "dashboard declined: no probe");
  ok((await probeUndecidedRuntimes({}, { get: async () => "<html>" })).length === 0, "something else on the port (not the documented shape): no offer");
  ok((await probeUndecidedRuntimes({}, { get: async () => { throw new Error("refused"); } })).length === 0, "nothing running: no offer");
  const notes = runtimeOfferNotes(found);
  ok(notes.length === 1 && notes[0].includes("ONCE") && notes[0].includes("`vortex dashboard runtimes enable ollama`") && notes[0].includes("`vortex dashboard runtimes disable ollama`") && notes[0].includes("127.0.0.1:11434"), "one note telling the agent to ask once and how to record either answer");
  ok(runtimeOfferNotes([]).length === 0 && runtimeOfferNotes(null).length === 0, "nothing found: no note");
  ok(Object.keys(RUNTIME_KINDS).join() === "ollama", "supported runtimes: Ollama only (the others report no per-model VRAM)");
}

// ---- 7. the CLI (needs the session-rituals build) ----
const tmp = mkdtempSync(join(tmpdir(), "vx-runtime-"));
const children = [];
cleanupOnExit({ children, dirs: [tmp] });
{
  const dist = fileURLToPath(new URL("../plugins/session-rituals/dist/dashboard.js", import.meta.url));
  if (!existsSync(dist)) console.log("SKIP CLI: plugins/session-rituals is not built (npm run build)");
  else {
    const { runDashboardCli, localRuntimeOfferNotes, rewriteInstanceConfig } = await import(pathToFileURL(dist).href);
    { // creation: exclusive, no helper file left; failing writes on both branches restore the original exactly
      const wdir = join(tmp, "write");
      mkdirSync(wdir, { recursive: true });
      const f = join(wdir, "vortex.json");
      rewriteInstanceConfig(f, (c) => { c.dashboard = { autoLaunch: true }; });
      ok(JSON.parse(readFileSync(f, "utf8")).dashboard.autoLaunch === true && readdirSync(wdir).join() === "vortex.json", "a missing config is created, nothing else is left in the folder");
      const original = Buffer.from(String.fromCharCode(0xfeff) + J({ dashboard: { port: 7777 }, pad: "x".repeat(3000) }), "utf8");
      // the message without any file name in it (paths may hold "(" or ")"; a random temp name may hold "7777")
      const words = (m) => String(m).split(wdir).join("<dir>").replace(/[.]vortex[.]json[.]tmp-[0-9a-f]+/g, "<tmp>");
      for (const platform of ["win32", "linux"]) {
        writeFileSync(f, original);
        let calls = 0;
        const failing = (fd, buf, off, len, pos) => { if (++calls === 2) throw Object.assign(new Error("disk full"), { code: "EFBIG" }); return writeSync(fd, buf, off, Math.min(len, 1024), pos); };
        let err = null;
        try { rewriteInstanceConfig(f, (c) => { c.dashboard.localRuntimes = [{ kind: "ollama", enabled: true }]; }, { platform, writeSync: failing }); } catch (x) { err = x; }
        ok(err && err.message.startsWith(f + " could not be written (EFBIG") && err.message.endsWith("); left unchanged") && !words(err.message).includes("7777") && readFileSync(f).equals(original) && readdirSync(wdir).join() === "vortex.json",
          platform + " branch: a write that fails after 1 KB leaves the original byte for byte, no temp file behind (" + (err && err.message) + ")");
      }
      { // Windows branch: the path is replaced by a new file (an editor's save) during the write, then the write fails.
        // The restore goes through the SAME handle, so the new file at the path is never overwritten.
        writeFileSync(f, original);
        const edited = Buffer.from(J({ savedBy: "editor" }), "utf8");
        const side = join(tmp, "editor-save.json");
        let calls = 0, replaced = false;
        const failing = (fd, buf, off, len, pos) => {
          if (++calls === 2) {
            writeFileSync(side, edited);
            try { renameSync(side, f); replaced = true; } catch { rmSync(side, { force: true }); } // native Windows refuses to replace a file we hold open
            throw Object.assign(new Error("io"), { code: "EIO" });
          }
          return writeSync(fd, buf, off, Math.min(len, 1024), pos);
        };
        let err = null;
        try { rewriteInstanceConfig(f, (c) => { c.dashboard.localRuntimes = []; }, { platform: "win32", writeSync: failing }); } catch (x) { err = x; }
        ok(err && /EIO/.test(err.message) && readFileSync(f).equals(replaced ? edited : original),
          replaced ? "win32 branch: a file saved over the config during a failed write is kept (the restore never reopens the path)"
            : "win32 branch: this OS refuses to replace the config while it is open, and the failed write is restored through the same handle");
      }
      { // a temp file that cannot be removed after a failure is reported, never swallowed
        writeFileSync(f, original);
        let calls = 0, leftover = null;
        const failing = (fd, buf, off, len, pos) => { if (++calls === 2) throw Object.assign(new Error("disk full"), { code: "EFBIG" }); return writeSync(fd, buf, off, Math.min(len, 1024), pos); };
        let err = null;
        try { rewriteInstanceConfig(f, (c) => { c.dashboard.localRuntimes = []; }, { platform: "linux", writeSync: failing, unlinkSync: (x) => { leftover = x; throw Object.assign(new Error("busy"), { code: "EBUSY" }); } }); } catch (x) { err = x; }
        ok(err && leftover && words(err.message).includes("(EFBIG at <dir>") && err.message.includes("; the leftover file " + leftover + " could not be removed (EBUSY)") && readFileSync(f).equals(original) && leftover && existsSync(leftover), "a temp file that cannot be removed is named in the error (" + (err && err.message) + ")");
        if (leftover) rmSync(leftover, { force: true });
      }
      { // creating a missing config fails, and an editor saved a file at that path before the cleanup: it is kept
        rmSync(f, { force: true });
        const edited = Buffer.from(J({ savedBy: "editor" }), "utf8");
        const side = join(tmp, "editor-save2.json");
        let calls = 0;
        const failing = (fd, buf, off, len, pos) => { if (++calls === 2) throw Object.assign(new Error("disk full"), { code: "EFBIG" }); return writeSync(fd, buf, off, Math.min(len, 1), pos); };
        let err = null;
        try { rewriteInstanceConfig(f, (c) => { c.dashboard = {}; }, { platform: process.platform, writeSync: failing, beforeCleanup: () => { writeFileSync(side, edited); renameSync(side, f); } }); } catch (x) { err = x; }
        ok(err && err.message.startsWith(f + " could not be created (EFBIG at " + f) && err.message.includes("; " + f + " now holds another file, which was left as it is") && readFileSync(f).equals(edited), "creation cleanup never deletes a file saved at the path meanwhile (" + (err && err.message) + ")");
        rmSync(f, { force: true });
        calls = 0; err = null;
        try { rewriteInstanceConfig(f, (c) => { c.dashboard = {}; }, { platform: process.platform, writeSync: failing }); } catch (x) { err = x; }
        ok(err && err.message.startsWith(f + " could not be created (EFBIG at " + f) && !existsSync(f) && readdirSync(wdir).length === 0, "a failed creation removes its own half-written file");
        // the identity (fstat) cannot be read: the write still happens; on a failure the file is removed by name
        rmSync(f, { force: true });
        const noStat = () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); };
        rewriteInstanceConfig(f, (c) => { c.dashboard = { ok: 1 }; }, { platform: process.platform, writeSync: (fd, buf, off, len, pos) => writeSync(fd, buf, off, len, pos), fstatSync: noStat });
        ok(JSON.parse(readFileSync(f, "utf8")).dashboard.ok === 1 && readdirSync(wdir).join() === "vortex.json", "an identity read that fails (EACCES) does not stop the write: a complete config, not 0 bytes");
        rewriteInstanceConfig(f, (c) => { c.dashboard.ok = 2; });
        ok(JSON.parse(readFileSync(f, "utf8")).dashboard.ok === 2, "and the next rewrite works");
        rmSync(f, { force: true });
        calls = 0; err = null;
        try { rewriteInstanceConfig(f, (c) => { c.dashboard = {}; }, { platform: process.platform, writeSync: failing, fstatSync: noStat }); } catch (x) { err = x; }
        ok(err && err.message.startsWith(f + " could not be created (EFBIG at " + f + ")") && !existsSync(f) && readdirSync(wdir).length === 0, "identity unreadable and the write fails: the new file is removed by name, nothing left (" + (err && err.message) + ")");
      }
      { // a close that fails still cleans up, and the error names the file
        writeFileSync(f, original);
        const closing = (fd) => { closeSync(fd); throw Object.assign(new Error("io"), { code: "EIO" }); };
        let err = null;
        try { rewriteInstanceConfig(f, (c) => { c.dashboard.localRuntimes = []; }, { platform: "linux", writeSync: (fd, buf, off, len, pos) => writeSync(fd, buf, off, len, pos), closeSync: closing }); } catch (x) { err = x; }
        ok(err && words(err.message) === join("<dir>", "vortex.json") + " could not be written (EIO at " + join("<dir>", "<tmp>") + "); left unchanged" && readFileSync(f).equals(original) && readdirSync(wdir).join() === "vortex.json", "a temp file whose close fails is still removed, and the error names it (" + (err && err.message) + ")");
      }
      rewriteInstanceConfig(f, (c) => { c.dashboard.localRuntimes = []; });
      ok(J(JSON.parse(readFileSync(f, "utf8")).dashboard.localRuntimes) === "[]" && JSON.parse(readFileSync(f, "utf8")).pad.length === 3000 && readdirSync(wdir).join() === "vortex.json", "a normal rewrite keeps other keys and leaves no other file");
    }
    const inst = join(tmp, "cli");
    mkdirSync(join(inst, ".agent"), { recursive: true });
    const cfgPath = join(inst, ".agent", "vortex.json");
    writeFileSync(cfgPath, String.fromCharCode(0xfeff) + J({ dashboard: { autoLaunch: true, port: 7777 }, other: { keep: 1 } })); // a BOM, as PowerShell 5.1 writes
    let o = "", e = "";
    const run = (args) => { o = ""; e = ""; return runDashboardCli(args, inst, (s) => (o += s), (s) => (e += s)); };
    ok((await run(["runtimes"])) === 0 && o.includes("no local runtime is queried"), "runtimes: default is none");
    ok((await run(["runtimes", "enable", "ollama", "--port", "12000"])) === 0, "enable with a port: " + o.trim());
    let cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    ok(J(cfg.dashboard.localRuntimes) === J([{ kind: "ollama", enabled: true, port: 12000 }]) && cfg.dashboard.port === 7777 && cfg.dashboard.autoLaunch === true && cfg.other.keep === 1, "the entry is written, every other key kept");
    ok((await run(["runtimes"])) === 0 && o.includes("ollama (127.0.0.1:12000)"), "runtimes lists it");
    ok((await run(["runtimes", "disable", "ollama"])) === 0 && J(JSON.parse(readFileSync(cfgPath, "utf8")).dashboard.localRuntimes) === J([{ kind: "ollama", enabled: false }]), "disable records the no");
    ok((await run(["runtimes", "enable", "lmstudio"])) === 1 && /unknown runtime/.test(e), "an unsupported kind is refused");
    ok((await run(["runtimes", "enable", "ollama", "--port", "abc"])) === 1 && /invalid --port/.test(e), "a bad port is refused");
    ok((await run(["runtimes", "enable"])) === 1 && (await run(["runtimes", "on", "ollama"])) === 1, "missing kind or unknown action is refused");
    // arguments: --port=N is a value, anything unknown is refused (never silently ignored)
    ok((await run(["runtimes", "enable", "ollama", "--port=12002"])) === 0 && J(JSON.parse(readFileSync(cfgPath, "utf8")).dashboard.localRuntimes) === J([{ kind: "ollama", enabled: true, port: 12002 }]), "--port=N is accepted as the port");
    const before = readFileSync(cfgPath, "utf8");
    const refusedArgs = [["runtimes", "enable", "ollama", "--prot=1"], ["runtimes", "enable", "ollama", "extra"], ["runtimes", "enable", "ollama", "--port", "1", "--port", "2"], ["runtimes", "enable", "ollama", "--port=1e3"], ["runtimes", "enable", "ollama", "--port="], ["runtimes", "disable", "ollama", "--port", "12002"], ["runtimes", "x"], ["runtimes", "list", "x"]];
    let allRefused = true;
    for (const a of refusedArgs) if ((await run(a)) !== 1) { allRefused = false; console.log("INFO accepted: " + a.join(" ")); }
    ok(allRefused && readFileSync(cfgPath, "utf8") === before, "unknown, repeated or misplaced arguments exit 1 and change nothing");
    // a broken config never leaks its content and is never overwritten
    const secret = "{\"dashboard\":{\"now\":{\"sources\":[{\"token\":\"tok-SECRET-123456\",\"\":!}]}}}";
    writeFileSync(cfgPath, secret);
    let rawMsg = ""; try { JSON.parse(secret); } catch (x) { rawMsg = x.message; }
    ok(rawMsg.includes("23456"), "fixture check: the raw JSON parser error would show the token suffix 23456");
    ok((await run(["runtimes", "disable", "ollama"])) === 1 && !e.includes("23456") && !e.includes("SECRET") && !e.includes("tok-") && /is not valid JSON — fix it by hand first/.test(e) && readFileSync(cfgPath, "utf8") === secret, `invalid JSON: refused, the error shows no fragment of the file (${e.trim()})`);
    writeFileSync(cfgPath, "{\"dashboard\": {");
    ok((await run(["runtimes", "enable", "ollama"])) === 1 && readFileSync(cfgPath, "utf8") === "{\"dashboard\": {", "an unreadable config is never overwritten");
    const latin1 = Buffer.from([0x7b, 0x22, 0x75, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]); // {"u":"<FF>"}: not UTF-8
    writeFileSync(cfgPath, latin1);
    ok((await run(["runtimes", "disable", "ollama"])) === 1 && /not valid UTF-8/.test(e) && readFileSync(cfgPath).equals(latin1), "a config that is not valid UTF-8 is refused byte for byte unchanged (no U+FFFD written back)");
    // links: a broken link is refused and kept; a live link is written THROUGH (the link stays a link)
    {
      const real = join(inst, "real-config.json");
      rmSync(cfgPath, { force: true });
      let linked = true;
      try { symlinkSync(real, cfgPath, "file"); } catch (x) { linked = false; console.log("SKIP links: cannot create a symbolic link here (" + x.code + ")"); }
      if (linked) {
        ok((await run(["runtimes", "disable", "ollama"])) === 1 && lstatSync(cfgPath).isSymbolicLink() && !existsSync(real), "a broken link is refused and left as it is");
        writeFileSync(real, J({ keep: 2 }));
        ok((await run(["runtimes", "disable", "ollama"])) === 0 && lstatSync(cfgPath).isSymbolicLink() && JSON.parse(readFileSync(real, "utf8")).keep === 2 && JSON.parse(readFileSync(real, "utf8")).dashboard.localRuntimes[0].enabled === false, "a live link stays a link and its target gets the change");
        rmSync(cfgPath, { force: true });
      }
    }
    // the file keeps its protection: POSIX mode bits, or the Windows ACL
    writeFileSync(cfgPath, J({ dashboard: {} }));
    if (process.platform !== "win32") {
      chmodSync(cfgPath, 0o600);
      const um = process.umask(0o022);
      try { await run(["runtimes", "enable", "ollama"]); } finally { process.umask(um); }
      ok((statSync(cfgPath).mode & 0o777) === 0o600, "a 0600 config stays 0600 after a rewrite (umask 022)");
    } else {
      const icacls = join(process.env.SystemRoot || "C:" + String.fromCharCode(92) + "Windows", "System32", "icacls.exe");
      const who = execFileSync(join(process.env.SystemRoot || "", "System32", "whoami.exe"), { encoding: "utf8" }).trim();
      execFileSync(icacls, [cfgPath, "/inheritance:r", "/grant:r", who + ":(F)"], { encoding: "utf8", windowsHide: true });
      const acl = () => execFileSync(icacls, [cfgPath], { encoding: "utf8", windowsHide: true }).split(/\r?\n/).slice(0, 3).join("|");
      const aclBefore = acl();
      ok((await run(["runtimes", "enable", "ollama"])) === 0, "Windows: rewrite of a file with its own ACL");
      const aclAfter = acl();
      ok(aclAfter === aclBefore && !aclAfter.includes("(I)"), `Windows: the file keeps its own ACL, nothing inherited from the folder (${aclAfter})`);
      ok(JSON.parse(readFileSync(cfgPath, "utf8")).dashboard.localRuntimes[0].enabled === true, "Windows: the in-place rewrite has the new content");
    }
    // the offer: decided or declined instances are not probed (so no request at all); the probe switch
    writeFileSync(cfgPath, J({ dashboard: { localRuntimes: [{ kind: "ollama", enabled: false }] } }));
    ok((await localRuntimeOfferNotes(inst)).length === 0, "offer notes: nothing when already decided");
    writeFileSync(cfgPath, J({ dashboard: { autoLaunch: false } }));
    ok((await localRuntimeOfferNotes(inst)).length === 0, "offer notes: nothing when the dashboard was declined");
    writeFileSync(cfgPath, "{broken");
    ok((await localRuntimeOfferNotes(inst)).length === 0, "offer notes: nothing when the config cannot be read");
    const prev = process.env.VORTEX_RUNTIME_PROBE;
    process.env.VORTEX_RUNTIME_PROBE = "0";
    writeFileSync(cfgPath, J({ dashboard: {} }));
    ok((await localRuntimeOfferNotes(inst)).length === 0, "offer notes: VORTEX_RUNTIME_PROBE=0 skips the probe");
    if (prev === undefined) delete process.env.VORTEX_RUNTIME_PROBE; else process.env.VORTEX_RUNTIME_PROBE = prev;
  }
}

// ---- 8. the real server ----
const runnerFile = join(tmp, "runner.mjs");
writeFileSync(runnerFile, `export default function run(cmd, args) {
  const a = String(args && args[0]);
  if (a.startsWith("--query-gpu")) return Promise.resolve("Test GPU, 6144, 24576, 10, 50\\n");
  return Promise.reject(new Error("no fallback in tests"));
}
`);
const serverJs = fileURLToPath(new URL("../dashboard/server.mjs", import.meta.url));
const getJson = (port, path) => new Promise((resolve, reject) => {
  http.get({ host: "127.0.0.1", port, path }, (r) => { let b = ""; r.on("data", (d) => (b += d)); r.on("end", () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } }); }).on("error", reject);
});
async function runServer(dashboard) {
  const [port] = await freePorts(1);
  const root = mkdtempSync(join(tmp, "inst-"));
  mkdirSync(join(root, ".agent"), { recursive: true });
  mkdirSync(join(root, "data", "_indexes", "now", "sessions"), { recursive: true });
  writeFileSync(join(root, ".agent", "vortex.json"), J({ dashboard }));
  const procsFile = join(root, "procs.json");
  writeFileSync(procsFile, J({ procs: [], gpuPids: null }));
  let out = "";
  const proc = spawn(process.execPath, [serverJs, "--port", String(port), "--data-dir", join(root, "data")], {
    env: { ...process.env, VORTEX_DASHBOARD_COLLECTOR_RUNNER: runnerFile, VORTEX_DASHBOARD_AI_PROCS: procsFile }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  children.push(proc);
  proc.stdout.on("data", (d) => (out += d)); proc.stderr.on("data", (d) => (out += d));
  try {
    let own = false;
    for (let i = 0; i < 100 && !own; i++) {
      const st = await ownStatus(port, proc);
      if (st === "own") own = true; else if (st === "foreign" || st === "exited") break; else await sleep(100);
    }
    failUnlessOwn(own, port, proc);
    await sleep(500); // the first runtime refresh runs at start
    const t0 = Date.now();
    const now = await getJson(port, "/api/now");
    const ms = Date.now() - t0;
    return { local: now.resources.find((r) => r.id === "local"), text: J(now), out, ms };
  } finally { proc.kill(); await sleep(150); }
}
const srvServers = [];
try {
  let answer = ps(["SECRET-MODEL-A", 3], ["model-b", 1.5], ["cpu-only", 0, 7]);
  let delay = 0;
  const rt = await listenEphemeral();
  const state = { hits: 0 };
  rt.server.on("request", (req, res) => { state.hits++; setTimeout(() => { try { res.writeHead(200); res.end(answer); } catch { /* gone */ } }, delay); });
  srvServers.push(rt.server);
  const a = await runServer({ localRuntimes: [{ kind: "ollama", port: rt.port }] });
  ok(a.local?.memory && J(a.local.memory.parts) === J([{ label: "SECRET-MODEL-A", size: 3, kind: "model" }, { label: "model-b", size: 1.5, kind: "model" }, { label: "other", size: 1.5, kind: "other" }]), `server: an enabled runtime splits the GPU bar per model (${J(a.local?.memory?.parts)})`);
  ok(!a.out.includes("SECRET-MODEL-A") && !a.text.includes("cpu-only"), "server: model names are in no log output; a CPU-only model makes no part");
  const hitsBefore = state.hits;
  const b = await runServer({});
  ok(b.local && b.local.memory === undefined && state.hits === hitsBefore, "server: default config, no request and no bar");
  const c = await runServer({ localRuntimes: [{ kind: "ollama", port: rt.port, enabled: false }] });
  ok(c.local && c.local.memory === undefined && state.hits === hitsBefore, "server: a declined runtime is never asked");
  answer = ps(["too-big", 7]);
  const d = await runServer({ localRuntimes: [{ kind: "ollama", port: rt.port }] });
  ok(d.local?.memory?.parts?.length === 1 && d.local.memory.parts[0].label === "Ollama" && d.local.memory.used === 6, `server: parts above used fall back to the layer-1 bar (${J(d.local?.memory?.parts)})`);
  answer = ps(["m", 1]); delay = 3000;
  const e = await runServer({ localRuntimes: [{ kind: "ollama", port: rt.port }] });
  ok(e.local && e.local.memory === undefined && e.ms < 500, `server: a runtime that never answers in time gives no bar, and /api/now does not wait for it (${e.ms} ms)`);
} finally {
  for (const s of srvServers) { s.closeAllConnections?.(); await new Promise((r) => s.close(() => r())); }
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* temp */ }
}
