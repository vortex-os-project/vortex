// Local AI tool detection (dashboard/ai-detect.mjs, dashboard/ai-tools.json): registry schema, matching on fake
// process lists for every platform, user entries and the off switch, privacy, hysteresis, single-flight and
// timeout, a responsive event loop, and the real server's local memory bar.
// Run: node scripts/<this file> (part of `npm run test:tooling`). Exit code 1 on any FAIL.
import http from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, copyFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { freePorts, ownStatus, failUnlessOwn, cleanupOnExit } from "./lib/free-port.mjs";
import {
  BUILTIN_REGISTRY, buildRegistry, validateEntry, hasToken, detectTools, procMatches, parseComputeApps, parseCimRows, cimScript,
  parseProcCmdline, parseProcStat, parsePs, createConfigReader, cimRules, cimRulesInput, createAiDetector, aiMemory, AI_USER_TOOLS_MAX, listProcProcs,
} from "../dashboard/ai-detect.mjs";

const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) process.exitCode = 1; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const J = (x) => JSON.stringify(x);
const BS = String.fromCharCode(92);
const NL = String.fromCharCode(10);
const win = (...p) => p.join(BS);
const reg = buildRegistry();
const ids = (procs, gpu = null) => detectTools(procs, reg, gpu).map((d) => d.id).sort().join(",");

// ---- 1. registry ----
{
  ok(Array.isArray(BUILTIN_REGISTRY) && BUILTIN_REGISTRY.length >= 15, `registry has ${BUILTIN_REGISTRY.length} entries`);
  const clean = BUILTIN_REGISTRY.map((e) => validateEntry(e, { requireSources: true }));
  ok(clean.every(Boolean), "every built-in entry is valid and has at least one https source");
  ok(new Set(BUILTIN_REGISTRY.map((e) => e.id)).size === BUILTIN_REGISTRY.length, "ids are unique");
  ok(BUILTIN_REGISTRY.every((e) => ["llm", "image", "audio"].includes(e.category)), "categories are llm, image or audio");
  ok(reg.length === BUILTIN_REGISTRY.length, "buildRegistry() with no user entries keeps all built-ins");
  // LM Studio was added once its engine process was observed on a real install (llama-server under ~/.lmstudio, 2026-12-12)
  ok(!reg.some((e) => ["jan", "gpt4all"].includes(e.id)), "unverified tools (Jan, GPT4All) are not in the registry");
  ok(validateEntry({ id: "x", name: "X", category: "llm", match: {} }) === null, "an entry without any rule is invalid");
  ok(validateEntry({ id: "Bad Id", name: "X", category: "llm", match: { exe: ["abc"] } }) === null, "a bad id is invalid");
  ok(validateEntry({ id: "ok1", name: "X", category: "video", match: { exe: ["abc"] } }) === null, "an unknown category is invalid");
  ok(validateEntry({ id: "ok1", name: "X", category: "llm", match: { cmdline: [{ all: ["a"] }] } }) === null, "a one-character token is invalid (too broad)");
  ok(validateEntry({ id: "ok1", name: "X", category: "llm", match: { cmdline: [{ all: [] }] } }) === null, "an empty token list is invalid");
  ok(validateEntry({ id: "ok1", name: "X", category: "llm", match: { exe: ["a/b.exe"] } }) === null, "an exe name with a slash is invalid");
}

