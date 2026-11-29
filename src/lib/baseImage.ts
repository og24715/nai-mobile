// Read a device file as a PNG base64 (no data: prefix),
// downscaled so the long side is at most maxSide px, aspect
// preserved, never upscaled. The client-side preprocessing for
// Precise Reference images (improvement #45).
export async function fileToDownscaledPngBase64(
  file: File,
  maxSide: number,
): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = () => reject(new Error("image load failed"));
      im.src = url;
    });
    const s = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * s));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * s));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("canvas unavailable");
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png").replace(/^data:image\/png;base64,/, "");
  } finally {
    URL.revokeObjectURL(url);
  }
}

// V5 Precise Reference image preparation (improvement #117):
// the official V5 client does not send the image as-is — it
// cover-crops it to the nearest-aspect size from a fixed bucket
// list (portrait buckets below, plus the square, plus the same
// buckets mirrored to landscape). The list and the log-ratio
// nearest selection mirror the verified third-party V5 clients.
// Alpha is preserved (the canvas is transparent by default).
const V5_PRECISE_BUCKETS: [number, number][] = (() => {
  const portrait: [number, number][] = [];
  const range = (w: number, from: number, toExclusive: number) => {
    for (let h = from; h > toExclusive; h -= 64) portrait.push([w, h]);
  };
  range(256, 4096, 3327);
  range(320, 3264, 2751);
  range(384, 2688, 2367);
  range(448, 2304, 2111);
  range(512, 2048, 1855);
  range(576, 1792, 1663);
  portrait.push(
    [640, 1600], [640, 1536], [704, 1472], [704, 1408], [768, 1344],
    [768, 1280], [832, 1216], [896, 1152], [960, 1088],
  );
  const landscape = [...portrait].reverse().map(
    ([w, h]): [number, number] => [h, w],
  );
  return [...portrait, [1024, 1024] as [number, number], ...landscape];
})();

export async function fileToV5PrecisePngBase64(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = () => reject(new Error("image load failed"));
      im.src = url;
    });
    const logRatio = Math.log(img.naturalWidth / img.naturalHeight);
    let best = V5_PRECISE_BUCKETS[0];
    let bestDiff = Infinity;
    for (const b of V5_PRECISE_BUCKETS) {
      const d = Math.abs(logRatio - Math.log(b[0] / b[1]));
      if (d < bestDiff) {
        bestDiff = d;
        best = b;
      }
    }
    const [tw, th] = best;
    const canvas = document.createElement("canvas");
    canvas.width = tw;
    canvas.height = th;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("canvas unavailable");
    const s = Math.max(tw / img.naturalWidth, th / img.naturalHeight);
    const dw = img.naturalWidth * s;
    const dh = img.naturalHeight * s;
    ctx.drawImage(img, (tw - dw) / 2, (th - dh) / 2, dw, dh);
    return canvas.toDataURL("image/png").replace(/^data:image\/png;base64,/, "");
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Read a device file as base64 without the data: prefix (the
// shape NovelAI's image parameters take). Used for Vibe Transfer
// encoding (improvement #44), where the file is sent as-is.
export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => {
      const s = String(r.result || "");
      resolve(s.replace(/^data:[^,]*,/, ""));
    };
    r.onerror = () => reject(new Error("file read failed"));
    r.readAsDataURL(file);
  });
}

// Base-image preparation for img2img (improvement #43): draw a
// device-picked image onto a canvas at the selected generation
// size using cover-fit (scale to fill, center-crop the overflow)
// and export it as PNG base64 without the data: prefix — the
// exact shape the NovelAI img2img `image` parameter takes.
export async function fileToCoverPngBase64(
  file: File,
  tw: number,
  th: number,
): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = () => reject(new Error("image load failed"));
      im.src = url;
    });
    const canvas = document.createElement("canvas");
    canvas.width = tw;
    canvas.height = th;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("canvas unavailable");
    const s = Math.max(tw / img.naturalWidth, th / img.naturalHeight);
    const dw = img.naturalWidth * s;
    const dh = img.naturalHeight * s;
    ctx.drawImage(img, (tw - dw) / 2, (th - dh) / 2, dw, dh);
    return canvas.toDataURL("image/png").replace(/^data:image\/png;base64,/, "");
  } finally {
    URL.revokeObjectURL(url);
  }
}
