// Per-model feature availability for the reference-image
// features, mirroring the CURRENT official NovelAI client:
//   - Vibe Transfer: V4 and V4.5 families (never V5)
//   - Precise Reference (Director Reference): V4.5 and V5
//     families (#117; V5 support landed upstream 2026-11-24)
//   - both OFF for V3; Vibe also OFF for V5
// This table is the single place to flip (and its mirror in
// server/server.ts). V5 Precise differs from V4.5 in shape, not
// just availability — see the isV5Precise flag and the server's
// buildPayload: no Fidelity (secondary strength 0), Strength
// 0–5, an extra Outfit type, a Prefer-same-outfit toggle, a
// bucket cover-crop for the image, and a multipart transport.
export interface ModelCaps {
  vibeTransfer: boolean;
  preciseReference: boolean;
  // True only on V5 models: selects the V5 Precise Reference
  // behaviour (UI sliders / captions / transport) over V4.5's.
  isV5Precise: boolean;
}

export function modelCaps(model: string): ModelCaps {
  const v45 = model.startsWith("nai-diffusion-4-5");
  const v5 = model.startsWith("nai-diffusion-5");
  const v4 = v45 || model.startsWith("nai-diffusion-4");
  return {
    vibeTransfer: v4,
    preciseReference: v45 || v5,
    isV5Precise: v5,
  };
}
