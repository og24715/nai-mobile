// Focused Inpainting (improvement #118).
//
// There is no Focused Inpainting parameter in the NovelAI API —
// the official client does it as a client-side workflow, and so
// does this one:
//   1. crop the painted mask's selection plus a ring of context
//      around it out of the full-size base image,
//   2. upscale that crop to about one megapixel (each side
//      rounded to a multiple of 64, the API's size grid) and send
//      it as an ordinary infill request,
//   3. when the result comes back, downscale it to the crop's
//      original size and composite it into the original full
//      image: inside the mask the new pixels win, outside it the
//      original pixels are kept, with the mask edge feathered a
//      few px so the seam is not hard.
// The composited full-size PNG is then written over the saved
// crop output through /api/replace-output, so outputs/ ends up
// holding exactly one file for the generation.

export interface FocusRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

// What the mask editor reports: the selection rectangle the user
// drew (image pixels) and the Minimum Context Area around it, in
// image pixels on each side. The context is shown to the model
// but (mask permitting) not repainted.
export interface FocusedSpec {
  rect: FocusRect;
  context: number;
}

export interface FocusPlan {
  // The selection clamped to the image.
  inner: FocusRect;
  // Selection + context, clamped to the image: the region that
  // is cropped out and sent.
  crop: FocusRect;
  // The upscaled crop size actually sent upstream.
  genW: number;
  genH: number;
}

// The official client upscales the focused section to
// approximately one megapixel.
export const FOCUS_TARGET_AREA = 1024 * 1024;

function clampRect(r: FocusRect, imgW: number, imgH: number): FocusRect {
  // Intersect the rectangle with the image: a part hanging off
  // an edge is cut away, not shifted back in, so an expanded
  // crop stops exactly at the image edge.
  const x0 = Math.min(Math.max(0, Math.round(r.x)), Math.max(0, imgW - 1));
  const y0 = Math.min(Math.max(0, Math.round(r.y)), Math.max(0, imgH - 1));
  const x1 = Math.min(Math.round(r.x) + Math.round(r.w), imgW);
  const y1 = Math.min(Math.round(r.y) + Math.round(r.h), imgH);
  return { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
}

// Pure geometry for one focused run: expand the selection by the
// context, clamp both rectangles to the image, and pick the
// upscaled send size (aspect kept as closely as the 64px grid
// allows, area capped at the ~1MP target, never downscaled).
export function computeFocusPlan(
  imgW: number,
  imgH: number,
  spec: FocusedSpec,
): FocusPlan {
  const inner = clampRect(spec.rect, imgW, imgH);
  const c = Math.max(0, Math.round(spec.context) || 0);
  const crop = clampRect(
    { x: inner.x - c, y: inner.y - c, w: inner.w + 2 * c, h: inner.h + 2 * c },
    imgW,
    imgH,
  );
  let s = Math.sqrt(FOCUS_TARGET_AREA / (crop.w * crop.h));
  if (!(s > 1)) s = 1;
  const genW = Math.max(64, Math.round((crop.w * s) / 64) * 64);
  const genH = Math.max(64, Math.round((crop.h * s) / 64) * 64);
  return { inner, crop, genW, genH };
}

// True when the plan would send the whole image at its native
// size anyway — the caller then skips the focused path entirely
// and the plain infill behaviour is unchanged.
export function isFullFramePlan(plan: FocusPlan, imgW: number, imgH: number): boolean {
  return (
    plan.crop.x === 0 &&
    plan.crop.y === 0 &&
    plan.crop.w === imgW &&
    plan.crop.h === imgH
  );
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const im = new Image();
    im.onload = () => resolve(im);
    im.onerror = () => reject(new Error("image load failed"));
    im.src = src;
  });
}

function canvasPngBase64(canvas: HTMLCanvasElement): string {
  return canvas.toDataURL("image/png").replace(/^data:image\/png;base64,/, "");
}

// Crop the plan's region out of the full-size base image and the
// full-size mask and upscale both to the send size. The mask is
// drawn with smoothing on, so its edge softens as it grows — the
// infill model reads partial coverage at the boundary.
export async function cropUpscalePng(
  imageB64: string,
  maskB64: string,
  plan: FocusPlan,
): Promise<{ image: string; mask: string }> {
  const { crop, genW, genH } = plan;
  const render = async (b64: string) => {
    const img = await loadImage("data:image/png;base64," + b64);
    const canvas = document.createElement("canvas");
    canvas.width = genW;
    canvas.height = genH;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("canvas unavailable");
    ctx.drawImage(img, crop.x, crop.y, crop.w, crop.h, 0, 0, genW, genH);
    return canvasPngBase64(canvas);
  };
  return { image: await render(imageB64), mask: await render(maskB64) };
}

