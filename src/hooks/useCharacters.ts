import { useState } from "react";
import { CHARS_KEY, fieldKey, readStored, writeStored } from "@/lib/storage";

// A character's centre in the image, as 0..1 fractions of the
// width / height (improvement #125). The picker offers the
// official client's 5x5 grid (0.1 / 0.3 / 0.5 / 0.7 / 0.9), but
// a centre restored from an image is kept exactly as stored
// there, grid or not, until the picker changes it.
export interface CharCenter {
  x: number;
  y: number;
}

export interface CharPrompt {
  prompt: string;
  negative: string;
  // Fixed placement (#125); null / absent = Auto, the server
  // spaces the character evenly across the width as before.
  center?: CharCenter | null;
  // Temporary per-character disable (improvement #112): a
  // disabled character keeps its text (and this flag) in the
  // persisted list but is left out of generation requests.
  enabled: boolean;
}

export const MAX_CHARS = 6;

// Validate a stored / restored centre: an object with finite
// numeric x and y, clamped into the image. Anything else is
// Auto (null).
export function parseCharCenter(v: unknown): CharCenter | null {
  if (!v || typeof v !== "object") return null;
  const { x, y } = v as { x?: unknown; y?: unknown };
  if (typeof x !== "number" || typeof y !== "number") return null;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const clamp = (n: number) => Math.min(1, Math.max(0, n));
  return { x: clamp(x), y: clamp(y) };
}

function initChars(): CharPrompt[] {
  try {
    const v = readStored(CHARS_KEY);
    if (v) {
      const a = JSON.parse(v);
      if (Array.isArray(a)) {
        return a
          .filter((c) => c && typeof c === "object")
          .slice(0, MAX_CHARS)
          .map((c) => ({
            prompt: String(c.prompt || ""),
            negative: String(c.negative || ""),
            enabled: (c as { enabled?: unknown }).enabled !== false,
            center: parseCharCenter(
              (c as { center?: unknown }).center,
            ),
          }));
      }
    }
  } catch {
    /* fall through to the legacy migration */
  }
  // Migration from the fixed two-character keys used before the
  // dynamic character list (improvement #6).
  const old = [
    ["char1", "char1neg"],
    ["char2", "char2neg"],
  ].map(([p, n]) => ({
    prompt: readStored(fieldKey(p)) || "",
    negative: readStored(fieldKey(n)) || "",
    enabled: true,
    center: null,
  }));
  const chars = old.some((c) => c.prompt || c.negative)
    ? old
    : [{ prompt: "", negative: "", enabled: true, center: null }];
  writeStored(CHARS_KEY, JSON.stringify(chars));
  return chars;
}

// Character prompt list persisted as JSON under "nai.chars".
export function useCharacters() {
  const [chars, setChars] = useState<CharPrompt[]>(initChars);
  const update = (next: CharPrompt[]) => {
    writeStored(CHARS_KEY, JSON.stringify(next));
    setChars(next);
  };
  return [chars, update] as const;
}
