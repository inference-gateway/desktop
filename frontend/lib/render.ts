import { applyLut, type Lut } from "./lut";
import {
  GRADE_ADJUSTMENTS,
  GRADE_LIMITS,
  captionPreset,
  captionStyle,
  frameDims,
  framingAt,
  gradeFor,
  type CaptionStyle,
  type Clip,
  type Grade,
  type GradeAdjustment,
  type Timeline,
  type Track,
} from "./timeline";

export type Rect = { x: number; y: number; w: number; h: number };

export const FONT_STACK = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';

const CAPTION_MAX_W = 0.9;
const CAPTION_MARGIN = 0.06;
const LINE_HEIGHT = 1.25;

const BAND_PAD_X = 0.5;
const BAND_PAD_Y = 0.2;
const BAND_RADIUS = 0.15;

const BLUR_W = 96;
const BLUR_PX = 6;
const WING_DIM = 0.45;

const STAGE_MARGIN = 0.82;

export type Sources = (clipId: string) => CanvasImageSource | null;

/** The parsed LUT a grade's `lut` path names, or null while it loads, when it
 * is missing or when it failed to parse - the picture is then drawn without it. */
export type Luts = (path: string) => Lut | null;

export type Measure = (text: string, font: string) => number;

const FILTER_FUNCTION: Record<GradeAdjustment, (v: number) => string> = {
  brightness: (v) => `brightness(${v})`,
  contrast: (v) => `contrast(${v})`,
  saturation: (v) => `saturate(${v})`,
  hue: (v) => `hue-rotate(${v}deg)`,
};

/** The canvas filter for a grade's adjustments, in the order they apply, or
 * "none" when the grade leaves them all untouched. */
export function gradeFilter(g: Grade | undefined): string {
  const set = GRADE_ADJUSTMENTS.filter((k) => g?.[k] !== undefined && g[k] !== GRADE_LIMITS[k].neutral);
  return set.map((k) => FILTER_FUNCTION[k](g![k]!)).join(" ") || "none";
}

/** Whether this webview's 2D canvas applies `ctx.filter`. One that does not
 * draws and exports the adjustments ungraded, and the timeline view says so. */
export const canvasFiltersSupported = (): boolean =>
  typeof CanvasRenderingContext2D !== "undefined" && "filter" in CanvasRenderingContext2D.prototype;

function sizeOf(img: CanvasImageSource): { w: number; h: number } | null {
  const any = img as {
    videoWidth?: number;
    videoHeight?: number;
    naturalWidth?: number;
    width?: number;
    height?: number;
  };
  const w = any.videoWidth || any.naturalWidth || (typeof any.width === "number" ? any.width : 0);
  const h = any.videoHeight || (typeof any.height === "number" ? any.height : 0);
  return w > 0 && h > 0 ? { w, h } : null;
}

// Largest sw:sh rect that fits inside dw x dh, centred.
export function containRect(sw: number, sh: number, dw: number, dh: number): Rect {
  const scale = Math.min(dw / sw, dh / sh);
  const w = sw * scale;
  const h = sh * scale;
  return { x: (dw - w) / 2, y: (dh - h) / 2, w, h };
}

// Smallest sw:sh rect that covers dw x dh, centred - the crop the export takes.
export function coverRect(sw: number, sh: number, dw: number, dh: number): Rect {
  const scale = Math.max(dw / sw, dh / sh);
  const w = sw * scale;
  const h = sh * scale;
  return { x: (dw - w) / 2, y: (dh - h) / 2, w, h };
}

const visible = (t: Timeline, kind: Track["kind"], hidden?: ReadonlySet<string>) =>
  t.tracks.filter((tr) => tr.kind === kind && !hidden?.has(tr.id));

// The video clip showing at `now`, or nothing in a gap between clips. A gap
// is black, which is what the lanes show and what the preview has always
// drawn; the old export froze the previous frame there instead, and the two
// disagreeing is the kind of drift this renderer exists to end.
export function activeVideo(t: Timeline, now: number, hidden?: ReadonlySet<string>): Clip | null {
  return (
    visible(t, "video", hidden)
      .flatMap((tr) => tr.clips)
      .find((c) => c.src && now >= c.start && now < c.end) ?? null
  );
}

