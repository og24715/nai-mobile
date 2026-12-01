import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Slider } from "@/components/ui/slider";
import { Switch } from "@/components/ui/switch";
import { Eraser, Paintbrush, Scan } from "lucide-react";
import { cn } from "cn";
import { fileToCoverPngBase64 } from "@/lib/baseImage";
import {
  computeFocusPlan,
  type FocusRect,
  type FocusedSpec,
} from "@/lib/focused";

interface Props {
  open: boolean;
  // The attached base image file and the selected generation
  // size. The mask is painted on the cover-cropped rendering of
  // the file at exactly this size — the same pixels the generate
  // request sends as its image — so mask and image always align.
  file: File | null;
  width: number;
  height: number;
  // Previously painted mask (black-and-white PNG base64, no data:
  // prefix), restored as the starting overlay when present.
  initialMask: string | null;
  // Previously set Focused Inpainting selection (improvement
  // #118), restored when the editor reopens.
  initialFocused: FocusedSpec | null;
  // Done reports the painted mask plus the focused selection
  // when one is set, or null when nothing is painted and no
  // selection is set (which simply means plain img2img).
  onDone: (result: { mask: string; focused: FocusedSpec | null } | null) => void;
  onClose: () => void;
}

const labelCls = "mb-1.5 block text-sm font-medium text-muted-foreground";