// Feathered mask weights for the crop region: the mask's red
// channel (0..1), box-blurred with the given radius so the blend
// ramps across a few px instead of stepping at the mask edge.
export function featheredCropWeights(
  maskData: ImageData,
  fullW: number,
  crop: FocusRect,
  radius: number,
): Float32Array {
  const { w, h } = crop;
  let src = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      src[y * w + x] =
        maskData.data[((crop.y + y) * fullW + (crop.x + x)) * 4] / 255;
    }
  }
  if (radius <= 0) return src;
  const pass = (input: Float32Array, horizontal: boolean) => {
    const out = new Float32Array(input.length);
    const outer = horizontal ? h : w;
    const inner = horizontal ? w : h;
    const idx = (o: number, n: number) =>
      horizontal ? o * w + n : n * w + o;
    for (let o = 0; o < outer; o++) {
      let sum = 0;
      let count = 0;
      for (let n = -radius; n <= radius; n++) {
        if (n >= 0 && n < inner) {
          sum += input[idx(o, n)];
          count++;
        }
      }
      for (let n = 0; n < inner; n++) {
        out[idx(o, n)] = sum / count;
        const rem = n - radius;
        if (rem >= 0 && rem < inner) {
          sum -= input[idx(o, rem)];
          count--;
        }
        const add = n + radius + 1;
        if (add >= 0 && add < inner) {
          sum += input[idx(o, add)];
          count++;
        }
      }
    }
    return out;
  };
  src = pass(src, true);
  return pass(src, false);
}

// Composite the returned crop back into the original full-size
// image. resultBlob is the saved crop PNG the API returned (at
// genW x genH); it is downscaled to the crop's original size,
// then blended over the original with the feathered mask
// weights. Returns the full-size PNG base64 (no data: prefix);
// the caller hands it to /api/replace-output, which transplants
// the returned crop's NovelAI Comment chunk into it server-side.
export async function compositeFocusedPng(
  originalB64: string,
  maskB64: string,
  resultBlob: Blob,
  plan: FocusPlan,
  fullW: number,
  fullH: number,
): Promise<string> {
  const { crop } = plan;
  const original = await loadImage("data:image/png;base64," + originalB64);
  const maskImg = await loadImage("data:image/png;base64," + maskB64);
  const resultUrl = URL.createObjectURL(resultBlob);
  try {
    const result = await loadImage(resultUrl);
    // The returned crop downscaled to the crop's original size.
    const cropCanvas = document.createElement("canvas");
    cropCanvas.width = crop.w;
    cropCanvas.height = crop.h;
    const cropCtx = cropCanvas.getContext("2d");
    if (!cropCtx) throw new Error("canvas unavailable");
    cropCtx.drawImage(result, 0, 0, crop.w, crop.h);
    const cropData = cropCtx.getImageData(0, 0, crop.w, crop.h);

    const maskCanvas = document.createElement("canvas");
    maskCanvas.width = fullW;
    maskCanvas.height = fullH;
    const maskCtx = maskCanvas.getContext("2d");
    if (!maskCtx) throw new Error("canvas unavailable");
    maskCtx.drawImage(maskImg, 0, 0, fullW, fullH);
    const maskData = maskCtx.getImageData(0, 0, fullW, fullH);
    const weights = featheredCropWeights(maskData, fullW, crop, 4);

    const outCanvas = document.createElement("canvas");
    outCanvas.width = fullW;
    outCanvas.height = fullH;
    const outCtx = outCanvas.getContext("2d");
    if (!outCtx) throw new Error("canvas unavailable");
    outCtx.drawImage(original, 0, 0, fullW, fullH);
    const outData = outCtx.getImageData(0, 0, fullW, fullH);
    const od = outData.data;
    const cd = cropData.data;
    for (let y = 0; y < crop.h; y++) {
      for (let x = 0; x < crop.w; x++) {
        const a = weights[y * crop.w + x];
        if (a <= 0) continue;
        const oi = ((crop.y + y) * fullW + (crop.x + x)) * 4;
        const ci = (y * crop.w + x) * 4;
        od[oi] = od[oi] * (1 - a) + cd[ci] * a;
        od[oi + 1] = od[oi + 1] * (1 - a) + cd[ci + 1] * a;
        od[oi + 2] = od[oi + 2] * (1 - a) + cd[ci + 2] * a;
        od[oi + 3] = 255;
      }
    }
    outCtx.putImageData(outData, 0, 0);
    return canvasPngBase64(outCanvas);
  } finally {
    URL.revokeObjectURL(resultUrl);
  }
}