// An overlay card's box in frame pixels, keeping the rule the CSS preview and
// the ffmpeg overlay filter both had: `width` alone keeps the aspect, `height`
// alone keeps the aspect, neither means the full frame width.
export function overlayRect(c: Clip, src: { w: number; h: number }, fw: number, fh: number): Rect {
  const w = c.width !== undefined ? c.width * fw : c.height !== undefined ? (c.height * fh * src.w) / src.h : fw;
  const h = c.height !== undefined ? c.height * fh : (w * src.h) / src.w;
  return { x: (c.x ?? 0) * fw, y: (c.y ?? 0) * fh, w, h };
}

// What a video clip's framing may be set to: small enough to sit well inside
// the frame, large enough to push well past it, and its centre never outside
// the frame, so a clip can always be seen and never lost off-screen.
export const MIN_FRAME_SCALE = 0.05;
export const MAX_FRAME_SCALE = 3;
export const clampScale = (v: number) => Math.min(MAX_FRAME_SCALE, Math.max(MIN_FRAME_SCALE, v));
export const clampCentre = (v: number) => Math.min(1, Math.max(0, v));

// Where a video clip is drawn: the size that covers the frame, times the
// clip's `scale`, centred on its `x`/`y`. The defaults - scale 1, centre
// (0.5, 0.5) - are a plain cover fit, so an untouched recording fills the
// frame and is cropped, and scaling down reveals more of it.
export function videoRect(c: Clip, src: { w: number; h: number }, fw: number, fh: number): Rect {
  const cover = coverRect(src.w, src.h, fw, fh);
  const scale = clampScale(c.scale && c.scale > 0 ? c.scale : 1);
  const w = cover.w * scale;
  const h = cover.h * scale;
  return {
    x: clampCentre(c.x ?? 0.5) * fw - w / 2,
    y: clampCentre(c.y ?? 0.5) * fh - h / 2,
    w,
    h,
  };
}

// The `scale` at which the whole clip is visible inside the frame - what the
// Fit button writes. Fill is scale 1, so this is always at most 1.
export function fitScale(src: { w: number; h: number }, fw: number, fh: number): number {
  return Math.min(fw / src.w, fh / src.h) / Math.max(fw / src.w, fh / src.h);
}

export type CaptionLine = { tokens: { text: string; x: number; w: number; index: number }[]; w: number };
export type CaptionLayout = {
  box: Rect;
  lines: CaptionLine[];
  font: string;
  fontPx: number;
  preset: CaptionStyle;
  words: Clip["words"];
};

// Where a caption sits and how it wraps, shared by the renderer and by the
// invisible drag handle the stage puts over it.
export function layoutCaption(
  track: Track,
  clip: Clip,
  fw: number,
  fh: number,
  measure: Measure,
): CaptionLayout | null {
  const preset = captionPreset(captionStyle(track.style));
  const words = preset.words && clip.words?.length ? clip.words : undefined;
  const raw = clip.text?.split(/\s+/).filter(Boolean) ?? [];
  const tokens = (words ? words.map((w, i) => w.text ?? raw[i] ?? "") : raw).map((s) =>
    preset.upper ? s.toUpperCase() : s,
  );
  if (!tokens.length) return null;
  const fontPx = preset.size * fh;
  const font = `${preset.weight} ${fontPx}px ${FONT_STACK}`;
  const space = measure(" ", font);
  const maxW = CAPTION_MAX_W * fw;
  const lines: CaptionLine[] = [];
  let line: CaptionLine = { tokens: [], w: 0 };
  tokens.forEach((text, index) => {
    const w = measure(text, font);
    const advance = line.tokens.length ? space + w : w;
    if (line.tokens.length && line.w + advance > maxW) {
      lines.push(line);
      line = { tokens: [], w: 0 };
    }
    const x = line.tokens.length ? line.w + space : 0;
    line.tokens.push({ text, x, w, index });
    line.w = x + w;
  });
  lines.push(line);
  const padX = preset.band ? BAND_PAD_X * fontPx : 0;
  const padY = preset.band ? BAND_PAD_Y * fontPx : 0;
  const boxW = Math.max(...lines.map((l) => l.w)) + padX * 2;
  const boxH = lines.length * fontPx * LINE_HEIGHT + padY * 2;
  const cx = track.x !== undefined ? track.x * fw : fw / 2;
  const margin = CAPTION_MARGIN * fh;
  const cy =
    track.y !== undefined
      ? track.y * fh
      : track.position === "top"
        ? margin + boxH / 2
        : track.position === "center"
          ? fh / 2
          : fh - margin - boxH / 2;
  return {
    box: { x: cx - boxW / 2, y: cy - boxH / 2, w: boxW, h: boxH },
    lines,
    font,
    fontPx,
    preset,
    words,
  };
}