// ---- 2. matching ----
{
  ok(hasToken("python domain.py", "main.py") === false && hasToken("python main.pyc", "main.py") === false && hasToken("python main.py --x", "main.py") === true, "tokens match at word boundaries only");
  const py = (cmdline, extra = {}) => ({ pid: 10, name: "python.exe", cmdline, ...extra });
  // Windows: compute-apps list (exe path) plus python command lines
  ok(ids([{ pid: 1, name: "ollama.exe", path: win("C:", "Users", "u", "AppData", "Local", "Programs", "Ollama", "ollama.exe") }]) === "ollama", "Windows: ollama.exe from the compute-apps path");
  ok(ids([{ pid: 1, name: "OLLAMA.EXE", path: "x" }]) === "ollama", "exe match is case-insensitive");
  ok(ids([{ pid: 2, name: "llama-server.exe", path: win("C:", "Users", "u", "AppData", "Local", "Programs", "Ollama", "lib", "ollama", "llama-server.exe") }]) === "ollama", "llama-server under an Ollama folder belongs to Ollama");
  // LM Studio runs its engine as llama-server.exe under ~/.lmstudio/extensions/backends/<engine>/ (seen 2026-12-12, LM Studio 0.4.31);
  // the app's own Electron gpu-process draws the UI and is not an AI tool use
  ok(ids([{ pid: 3, name: "llama-server.exe", path: win("C:", "Users", "u", ".lmstudio", "extensions", "backends", "llama.cpp-win-x86_64-nvidia-cuda12-avx2-2.86.1", "llama-server.exe") }]) === "lmstudio", "llama-server under .lmstudio belongs to LM Studio (not llama.cpp)");
  ok(ids([{ pid: 4, name: "llama-server", path: "/home/u/.lmstudio/extensions/backends/llama.cpp-linux-x86_64-nvidia-cuda12/llama-server" }]) === "lmstudio", "LM Studio on Linux");
  ok(ids([{ pid: 5, name: "LM Studio.exe", path: win("C:", "Users", "u", "AppData", "Local", "Programs", "LM Studio", "LM Studio.exe") }]) === "", "the LM Studio app process alone is not reported");
  ok(ids([{ pid: 6, name: "llama-server.exe", path: win("C:", "tools", "llama.cpp", "llama-server.exe") }]) === "llamacpp", "a plain llama-server stays llama.cpp");
  ok(ids([{ pid: 2, name: "llama-server.exe", path: win("C:", "tools", "llama.cpp", "llama-server.exe") }]) === "llamacpp", "llama-server elsewhere is llama.cpp");
  ok(ids([{ pid: 3, name: "llama-server", path: "/usr/local/bin/llama-server" }]) === "llamacpp", "Linux llama-server is llama.cpp");
  ok(ids([py(win("C:", "ComfyUI_windows_portable", "python_embeded", "python.exe") + " -s " + win("ComfyUI", "main.py") + " --windows-standalone-build")]) === "comfyui", "ComfyUI portable command line");
  ok(ids([py("python main.py --listen", { path: "x" })]) === "", "generic python main.py WITHOUT a folder hint matches nothing");
  ok(ids([py("python " + win("C:", "work", "ComfyUI", "main.py"))]) === "comfyui", "main.py inside a ComfyUI folder matches ComfyUI");
  ok(ids([py("python launch.py --api")]) === "", "generic python launch.py matches nothing");
  ok(ids([py(win("C:", "stable-diffusion-webui", "venv", "Scripts", "python.exe") + " launch.py --api")]) === "a1111", "launch.py with the A1111 folder matches A1111");
  ok(ids([py(win("C:", "stable-diffusion-webui-forge", "venv", "Scripts", "python.exe") + " launch.py")]) === "forge", "launch.py in the Forge folder is Forge only (not A1111)");
  ok(ids([py("/home/u/sdnext/venv/bin/python launch.py")]) === "sdnext", "launch.py in the sdnext folder is SD.Next");
  ok(ids([py("python entry_with_update.py --preset anime")]) === "fooocus", "Fooocus entry script");
  ok(ids([py("python /srv/text-generation-webui/server.py --api")]) === "textgen-webui" && ids([py("python server.py")]) === "", "text-generation-webui needs its folder; a bare server.py is nothing");
  ok(ids([py("python -m vllm.entrypoints.openai.api_server --model m")]) === "vllm" && ids([py("/usr/bin/python3 /usr/local/bin/vllm serve m")]) === "vllm", "vLLM both forms");
  ok(ids([py("python -m sglang.launch_server --model-path m")]) === "sglang", "SGLang module form");
  ok(ids([{ pid: 5, name: "invokeai-web.exe", path: "x" }]) === "invokeai" && ids([py("python invokeai-web")]) === "invokeai", "InvokeAI by exe and by command line");
  ok(ids([{ pid: 6, name: "koboldcpp.exe", path: "x" }]) === "koboldcpp", "KoboldCpp exe");
  ok(ids([py("python musicgen_app.py")]) === "audiocraft" && ids([py("python " + win("Applio", "app.py") + " --open")]) === "applio" && ids([py("python app.py --open")]) === "", "audio tools: demo script, Applio needs its folder");
  ok(ids([{ pid: 7, name: "notepad.exe", cmdline: "python main.py ComfyUI" }]) === "", "a command line is only read for interpreters and the entry's own exe");
  ok(ids([{ pid: 8, name: "node", cmdline: "node vllm serve" }]) === "", "node running a script named like a tool is not matched");
  // Linux: /proc based
  ok(J(parseProcCmdline("/usr/bin/python3" + String.fromCharCode(0) + "main.py" + String.fromCharCode(0))) === J({ name: "python3", path: "/usr/bin/python3", cmdline: "/usr/bin/python3 main.py" }), "parse /proc cmdline");
  ok(parseProcCmdline("") === null, "empty /proc cmdline (kernel thread) is skipped");
  ok(parseProcStat("123 (my (weird) proc) S 45 1 1").ppid === 45, "parse /proc stat with parentheses in the name");
  // macOS ps
  // padded pid and ppid columns; comm comes from its own query, so a path with spaces is never split
  const psArgs = "  100     1 /Applications/Ollama.app/Contents/Resources/ollama serve" + NL + "  101   100 /Users/Jane Doe/bin/llama-server --port 1" + NL + "12345 99999 /opt/x/python3 /srv/ComfyUI/main.py --listen" + NL;
  const psComm = "  100 /Applications/Ollama.app/Contents/Resources/ollama" + NL + "  101 /Users/Jane Doe/bin/llama-server" + NL + "12345 /opt/x/python3" + NL;
  const ps = parsePs(psArgs, psComm);
  ok(ps.length === 3 && ps[0].name === "ollama" && ps[0].cmdline.endsWith("serve") && ps[1].name === "llama-server" && ps[1].path === "/Users/Jane Doe/bin/llama-server" && ps[1].ppid === 100 && ps[2].pid === 12345, `parse ps output, a padded fixture with spaces in a path (${J(ps.map((p) => p.name))})`);
  { const n = parsePs(psArgs, "").map((p) => p.name); ok(n[0] === "ollama" && n[2] === "python3", "without the comm query argv[0] is used (a path with spaces is only exact with comm)"); }
  ok(ids(ps) === "comfyui,llamacpp,ollama", "macOS: Ollama, a llama-server and ComfyUI");
  // GPU use
  const procs = [{ pid: 1, ppid: 0, name: "ollama", path: "/usr/bin/ollama", cmdline: "ollama serve" }, { pid: 2, ppid: 1, name: "llama-server", path: "/usr/lib/ollama/llama-server", cmdline: "llama-server" }];
  ok(J(detectTools(procs, reg, new Set([2])).map((d) => [d.id, d.inUse])) === J([["ollama", true]]), "a GPU child process attributes the use to Ollama (llama-server under ollama is not llama.cpp)");
  ok(detectTools([procs[0]], reg, new Set([99]))[0].inUse === false, "a running tool that is not on the GPU is not in use");
  ok(detectTools([procs[0]], reg, null)[0].inUse === true, "GPU users unknown: any detected tool counts as in use");
  ok(detectTools([{ pid: 1, ppid: 0, name: "python", cmdline: "python -m vllm.entrypoints.openai.api_server" }, { pid: 2, ppid: 1, name: "python", cmdline: "python -c spawn" }], reg, new Set([2]))[0]?.inUse === true, "a GPU worker child makes its launcher parent's tool in use");
  // parsers
  const ca = parseComputeApps("22908, C:" + BS + "Windows" + BS + "System32" + BS + "ShellHost.exe, [N/A]\n1, C:" + BS + "Program Files, x" + BS + "a.exe, 100 MiB\nbad line\n");
  ok(ca.length === 2 && ca[0].pid === 22908 && ca[0].path.endsWith("ShellHost.exe") && ca[1].path === "C:" + BS + "Program Files, x" + BS + "a.exe", "parse nvidia compute-apps (real shape, comma inside a path)");
  ok(J(parseCimRows("10|python.exe|C:" + BS + "p" + BS + "python.exe|comfyui#1,bad rule,vllm#0" + NL)) === J([{ pid: 10, name: "python.exe", path: "C:" + BS + "p" + BS + "python.exe", rules: ["comfyui#1", "vllm#0"] }]), "parse CIM rows: pid, name, path and matched rule ids only");
  { const sc = cimScript("ProcessId=1 OR ProcessId=2", cimRules(reg));
    ok(!sc.includes('"') && cimScript("Name='x'", []).includes("''x''"), "CIM script has no double quotes and escapes single quotes");
    const out = sc.slice(sc.lastIndexOf("@($_.ProcessId"));
    ok(!/CommandLine/.test(out) && out.includes("-join '|'"), "the CIM script output expression never contains the command line");
    const decoded = Buffer.from(cimRulesInput(cimRules(reg)), "base64").toString();
    ok(!sc.includes("FromBase64String('") && sc.includes("[Console]::In.ReadToEnd()") && JSON.parse(decoded).rules.length === cimRules(reg).length && cimRules(reg).every((r) => /^[a-z0-9._-]+#[0-9]+$/.test(r.id)), "rules travel on stdin as base64 JSON with plain ids, not in the script"); }
}

// ---- 3. user entries, cap, off switch ----
{
  const user = { id: "mytool", name: "My Tool", category: "audio", match: { exe: ["mytool"] } };
  const r = buildRegistry([user, { id: "bad id" }, null, "x"]);
  ok(r.some((e) => e.id === "mytool") && r.length === reg.length + 1, "a valid user entry is appended, invalid ones are skipped");
  ok(detectTools([{ pid: 1, name: "MyTool.exe" }], r, null)[0]?.id === "mytool", "the user entry matches");
  ok(buildRegistry([{ ...user, id: "ollama", name: "Mine" }]).find((e) => e.id === "ollama").name === "Mine", "a user entry with a built-in id replaces it");
  const many = Array.from({ length: 80 }, (_, i) => ({ id: "u" + i, name: "U" + i, category: "llm", match: { exe: ["uexe" + i] } }));
  ok(buildRegistry(many).length === reg.length + AI_USER_TOOLS_MAX, `user entries are capped at ${AI_USER_TOOLS_MAX}`);
  ok(buildRegistry("nope").length === reg.length && buildRegistry({}).length === reg.length, "a non-array aiTools is ignored");
  // off switch
  const det = createAiDetector({ platform: "linux", commands: { nvidia: null }, getConfig: async () => ({ aiDetect: false }), listProcesses: async () => ({ procs: [{ pid: 1, name: "ollama" }], gpuPids: null }) });
  await det.scan();
  ok(det.getDetected().length === 0, "aiDetect: false detects nothing");
  const on = createAiDetector({ platform: "linux", commands: { nvidia: null }, getConfig: async () => ({ aiTools: [user] }), listProcesses: async () => ({ procs: [{ pid: 1, name: "mytool" }], gpuPids: null }) });
  await on.scan();
  ok(J(on.getDetected()) === J([{ id: "mytool", name: "My Tool", category: "audio" }]), "config aiTools reaches the scan");
}

// ---- 4. privacy ----
{
  const MARK = ["sk", "TEST", "MARK", "9f8e7d"].join("-");
  const logs = [];
  const orig = { log: console.log, error: console.error, warn: console.warn };
  console.log = (...a) => logs.push(a.join(" ")); console.error = console.log; console.warn = console.log;
  let result, memory;
  try {
    const det = createAiDetector({ platform: "linux", commands: { nvidia: null }, listProcesses: async () => ({ procs: [{ pid: 1, name: "python", cmdline: "python /w/ComfyUI/main.py --api-key " + MARK }], gpuPids: [1] }) });
    await det.scan();
    result = det.getDetected();
    memory = aiMemory({ name: "G", memUsedMb: 4096, memTotalMb: 8192 }, result);
  } finally { console.log = orig.log; console.error = orig.error; console.warn = orig.warn; }
  ok(J(result) === J([{ id: "comfyui", name: "ComfyUI", category: "image" }]), "only {id,name,category} leaves the detector");
  ok(!J(result).includes(MARK) && !J(memory).includes(MARK) && !logs.join("").includes(MARK), "a secret in a command line is in no result, no memory and no log");
  ok(memory && memory.parts[0].label === "ComfyUI" && memory.note === "AI in use: ComfyUI (image)" && memory.total === 8 && memory.used === 4, `memory bar: one part named after the tool, English note (${J(memory)})`);
  ok(aiMemory({ name: "G", memUsedMb: 1, memTotalMb: 0 }, result) === undefined && aiMemory(null, result) === undefined && aiMemory({ name: "G (+1)", memUsedMb: 1, memTotalMb: 8192 }, result) === undefined && aiMemory({ name: "G", memUsedMb: 1, memTotalMb: 8192 }, []) === undefined, "no usable GPU or no tool gives no memory");
  const many = aiMemory({ name: "G", memUsedMb: 4096, memTotalMb: 8192 }, [{ name: "Stable Diffusion WebUI", category: "image" }, { name: "text-generation-webui", category: "llm" }, { name: "ComfyUI", category: "image" }]);
  ok(many && many.parts[0].label.length <= 40 && many.note.length <= 60, "long tool lists are cut to the label and note limits");
}

// ---- 5. hysteresis ----
{
  let t = 1000, present = true;
  const det = createAiDetector({ platform: "linux", commands: { nvidia: null }, now: () => t, holdMs: 30000,
    listProcesses: async () => ({ procs: present ? [{ pid: 1, name: "ollama" }] : [], gpuPids: null }) });
  await det.scan();
  ok(det.getDetected().length === 1, "detected while running");
  present = false; t += 20000; await det.scan();
  ok(det.getDetected().length === 1, "still detected 20 s after it disappeared");
  t += 15000; await det.scan();
  ok(det.getDetected().length === 0, "gone 35 s after it disappeared");
  present = true; await det.scan();
  ok(det.getDetected().length === 1, "detected again when it returns");
}

// ---- 6. single-flight, timeout, and a responsive event loop ----
{
  let calls = 0, aborted = 0;
  const hang = (cmd, args, o) => { calls++; return new Promise((_, rej) => { o.signal.addEventListener("abort", () => { aborted++; rej(new Error("aborted")); }); }); };
  const det = createAiDetector({ platform: "win32", commands: { nvidia: "nvidia-smi", powershell: "powershell.exe" }, run: hang, timeoutMs: 200 });
  const t0 = Date.now();
  const a = det.scan(), b = det.scan();
  ok(a === b && det.inflight(), "single-flight: a second scan while one runs is the same promise");
  await a;
  const took = Date.now() - t0;
  ok(calls === 1 && aborted === 1 && took >= 190 && took < 2000 && !det.inflight(), `a hung nvidia-smi probe is aborted at the timeout and the scan ends with no result (${took} ms, calls ${calls}, aborted ${aborted})`);
  await det.scan();
  ok(calls === 2, "a new scan can start after the previous one ended");

  // a slow (but answering) runner must not stall the event loop
  const slow = (cmd, args) => new Promise((r) => setTimeout(() => r(args[0].startsWith("--query-compute-apps") ? "1, C:" + BS + "x" + BS + "ollama.exe, [N/A]\n" : ""), 400));
  const d2 = createAiDetector({ platform: "win32", commands: { nvidia: "nvidia-smi", powershell: null }, run: slow, timeoutMs: 2000 });
  let maxGap = 0, last = Date.now();
  const iv = setInterval(() => { const n = Date.now(); maxGap = Math.max(maxGap, n - last); last = n; }, 20);
  await d2.scan();
  clearInterval(iv);
  ok(maxGap < 150 && d2.getDetected()[0]?.id === "ollama", `event loop stays responsive during a slow scan (max gap ${maxGap} ms)`);

  // a failing nvidia-smi: GPU users unknown, so only what the process list shows counts
  const failing = () => Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
  const d3 = createAiDetector({ platform: "win32", commands: { nvidia: "nvidia-smi", powershell: "powershell.exe" }, run: (c, a) => (c === "powershell.exe" ? Promise.resolve("10|python.exe|C:" + BS + "p.exe|comfyui#1" + NL) : failing()), timeoutMs: 500 });
  await d3.scan();
  ok(d3.getDetected()[0]?.id === "comfyui", "Windows without NVIDIA (ENOENT): the python rule query decides and a running tool counts");

  // Windows with compute-apps: only GPU processes count, python ones get their command line from one PowerShell call
  const psCalls = [];
  const run4 = (c, a) => {
    if (c === "nvidia-smi") return Promise.resolve("10, C:" + BS + "py" + BS + "python.exe, [N/A]\n20, C:" + BS + "Windows" + BS + "ShellHost.exe, [N/A]\n");
    psCalls.push(a.join(" "));
    return Promise.resolve("10|python.exe|C:" + BS + "py" + BS + "python.exe|vllm#1" + NL);
  };
  const d4 = createAiDetector({ platform: "win32", commands: { nvidia: "nvidia-smi", powershell: "powershell.exe" }, run: run4 });
  await d4.scan();
  ok(d4.getDetected()[0]?.id === "vllm" && psCalls.length === 1 && psCalls[0].includes("ProcessId=10") && !psCalls[0].includes("ProcessId=20"), "Windows: one PowerShell query, limited to the GPU python processes");
  const d5 = createAiDetector({ platform: "win32", commands: { nvidia: "nvidia-smi", powershell: "powershell.exe" }, run: (c) => (c === "nvidia-smi" ? Promise.resolve("20, C:" + BS + "Windows" + BS + "ShellHost.exe, [N/A]\n") : Promise.reject(new Error("must not run"))) });
  await d5.scan();
  ok(d5.getDetected().length === 0, "Windows: no python on the GPU means no PowerShell call and nothing detected");

  // Linux /proc walk with a fake file system
  const files = { "/proc/10/cmdline": "python" + String.fromCharCode(0) + "/a/ComfyUI/main.py", "/proc/10/stat": "10 (python) S 1 1 1", "/proc/11/cmdline": "", "/proc/12/cmdline": "ollama" + String.fromCharCode(0) + "serve" };
  const fsApi = { readdir: async () => ["10", "11", "12", "self", "cpuinfo"], readFile: async (p) => { if (!(p in files)) throw new Error("ENOENT"); return files[p]; } };
  const lp = await listProcProcs(fsApi, Date.now() + 1000, Date.now);
  ok(lp.length === 2 && lp[0].ppid === 1 && lp[1].name === "ollama", "Linux: /proc walk keeps real processes, skips kernel threads and non-pid entries");
  ok((await listProcProcs(fsApi, 0, () => 5)).length === 0, "Linux: the walk stops at its deadline");
  const d6 = createAiDetector({ platform: "linux", commands: { nvidia: null }, procFs: fsApi });
  await d6.scan();
  ok(d6.getDetected().map((x) => x.id).join() === "ollama,comfyui", "Linux scan end to end with a fake /proc");
}

// ---- 6b. review fixes: config reads, GPU query failure, stuck reads ----
{
  const BOM = String.fromCharCode(0xfeff);
  const logs = [];
  let content = BOM + J({ dashboard: { aiDetect: false } }), err = null;
  const rd = createConfigReader({ readFile: async () => { if (err) throw err; return content; }, log: (m) => logs.push(m) });
  ok((await rd()).aiDetect === false, "a config file with a UTF-8 BOM is read: aiDetect false stays off");
  content = '{"dashboard":{"aiDetect":fal'; // a partial write
  ok((await rd()).aiDetect === false && (await rd()).aiDetect === false, "a truncated config keeps the last good one");
  ok(logs.length === 1 && !logs[0].includes("aiDetect"), "the failure is logged once, without file content");
  content = J({ dashboard: { aiTools: [] } });
  ok((await rd()).aiDetect === undefined, "a good read replaces the kept config");
  err = Object.assign(new Error("gone"), { code: "ENOENT" });
  ok(J(await rd()) === J({ aiTools: [] }), "a missing file after a good read keeps the last good config");
  const rd2 = createConfigReader({ readFile: async () => "{ broken", log: () => {} });
  ok((await rd2()).aiDetect === false, "no good config yet and a parse error: detection stays off");
  const rd3 = createConfigReader({ readFile: async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); }, log: () => {} });
  ok(J(await rd3()) === "{}", "no good config yet and the file is missing: detection on");
  // the reader is shared with the runtime watcher (runtime-api.mjs), so localRuntimes is passed on too
  const rd4 = createConfigReader({ readFile: async () => J({ dashboard: { aiDetect: false, aiTools: [{ id: "x1" }], localRuntimes: [{ kind: "ollama" }], port: 1 } }), log: () => {} });
  const c4 = await rd4();
  ok(c4.aiDetect === false && Array.isArray(c4.aiTools) && Array.isArray(c4.localRuntimes) && Object.keys(c4).sort().join() === "aiDetect,aiTools,localRuntimes", "only the three dashboard keys the scanners use are passed on");

  // NVIDIA present but the compute-apps query fails: keep the state, mark nothing new; no NVIDIA (ENOENT): running counts
  let mode = "ok";
  const procsNow = [{ pid: 1, name: "ollama" }, { pid: 2, name: "python", cmdline: "python /w/ComfyUI/main.py" }];
  const run = (c) => (mode === "ok" ? Promise.resolve("1, /usr/bin/ollama, 100 MiB" + NL) : mode === "fail" ? Promise.reject(new Error("driver error")) : Promise.reject(Object.assign(new Error("x"), { code: "ENOENT" })));
  let t = 0;
  const det = createAiDetector({ platform: "linux", commands: { nvidia: "nvidia-smi" }, run, now: () => t, procFs: { readdir: async () => ["1", "2"], readFile: async (p) => ({ "/proc/1/cmdline": "ollama", "/proc/2/cmdline": "python" + String.fromCharCode(0) + "/w/ComfyUI/main.py" })[p] } });
  await det.scan();
  ok(det.getDetected().map((x) => x.id).join() === "ollama", "GPU user list known: only the tool on the GPU is in use");
  mode = "fail"; t += 5000; await det.scan();
  ok(det.getDetected().map((x) => x.id).join() === "ollama", "nvidia-smi present but failing: the previous state is held and nothing new is marked in use");
  mode = "enoent"; t += 5000; await det.scan();
  ok(det.getDetected().map((x) => x.id).join() === "ollama,comfyui", "no NVIDIA at all: running tools count as in use");

  // Windows: the PowerShell output has only pid, name, path and rule ids; the secret in the command line is not in any argument
  const seenArgs = [];
  const winRun = (c, a) => { if (c === "nvidia-smi") return Promise.resolve("10, C:" + BS + "py" + BS + "python.exe, [N/A]" + NL); seenArgs.push(a.join(" ")); return Promise.resolve("10|python.exe|C:" + BS + "py" + BS + "python.exe|comfyui#1" + NL); };
  const wd = createAiDetector({ platform: "win32", commands: { nvidia: "nvidia-smi", powershell: "powershell.exe" }, run: winRun });
  await wd.scan();
  ok(wd.getDetected()[0]?.id === "comfyui" && seenArgs.length === 1 && !/CommandLine[)]? *[|]/.test(seenArgs[0].split("ForEach-Object")[1] || "") && !seenArgs[0].includes("--api-key"), "Windows: detection works from rule ids alone");

  // stuck /proc read: the scan gives up at its deadline, the next tick runs again, a late finish changes nothing
  let reads = 0, release;
  const gate = new Promise((r) => { release = r; });
  const stuckFs = { readdir: () => { reads++; return gate; }, readFile: async () => "" };
  const sd = createAiDetector({ platform: "linux", commands: { nvidia: null }, procFs: stuckFs, timeoutMs: 100, scanTimeoutMs: 200 });
  const t0 = Date.now();
  await sd.scan();
  const took2 = Date.now() - t0;
  ok(took2 >= 180 && took2 < 1500 && !sd.inflight() && reads === 1, "a stuck /proc read ends the scan at its deadline and frees the single-flight (" + took2 + " ms)");
  await sd.scan();
  ok(reads === 2, "the next tick scans again after a stuck one");
  release(["1"]); await sleep(30);
  ok(sd.getDetected().length === 0, "a late finish of an abandoned scan is ignored");
}

