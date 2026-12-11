/**
 * Synthetic records for datastore tests, generated from a shape profile
 * (field names, types and string lengths; no values). The bundled profile
 * `references/move-profile.json` describes a real apartment-search datastore;
 * every generated value is random, so no real data is ever written.
 *
 * @module
 */

/** One spec of the profile. */
export interface SpecProfile {
  weight: number;
  versionsPerName: number;
  garbageCollection: number;
  sizeBytes: { p10: number; p50: number; p90: number; max: number };
  shape: unknown;
}

/** The whole profile file. */
export interface Profile {
  description: string;
  specs: Record<string, SpecProfile>;
}

/** Parse and check a profile: at least one spec, each with a positive weight. */
export function parseProfile(text: string): Profile {
  const p = JSON.parse(text) as Partial<Profile>;
  const specs = p?.specs;
  if (!specs || typeof specs !== "object" || Object.keys(specs).length === 0) {
    throw new Error("profile has no specs");
  }
  for (const [name, s] of Object.entries(specs)) {
    if (
      !s || typeof s !== "object" || !(Number(s.weight) > 0) ||
      s.shape === undefined
    ) {
      throw new Error(
        `profile spec ${name} needs a positive weight and a shape`,
      );
    }
  }
  return {
    description: String(p.description ?? ""),
    specs: specs as Record<string, SpecProfile>,
  };
}

/** Small deterministic PRNG (mulberry32), so a seed reproduces a record. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ALPHA = "abcdefghijklmnopqrstuvwxyz0123456789 ";

/** Build one random value of the given shape. */
export function fromShape(shape: unknown, r: () => number): unknown {
  if (shape === "null") return null;
  if (shape === "bool") return r() < 0.5;
  if (shape === "int") return Math.floor(r() * 100_000);
  if (shape === "float") return Math.round(r() * 1e6) / 1e3;
  if (typeof shape === "string" && shape.startsWith("str:")) {
    const n = Number(shape.slice(4));
    let s = "";
    for (let i = 0; i < n; i++) s += ALPHA[Math.floor(r() * ALPHA.length)];
    return s;
  }
  if (shape && typeof shape === "object") {
    const o = shape as Record<string, unknown>;
    if ("_array" in o) {
      const n = Number(o._array) || 0;
      return Array.from({ length: n }, () => fromShape(o._item, r));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o)) out[k] = fromShape(v, r);
    return out;
  }
  return null;
}

/** Pick a spec name by its weight. */
export function pickSpec(profile: Profile, r: () => number): string {
  const entries = Object.entries(profile.specs);
  const total = entries.reduce((s, [, p]) => s + p.weight, 0);
  let x = r() * total;
  for (const [name, p] of entries) {
    x -= p.weight;
    if (x <= 0) return name;
  }
  return entries[entries.length - 1][0];
}

/** SHA-256 of a string, hex. */
export async function sha256(text: string): Promise<string> {
  const d = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** A synthetic record of one spec, with a marker the test can find again. */
export function synthRecord(
  profile: Profile,
  spec: string,
  seed: number,
  marker: number,
): Record<string, unknown> {
  const p = profile.specs[spec];
  if (!p) throw new Error(`unknown spec ${spec}`);
  const body = fromShape(p.shape, rng(seed)) as Record<string, unknown>;
  return { _jepsen: { spec, seed, marker }, ...body };
}

/** Stable JSON text of a record (key order as built). */
export function recordText(rec: unknown): string {
  return JSON.stringify(rec);
}