function drawCaption(ctx: CanvasRenderingContext2D, l: CaptionLayout, now: number): void {
  const { preset, fontPx, box, lines } = l;
  if (preset.band) {
    ctx.fillStyle = "rgba(0,0,0,0.6)";
    ctx.beginPath();
    ctx.roundRect(box.x, box.y, box.w, box.h, BAND_RADIUS * fontPx);
    ctx.fill();
  }
  ctx.font = l.font;
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  ctx.lineJoin = "round";
  ctx.miterLimit = 2;
  ctx.strokeStyle = "#000000";
  ctx.lineWidth = preset.outline * fontPx * 2;
  const padY = preset.band ? BAND_PAD_Y * fontPx : 0;
  lines.forEach((line, row) => {
    const left = box.x + (box.w - line.w) / 2;
    const y = box.y + padY + (row + 0.5) * fontPx * LINE_HEIGHT;
    for (const tok of line.tokens) {
      const word = l.words?.[tok.index];
      ctx.fillStyle = !l.words
        ? preset.colour
        : now >= (word?.start ?? 0)
          ? preset.colour
          : (preset.ahead ?? preset.colour);
      if (preset.outline) ctx.strokeText(tok.text, left + tok.x, y);
      ctx.fillText(tok.text, left + tok.x, y);
    }
  });
}

const lutOf = (grade: Grade | undefined, luts: Luts): Lut | null => (grade?.lut ? luts(grade.lut) : null);

/** Draw `img` at w x h into `canvas` with the grade's adjustments as a canvas
 * filter, then run the LUT over those adjusted pixels in place. Returns what
 * to draw: the canvas, or `img` itself when the canvas gives no 2D context. */
function gradeInto(
  canvas: HTMLCanvasElement,
  img: CanvasImageSource,
  w: number,
  h: number,
  grade: Grade | undefined,
  lut: Lut | null,
): CanvasImageSource {
  canvas.width = w;
  canvas.height = h;
  const c = canvas.getContext("2d");
  if (!c) return img;
  c.filter = gradeFilter(grade);
  c.drawImage(img, 0, 0, w, h);
  if (lut) applyLut(canvas, lut, grade?.intensity ?? GRADE_LIMITS.intensity.neutral);
  return canvas;
}

let gradeScratch: HTMLCanvasElement | null = null;

/** Draw the base video into `r` with its grade. Without a LUT the adjustments
 * are a filter on this one draw, reset before the overlays and captions. With
 * one, the picture is graded on a scratch canvas no larger than the source or
 * the drawn rect, so the LUT samples the adjusted pixels. */
function drawGraded(
  ctx: CanvasRenderingContext2D,
  img: CanvasImageSource,
  size: { w: number; h: number },
  r: Rect,
  grade: Grade | undefined,
  luts: Luts,
): void {
  const lut = lutOf(grade, luts);
  if (!lut) {
    if (grade) ctx.filter = gradeFilter(grade);
    ctx.drawImage(img, r.x, r.y, r.w, r.h);
    if (grade) ctx.filter = "none";
    return;
  }
  const w = Math.max(1, Math.round(Math.min(size.w, r.w)));
  const h = Math.max(1, Math.round(Math.min(size.h, r.h)));
  const graded = gradeInto((gradeScratch ??= document.createElement("canvas")), img, w, h, grade, lut);
  ctx.drawImage(graded, r.x, r.y, r.w, r.h);
}