// ---- 6c. round 2: the generated script in REAL Windows PowerShell 5.1 (and 7 when installed), win32 only ----
if (process.platform === "win32") {
  const tmp = mkdtempSync(join(tmpdir(), "vx-ps-"));
  const kids = [];
  const dummy = (args) => { // a process NAMED python.exe (a copy of node) with the given extra command line words
    const exe = join(tmp, "python.exe");
    if (!existsSync(exe)) copyFileSync(process.execPath, exe);
    const k = spawn(exe, ["-e", "setTimeout(() => {}, 60000)", ...args], { stdio: "ignore", windowsHide: true });
    kids.push(k);
    return k.pid;
  };
  const sys = process.env.SystemRoot || "C:" + BS + "Windows";
  const ps51 = join(sys, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const ps7 = join(process.env.ProgramFiles || "C:" + BS + "Program Files", "PowerShell", "7", "pwsh.exe");
  const runPs = (exe, filter, rules) => execFileSync(exe, ["-NoProfile", "-NonInteractive", "-Command", cimScript(filter)], { input: cimRulesInput(rules), encoding: "utf8", timeout: 30000, windowsHide: true });
  const rowsOf = (out) => parseCimRows(out).map((x) => x.pid + ":" + x.rules.join("+"));
  try {
    const pComfy = dummy([win("C:", "x", "ComfyUI", "main.py")]);
    const pBare = dummy(["main.py"]);
    const pStr = dummy([win("C:", "x", "stra" + String.fromCharCode(223) + "e.py")]);
    const pKo = dummy([win("C:", "x", String.fromCharCode(0xbaa8, 0xb378) + "-tool", "run.py")]);
    await sleep(800);
    // a large user rule set with non-ASCII tokens (well over 32,767 characters as JSON)
    const user = Array.from({ length: 48 }, (_, i) => ({ id: "big" + i, name: "Big" + i, category: "llm", match: { cmdline: Array.from({ length: 10 }, (_, j) => ({ all: ["zz" + String.fromCharCode(0xbaa8, 0xb378) + "-" + i + "-" + j + "-" + "x".repeat(60), "run.py"] })) } }));
    user.push({ id: "ko", name: "Ko", category: "llm", match: { cmdline: [{ all: [String.fromCharCode(0xbaa8, 0xb378) + "-tool", "run.py"] }] } });
    user.push({ id: "strasse", name: "Strasse", category: "llm", match: { cmdline: [{ all: ["strasse.py"] }] } });
    const big = buildRegistry(user);
    const rules = cimRules(big), regRules = cimRules(reg);
    const bigInput = cimRulesInput(rules);
    ok(Buffer.from(bigInput, "base64").length > 32767 || bigInput.length > 32767, "the large rule set is longer than the Windows command line limit (" + bigInput.length + " chars of stdin)");
    ok(cimScript("ProcessId=" + pComfy).length < 3000, "the script text (the only argument) stays small");
    const filter = [pComfy, pBare, pStr, pKo].map((p) => "ProcessId=" + p).join(" OR ");
    for (const [label, exe] of [["Windows PowerShell 5.1", ps51], ["PowerShell 7", ps7]]) {
      if (!existsSync(exe)) { console.log("SKIP " + label + " is not installed"); continue; }
      const rows = rowsOf(runPs(exe, filter, regRules));
      console.log("INFO " + label + " output (ids only): " + rows.join(" "));
      ok(rows.includes(pComfy + ":comfyui#1"), label + ": a python.exe with ComfyUI" + BS + "main.py matches comfyui#1 (each rule is iterated)");
      ok(rows.includes(pBare + ":") && rows.includes(pStr + ":"), label + ": a bare main.py matches nothing");
      const bigRows = rowsOf(runPs(exe, filter, rules));
      ok(bigRows.includes(pKo + ":ko#0") && !bigRows.some((x) => x.startsWith(pStr + ":strasse")), label + ": a 48x10 non-ASCII rule set arrives intact on stdin, and matching is ordinal (strasse does not match the sharp s)");
      ok(!runPs(exe, filter, rules).includes("main.py") && !runPs(exe, filter, rules).includes("ComfyUI"), label + ": the output has no command line text");
    }
  } finally {
    for (const k of kids) { try { k.kill(); } catch { /* gone */ } }
    await sleep(300);
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* temp */ }
  }
}

