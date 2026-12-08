import { useCallback, useEffect, useRef, useState } from "react";
import { AllowanceBars } from "@/components/AllowanceBar";
import { FabRow } from "@/components/FabRow";
import { FormModal } from "@/components/FormModal";
import { GenerateForm, type FormState } from "@/components/GenerateForm";
import { RestoreDialog, type RestoreSelection } from "@/components/RestoreDialog";
import { UpscaleDialog } from "@/components/UpscaleDialog";
import { EnhanceDialog, type EnhanceScale } from "@/components/EnhanceDialog";
import { MaskEditor } from "@/components/MaskEditor";
import { Viewer, type StatusState } from "@/components/Viewer";
import { MAX_CHARS, useCharacters } from "@/hooks/useCharacters";
import { usePersistedField } from "@/hooks/usePersistedField";
import {
  fetchRecent,
  fetchSubscription,
  requestDeleteOthers,
  requestEncodeVibe,
  requestEnhance,
  requestFavorite,
  requestGenerate,
  requestReplaceOutput,
  requestUpscale,
  type GenerateRequest,
  type RecentItem,
  type SubscriptionInfo,
} from "@/lib/api";
import { DEFAULT_NEGATIVE } from "@/lib/options";
import { fileToBase64, fileToCoverPngBase64, fileToDownscaledPngBase64, fileToV5PrecisePngBase64 } from "@/lib/baseImage";
import {
  compositeFocusedPng,
  computeFocusPlan,
  cropUpscalePng,
  isFullFramePlan,
  type FocusPlan,
  type FocusedSpec,
} from "@/lib/focused";
import { modelCaps } from "@/lib/capabilities";
import {
  mapSettingsToForm,
  readNaiSettings,
  type RestoredForm,
} from "@/lib/pngSettings";
import {
  flattenAlphaPng,
  flattenAlphaPngSurgical,
  stripPngTextChunks,
} from "@/lib/pngStrip";
import { TOKEN_KEY, readStored } from "@/lib/storage";
import { toast } from "sonner";