// Compose the frame into the current transform, which the caller has set so
// that (0,0)-(fw,fh) is the export frame. `hidden` is a view option only - the
// preview passes the lanes the user hid, the export passes nothing. Only the
// base video is graded, overlays and captions keep their own colours.
export function drawFrame(
  ctx: CanvasRenderingContext2D,
  t: Timeline,
  now: number,
  sources: Sources,
  luts: Luts,
  hidden?: ReadonlySet<string>,
): void {
  const [fw, fh] = frameDims(t);
  ctx.fillStyle = "#000000";
  ctx.fillRect(0, 0, fw, fh);
  const base = activeVideo(t, now, hidden);
  const img = base && sources(base.id);
  const size = img && sizeOf(img);
  if (base && img && size) {
    const r = videoRect({ ...base, ...framingAt(base, now) }, size, fw, fh);
    drawGraded(ctx, img, size, r, gradeFor(t, base), luts);
  }
  for (const tr of visible(t, "overlay", hidden)) {
    for (const c of tr.clips) {
      if (!c.src || now < c.start || now >= c.end) continue;
      const card = sources(c.id);
      const cardSize = card && sizeOf(card);
      if (!card || !cardSize) continue;
      const r = overlayRect(c, cardSize, fw, fh);
      ctx.drawImage(card, r.x, r.y, r.w, r.h);
    }
  }
  const captions = visible(t, "captions", hidden)[0];
  const clip = captions?.clips.find((c) => now >= c.start && now < c.end);
  if (!captions || !clip) return;
  const layout = layoutCaption(captions, clip, fw, fh, (text, font) => {
    ctx.font = font;
    return ctx.measureText(text).width;
  });
  if (layout) drawCaption(ctx, layout, now);
}

let scratch: HTMLCanvasElement | null = null;

// The stage: the whole clip, with the export frame sharp and everything
// outside it blurred and dimmed. The blurred wings follow the clip's grade,
// so the frame's edge never shows a seam between graded and ungraded picture.
// Returns the frame's rect in canvas pixels so the caller can hit-test the
// caption against it.
export function drawPreview(
  ctx: CanvasRenderingContext2D,
  t: Timeline,
  now: number,
  sources: Sources,
  luts: Luts,
  w: number,
  h: number,
  hidden?: ReadonlySet<string>,
): Rect {
  const [fw, fh] = frameDims(t);
  ctx.clearRect(0, 0, w, h);
  const inset = containRect(fw, fh, w * STAGE_MARGIN, h * STAGE_MARGIN);
  const frame: Rect = {
    x: inset.x + (w * (1 - STAGE_MARGIN)) / 2,
    y: inset.y + (h * (1 - STAGE_MARGIN)) / 2,
    w: inset.w,
    h: inset.h,
  };
  const base = activeVideo(t, now, hidden);
  const img = base && sources(base.id);
  const size = img && sizeOf(img);
  if (base && img && size) {
    const v = videoRect({ ...base, ...framingAt(base, now) }, size, fw, fh);
    const on = {
      x: frame.x + (v.x * frame.w) / fw,
      y: frame.y + (v.y * frame.h) / fh,
      w: (v.w * frame.w) / fw,
      h: (v.h * frame.h) / fh,
    };
    const grade = gradeFor(t, base);
    const small = (scratch ??= document.createElement("canvas"));
    const smallH = Math.max(1, Math.round((BLUR_W * size.h) / size.w));
    const wings = gradeInto(small, img, BLUR_W, smallH, grade, lutOf(grade, luts));
    ctx.save();
    ctx.filter = `blur(${BLUR_PX}px)`;
    ctx.drawImage(wings, on.x, on.y, on.w, on.h);
    ctx.restore();
    ctx.fillStyle = `rgba(0,0,0,${WING_DIM})`;
    ctx.fillRect(on.x, on.y, on.w, on.h);
  }
  ctx.save();
  ctx.translate(frame.x, frame.y);
  ctx.scale(frame.w / fw, frame.h / fh);
  ctx.beginPath();
  ctx.rect(0, 0, fw, fh);
  ctx.clip();
  drawFrame(ctx, t, now, sources, luts, hidden);
  ctx.restore();
  ctx.strokeStyle = "rgba(255,255,255,0.5)";
  ctx.lineWidth = 1;
  ctx.strokeRect(frame.x + 0.5, frame.y + 0.5, frame.w - 1, frame.h - 1);
  return frame;
}