// ---- 6d. round 2: stale scans, config ----
{
  // an abandoned scan that finishes late must change nothing (both orders)
  const mk = (cfgs) => {
    const waits = [];
    let n = 0;
    const det = createAiDetector({ platform: "linux", commands: { nvidia: null }, timeoutMs: 50, scanTimeoutMs: 100,
      getConfig: () => { const i = n++; return new Promise((res) => { waits[i] = () => res(cfgs[i]); if (i > 0) waits[i](); }); },
      listProcesses: async () => ({ procs: [{ pid: 1, name: "ollama" }], gpuPids: null }) });
    return { det, waits };
  };
  { // old scan says "off" and finishes after a newer "on" scan
    const { det, waits } = mk([{ aiDetect: false }, {}]);
    await det.scan();            // scan 0 hangs in getConfig and is abandoned at the deadline
    await det.scan();            // scan 1 sees detection on
    ok(det.getDetected().length === 1, "new scan (on) applied");
    waits[0](); await sleep(30);
    ok(det.getDetected().length === 1, "a late old scan that says off does not turn detection off");
  }
  { // old scan says "on" and finishes after a newer "off" scan
    const { det, waits } = mk([{}, { aiDetect: false }]);
    await det.scan(); await det.scan();
    ok(det.getDetected().length === 0, "new scan (off) applied");
    waits[0](); await sleep(30);
    ok(det.getDetected().length === 0, "a late old scan that says on does not turn detection back on");
  }
  { // read A (on) starts first but finishes after read B (off); then read C fails with ENOENT
    let n = 0, releaseA;
    const rdS = createConfigReader({ log: () => {}, readFile: () => {
      const i = n++;
      if (i === 0) return new Promise((res) => { releaseA = () => res(J({ dashboard: { aiDetect: true } })); });
      if (i === 1) return Promise.resolve(J({ dashboard: { aiDetect: false } }));
      return Promise.reject(Object.assign(new Error("gone"), { code: "ENOENT" }));
    } });
    const pA = rdS(); const b = await rdS();
    ok(b.aiDetect === false, "read B (off) applies");
    releaseA(); const a = await pA;
    ok(a.aiDetect === false, "the late read A (on) is ignored and gets the newer value");
    ok((await rdS()).aiDetect === false, "read C hitting ENOENT still gives off");
  }
  { // warning flag: only reads that win the sequence touch it (B ok, C truncated, old A ok late, D truncated: one warning)
    const warns = []; let n = 0, releaseA;
    const rdW = createConfigReader({ log: (x) => warns.push(x), readFile: () => {
      const i = n++;
      if (i === 0) return new Promise((res) => { releaseA = () => res(J({ dashboard: {} })); });
      if (i === 1) return Promise.resolve(J({ dashboard: { aiDetect: false } }));
      return Promise.resolve('{"dash');
    } });
    const pA = rdW(); await rdW(); await rdW();
    ok(warns.length === 1, "one warning for the first truncated read");
    releaseA(); await pA;
    await rdW();
    ok(warns.length === 1, "a late old good read does not re-arm the warning: still one warning after the next truncated read (" + warns.length + ")");
  }
  { // an abandoned scan starts no new probe (config 150 ms, nvidia-smi 100 ms, deadline 200 ms)
    const started = [];
    const slowRun = (c, a) => { started.push(c); return new Promise((res) => setTimeout(() => res(c === "nvidia-smi" ? "10, C:" + BS + "py" + BS + "python.exe, [N/A]" + NL : ""), c === "nvidia-smi" ? 100 : 10)); };
    const ab = createAiDetector({ platform: "win32", commands: { nvidia: "nvidia-smi", powershell: "powershell.exe" }, run: slowRun, timeoutMs: 1000, scanTimeoutMs: 200,
      getConfig: () => new Promise((res) => setTimeout(() => res({}), 150)) });
    await ab.scan();
    await sleep(300);
    ok(started.join() === "nvidia-smi", "after the scan was abandoned no PowerShell probe is started (" + started.join() + ")");
  }
  // ENOENT after a good read keeps the last good config
  let mode = "good";
  const rd = createConfigReader({ readFile: async () => { if (mode === "gone") throw Object.assign(new Error("gone"), { code: "ENOENT" }); if (mode === "cut") return '{"dashboard":{"aiDet'; return J({ dashboard: { aiDetect: false } }); }, log: () => {} });
  ok((await rd()).aiDetect === false, "good read: off");
  mode = "gone"; ok((await rd()).aiDetect === false, "ENOENT after a good read keeps the last good config");
  mode = "cut"; ok((await rd()).aiDetect === false, "then truncated JSON still keeps it");
}

