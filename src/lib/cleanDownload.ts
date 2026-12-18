// Shared metadata-free ("clean") download (improvement #124):
// the stripping that used to live inline in MainPage as
// downloadCleanHero for the main screen's hero (improvements
// #62 + #64 + #67), extracted unchanged so the search page can
// offer the exact same cleaning for each of its results.
//
// NovelAI PNGs carry the full prompt / seed / settings in text
// chunks, and the same payload hides in the alpha channel's
// least significant bits. The alpha is therefore flattened
// inside the IDAT stream itself (#67 -- the canvas re-encode
// used at first, #64, inflated the file badly), and the result
// downloads as <name>_clean.png. Fallbacks, in order: the
// canvas flatten, then the chunk-stripped bytes. Non-PNG input
// (not expected for outputs/) falls back to downloading the
// original unchanged. Throws on a fetch / HTTP error; the
// caller decides how to surface it.
import {
  flattenAlphaPng,
  flattenAlphaPngSurgical,
  stripPngTextChunks,
} from "@/lib/pngStrip";

export async function downloadCleanImage(url: string): Promise<void> {
  const r = await fetch(url);
  if (!r.ok) throw new Error("HTTP " + r.status);
  const blob = await r.blob();
  const name = decodeURIComponent(url.split("/").pop() || "image.png");
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const cleaned = stripPngTextChunks(bytes);
  // A non-null result means the input is a well-formed PNG.
  // Prefer the surgical IDAT-level alpha flatten (#67), which
  // keeps the original compression; fall back to the canvas
  // re-encode (#64), then to the chunk-stripped bytes.
  const surgical = cleaned ? await flattenAlphaPngSurgical(bytes) : null;
  const flattened =
    !surgical && cleaned ? await flattenAlphaPng(blob) : null;
  const outBlob = surgical
    ? new Blob([surgical], { type: "image/png" })
    : (flattened ??
      (cleaned ? new Blob([cleaned], { type: "image/png" }) : blob));
  const outName = cleaned
    ? name.replace(/\.png$/i, "") + "_clean.png"
    : name;
  const objUrl = URL.createObjectURL(outBlob);
  const a = document.createElement("a");
  a.href = objUrl;
  a.download = outName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revoke after the browser has had time to start the download.
  setTimeout(() => URL.revokeObjectURL(objUrl), 5000);
}