export default function MainPage() {
  // Form fields, each persisted to localStorage under "nai.<name>".
  const [prompt, setPrompt] = usePersistedField("prompt", "");
  const [negative, setNegative] = usePersistedField("negative", DEFAULT_NEGATIVE);
  const [model, setModel] = usePersistedField("model", "nai-diffusion-4-5-full");
  const [size, setSize] = usePersistedField("size", "832x1216");
  const [steps, setSteps] = usePersistedField("steps", "28");
  const [scale, setScale] = usePersistedField("scale", "5");
  const [sampler, setSampler] = usePersistedField("sampler", "k_euler_ancestral");
  const [seed, setSeed] = usePersistedField("seed", "");
  const [chars, updateChars] = useCharacters();
  // img2img (improvement #43): strength / noise persist like the
  // other fields ("nai.strength" / "nai.noise"); the base image
  // itself is a File and cannot persist, so it is session state
  // only — it survives drawer open/close and stays attached after
  // a generation until removed.
  const [strength, setStrength] = usePersistedField("strength", "0.7");
  const [noise, setNoise] = usePersistedField("noise", "0");
  const [baseImage, setBaseImage] = useState<{ file: File; url: string } | null>(null);
  // Inpaint mask (improvement #111): black-and-white PNG base64
  // painted in the mask editor over the base image cover-cropped
  // to the selected size. Session state like the base image; it
  // is dropped whenever the base image or the size changes,
  // because it only aligns with that exact rendering.
  const [mask, setMask] = useState<string | null>(null);
  // Focused Inpainting selection (improvement #118): set together
  // with the mask in the mask editor; dropped at exactly the same
  // moments as the mask, since it only aligns with the same
  // cover-cropped rendering.
  const [focused, setFocused] = useState<FocusedSpec | null>(null);
  const [maskEditorOpen, setMaskEditorOpen] = useState(false);
  const clearMask = () => {
    setMask(null);
    setFocused(null);
  };
  const pickBaseImage = (f: File) => {
    clearMask();
    setBaseImage((prev) => {
      if (prev) URL.revokeObjectURL(prev.url);
      return { file: f, url: URL.createObjectURL(f) };
    });
  };
  const clearBaseImage = () => {
    clearMask();
    setBaseImage((prev) => {
      if (prev) URL.revokeObjectURL(prev.url);
      return null;
    });
  };
  // Vibe Transfer (improvement #44): reference entries are
  // session state (Files cannot persist). Encoded vibes are
  // cached in a ref keyed by file identity + model + information
  // extracted, so re-generating with unchanged entries is free;
  // changing the model or an entry's Information Extracted slider
  // misses the cache and re-encodes that entry (2 Anlas) at the
  // next generation.
  interface VibeEntry {
    id: number;
    file: File;
    url: string;
    strength: number;
    info: number;
  }
  const [vibes, setVibes] = useState<VibeEntry[]>([]);
  const vibeCache = useRef(new Map<string, string>());
  const vibeSeq = useRef(0);
  const vibeKey = (v: VibeEntry, m: string) =>
    `${v.file.name}:${v.file.size}:${v.file.lastModified}|${m}|${v.info}`;
  // Multi-select add (improvement #52): every picked file becomes
  // its own entry in pick order, up to the 4-entry cap; files past
  // the cap are dropped with a note in the status line.
  const addVibe = (files: File[]) => {
    const take = files.slice(0, Math.max(0, 4 - vibes.length));
    if (take.length < files.length) {
      setStatus({ kind: "", text: "Up to 4 reference images" });
    }
    if (take.length > 0) {
      setVibes([
        ...vibes,
        ...take.map((f) => ({
          id: ++vibeSeq.current,
          file: f,
          url: URL.createObjectURL(f),
          strength: 0.6,
          info: 1,
        })),
      ]);
    }
  };
  const removeVibe = (id: number) => {
    setVibes((prev) => {
      const hit = prev.find((v) => v.id === id);
      if (hit) URL.revokeObjectURL(hit.url);
      return prev.filter((v) => v.id !== id);
    });
  };
  const updateVibe = (id: number, patch: { strength?: number; info?: number }) => {
    setVibes((prev) => prev.map((v) => (v.id === id ? { ...v, ...patch } : v)));
  };
  // Precise Reference (improvement #45): same session-state
  // pattern as vibes. The PNG base64 is prepared at generation
  // time (only for models with the capability — elsewhere the
  // server strips the parameters anyway). preferSameOutfit is
  // the V5-only toggle (#117); it stays in state on V4.5 too
  // and is simply ignored there.
  interface RefEntry {
    id: number;
    file: File;
    url: string;
    type: string;
    strength: number;
    fidelity: number;
    preferSameOutfit: boolean;
  }
  const [refs, setRefs] = useState<RefEntry[]>([]);
  const refSeq = useRef(0);
  // Multi-select add (improvement #52): same pattern as vibes.
  const addRef = (files: File[]) => {
    const take = files.slice(0, Math.max(0, 4 - refs.length));
    if (take.length < files.length) {
      setStatus({ kind: "", text: "Up to 4 reference images" });
    }
    if (take.length > 0) {
      setRefs([
        ...refs,
        ...take.map((f) => ({
          id: ++refSeq.current,
          file: f,
          url: URL.createObjectURL(f),
          type: "character",
          // V5 defaults differ from V4.5 (#117): Strength starts
          // at 1.0 (its range is 0–5, not 0–1).
          strength: modelCaps(model).isV5Precise ? 1 : 0.7,
          fidelity: 0.5,
          preferSameOutfit: false,
        })),
      ]);
    }
  };
  const removeRef = (id: number) => {
    setRefs((prev) => {
      const hit = prev.find((r) => r.id === id);
      if (hit) URL.revokeObjectURL(hit.url);
      return prev.filter((r) => r.id !== id);
    });
  };
  const updateRef = (id: number, patch: { type?: string; strength?: number; fidelity?: number; preferSameOutfit?: boolean }) => {
    setRefs((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  };

  const [heroUrl, setHeroUrl] = useState("");
  const [subscription, setSubscription] = useState<SubscriptionInfo | null>(null);
  const [items, setItems] = useState<RecentItem[]>([]);
  // Whole-outputs/ totals behind the recent list (improvement
  // #61): the Delete-Others confirmation counts from these, not
  // from the 30 shown items.
  const [recentMeta, setRecentMeta] = useState({ total: 0, favoriteCount: 0 });
  const [deletingOthers, setDeletingOthers] = useState(false);
  const [status, setStatusState] = useState<StatusState>({ kind: "", text: "" });
  // Every error that lands in the status line also fires an error
  // toast carrying the same text (improvement #25) — upstream
  // messages stay verbatim. The status line itself is unchanged,
  // and ok / info states stay toast-free.
  const setStatus = (s: StatusState) => {
    setStatusState(s);
    if (s.kind === "err") toast.error(s.text);
  };
  const [generating, setGenerating] = useState(false);
  const [upscaling, setUpscaling] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  // Parsed settings from a picked device image, waiting for the
  // user to choose which groups to import (improvement #31).
  const [pendingRestore, setPendingRestore] = useState<RestoredForm | null>(null);
  // Upscale parameter dialog (improvement #41): opened from the
  // hero context menu; the run itself happens on execute.
  const [upscaleOpen, setUpscaleOpen] = useState(false);
  // Enhance parameter dialog + run state (improvement #42). The
  // dialog's scale chips are computed from the hero item's own
  // dimensions (parsed from the PNG header and carried on the
  // /api/recent items). The <img> onLoad size is kept only as a
  // fallback for items without parsed dimensions: every carousel
  // slide reports its load, so the last writer is often a
  // different slide and the URL-keyed value misses the hero,
  // which used to collapse the dialog to the 1x-only fallback
  // (improvement #110).
  const [enhanceOpen, setEnhanceOpen] = useState(false);
  const [enhancing, setEnhancing] = useState(false);
  const [heroSize, setHeroSize] = useState<{ url: string; w: number; h: number } | null>(null);
  // True while a history entry pushed by openModal is on the stack.
  const modalHist = useRef(false);

  const refreshRecent = useCallback(async () => {
    try {
      const { items: list, total, favoriteCount } = await fetchRecent();
      setItems(list);
      setRecentMeta({ total, favoriteCount });
      setHeroUrl(list.length ? list[0].url : "");
    } catch {
      /* leave the viewer as-is */
    }
  }, []);

  // Subscription allowances for the thin bars at the very top of
  // the screen. Any failure leaves the info null and the bars
  // simply aren't rendered; each bar also hides itself when its
  // own source field is absent from the response.
  const refreshSubscription = useCallback(async () => {
    const token = readStored(TOKEN_KEY);
    if (!token) {
      setSubscription(null);
      return;
    }
    const info = await fetchSubscription(token);
    setSubscription(info);
  }, []);

  // Unregistered (no token in this browser): go to the setup page.
  useEffect(() => {
    if (!readStored(TOKEN_KEY)) {
      location.replace("setup");
      return;
    }
    void refreshRecent();
    void refreshSubscription();
  }, [refreshRecent, refreshSubscription]);

  // Modal <-> browser Back integration: opening pushes a history
  // entry, Back (popstate) closes the modal, and × / Esc consume the
  // pushed entry via history.back().
  useEffect(() => {
    if (history.state && history.state.naiModal) {
      history.replaceState(null, "");
    }
    const onPop = () => {
      if (modalHist.current) {
        modalHist.current = false;
        setModalOpen(false);
      }
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const openModal = () => {
    if (modalOpen) return;
    setModalOpen(true);
    if (!modalHist.current) {
      modalHist.current = true;
      history.pushState({ naiModal: true }, "");
    }
  };

  const closeModal = () => {
    if (!modalOpen) return;
    if (modalHist.current) {
      history.back();
    } else {
      setModalOpen(false);
    }
  };

  // Restore settings from a device image (improvements #23 + #31):
  // parse the PNG's embedded NovelAI metadata locally, show the
  // selection dialog, apply only the checked groups through the
  // normal persisted setters, then open the drawer so the user can
  // review before generating. Cancelling the dialog changes nothing.
  const restoreFromFile = async (file: File) => {
    const settings = await readNaiSettings(file).catch(() => null);
    if (!settings) {
      setStatus({ kind: "err", text: "This image has no settings embedded" });
      return;
    }
    setPendingRestore(mapSettingsToForm(settings, model));
  };

  // Latest restoreFromFile for the paste listener below, which is
  // bound once per drawer-open and must not go stale.
  const restoreFromFileRef = useRef(restoreFromFile);
  restoreFromFileRef.current = restoreFromFile;

  // Restore settings from a clipboard image (improvement #104):
  // reads the image through the Async Clipboard API, which
  // browsers only expose in a secure context (HTTPS / localhost);
  // elsewhere navigator.clipboard.read is undefined and the user
  // gets an honest error instead of a silent no-op. The image is
  // fed through the exact same parse flow as a picked file (the
  // selection dialog and mapping are fully shared) and never
  // leaves the device.
  const restoreFromClipboard = async () => {
    if (!navigator.clipboard?.read) {
      setStatus({
        kind: "err",
        text: "Clipboard is not available on this page (needs HTTPS). Paste the image while this form is open, or open the app via its Tailscale HTTPS address.",
      });
      return;
    }
    let items: ClipboardItem[];
    try {
      items = await navigator.clipboard.read();
    } catch {
      setStatus({
        kind: "err",
        text: "Clipboard access was denied. Paste the image while this form is open instead.",
      });
      return;
    }
    for (const item of items) {
      const type =
        item.types.find((t) => t === "image/png") ||
        item.types.find((t) => t.startsWith("image/"));
      if (!type) continue;
      try {
        const blob = await item.getType(type);
        const ext = type.split("/")[1] || "png";
        await restoreFromFile(new File([blob], `clipboard.${ext}`, { type }));
        return;
      } catch {
        /* try the next clipboard item */
      }
    }
    setStatus({ kind: "err", text: "No image found in the clipboard" });
  };

  // Paste fallback for clipboard restore (improvement #104):
  // while the form drawer is open, an image-only paste is routed
  // into the same restore flow. A paste that carries any text is
  // NEVER intercepted (text fields keep their normal paste), and
  // neither is a paste aimed at a text field.
  useEffect(() => {
    if (!modalOpen) return;
    const onPaste = (e: ClipboardEvent) => {
      const cd = e.clipboardData;
      if (!cd) return;
      if (cd.getData("text/plain")) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      const fileItem = Array.from(cd.items).find(
        (i) => i.kind === "file" && i.type.startsWith("image/"),
      );
      if (!fileItem) return;
      const f = fileItem.getAsFile();
      if (!f) return;
      e.preventDefault();
      void restoreFromFileRef.current(f);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [modalOpen]);

  // Restore settings from the history image currently shown as the
  // hero (improvement #10): fetch the file from the app's own
  // outputs/ serving path (the same URL the <img> uses) and feed it
  // through the exact same parse flow as a device-picked file, so
  // the mapping and the selection dialog are fully shared.
  const restoreFromHero = async () => {
    if (!heroUrl) return;
    let file: File;
    try {
      const r = await fetch(heroUrl);
      if (!r.ok) throw new Error("HTTP " + r.status);
      const blob = await r.blob();
      const name = decodeURIComponent(heroUrl.split("/").pop() || "image.png");
      file = new File([blob], name, { type: blob.type || "image/png" });
    } catch (e) {
      setStatus({ kind: "err", text: "Network error: " + e });
      return;
    }
    await restoreFromFile(file);
  };

  // Download the hero image with its metadata stripped
  // (improvements #62 + #64 + #67): the PNG's text chunks carry
  // the full prompt / seed / settings, and the same payload
  // hides in the alpha channel's least significant bits. The
  // alpha is therefore flattened inside the IDAT stream itself
  // (#67 — the canvas re-encode used at first, #64, inflated
  // the file badly), and the result downloads as
  // <name>_clean.png. Fallbacks, in order: the canvas flatten,
  // then the chunk-stripped bytes. Non-PNG input (not expected
  // for outputs/) falls back to downloading the original
  // unchanged.
  const downloadCleanHero = async () => {
    if (!heroUrl) return;
    let blob: Blob;
    try {
      const r = await fetch(heroUrl);
      if (!r.ok) throw new Error("HTTP " + r.status);
      blob = await r.blob();
    } catch (e) {
      setStatus({ kind: "err", text: "Network error: " + e });
      return;
    }
    const name = decodeURIComponent(heroUrl.split("/").pop() || "image.png");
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
    const url = URL.createObjectURL(outBlob);
    const a = document.createElement("a");
    a.href = url;
    a.download = outName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    // Revoke after the browser has had time to start the download.
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    setStatus({ kind: "ok", text: "Downloaded without metadata" });
  };

  // Use the hero image as the img2img base image (improvement
  // #63): fetch the hero's own outputs/ URL (the same relative
  // URL the <img> uses, mirroring restoreFromHero), wrap the
  // blob as a File with the hero's filename, and attach it
  // through the same setter as a device-picked file — replacing
  // any current attachment. The form Drawer opens so strength /
  // noise and the prompt can be adjusted right away; the
  // generate-time cover-crop (#43) is unchanged.
  const useHeroAsBaseImage = async () => {
    if (!heroUrl) return;
    try {
      const r = await fetch(heroUrl);
      if (!r.ok) throw new Error("HTTP " + r.status);
      const blob = await r.blob();
      const name = decodeURIComponent(heroUrl.split("/").pop() || "image.png");
      pickBaseImage(new File([blob], name, { type: blob.type || "image/png" }));
    } catch (e) {
      setStatus({ kind: "err", text: "Network error: " + e });
      return;
    }
    setStatus({ kind: "ok", text: "Base image set" });
    openModal();
  };

  const applyRestore = (sel: RestoreSelection) => {
    const r = pendingRestore;
    if (!r) return;
    let statusText = "Settings restored from the image";
    if (sel.prompt && r.prompt !== undefined) setPrompt(r.prompt);
    if (sel.negative && r.negative !== undefined) setNegative(r.negative);
    if (sel.chars && r.chars !== undefined) {
      if (sel.charsMode === "add") {
        // Add mode (improvement #122): append after the current
        // characters, capped at MAX_CHARS; say so in the status
        // line when the cap dropped some instead of truncating
        // silently.
        const merged = [...chars, ...r.chars].slice(0, MAX_CHARS);
        const added = merged.length - chars.length;
        updateChars(merged);
        statusText =
          added < r.chars.length
            ? `Settings restored — added ${added} of ${r.chars.length} characters (${MAX_CHARS} max)`
            : `Settings restored — ${added} character${added === 1 ? "" : "s"} added`;
      } else {
        updateChars(r.chars);
      }
    }
    if (sel.settings) {
      if (r.model !== undefined) setModel(r.model);
      if (r.size !== undefined) setSize(r.size);
      if (r.steps !== undefined) setSteps(r.steps);
      if (r.scale !== undefined) setScale(r.scale);
      if (r.sampler !== undefined) setSampler(r.sampler);
    }
    if (sel.seed && r.seed !== undefined) setSeed(r.seed);
    setPendingRestore(null);
    clearMask();
    setStatus({ kind: "ok", text: statusText });
    openModal();
  };

  const selectThumb = (url: string) => {
    setHeroUrl(url);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  // Favorites (improvement #61): the hero's state comes from the
  // recent list (the hero always originates there). The toggle
  // updates the UI optimistically and reconciles from the server
  // (a full refresh) when the request fails.
  const heroItem = items.find((i) => i.url === heroUrl);
  const heroFavorite = !!heroItem?.favorite;

  const toggleFavorite = async () => {
    if (!heroUrl) return;
    const token = readStored(TOKEN_KEY);
    if (!token) {
      location.replace("setup");
      return;
    }
    const name = decodeURIComponent(heroUrl.split("/").pop() || "");
    if (!name) return;
    const next = !heroFavorite;
    setItems((prev) =>
      prev.map((i) => (i.name === name ? { ...i, favorite: next } : i)),
    );
    if (heroItem) {
      setRecentMeta((m) => ({
        ...m,
        favoriteCount: m.favoriteCount + (next ? 1 : -1),
      }));
    }
    try {
      const { status: httpStatus, json: j } = await requestFavorite(token, name, next);
      if (!j.ok) {
        setStatus({ kind: "err", text: "Error: " + (j.error || httpStatus) });
        void refreshRecent();
      }
    } catch (e) {
      setStatus({ kind: "err", text: "Network error: " + e });
      void refreshRecent();
    }
  };

  // Delete Others (improvement #61): the server bulk-deletes
  // every non-favorite in outputs/. The hero survives when it is
  // a favorite; when it was deleted, fall back to the newest
  // remaining image (or the empty state).
  const deleteOthers = async () => {
    const token = readStored(TOKEN_KEY);
    if (!token) {
      location.replace("setup");
      return;
    }
    setDeletingOthers(true);
    try {
      const { status: httpStatus, json: j } = await requestDeleteOthers(token);
      if (!j.ok) {
        setStatus({ kind: "err", text: "Error: " + (j.error || httpStatus) });
      } else {
        try {
          const { items: list, total, favoriteCount } = await fetchRecent();
          setItems(list);
          setRecentMeta({ total, favoriteCount });
          if (!list.some((i) => i.url === heroUrl)) {
            setHeroUrl(list.length ? list[0].url : "");
          }
        } catch {
          /* keep the current list; the status still reports */
        }
        setStatus({ kind: "ok", text: `Deleted ${j.deleted ?? 0} images` });
      }
    } catch (e) {
      setStatus({ kind: "err", text: "Network error: " + e });
    }
    setDeletingOthers(false);
  };

  // Upscale the hero image (improvements #39 + #41): the context
  // menu item first opens the parameter dialog (V5 model +
  // blur sigma); on execute the server relays the outputs/ file
  // to NovelAI's standalone upscaler and saves the result as a
  // new outputs/ entry, which then becomes the hero. Upscaling
  // consumes Anlas, so the allowance bars are refreshed alongside
  // the recent list.
  const upscaleHero = async (upModel: string, blurSigma: number) => {
    if (!heroUrl || upscaling) return;
    const token = readStored(TOKEN_KEY);
    if (!token) {
      location.replace("setup");
      return;
    }
    const name = decodeURIComponent(heroUrl.split("/").pop() || "");
    if (!name) return;
    setUpscaling(true);
    setStatus({ kind: "", text: "Upscaling…" });
    try {
      const { status: httpStatus, json: j } = await requestUpscale(token, name, upModel, blurSigma);
      if (!j.ok) {
        setStatus({ kind: "err", text: "Error: " + (j.error || httpStatus) });
      } else {
        setStatus({ kind: "ok", text: "Upscaled" });
        if (j.item) setHeroUrl(j.item.url);
        void refreshRecent();
        void refreshSubscription();
      }
    } catch (e) {
      setStatus({ kind: "err", text: "Network error: " + e });
    }
    setUpscaling(false);
  };

  // Enhance the hero image (improvement #42): the context menu
  // item opens the parameter dialog (scale + strength + noise);
  // on execute the server rebuilds an img2img generation from
  // the hero's own stored parameters and saves the result as a
  // new outputs/ entry, which then becomes the hero. Mirrors the
  // upscale flow, including the allowance refresh (Anlas is
  // consumed).
  const enhanceHero = async (enhScale: EnhanceScale, strength: number, noise: number) => {
    if (!heroUrl || enhancing) return;
    const token = readStored(TOKEN_KEY);
    if (!token) {
      location.replace("setup");
      return;
    }
    const name = decodeURIComponent(heroUrl.split("/").pop() || "");
    if (!name) return;
    setEnhancing(true);
    setStatus({ kind: "", text: "Enhancing…" });
    try {
      const { status: httpStatus, json: j } = await requestEnhance(token, name, enhScale, strength, noise);
      if (!j.ok) {
        setStatus({ kind: "err", text: "Error: " + (j.error || httpStatus) });
      } else {
        setStatus({ kind: "ok", text: "Enhanced" });
        if (j.item) setHeroUrl(j.item.url);
        void refreshRecent();
        void refreshSubscription();
      }
    } catch (e) {
      setStatus({ kind: "err", text: "Network error: " + e });
    }
    setEnhancing(false);
  };

  const generate = async () => {
    const token = readStored(TOKEN_KEY);
    if (!token) {
      location.replace("setup");
      return;
    }
    closeModal();
    window.scrollTo(0, 0);
    setStatus({ kind: "", text: "Generating… (this can take a while)" });
    setGenerating(true);
    const [w, h] = size.split("x").map(Number);
    // img2img (#43): with a base image attached, convert it to a
    // PNG at the selected size (cover-fit) and send it along; the
    // server then builds an img2img request instead of generate.
    let image: string | undefined;
    if (baseImage) {
      try {
        image = await fileToCoverPngBase64(baseImage.file, w, h);
      } catch {
        setStatus({ kind: "err", text: "Could not load the base image" });
        setGenerating(false);
        return;
      }
    }
    // Vibe Transfer (#44): encode any entry not cached for the
    // current model + information extracted, then generate with
    // the encoded set. Entries are skipped entirely on models
    // without the capability (the server would strip them too).
    let vibePayload: GenerateRequest["vibes"];
    if (modelCaps(model).vibeTransfer && vibes.length) {
      const encoded: NonNullable<GenerateRequest["vibes"]> = [];
      for (const v of vibes) {
        const key = vibeKey(v, model);
        let enc = vibeCache.current.get(key);
        if (!enc) {
          setStatus({ kind: "", text: "Encoding vibes…" });
          try {
            const b64 = await fileToBase64(v.file);
            const { status: hs, json: j } = await requestEncodeVibe(token, b64, model, v.info);
            if (!j.ok || !j.vibe) {
              setStatus({ kind: "err", text: "Error: " + (j.error || hs) });
              setGenerating(false);
              return;
            }
            enc = j.vibe;
            vibeCache.current.set(key, enc);
          } catch (e) {
            setStatus({ kind: "err", text: "Network error: " + e });
            setGenerating(false);
            return;
          }
        }
        encoded.push({ encoded: enc, strength: v.strength, informationExtracted: v.info });
      }
      vibePayload = encoded;
      setStatus({ kind: "", text: "Generating… (this can take a while)" });
    }
    // Precise Reference (#45, V5 in #117): prepare each entry
    // and send the set; the server expands it into the
    // director_reference_* arrays. V4.5 keeps the 1024px
    // downscale; V5 cover-crops to the nearest official bucket
    // size, like the official V5 client.
    let refPayload: GenerateRequest["references"];
    if (modelCaps(model).preciseReference && refs.length) {
      try {
        refPayload = [];
        const isV5 = modelCaps(model).isV5Precise;
        for (const r of refs) {
          const b64 = isV5
            ? await fileToV5PrecisePngBase64(r.file)
            : await fileToDownscaledPngBase64(r.file, 1024);
          refPayload.push({ image: b64, type: r.type, strength: r.strength, fidelity: r.fidelity, preferSameOutfit: r.preferSameOutfit });
        }
      } catch {
        setStatus({ kind: "err", text: "Could not load a reference image" });
        setGenerating(false);
        return;
      }
    }
    // Focused Inpainting (improvement #118): with a mask and a
    // focused selection set, the send image / mask become the
    // selection + context crop upscaled to ~1MP, and the
    // generation size becomes the crop size. Everything else in
    // the request is exactly the plain infill shape. A selection
    // covering the whole frame at native size skips the focused
    // path entirely. After the run, the returned crop is
    // composited back into the full-size base image below.
    let sendW = w;
    let sendH = h;
    let sendImage = image;
    let sendMask = mask ?? undefined;
    let focusPlan: FocusPlan | null = null;
    if (image && mask && focused) {
      const plan = computeFocusPlan(w, h, focused);
      if (!isFullFramePlan(plan, w, h)) {
        try {
          const cropped = await cropUpscalePng(image, mask, plan);
          sendImage = cropped.image;
          sendMask = cropped.mask;
          sendW = plan.genW;
          sendH = plan.genH;
          focusPlan = plan;
        } catch {
          setStatus({ kind: "err", text: "Could not prepare the focused crop" });
          setGenerating(false);
          return;
        }
      }
    }
    const body: GenerateRequest = {
      prompt,
      negative,
      model,
      width: sendW,
      height: sendH,
      steps: Number(steps),
      scale: Number(scale),
      sampler,
      // Empty seed = the server omits the seed and NovelAI chooses
      // one; the seed that was actually used comes back in the
      // response and is only shown in the status line — it is never
      // written back into the seed field or localStorage.
      seed: seed === "" ? null : Number(seed),
      // Disabled characters (#112) are left out entirely; the
      // server assigns caption centers over the ones it receives.
      characters: chars
        .filter((c) => c.enabled)
        .map((c) => ({ prompt: c.prompt, negative: c.negative })),
      ...(sendImage
        ? {
            image: sendImage,
            strength: Number(strength),
            noise: Number(noise),
            ...(sendMask ? { mask: sendMask } : {}),
          }
        : {}),
      ...(vibePayload ? { vibes: vibePayload } : {}),
      ...(refPayload ? { references: refPayload } : {}),
    };
    try {
      const { status: httpStatus, json: j } = await requestGenerate(token, body);
      if (!j.ok) {
        setStatus({ kind: "err", text: "Error: " + (j.error || httpStatus) });
      } else {
        setStatus({ kind: "ok", text: j.seed != null ? "Done seed=" + j.seed : "Done" });
        if (j.images && j.images.length) {
          // Focused Inpainting (improvement #118): the saved file
          // is still the raw upscaled crop. Composite it back
          // into the full-size base image and replace the saved
          // file BEFORE the hero / recent list point at it, so
          // the crop is never what the user sees or keeps. Any
          // failure leaves the raw crop in place and says so.
          if (focusPlan && image && mask) {
            const savedUrl = j.images[0];
            const savedName = decodeURIComponent(savedUrl.split("/").pop() || "");
            try {
              setStatus({ kind: "", text: "Compositing the focused result…" });
              const r = await fetch(savedUrl, { cache: "no-store" });
              if (!r.ok) throw new Error("HTTP " + r.status);
              const blob = await r.blob();
              const composited = await compositeFocusedPng(image, mask, blob, focusPlan, w, h);
              const rep = await requestReplaceOutput(token, savedName, composited);
              if (!rep.json.ok) throw new Error(rep.json.error || String(rep.status));
              setStatus({ kind: "ok", text: j.seed != null ? "Done seed=" + j.seed : "Done" });
            } catch (e) {
              setStatus({
                kind: "err",
                text: "Focused result could not be composited (" + e + ") — the raw crop was saved instead",
              });
            }
          }
          setHeroUrl(j.images[0]);
        }
        void refreshRecent();
        void refreshSubscription();
      }
    } catch (e) {
      setStatus({ kind: "err", text: "Network error: " + e });
    }
    setGenerating(false);
  };

  const form: FormState = {
    onRestoreFile: restoreFromFile,
    onRestoreClipboard: restoreFromClipboard,
    prompt,
    negative,
    model,
    size,
    steps,
    scale,
    sampler,
    seed,
    chars,
    baseImage: baseImage
      ? { name: baseImage.file.name, url: baseImage.url }
      : null,
    onPickBaseImage: pickBaseImage,
    onClearBaseImage: clearBaseImage,
    maskSet: mask != null,
    focusedSet: focused != null,
    onEditMask: () => setMaskEditorOpen(true),
    onClearMask: clearMask,
    strength,
    noise,
    setStrength,
    setNoise,
    vibes: vibes.map((v) => ({
      id: v.id,
      name: v.file.name,
      url: v.url,
      strength: v.strength,
      info: v.info,
    })),
    onAddVibe: addVibe,
    onRemoveVibe: removeVibe,
    onUpdateVibe: updateVibe,
    refs: refs.map((r) => ({
      id: r.id,
      name: r.file.name,
      url: r.url,
      type: r.type,
      strength: r.strength,
      fidelity: r.fidelity,
      preferSameOutfit: r.preferSameOutfit,
    })),
    onAddRef: addRef,
    onRemoveRef: removeRef,
    onUpdateRef: updateRef,
    setPrompt,
    setNegative,
    setModel,
    setSize: (v: string) => {
      setSize(v);
      clearMask();
    },
    setSteps,
    setScale,
    setSampler,
    setSeed,
    updateChars,
  };

  return (
    <>
      {subscription && <AllowanceBars subscription={subscription} />}
      <Viewer heroUrl={heroUrl} status={status} busy={generating || upscaling || enhancing} items={items} formSize={size} onSelect={selectThumb} onRestoreHero={restoreFromHero} onUpscale={() => setUpscaleOpen(true)} upscaling={upscaling} onEnhance={() => setEnhanceOpen(true)} enhancing={enhancing} onHeroLoad={(url, w, h) => setHeroSize({ url, w, h })} onDownloadClean={downloadCleanHero} onUseAsBaseImage={useHeroAsBaseImage} heroFavorite={heroFavorite} onToggleFavorite={toggleFavorite} othersCount={recentMeta.total - recentMeta.favoriteCount} favoritesCount={recentMeta.favoriteCount} onDeleteOthers={deleteOthers} deletingOthers={deletingOthers} />
      <FabRow generating={generating} onGenerate={generate} onOpenForm={openModal} />
      <FormModal open={modalOpen} onRequestClose={closeModal}>
        <GenerateForm form={form} />
      </FormModal>
      <MaskEditor
        open={maskEditorOpen}
        file={baseImage?.file ?? null}
        width={Number(size.split("x")[0]) || 832}
        height={Number(size.split("x")[1]) || 1216}
        initialMask={mask}
        initialFocused={focused}
        onDone={(result) => {
          setMask(result ? result.mask : null);
          setFocused(result ? result.focused : null);
          setMaskEditorOpen(false);
        }}
        onClose={() => setMaskEditorOpen(false)}
      />
      <RestoreDialog
        restored={pendingRestore}
        onApply={applyRestore}
        onCancel={() => setPendingRestore(null)}
      />
      <UpscaleDialog
        open={upscaleOpen}
        defaultModel={model}
        onCancel={() => setUpscaleOpen(false)}
        onExecute={(upModel, blurSigma) => {
          setUpscaleOpen(false);
          void upscaleHero(upModel, blurSigma);
        }}
      />
      <EnhanceDialog
        open={enhanceOpen}
        sourceWidth={
          items.find((i) => i.url === heroUrl)?.width ??
          (heroSize && heroSize.url === heroUrl ? heroSize.w : 0)
        }
        sourceHeight={
          items.find((i) => i.url === heroUrl)?.height ??
          (heroSize && heroSize.url === heroUrl ? heroSize.h : 0)
        }
        formModel={model}
        onCancel={() => setEnhanceOpen(false)}
        onExecute={(enhScale, strength, noise) => {
          setEnhanceOpen(false);
          void enhanceHero(enhScale, strength, noise);
        }}
      />
    </>
  );
}