// ---- 7. the real server ----
const dir = mkdtempSync(join(tmpdir(), "vx-aidetect-"));
const children = [];
cleanupOnExit({ children, dirs: [dir] });
const runnerFile = join(dir, "runner.mjs");
writeFileSync(runnerFile, `export default function run(cmd, args) {
  const a = String(args && args[0]);
  if (a.startsWith("--query-gpu")) return process.env.VX_TEST_GPU === "0" ? Promise.reject(new Error("no gpu")) : Promise.resolve("Test GPU, 6144, 24576, 10, 50\\n");
  return Promise.reject(new Error("no fallback in tests"));
}
`);
const COMFY = { procs: [{ pid: 7, name: "python.exe", cmdline: "python ComfyUI/main.py --api-key SERVER-MARK-123" }, { pid: 8, name: "mytool.exe" }], gpuPids: [7, 8] };
const serverJs = fileURLToPath(new URL("../dashboard/server.mjs", import.meta.url));
const getJson = (port, path) => new Promise((resolve, reject) => {
  http.get({ host: "127.0.0.1", port, path }, (r) => { let b = ""; r.on("data", (d) => (b += d)); r.on("end", () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } }); }).on("error", reject);
});
async function run({ procs, config, gpu = "1", bom = false }) {
  const [port] = await freePorts(1);
  const root = mkdtempSync(join(dir, "inst-"));
  mkdirSync(join(root, ".agent"), { recursive: true });
  mkdirSync(join(root, "data", "_indexes", "now", "sessions"), { recursive: true });
  writeFileSync(join(root, ".agent", "vortex.json"), (bom ? String.fromCharCode(0xfeff) : "") + JSON.stringify({ dashboard: config || {} }));
  const procsFile = join(root, "procs.json");
  writeFileSync(procsFile, JSON.stringify(procs));
  let out = "";
  const proc = spawn(process.execPath, [serverJs, "--port", String(port), "--data-dir", join(root, "data")], {
    env: { ...process.env, VORTEX_DASHBOARD_COLLECTOR_RUNNER: runnerFile, VORTEX_DASHBOARD_AI_PROCS: procsFile, VX_TEST_GPU: gpu }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  children.push(proc);
  proc.stdout.on("data", (d) => (out += d)); proc.stderr.on("data", (d) => (out += d));
  try {
    let now = null, own = false;
    for (let i = 0; i < 100 && !own; i++) {
      const st = await ownStatus(port, proc);
      if (st === "own") own = true; else if (st === "foreign" || st === "exited") break; else await sleep(100);
    }
    failUnlessOwn(own, port, proc); // never trust an answer from a server that is not our own child
    now = await getJson(port, "/api/now");
    await sleep(600); // the first scan runs at start
    now = await getJson(port, "/api/now");
    const status = await getJson(port, "/api/status");
    return { up: true, local: now.resources.find((r) => r.id === "local"), text: J(now) + J(status), status, out };
  } finally { proc.kill(); await sleep(150); }
}
try {
  const a = await run({ procs: COMFY, config: { aiTools: [{ id: "mytool", name: "My Tool", category: "audio", match: { exe: ["mytool"] } }] } });
  ok(a.up && a.local?.memory?.total === 24 && a.local.memory.used === 6, `server: tool on the GPU gives the local memory bar (${J(a.local?.memory)})`);
  ok(a.local?.memory?.parts?.[0]?.label === "ComfyUI, My Tool" && a.local.memory.note === "AI in use: ComfyUI (image), My Tool (audio)", `server: label and note from the tool names (${J(a.local?.memory?.parts)})`);
  ok(!a.text.includes("SERVER-MARK-123") && !a.out.includes("SERVER-MARK-123"), "server: the command line secret is in no API response and no output");
  ok(a.status.gpu?.name === "Test GPU" && !("memory" in a.status), "server: /api/status is unchanged");
  const b = await run({ procs: { procs: [{ pid: 1, name: "notepad.exe" }], gpuPids: null } });
  ok(b.up && b.local && b.local.memory === undefined && Array.isArray(b.local.meters), "server: no tool detected means no local memory bar");
  const c = await run({ procs: COMFY, gpu: "0" });
  ok(c.up && c.local && c.local.memory === undefined, "server: a tool but no GPU gives no memory bar");
  const d = await run({ procs: COMFY, config: { aiDetect: false } });
  ok(d.up && d.local && d.local.memory === undefined, "server: dashboard.aiDetect false turns detection off");
  const e = await run({ procs: { procs: [{ pid: 7, name: "python.exe", cmdline: "python ComfyUI/main.py" }], gpuPids: [99] } });
  ok(e.up && e.local && e.local.memory === undefined, "server: a tool that is not on the GPU gives no memory bar");
  const g = await run({ procs: COMFY, config: { aiDetect: false }, bom: true });
  ok(g.up && g.local && g.local.memory === undefined, "server: a BOM config with aiDetect false keeps detection off");
} finally { try { rmSync(dir, { recursive: true, force: true }); } catch { /* temp */ } }
