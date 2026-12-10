// The optional `memory` field of a vortex-now/1 resource: a memory budget bar for one pool
// (one GPU's VRAM, or one unified memory), in GiB. Pure functions, no I/O.
//
// normalizeMemory(raw) returns a clean plain-data object, or undefined when the field is unusable.
// It only ever produces numbers and plain strings; the browser escapes them when drawing.

export const MEMORY_UNIT = "GiB";
export const MEMORY_MAX_PARTS = 8;
export const MEMORY_LABEL_MAX = 40;
export const MEMORY_NOTE_MAX = 60;
const PART_KINDS = new Set(["model", "system", "other"]); // "free" is never accepted: the client computes total - used
const SUM_EPSILON = 0.05;   // GiB: raw parts may exceed `used` by this much (rounding noise) before memory is dropped
const REL_EPSILON = 1e-9;   // plus this fraction of `used`, so exact boundaries of large values pass
export const MEMORY_MAX_GIB = 1_000_000; // plausibility cap: any larger total/used/size/safety is invalid

// True when raw part sizes add up to more than `used` beyond the rounding tolerance: the parts are then
// inconsistent and are never rescaled. Shared with the local runtime bar (runtime-api.mjs), which checks the sum
// of ALL its models before keeping at most 8 parts.
export const exceedsUsed = (sum, used) => sum > used + SUM_EPSILON + used * REL_EPSILON;

// A number is usable when finite and within [0, cap]; huge values are rejected before any arithmetic.
const num = (v) => (typeof v === "number" && Number.isFinite(v) && v >= -MEMORY_MAX_GIB && v <= MEMORY_MAX_GIB ? v : undefined);
// Integer tenths of a GiB: all arithmetic after validation happens on these.
const tenths = (v) => Math.round(v * 10);
// Floor to tenths; the tiny nudge keeps k/10 stable (k/10*10 can land a hair below k).
const floorTenths = (v) => Math.floor(v * 10 + 1e-6);

function text(v, max) {
  if (typeof v !== "string") return "";
  const s = v.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

export function normalizeMemory(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  if (raw.unit !== undefined && raw.unit !== MEMORY_UNIT) return undefined; // another unit would mislead
  const total = num(raw.total), used = num(raw.used);
  if (total === undefined || used === undefined || !(total > 0) || used < 0 || used > total) return undefined;
  const t = tenths(total), u = tenths(used);
  if (!(t > 0) || u < 0 || u > t) return undefined;

  // parts: invalid or free ones are skipped, the first 8 valid ones kept (the rest falls into the remainder)
  const parts = []; // { label, k (tenths, floored), kind? }
  let rawSum = 0, sumK = 0;
  for (const p of (Array.isArray(raw.parts) ? raw.parts.slice(0, 64) : [])) {
    if (!p || typeof p !== "object") continue;
    const label = text(p.label, MEMORY_LABEL_MAX);
    const size = num(p.size);
    if (!label || size === undefined || size < 0) continue;
    const kindIn = typeof p.kind === "string" ? p.kind.trim().toLowerCase() : "";
    if (label.toLowerCase() === "free" || kindIn === "free") continue;
    if (parts.length >= MEMORY_MAX_PARTS) continue;
    const part = { label, k: floorTenths(size) };
    if (PART_KINDS.has(kindIn)) part.kind = kindIn;
    parts.push(part);
    rawSum += size;
    sumK += part.k;
  }
  if (exceedsUsed(rawSum, used)) return undefined; // inconsistent: never rescale, drop the whole field
  if (sumK > u) return undefined; // cannot happen within the tolerance above; the output must never exceed used
  let rest = u - sumK;
  if (rest >= 1) { // at least 0.1 GiB unexplained
    if (parts.length >= MEMORY_MAX_PARTS) { // keep at most 8 parts: the last one joins the remainder
      rest += parts.pop().k;
    }
    parts.push({ label: "other", k: rest, kind: "other" });
  }

  const out = parts.map(({ label, k, kind }) => (kind ? { label, size: k / 10, kind } : { label, size: k / 10 }));
  const mem = { total: t / 10, used: u / 10, unit: MEMORY_UNIT, parts: out };
  const safety = num(raw.safety);
  if (safety !== undefined && safety > 0 && safety <= total && tenths(safety) > 0) mem.safety = tenths(safety) / 10;
  const note = text(raw.note, MEMORY_NOTE_MAX);
  if (note) mem.note = note;
  return mem;
}

// A single-pool memory bar for this PC from the collector's GPU value ({ memUsedMb, memTotalMb, name }).
// The AI-tool detection (ai-detect.mjs) decides when it is attached to the local resource.
// Several GPUs (the collector names them "<name> (+N)") or an unknown total give no bar.
export function localGpuMemory(gpu) {
  if (!gpu || typeof gpu !== "object") return undefined;
  if (typeof gpu.name === "string" && /\(\+\d+\)\s*$/.test(gpu.name)) return undefined;
  const { memTotalMb: total, memUsedMb: used } = gpu;
  // validate the raw MiB values first (rounding must not turn an invalid pair into a valid one)
  if (!Number.isFinite(total) || !Number.isFinite(used) || !(total > 0) || used < 0 || used > total) return undefined;
  // convert MiB to GiB and let normalizeMemory do all the validation (cap, ranges, rounding)
  // round to tenths first and use the SAME used value for the part, so no remainder part appears
  const tR = tenths(total / 1024) / 10, uR = tenths(used / 1024) / 10;
  return normalizeMemory({ total: tR, used: uR, unit: MEMORY_UNIT, parts: [{ label: "GPU used", size: uR, kind: "other" }] });
}