// Full-screen mask painter for inpainting (improvement #111).
// Strokes land on an overlay canvas in solid accent color (the
// canvas element is CSS-translucent, so overlaps stay uniform);
// erasing cuts them back out with destination-out. On Done the
// overlay's coverage is thresholded into the black-and-white PNG
// NovelAI's infill expects (white = repaint, black = keep) — the
// mask itself is strictly two-valued, with no feathering.
//
// Focused Inpainting (improvement #118): with the Focused switch
// on, a selection rectangle is drawn over the image (drag on the
// canvas in Select mode to make a new one, drag inside it to
// move it). The Minimum Context Area slider widens the ring
// around the selection that is sent along as context but not
// repainted — shown as the red translucent band between the
// selection and the outer crop outline. Painting still works
// inside the selection; with nothing painted, the whole
// selection becomes the repaint area. The crop / upscale /
// composite itself happens at generation time (lib/focused.ts).
export function MaskEditor({ open, file, width, height, initialMask, initialFocused, onDone, onClose }: Props) {
  const [src, setSrc] = useState<string | null>(null);
  const [brush, setBrush] = useState(48);
  const [mode, setMode] = useState<"paint" | "erase" | "select">("paint");
  const [painted, setPainted] = useState(false);
  const [focusedOn, setFocusedOn] = useState(false);
  const [rect, setRect] = useState<FocusRect | null>(null);
  const [contextPx, setContextPx] = useState(64);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawingRef = useRef(false);
  const lastRef = useRef<{ x: number; y: number } | null>(null);
  const dragRef = useRef<
    | { kind: "new"; start: { x: number; y: number } }
    | { kind: "move"; start: { x: number; y: number }; orig: FocusRect }
    | null
  >(null);

  // Prepare the cover-cropped base image whenever the editor
  // opens (or the file / size changes while it is open).
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setSrc(null);
    setPainted(false);
    setMode("paint");
    // Restore the focused selection from the previous session in
    // this editor, or start with a centered half-size selection
    // when Focused is switched on later.
    setFocusedOn(!!initialFocused);
    setRect(initialFocused ? initialFocused.rect : null);
    setContextPx(initialFocused ? initialFocused.context : 64);
    (async () => {
      if (!file) return;
      try {
        const b64 = await fileToCoverPngBase64(file, width, height);
        if (!cancelled) setSrc("data:image/png;base64," + b64);
      } catch {
        if (!cancelled) onClose();
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, file, width, height]);

  // Size the overlay canvas and restore a previously painted
  // mask (recolored from white-on-black to accent-with-alpha).
  useEffect(() => {
    if (!src) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, width, height);
    if (!initialMask) return;
    const img = new Image();
    img.onload = () => {
      const t = document.createElement("canvas");
      t.width = width;
      t.height = height;
      const tctx = t.getContext("2d");
      if (!tctx) return;
      tctx.drawImage(img, 0, 0, width, height);
      const data = tctx.getImageData(0, 0, width, height);
      const d = data.data;
      let any = false;
      for (let i = 0; i < d.length; i += 4) {
        const on = d[i] > 127;
        if (on) any = true;
        d[i] = 233;
        d[i + 1] = 69;
        d[i + 2] = 96;
        d[i + 3] = on ? 255 : 0;
      }
      tctx.putImageData(data, 0, 0);
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(t, 0, 0);
      setPainted(any);
    };
    img.src = "data:image/png;base64," + initialMask;
  }, [src, width, height, initialMask]);

  const refreshPainted = () => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const d = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    for (let i = 3; i < d.length; i += 4) {
      if (d[i] > 0) {
        setPainted(true);
        return;
      }
    }
    setPainted(false);
  };

  const posOf = (e: React.PointerEvent) => {
    const canvas = canvasRef.current!;
    const r = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - r.left) * canvas.width) / r.width,
      y: ((e.clientY - r.top) * canvas.height) / r.height,
    };
  };

  const stroke = (from: { x: number; y: number }, to: { x: number; y: number }) => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    ctx.lineWidth = brush;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    if (mode === "erase") {
      ctx.globalCompositeOperation = "destination-out";
      ctx.strokeStyle = "rgba(0, 0, 0, 1)";
    } else {
      ctx.globalCompositeOperation = "source-over";
      ctx.strokeStyle = "#e94560";
    }
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x + 0.01, to.y + 0.01);
    ctx.stroke();
    ctx.globalCompositeOperation = "source-over";
  };

  const clearAll = () => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    setPainted(false);
  };

  // The painted overlay as a binary mask (1 = repaint), with the
  // painted region dilated by 8px (improvement #115, dilation
  // trial at his request). Infill runs in 1/8 latent space, so a
  // pixel-hard mask edge quantizes into blocks and seams at the
  // boundary; the grown margin lets the model blend across it.
  // The on-screen painting is unchanged. Null when the overlay
  // canvas is unavailable.
  const paintedBin = (): Uint8Array | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const t = document.createElement("canvas");
    t.width = width;
    t.height = height;
    const tctx = t.getContext("2d");
    if (!tctx) return null;
    tctx.fillStyle = "#000";
    tctx.fillRect(0, 0, width, height);
    tctx.drawImage(canvas, 0, 0);
    const d = tctx.getImageData(0, 0, width, height).data;
    const R = 8;
    let bin = new Uint8Array(width * height);
    for (let p = 0, i = 0; p < bin.length; p++, i += 4)
      bin[p] = d[i] > 40 ? 1 : 0;
    const dilatePass = (srcArr: Uint8Array, horizontal: boolean) => {
      const out = new Uint8Array(srcArr.length);
      const outer = horizontal ? height : width;
      const inner = horizontal ? width : height;
      const idx = (o: number, n: number) =>
        horizontal ? o * width + n : n * width + o;
      for (let o = 0; o < outer; o++) {
        let count = 0;
        for (let n = -R; n <= R; n++)
          if (n >= 0 && n < inner && srcArr[idx(o, n)]) count++;
        for (let n = 0; n < inner; n++) {
          out[idx(o, n)] = count > 0 ? 1 : 0;
          const rem = n - R;
          if (rem >= 0 && rem < inner && srcArr[idx(o, rem)]) count--;
          const add = n + R + 1;
          if (add >= 0 && add < inner && srcArr[idx(o, add)]) count++;
        }
      }
      return out;
    };
    bin = dilatePass(dilatePass(bin, true), false);
    return bin;
  };

  // A binary mask as the PNG NovelAI's infill expects: white
  // repaints, black keeps, and the alpha channel mirrors the
  // mask (painted opaque, unpainted transparent) — the format
  // working third-party infill clients send. An all-opaque alpha
  // made the repainted region come back as a dark smudge.
  // Improvement #120: feather the edge before encoding. The
  // dilated mask from #115 was still binary, so its edge stepped
  // from full repaint to full keep in one pixel and the boundary
  // stayed visibly off even though the interior improved. A
  // separable box blur (radius 8, edge-normalized so masks that
  // touch the image border keep their value there) turns that
  // step into a ~17px gray ramp centered on the dilated edge:
  // deep inside stays 255, far outside stays 0, and only the
  // boundary band carries partial values, in alpha as in RGB.
  const binToMaskPng = (bin: Uint8Array): string | null => {
    const t = document.createElement("canvas");
    t.width = width;
    t.height = height;
    const tctx = t.getContext("2d");
    if (!tctx) return null;
    const R = 8;
    let gray = new Float32Array(bin.length);
    for (let p = 0; p < bin.length; p++) gray[p] = bin[p] ? 255 : 0;
    const blurPass = (srcArr: Float32Array, horizontal: boolean) => {
      const out = new Float32Array(srcArr.length);
      const outer = horizontal ? height : width;
      const inner = horizontal ? width : height;
      const idx = (o: number, n: number) =>
        horizontal ? o * width + n : n * width + o;
      for (let o = 0; o < outer; o++) {
        let sum = 0;
        let count = 0;
        for (let n = -R; n <= R; n++) {
          if (n >= 0 && n < inner) {
            sum += srcArr[idx(o, n)];
            count++;
          }
        }
        for (let n = 0; n < inner; n++) {
          out[idx(o, n)] = sum / count;
          const rem = n - R;
          if (rem >= 0 && rem < inner) {
            sum -= srcArr[idx(o, rem)];
            count--;
          }
          const add = n + R + 1;
          if (add >= 0 && add < inner) {
            sum += srcArr[idx(o, add)];
            count++;
          }
        }
      }
      return out;
    };
    gray = blurPass(blurPass(gray, true), false);
    const data = tctx.createImageData(width, height);
    const d = data.data;
    for (let p = 0, i = 0; p < bin.length; p++, i += 4) {
      const v = Math.round(gray[p]);
      d[i] = v;
      d[i + 1] = v;
      d[i + 2] = v;
      d[i + 3] = v;
    }
    tctx.putImageData(data, 0, 0);
    return t.toDataURL("image/png").replace(/^data:image\/png;base64,/, "");
  };

  const finish = () => {
    // Focused (improvement #118): the repaint area is the
    // selection — the painted strokes inside it when there are
    // any, the whole selection when there are none. Painted
    // strokes outside the selection are dropped, and the context
    // ring always stays unpainted in the exported mask.
    if (focusedOn && rect) {
      const bin = new Uint8Array(width * height);
      const srcBin = painted ? paintedBin() : null;
      const x0 = Math.max(0, Math.round(rect.x));
      const y0 = Math.max(0, Math.round(rect.y));
      const x1 = Math.min(width, x0 + Math.round(rect.w));
      const y1 = Math.min(height, y0 + Math.round(rect.h));
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          bin[y * width + x] = srcBin ? srcBin[y * width + x] : 1;
        }
      }
      const mask = binToMaskPng(bin);
      if (!mask) {
        onDone(null);
        return;
      }
      onDone({ mask, focused: { rect, context: contextPx } });
      return;
    }
    if (!painted) {
      onDone(null);
      return;
    }
    const bin = paintedBin();
    const mask = bin ? binToMaskPng(bin) : null;
    if (!mask) {
      onDone(null);
      return;
    }
    onDone({ mask, focused: null });
  };

  // Selection dragging in Select mode (improvement #118): a drag
  // starting inside the current selection moves it; a drag
  // starting anywhere else draws a new selection from the drag
  // start to the current point. Coordinates are image pixels,
  // clamped to the image, with a 32px minimum size.
  const selectDown = (p: { x: number; y: number }) => {
    if (
      rect &&
      p.x >= rect.x &&
      p.x < rect.x + rect.w &&
      p.y >= rect.y &&
      p.y < rect.y + rect.h
    ) {
      dragRef.current = { kind: "move", start: p, orig: { ...rect } };
    } else {
      dragRef.current = { kind: "new", start: p };
      setRect({ x: p.x, y: p.y, w: 1, h: 1 });
    }
  };
  const selectMove = (p: { x: number; y: number }) => {
    const drag = dragRef.current;
    if (!drag) return;
    if (drag.kind === "move") {
      const dx = p.x - drag.start.x;
      const dy = p.y - drag.start.y;
      setRect({
        x: Math.min(Math.max(0, drag.orig.x + dx), width - drag.orig.w),
        y: Math.min(Math.max(0, drag.orig.y + dy), height - drag.orig.h),
        w: drag.orig.w,
        h: drag.orig.h,
      });
    } else {
      const x = Math.min(drag.start.x, p.x);
      const y = Math.min(drag.start.y, p.y);
      setRect({
        x,
        y,
        w: Math.min(Math.abs(p.x - drag.start.x), width - x),
        h: Math.min(Math.abs(p.y - drag.start.y), height - y),
      });
    }
  };
  const selectUp = () => {
    dragRef.current = null;
    setRect((r) =>
      r ? { ...r, w: Math.max(32, r.w), h: Math.max(32, r.h) } : r,
    );
  };

  const toggleFocused = (on: boolean) => {
    setFocusedOn(on);
    if (on) {
      setMode("select");
      setRect(
        (r) =>
          r ?? {
            x: Math.round(width / 4),
            y: Math.round(height / 4),
            w: Math.round(width / 2),
            h: Math.round(height / 2),
          },
      );
    } else if (mode === "select") {
      setMode("paint");
    }
  };

  // The selection + context outline for the overlay (improvement
  // #118), in percent of the displayed image.
  const plan = focusedOn && rect ? computeFocusPlan(width, height, { rect, context: contextPx }) : null;
  const pct = (v: number, total: number) => `${(v / total) * 100}%`;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent className="flex h-dvh w-screen max-w-none flex-col gap-0 rounded-none p-0 sm:max-w-none">
        <DialogHeader className="border-b border-border px-5 py-4 text-left">
          <DialogTitle className="text-xl font-semibold">Paint Mask</DialogTitle>
          <DialogDescription>
            {focusedOn
              ? "Drag a selection in Select mode, then paint inside it if you want only part of it redone — with no paint, the whole selection is redone. The selection is upscaled before inpainting, so small areas keep their detail."
              : "Paint the area to repaint. Everything else stays as-is."}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 border-b border-border px-5 py-4">
          <div className="flex items-center gap-3">
            <Switch
              checked={focusedOn}
              onCheckedChange={toggleFocused}
              aria-label="Focused Inpainting"
            />
            <span className="text-base">Focused Inpainting</span>
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant={mode === "paint" ? "default" : "secondary"}
              className="h-11 flex-1 rounded-xl text-base"
              onClick={() => setMode("paint")}
            >
              <Paintbrush /> Paint
            </Button>
            <Button
              type="button"
              variant={mode === "erase" ? "default" : "secondary"}
              className="h-11 flex-1 rounded-xl text-base"
              onClick={() => setMode("erase")}
            >
              <Eraser /> Erase
            </Button>
            {focusedOn && (
              <Button
                type="button"
                variant={mode === "select" ? "default" : "secondary"}
                className="h-11 flex-1 rounded-xl text-base"
                onClick={() => setMode("select")}
              >
                <Scan /> Select
              </Button>
            )}
            <Button
              type="button"
              variant="secondary"
              className="h-11 rounded-xl px-4 text-base"
              onClick={clearAll}
            >
              Clear
            </Button>
          </div>
          {focusedOn && (
            <div>
              <Label className={labelCls}>
                Minimum Context Area{" "}
                <span className="text-lg font-semibold tabular-nums text-foreground">{contextPx}</span>
              </Label>
              <Slider
                className="px-2"
                value={[contextPx]}
                min={0}
                max={256}
                step={16}
                onValueChange={(v) => setContextPx(Array.isArray(v) ? v[0] : v)}
              />
            </div>
          )}
          <div>
            <Label className={labelCls}>
              Brush Size{" "}
              <span className="text-lg font-semibold tabular-nums text-foreground">{brush}</span>
            </Label>
            <Slider
              className="px-2"
              value={[brush]}
              min={8}
              max={160}
              step={4}
              onValueChange={(v) => setBrush(Array.isArray(v) ? v[0] : v)}
            />
          </div>
        </div>

        <div className="flex min-h-0 flex-1 items-center justify-center px-5 py-4">
          {src ? (
            <div
              className="relative w-full"
              style={{
                maxWidth: `calc((100dvh - ${focusedOn ? 470 : 330}px) * ${width / height})`,
                aspectRatio: `${width} / ${height}`,
              }}
            >
              <img
                src={src}
                alt=""
                draggable={false}
                className="absolute inset-0 h-full w-full select-none"
              />
              <canvas
                ref={canvasRef}
                className={cn("absolute inset-0 h-full w-full touch-none opacity-60")}
                onPointerDown={(e) => {
                  e.preventDefault();
                  e.currentTarget.setPointerCapture(e.pointerId);
                  const p = posOf(e);
                  if (mode === "select") {
                    selectDown(p);
                    return;
                  }
                  drawingRef.current = true;
                  lastRef.current = p;
                  stroke(p, p);
                }}
                onPointerMove={(e) => {
                  if (mode === "select") {
                    if (dragRef.current) selectMove(posOf(e));
                    return;
                  }
                  if (!drawingRef.current || !lastRef.current) return;
                  const p = posOf(e);
                  stroke(lastRef.current, p);
                  lastRef.current = p;
                }}
                onPointerUp={() => {
                  if (mode === "select") {
                    selectUp();
                    return;
                  }
                  drawingRef.current = false;
                  lastRef.current = null;
                  refreshPainted();
                }}
                onPointerCancel={() => {
                  dragRef.current = null;
                  drawingRef.current = false;
                  lastRef.current = null;
                }}
              />
              {plan && (
                <>
                  {/* Context ring (improvement #118): the band
                      between the crop outline and the selection,
                      sent as context but not repainted. */}
                  <div
                    className="pointer-events-none absolute bg-red-500/20"
                    style={{
                      left: pct(plan.crop.x, width),
                      top: pct(plan.crop.y, height),
                      width: pct(plan.crop.w, width),
                      height: pct(plan.inner.y - plan.crop.y, height),
                    }}
                  />
                  <div
                    className="pointer-events-none absolute bg-red-500/20"
                    style={{
                      left: pct(plan.crop.x, width),
                      top: pct(plan.inner.y + plan.inner.h, height),
                      width: pct(plan.crop.w, width),
                      height: pct(plan.crop.y + plan.crop.h - (plan.inner.y + plan.inner.h), height),
                    }}
                  />
                  <div
                    className="pointer-events-none absolute bg-red-500/20"
                    style={{
                      left: pct(plan.crop.x, width),
                      top: pct(plan.inner.y, height),
                      width: pct(plan.inner.x - plan.crop.x, width),
                      height: pct(plan.inner.h, height),
                    }}
                  />
                  <div
                    className="pointer-events-none absolute bg-red-500/20"
                    style={{
                      left: pct(plan.inner.x + plan.inner.w, width),
                      top: pct(plan.inner.y, height),
                      width: pct(plan.crop.x + plan.crop.w - (plan.inner.x + plan.inner.w), width),
                      height: pct(plan.inner.h, height),
                    }}
                  />
                  <div
                    className="pointer-events-none absolute border-2 border-dashed border-white/80"
                    style={{
                      left: pct(plan.crop.x, width),
                      top: pct(plan.crop.y, height),
                      width: pct(plan.crop.w, width),
                      height: pct(plan.crop.h, height),
                    }}
                  />
                  <div
                    className="pointer-events-none absolute border-2 border-primary"
                    style={{
                      left: pct(plan.inner.x, width),
                      top: pct(plan.inner.y, height),
                      width: pct(plan.inner.w, width),
                      height: pct(plan.inner.h, height),
                    }}
                  />
                </>
              )}
            </div>
          ) : (
            <p className="text-base text-muted-foreground">Loading…</p>
          )}
        </div>

        <div className="flex items-center gap-3 border-t border-border px-5 py-4">
          <Button
            type="button"
            variant="secondary"
            className="h-11 flex-1 rounded-xl text-base"
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            type="button"
            className="h-11 flex-1 rounded-xl text-base"
            onClick={finish}
          >
            {painted || focusedOn ? "Done" : "Done (no mask)"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
