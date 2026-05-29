/**
 * Vector math helpers — kept dependency-free and tiny.
 *
 * Vectors are L2-normalized at store time and at query time, so cosine
 * similarity reduces to a dot product. Normalizing once on write keeps the
 * hot search loop to a single multiply-accumulate per dimension.
 */
import type { EmbedVector } from "./types.js";

/** Coerce any accepted embedding form to a Float32Array (copying if needed). */
export function toFloat32(v: EmbedVector): Float32Array {
  return v instanceof Float32Array ? v : Float32Array.from(v);
}

/** L2 norm of a vector. */
export function l2norm(v: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < v.length; i++) sum += v[i]! * v[i]!;
  return Math.sqrt(sum);
}

/**
 * Return a unit-length copy. A zero vector is returned unchanged (norm 0
 * would divide by zero); such a vector scores 0 against everything, which
 * is the correct "no signal" behavior.
 */
export function normalize(v: EmbedVector): Float32Array {
  const f = toFloat32(v);
  const n = l2norm(f);
  if (n === 0) return f;
  const out = new Float32Array(f.length);
  for (let i = 0; i < f.length; i++) out[i] = f[i]! / n;
  return out;
}

/** Dot product. Assumes equal length (caller guarantees via dim check). */
export function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i]! * b[i]!;
  return sum;
}
