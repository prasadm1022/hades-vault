// SPDX-License-Identifier: MIT
// Copyright (c) hades-vault contributors. Written from scratch for this repository.

import { canonicalJson, sha256Hex } from "@hades/schemas";

/** bigint becomes a decimal string; everything else must already be JSON. Maps and Sets are refused. */
export function jsonSafe(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value instanceof Map || value instanceof Set) {
    throw new TypeError("jsonSafe: convert Map and Set to arrays or objects first");
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v !== undefined) out[k] = jsonSafe(v);
  }
  return out;
}

function sortKeys(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(sortKeys);
  const rec = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(rec).sort()) out[k] = sortKeys(rec[k]);
  return out;
}

/** Pretty JSON with sorted keys and a trailing newline: the same input is the same bytes. */
export function stableJson(value: unknown, indent = 2): string {
  return `${JSON.stringify(sortKeys(jsonSafe(value)), null, indent)}\n`;
}

/** sha256 over the canonical JSON of a value. Used to compare two runs byte for byte. */
export const digest = (value: unknown): string => sha256Hex(canonicalJson(jsonSafe(value)));
