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
const SUM_EPSILON = 0.05;   // GiB: parts may exceed `used` by this much (rounding noise) before memory is dropped
const REMAINDER_MIN = 0.1;  // GiB: a smaller unexplained rest is not worth a part

const r1 = (n) => Math.round(n * 10) / 10;
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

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
  const totalR = r1(total), usedR = r1(used);
  if (!Number.isFinite(totalR) || !Number.isFinite(usedR) || !(totalR > 0)) return undefined; // huge values round to Infinity

  // parts: invalid or free ones are skipped, the first 8 valid ones kept (the rest falls into the remainder)
  const parts = [];
  let sum = 0;
  for (const p of (Array.isArray(raw.parts) ? raw.parts.slice(0, 64) : [])) {
    if (!p || typeof p !== "object") continue;
    const label = text(p.label, MEMORY_LABEL_MAX);
    const size = num(p.size);
    if (!label || size === undefined || size < 0) continue;
    const kindIn = typeof p.kind === "string" ? p.kind.trim().toLowerCase() : "";
    if (label.toLowerCase() === "free" || kindIn === "free") continue;
    if (parts.length >= MEMORY_MAX_PARTS) continue;
    const sizeR = r1(size);
    if (!Number.isFinite(sizeR)) continue;
    const part = { label, size: sizeR };
    if (PART_KINDS.has(kindIn)) part.kind = kindIn;
    parts.push({ part, raw: size });
    sum += size;
  }
  if (sum > used + SUM_EPSILON + 1e-9) return undefined; // inconsistent: never rescale, drop the whole field
  const out = parts.map((x) => x.part);
  let rest = used - sum;
  if (rest >= REMAINDER_MIN - 1e-9) {
    if (out.length >= MEMORY_MAX_PARTS) { // keep at most 8 parts: the last one joins the remainder
      rest += parts[parts.length - 1].raw;
      out.pop();
    }
    out.push({ label: "other", size: r1(rest), kind: "other" });
  }

  const mem = { total: totalR, used: usedR, unit: MEMORY_UNIT, parts: out };
  const safety = num(raw.safety);
  if (safety !== undefined && safety > 0 && safety <= total && r1(safety) > 0 && Number.isFinite(r1(safety))) mem.safety = r1(safety);
  const note = text(raw.note, MEMORY_NOTE_MAX);
  if (note) mem.note = note;
  return mem;
}

// A single-pool memory bar for this PC from the collector's GPU value ({ memUsedMb, memTotalMb, name }).
// Not wired into the local resource yet: the AI-tool detection decides when to attach it.
// Several GPUs (the collector names them "<name> (+N)") or an unknown total give no bar.
export function localGpuMemory(gpu) {
  if (!gpu || typeof gpu !== "object") return undefined;
  if (typeof gpu.name === "string" && /\(\+\d+\)\s*$/.test(gpu.name)) return undefined;
  const total = num(gpu.memTotalMb), used = num(gpu.memUsedMb);
  if (total === undefined || used === undefined || !(total > 0) || used < 0 || used > total) return undefined;
  return normalizeMemory({ total: total / 1024, used: used / 1024, unit: MEMORY_UNIT, parts: [{ label: "GPU used", size: used / 1024, kind: "other" }] });
}
