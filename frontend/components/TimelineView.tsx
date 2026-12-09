import { useCallback, useEffect, useReducer, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  ChevronLeft,
  ChevronRight,
  Diamond,
  Download,
  Eye,
  EyeOff,
  FilePlus,
  Film,
  Image as ImageIcon,
  Layers,
  Loader2,
  Maximize2,
  Mic,
  Minimize2,
  Music,
  Palette,
  Pause,
  Play,
  Plus,
  RectangleHorizontal,
  RectangleVertical,
  Redo2,
  RefreshCw,
  Scissors,
  Sparkles,
  Square,
  Trash2,
  Type,
  Undo2,
  Volume2,
  VolumeX,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { api, type ProjectFile, type VoiceSample } from "@/lib/tauri";
import { cn } from "@/lib/utils";
import { safeAudioSrc, safeProjectLutSrc, safeProjectMediaSrc } from "@/lib/tools";
import {
  MAX_FRAME_SCALE,
  MIN_FRAME_SCALE,
  activeVideo,
  canvasFiltersSupported,
  clampCentre,
  clampScale,
  drawPreview,
  fitScale,
  layoutCaption,
  type Luts,
  type Rect,
} from "@/lib/render";
import { runExport } from "@/lib/export";
import { cachedLut, loadLut, lutError, lutSupported } from "@/lib/lut";
import {
  CAPTION_STYLES,
  DEFAULT_RESOLUTION,
  GRADE_LIMITS,
  RESOLUTIONS,
  SOURCE_AUDIO,
  addClip,
  addEmptyClip,
  addTrack,
  MAX_SPEED,
  MIN_SPEED,
  MAX_VOLUME,
  MIN_VOLUME,
  captionStyle,
  captionTrack,
  clearGrade,
  clearKeys,
  clipSample,
  gradeFor,
  gradeValue,
  lutPaths,
  setGrade,
  moveCaptions,
  clipLayout,
  draftCount,
  emptyTimeline,
  fmtBytes,
  fmtTime,
  frameAspect,
  frameClip,
  framingAt,
  frameDims,
  frameFps,
  hasChannel,
  isSpoken,
  keyAt,
  keyTimes,
  laneOrder,
  moveClip,
  moveKf,
  missingSrc,
  overlayCount,
  redoStabilize,
  removeKf,
  rulerStep,
  stabilizeDraftCount,
  setKf,
  setSpeed,
  snapPoints,
  snapTime,
  sourceTimeAt,
  speedAt,
  splitClip,
  toggleKf,
  trimClip,
  spokenCount,
  describeTimelineChange,
  parseTimeline,
  removeClip,
  resolveSrc,
  sampleColour,
  serializeTimeline,
  setClipSample,
  setClipText,
  setClipVolume,
  speakClip,
  videoSource,
  type Clip,
  type Grade,
  type GradeNumber,
  type SourceAudio,
  type SpeedEase,
  type Timeline,
  type Track,
  type TrackKind,
  type TransformProp,
} from "@/lib/timeline";
import { useDesktop } from "@/store";
import { useStatusActions } from "@/stores/status";
import { useActivity } from "@/stores/activity";
import { AudioPlayer } from "./AudioPlayer";
import { Thumbnails, Waveform } from "./ClipMedia";
import { Button } from "@/components/ui/button";
import { BACKEND_EVENTS } from "@/lib/events";
import { usePointerDrag } from "@/hooks/usePointerDrag";
import { useFileDrop } from "@/hooks/useFileDrop";

const SAVE_DEBOUNCE_MS = 600;
const RELOAD_DEBOUNCE_MS = 200;
const SYNC_TOLERANCE_S = 0.3;
const laneTarget = (trackId: string) => `lane:${trackId}`;

function clipSrc(dir: string, src: string): string | null {
  const path = resolveSrc(dir, src);
  return safeAudioSrc(path) ?? safeProjectMediaSrc(path);
}
const TRACK_LABEL: Record<Track["kind"], string> = {
  video: "Video",
  audio: "Audio",
  overlay: "Overlay",
  captions: "Captions",
};
const TRACK_SWATCH: Record<Track["kind"], string> = {
  video: "bg-sky-500",
  audio: "bg-emerald-500",
  overlay: "bg-fuchsia-500",
  captions: "bg-zinc-400",
};
const TRACK_ICON: Record<Track["kind"], typeof Film> = { video: Film, audio: Music, overlay: Layers, captions: Type };
const AUDIO_ICON: Record<SourceAudio, typeof Mic> = { transcribe: Mic, mute: VolumeX, keep: Volume2 };
const frameSize = (t: Timeline) =>
  RESOLUTIONS.some((r) => r.value === t.resolution) ? t.resolution : DEFAULT_RESOLUTION;
const MIN_PPS = 2;
const MAX_PPS = 400;
const SNAP_PX = 8;
const DRAG_SLOP_PX = 3;
const CLIP_H = 48;
const ZOOM_STEP = 1.5;
const ZOOM_PIXELS = 700;
const ZOOM_SETTLE_MS = 400;
const asPercent = (scale: number) => Math.round(scale * 1000) / 10;
const ZOOM_BTN =
  "inline-flex h-5 min-w-5 items-center justify-center rounded text-zinc-400 hover:bg-white/10 hover:text-zinc-100";
const isEditable = (t: EventTarget | null) =>
  t instanceof HTMLElement &&
  (t.isContentEditable ||
    t instanceof HTMLInputElement ||
    t instanceof HTMLTextAreaElement ||
    t instanceof HTMLSelectElement);
const clipClass = (tr: Track, c: Clip, missing: boolean) =>
  missing
    ? "border-red-400/70 bg-red-900/80"
    : tr.kind === "video"
      ? "border-sky-400/60 bg-sky-700/80"
      : tr.kind === "overlay"
        ? "border-fuchsia-400/60 bg-fuchsia-700/80"
        : tr.kind === "captions"
          ? "border-zinc-300/50 bg-zinc-600/85"
          : !isSpoken(c)
            ? "border-emerald-400/60 bg-emerald-700/80"
            : c.status === "draft"
              ? "border-amber-300/70 bg-amber-600/85"
              : "border-violet-400/60 bg-violet-700/85";

const FALLBACK_CLIP_S = 5;
const VIDEO_EXT = /\.(?:mp4|mov|m4v|webm)$/i;
const IMAGE_EXT = /\.(?:png|jpe?g|webp|gif)$/i;
const LUT_EXT = /\.cube$/i;
const MEDIA_EXT = /\.(?:mp4|mov|m4v|webm|mp3|wav|m4a|aac|ogg|flac|png|jpe?g|webp|gif|cube)$/i;
const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path;

type GradeSlider = { key: GradeNumber; label: string; scale: number; unit: string };
const GRADE_SLIDERS: GradeSlider[] = [
  { key: "brightness", label: "Brightness", scale: 100, unit: "%" },
  { key: "contrast", label: "Contrast", scale: 100, unit: "%" },
  { key: "saturation", label: "Saturation", scale: 100, unit: "%" },
  { key: "hue", label: "Hue", scale: 1, unit: "°" },
];
const INTENSITY_SLIDER: GradeSlider = { key: "intensity", label: "LUT intensity", scale: 100, unit: "%" };

const DEFAULT_TIMELINE = "main.timeline.json";

function VoiceSelect({
  label,
  title,
  samples,
  value,
  onChange,
  className,
}: {
  label: string;
  title: string;
  samples: VoiceSample[];
  value?: string;
  onChange: (sample?: string) => void;
  className: string;
}) {
  const known = samples.some((v) => v.name === value);
  return (
    <select
      aria-label={label}
      title={title}
      value={known ? value : ""}
      onChange={(e) => onChange(e.target.value || undefined)}
      className={className}
    >
      <option value="">{value && !known ? `Voice: ${value}` : "Voice: agent picks"}</option>
      {samples.map((v) => (
        <option key={v.name} value={v.name}>
          Voice: {v.name}
        </option>
      ))}
    </select>
  );
}

function TrackIcon({ kind }: { kind: TrackKind }) {
  const Icon = TRACK_ICON[kind];
  return <Icon size={11} className="shrink-0 text-zinc-500" />;
}

function sourceAudioInstruction(mode: SourceAudio): string {
  switch (mode) {
    case "transcribe":
      return "The recording already has me talking: write down what I say, rewrite each part into cleaner text that keeps the meaning and timing, use my speech from the recording as the voice sample unless a library sample is chosen, and replace the original audio with the cloned voice.";
    case "mute":
      return "Ignore and drop the recording's own audio.";
    case "keep":
      return "Keep the recording's own audio mixed under my voice.";
  }
}

const RESTABILIZE_DRAFTS =
  "Render the draft stabilised video clips again with Gyroflow from their stabilize source, with each clip's stabilize preset as it is now.";

// Editable view of <stem>.timeline.json for the current content project:
// video stage, one lane per track with clips positioned by time, a media
// pool of the project's video, audio and image files, and an inspector for
// the selected voice clip. With no timeline yet it shows empty video and audio
// lanes; the user layers tracks or asks the agent to arrange the media.
// Edits mark clips draft and are debounced to disk.
export function TimelineView() {
  const { logActivity } = useActivity();
  const { setError } = useStatusActions();
  const { currentProject: project, promptProject, runningIds } = useDesktop();
  const [dir, setDir] = useState("");
  const [names, setNames] = useState<string[]>([]);
  const [name, setName] = useState("");
  const [timeline, setTimeline] = useState<Timeline | null>(null);
  const [loadError, setLoadError] = useState("");
  const [selected, setSelected] = useState<{ track: string; clip: string } | null>(null);
  const [selectedKf, setSelectedKf] = useState<{ clip: string; t: number } | null>(null);
  const [exporting, setExporting] = useState(false);
  const [time, setTime] = useState(0);
  const [media, setMedia] = useState<ProjectFile[]>([]);
  const [samples, setSamples] = useState<VoiceSample[]>([]);
  const [durations, setDurations] = useState<Record<string, number>>({});
  const dirtyRef = useRef(false);
  const editingRef = useRef(false);
  const [gestureSeq, setGestureSeq] = useState(0);
  const redoStack = useRef<{ redoTo: string; base: string }[]>([]);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const savedRef = useRef({ name: "", data: "" });
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const dragClipRef = useRef<{
    kind: "move" | "start" | "end";
    track: string;
    clip: Clip;
    x0: number;
    pps: number;
    moved: boolean;
  } | null>(null);
  const dragKfRef = useRef<{
    track: string;
    clip: string;
    from: number;
    to: number;
    startAbs: number;
    x0: number;
    base: Timeline;
    moved: boolean;
  } | null>(null);
  const scrubRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [laneWidth, setLaneWidth] = useState(0);
  const [zoom, setZoom] = useState<number | null>(null);
  const draggedFile = useRef<string | null>(null);
  const drag = usePointerDrag<string>((file, target, point) => dropOnLane(file, target, point.x));
  const poolDrop = useFileDrop<HTMLDivElement>((paths) => importFiles(paths));
  const [importing, setImporting] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [hiddenLanes, setHiddenLanes] = useState<Set<string>>(new Set());
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [gradeTimeline, setGradeTimeline] = useState(false);
  const timeRef = useRef(0);
  const setTimeAt = (t: number) => {
    timeRef.current = t;
    setTime(t);
  };
  const mediaRefs = useRef(new Map<string, HTMLMediaElement>());
  const audioCtx = useRef<AudioContext | null>(null);
  const gains = useRef(new WeakMap<HTMLMediaElement, GainNode>());
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stageObserver = useRef<ResizeObserver | null>(null);
  const frameRef = useRef<Rect | null>(null);
  const grabRef = useRef<HTMLSpanElement>(null);
  const grab = useRef<{ dx: number; dy: number } | null>(null);
  const pan = useRef<{ x: number; y: number; cx: number; cy: number } | null>(null);
  const zoomGesture = useRef<{ base: number; factor: number; timer: ReturnType<typeof setTimeout> } | null>(null);
  const onWheel = useRef<(e: WheelEvent) => void>(() => {});
  const wheelListener = useRef<((e: WheelEvent) => void) | null>(null);
  const [progress, setProgress] = useState<{ pct: number; frame: number; frames: number } | null>(null);
  const shownPct = useRef(-1);
  const abort = useRef<AbortController | null>(null);
  const captionTr = timeline ? captionTrack(timeline) : undefined;
  const captions = captionTr && !hiddenLanes.has(captionTr.id) ? captionTr : undefined;
  const activeCaption = captions?.clips.find((c) => time >= c.start && time < c.end);
  const pool = new Set(media.map((f) => f.name));
  const lutUrl = (path: string) => (missingSrc(path, pool) ? null : safeProjectLutSrc(resolveSrc(dir, path)));
  const luts: Luts = (path) => {
    const url = lutUrl(path);
    return url ? cachedLut(url) : null;
  };
  const lutUrls = timeline ? lutPaths(timeline).flatMap((p) => lutUrl(p) ?? []) : [];
  const lutKey = lutUrls.join("\n");
  useEffect(() => {
    for (const url of lutKey ? lutKey.split("\n") : []) void loadLut(url).then(bump);
  }, [lutKey]);

  const attachGain = (el: HTMLMediaElement) => {
    if (gains.current.has(el)) return;
    try {
      audioCtx.current ??= new AudioContext();
      const gain = audioCtx.current.createGain();
      audioCtx.current.createMediaElementSource(el).connect(gain).connect(audioCtx.current.destination);
      gains.current.set(el, gain);
      el.volume = 1;
    } catch {
      return;
    }
  };

  const syncMedia = (t: number, playing: boolean) => {
    if (!timeline) return;
    if (playing && audioCtx.current?.state === "suspended") void audioCtx.current.resume();
    for (const tr of timeline.tracks) {
      const lane = !hiddenLanes.has(tr.id);
      for (const c of tr.clips) {
        const el = mediaRefs.current.get(c.id);
        if (!el) continue;
        const src = sourceTimeAt(c, t);
        const inside = lane && t >= c.start && t < c.end && (!Number.isFinite(el.duration) || src < el.duration);
        if (tr.kind === "audio") {
          const level = lane ? Math.max(0, (tr.gain ?? 1) * (c.volume ?? 1)) : 0;
          if (level > 1) attachGain(el);
          const gain = gains.current.get(el);
          if (gain) gain.gain.value = level;
          else el.volume = Math.min(1, level);
        }
        if (tr.kind === "video") {
          const rate = speedAt(c, t - c.start);
          if (el.playbackRate !== rate) el.playbackRate = rate;
        }
        if (inside && Math.abs(el.currentTime - src) > SYNC_TOLERANCE_S) el.currentTime = src;
        if (inside && playing) {
          if (el.paused) el.play().catch(() => {});
        } else if (!el.paused) {
          el.pause();
        }
      }
    }
  };

  const paint = (t: number) => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    const handle = grabRef.current;
    if (!canvas || !ctx || !timeline) return;
    const dpr = window.devicePixelRatio || 1;
    const box = canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(box.width * dpr));
    const h = Math.max(1, Math.round(box.height * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const drawn = drawPreview(
      ctx,
      timeline,
      t,
      (id) => (mediaRefs.current.get(id) ?? null) as CanvasImageSource | null,
      luts,
      w,
      h,
      hiddenLanes,
    );
    const frame = { x: drawn.x / dpr, y: drawn.y / dpr, w: drawn.w / dpr, h: drawn.h / dpr };
    frameRef.current = frame;
    if (!handle) return;
    const [fw, fh] = frameDims(timeline);
    const laid =
      captions && activeCaption
        ? layoutCaption(captions, activeCaption, fw, fh, (text, font) => {
            ctx.font = font;
            return ctx.measureText(text).width;
          })
        : null;
    if (!laid) {
      handle.style.display = "none";
      return;
    }
    handle.style.display = "block";
    handle.style.left = `${frame.x + (laid.box.x * frame.w) / fw}px`;
    handle.style.top = `${frame.y + (laid.box.y * frame.h) / fh}px`;
    handle.style.width = `${(laid.box.w * frame.w) / fw}px`;
    handle.style.height = `${(laid.box.h * frame.h) / fh}px`;
  };

  const latest = useRef({ sync: syncMedia, duration: 0, paint });
  useEffect(() => {
    latest.current = { sync: syncMedia, duration: timeline?.duration ?? 0, paint };
  });
  useEffect(() => {
    paint(timeRef.current);
  });
  const attachCanvas = (el: HTMLCanvasElement | null) => {
    if (canvasRef.current && wheelListener.current) {
      canvasRef.current.removeEventListener("wheel", wheelListener.current);
    }
    stageObserver.current?.disconnect();
    canvasRef.current = el;
    wheelListener.current = null;
    if (!el) return;
    wheelListener.current = (e: WheelEvent) => onWheel.current(e);
    el.addEventListener("wheel", wheelListener.current, { passive: false });
    stageObserver.current = new ResizeObserver(() => latest.current.paint(timeRef.current));
    stageObserver.current.observe(el);
  };
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const t = timeRef.current + (now - last) / 1000;
      last = now;
      const { sync, duration } = latest.current;
      if (duration > 0 && t >= duration) {
        setTimeAt(duration);
        setPlaying(false);
        return;
      }
      setTimeAt(t);
      sync(t, true);
      latest.current.paint(t);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      latest.current.sync(timeRef.current, false);
    };
  }, [playing]);
  useEffect(() => {
    syncMedia(timeRef.current, playing);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timeline]);
  useEffect(() => {
    syncMedia(timeRef.current, playing);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hiddenLanes]);

  const load = useCallback(
    async (pick?: string) => {
      if (!project) return;
      try {
        const list = await api.listTimelines(project);
        setDir(list.dir);
        setNames(list.names);
        api
          .listProjectMedia(project)
          .then((files) => setMedia(files.filter((f) => MEDIA_EXT.test(f.name))))
          .catch(() => setMedia([]));
        const current = savedRef.current.name || name;
        const chosen =
          pick && list.names.includes(pick) ? pick : list.names.includes(current) ? current : (list.names[0] ?? "");
        setName(chosen);
        if (!chosen) {
          setTimeline(null);
          setCanUndo(false);
          return;
        }
        const raw = await api.readTimeline(project, chosen);
        if (chosen === savedRef.current.name && raw === savedRef.current.data) return;
        savedRef.current = { name: chosen, data: raw };
        setTimeline(parseTimeline(raw));
        api
          .contentCanUndo(project)
          .then(setCanUndo)
          .catch(() => {});
        setLoadError("");
      } catch (e) {
        setLoadError(String(e));
      }
    },
    [project, name],
  );

  useEffect(() => {
    savedRef.current = { name: "", data: "" };
    redoStack.current = [];
    setCanRedo(false);
    load();
    api
      .listVoiceSamples()
      .then(setSamples)
      .catch(() => setSamples([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project]);

  const running = runningIds.size;
  const prevRunning = useRef(running);
  useEffect(() => {
    if (project && running < prevRunning.current) {
      api
        .contentCanUndo(project)
        .then(setCanUndo)
        .catch(() => {});
    }
    prevRunning.current = running;
  }, [running, project]);

  useEffect(() => {
    if (!project) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    api.watchProject(project).catch(() => {});
    const unlisten = listen<string>(BACKEND_EVENTS.projectChanged, (e) => {
      if (e.payload !== project) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!dirtyRef.current) load();
      }, RELOAD_DEBOUNCE_MS);
    });
    return () => {
      clearTimeout(timer);
      unlisten.then((f) => f());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project]);

  useEffect(() => {
    if (!dirtyRef.current || editingRef.current || !timeline || !project || !name) return;
    const t = setTimeout(() => {
      const data = serializeTimeline(timeline);
      if (savedRef.current.name === name && data === savedRef.current.data) {
        dirtyRef.current = false;
        return;
      }
      const prevData = savedRef.current.name === name ? savedRef.current.data : "";
      savedRef.current = { name, data };
      const message = describeTimelineChange(prevData, data, name);
      api
        .writeTimeline(project, name, data)
        .then(() => {
          dirtyRef.current = false;
          return api.checkpointContentProject(project, message);
        })
        .then((undoable) => {
          redoStack.current = [];
          setCanRedo(false);
          setCanUndo(undoable);
        })
        .catch((e) => setError(String(e)));
    }, SAVE_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [timeline, project, name, setError, gestureSeq]);

  const update = (next: Timeline) => {
    dirtyRef.current = true;
    if (!name) setName(DEFAULT_TIMELINE);
    setTimeline(next);
  };

  const beginEdit = () => {
    editingRef.current = true;
  };
  const commitEdit = () => {
    editingRef.current = false;
    setGestureSeq((n) => n + 1);
  };
  const preview = (next: Timeline) => {
    dirtyRef.current = true;
    setTimeline(next);
  };

  const doUndo = useCallback(async () => {
    if (!project) return;
    try {
      const res = await api.undoContentProject(project);
      redoStack.current.push({ redoTo: res.popped, base: res.base });
      setCanRedo(true);
      setCanUndo(res.canUndo);
      dirtyRef.current = false;
      await load();
    } catch {
      /* nothing to undo */
    }
  }, [project, load]);

  const doRedo = useCallback(async () => {
    if (!project) return;
    const entry = redoStack.current.pop();
    setCanRedo(redoStack.current.length > 0);
    if (!entry) return;
    try {
      setCanUndo(await api.redoContentProject(project, entry.redoTo, entry.base));
      dirtyRef.current = false;
      await load();
    } catch {
      redoStack.current = [];
      setCanRedo(false);
    }
  }, [project, load]);

  const toggleLane = (id: string) =>
    setHiddenLanes((h) => {
      const next = new Set(h);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const seek = (t: number) => {
    setTimeAt(t);
    syncMedia(t, playing);
  };

  const exportVideo = () => {
    if (!name || !timeline) return;
    const fps = frameFps(timeline);
    setPlaying(false);
    setExporting(true);
    shownPct.current = -1;
    setProgress({ pct: 0, frame: 0, frames: 0 });
    logActivity(project, "Export video", "running");
    const controller = new AbortController();
    abort.current = controller;
    Promise.all(lutUrls.map(loadLut))
      .then(() =>
        runExport(
          project!,
          name,
          timeline,
          (id) => mediaRefs.current.get(id) ?? null,
          luts,
          (frame, frames) => {
            const pct = Math.round((frame / frames) * 100);
            if (pct === shownPct.current) return;
            shownPct.current = pct;
            setProgress({ pct, frame, frames });
            setTimeAt((frame - 1) / fps);
          },
          controller.signal,
        ),
      )
      .then((out) => {
        logActivity(project, "Export video", "done", out);
        return api.revealProjectFile(project!, out);
      })
      .catch((e) => {
        if (e instanceof Error && e.name === "AbortError") {
          logActivity(project, "Export video", "skipped", "cancelled");
          return;
        }
        logActivity(project, "Export video", "failed", String(e));
        setError(String(e));
      })
      .finally(() => {
        abort.current = null;
        setExporting(false);
        setProgress(null);
        syncMedia(timeRef.current, false);
        paint(timeRef.current);
      });
  };

  const togglePlay = useCallback(() => setPlaying((p) => !p), []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== "Space" || isEditable(e.target) || e.defaultPrevented) return;
      e.preventDefault();
      togglePlay();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [togglePlay]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.key !== "Backspace" && e.key !== "Delete") || isEditable(e.target) || !timeline) return;
      if (selectedKf) {
        e.preventDefault();
        const clip = timeline.tracks.flatMap((tr) => tr.clips).find((c) => c.id === selectedKf.clip);
        if (clip && keyTimes(clip).some((kt) => Math.abs(kt - selectedKf.t) < 1e-3)) {
          update(removeKf(timeline, selectedKf.clip, selectedKf.t));
        }
        setSelectedKf(null);
        return;
      }
      if (!selected) return;
      e.preventDefault();
      update(removeClip(timeline, selected.track, selected.clip));
      setSelected(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timeline, selected, selectedKf]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const key = e.key.toLowerCase();
      const redo = (e.shiftKey && key === "z") || (!e.shiftKey && key === "y");
      const undo = !e.shiftKey && key === "z";
      if (!(e.ctrlKey || e.metaKey) || (!redo && !undo) || isEditable(e.target) || e.defaultPrevented) return;
      e.preventDefault();
      void (redo ? doRedo : doUndo)();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  });

  const splitAtPlayhead = () => {
    if (!timeline) return;
    let next = timeline;
    for (const tr of timeline.tracks) {
      for (const c of tr.clips) next = splitClip(next, tr.id, c.id, time) ?? next;
    }
    if (next === timeline) return;
    update(next);
    const halved = next.tracks.find((tr) => tr.id === selected?.track)?.clips.find((c) => c.start === time);
    if (halved) setSelected({ track: selected!.track, clip: halved.id });
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const blade = (e.key === "b" || e.key === "B") && (e.ctrlKey || e.metaKey);
      if ((!blade && e.key !== "s" && e.key !== "S") || isEditable(e.target) || e.defaultPrevented) return;
      e.preventDefault();
      splitAtPlayhead();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  });

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setLaneWidth(el.clientWidth));
    ro.observe(el);
    setLaneWidth(el.clientWidth);
    return () => ro.disconnect();
  }, [project]);

  if (!project) return null;

  const shown = timeline ?? emptyTimeline();
  const source = timeline ? videoSource(timeline) : undefined;
  const clipsOf = (kind: TrackKind, resolve: (src: string) => string | null) =>
    (timeline?.tracks ?? [])
      .filter((tr) => tr.kind === kind)
      .flatMap((tr) => tr.clips)
      .flatMap((c) => (c.src ? [{ clip: c, src: resolve(c.src) }] : []))
      .filter((c): c is { clip: Clip; src: string } => !!c.src);
  const clipAudio = clipsOf("audio", (src) => (missingSrc(src, pool) ? null : clipSrc(dir, src)));
  const clipVideo = clipsOf("video", (src) =>
    missingSrc(src, pool) ? null : safeProjectMediaSrc(resolveSrc(dir, src)),
  );
  const clipOverlays = clipsOf("overlay", (src) =>
    missingSrc(src, pool) ? null : safeProjectMediaSrc(resolveSrc(dir, src)),
  );
  const playable = clipVideo.length > 0 || clipAudio.length > 0;
  const framed = timeline ? activeVideo(timeline, time, hiddenLanes) : null;
  const framedEl = framed ? mediaRefs.current.get(framed.id) : null;
  const framedSize =
    framedEl instanceof HTMLVideoElement && framedEl.videoWidth > 0
      ? { w: framedEl.videoWidth, h: framedEl.videoHeight }
      : null;
  const framedKeyed = !!framed && keyAt(framed, "scale", time - framed.start);
  const framedTrack = framed ? shown.tracks.find((t) => t.clips.some((x) => x.id === framed.id)) : undefined;
  const scaleOf = (c: Clip) => {
    const s = framingAt(c, time).scale;
    return clampScale(s && s > 0 ? s : 1);
  };
  const applyFraming = (t: Timeline, c: Clip, next: { x?: number; y?: number; scale?: number }): Timeline => {
    const local = time - c.start;
    let out = t;
    const stat: { x?: number; y?: number; scale?: number } = {};
    let anyStatic = false;
    for (const prop of ["scale", "x", "y"] as const) {
      if (!(prop in next)) continue;
      const v = next[prop];
      if (v !== undefined && hasChannel(c, prop)) out = setKf(out, c.id, prop, local, v);
      else {
        stat[prop] = v;
        anyStatic = true;
      }
    }
    return anyStatic ? frameClip(out, c.id, stat) : out;
  };
  const reframe = (next: { x?: number; y?: number; scale?: number }, live = false) =>
    framed && (live ? preview : update)(applyFraming(shown, framed, next));

  const gradeTarget = gradeTimeline ? undefined : framed?.id;
  const grading = framed ? (gradeTimeline ? shown.grade : gradeFor(shown, framed)) : undefined;
  const ownGrade = gradeTimeline ? shown.grade : framed?.grade;
  const lutFiles = media.map((f) => f.name).filter((n) => LUT_EXT.test(n));
  const regrade = (next: Grade, live = false) =>
    framed && (live ? preview : update)(setGrade(shown, gradeTarget, next));
  const lutProblem = (path: string): string | undefined => {
    if (missingSrc(path, pool)) return `${fileName(path)} is missing from the media pool - import it again to apply it`;
    if (!lutSupported()) return "This webview has no WebGL2 - the LUT is skipped in the preview and the export";
    const url = lutUrl(path);
    const error = url ? lutError(url) : "only a .cube inside the project can be read";
    return error && `${fileName(path)}: ${error}`;
  };
  const lutNote = grading?.lut ? lutProblem(grading.lut) : undefined;
  const gradeSlider = ({ key, label, scale, unit }: GradeSlider) => {
    const value = Math.round(gradeValue(grading, key) * scale);
    return (
      <label key={key} className="flex items-center gap-1.5">
        {label}
        <input
          type="range"
          aria-label={label}
          min={GRADE_LIMITS[key].min * scale}
          max={GRADE_LIMITS[key].max * scale}
          step={1}
          value={value}
          onFocus={beginEdit}
          onBlur={commitEdit}
          onPointerUp={commitEdit}
          onChange={(e) => regrade({ [key]: Number(e.target.value) / scale } as Grade, true)}
          className="h-1 w-20 accent-sky-400"
        />
        <span className="w-10 tabular-nums text-zinc-300">{`${value}${unit}`}</span>
      </label>
    );
  };

  const addKey = (trackId: string, c: Clip) => {
    const local = Math.max(0, Math.min(time - c.start, c.end - c.start));
    const f = framingAt(c, c.start + local);
    let next = setKf(shown, c.id, "scale", local, clampScale(f.scale && f.scale > 0 ? f.scale : 1));
    next = setKf(next, c.id, "x", local, f.x ?? 0.5);
    next = setKf(next, c.id, "y", local, f.y ?? 0.5);
    update(next);
    setSelected({ track: trackId, clip: c.id });
    setSelectedKf({ clip: c.id, t: local });
    seek(c.start + local);
  };

  const startPan = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!framed || e.button !== 0 || exporting) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const f = framingAt(framed, time);
    pan.current = { x: e.clientX, y: e.clientY, cx: f.x ?? 0.5, cy: f.y ?? 0.5 };
    beginEdit();
  };
  const movePan = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const held = pan.current;
    const frame = frameRef.current;
    if (!held || !frame) return;
    reframe(
      {
        x: clampCentre(held.cx + (e.clientX - held.x) / frame.w),
        y: clampCentre(held.cy + (e.clientY - held.y) / frame.h),
      },
      true,
    );
  };
  const endPan = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!pan.current) return;
    pan.current = null;
    e.currentTarget.releasePointerCapture(e.pointerId);
    commitEdit();
  };
  onWheel.current = (e: WheelEvent) => {
    if (!framed || exporting) return;
    e.preventDefault();
    const gesture = zoomGesture.current;
    if (gesture) clearTimeout(gesture.timer);
    else beginEdit();
    const base = gesture?.base ?? scaleOf(framed);
    const factor = (gesture?.factor ?? 1) * Math.exp(-e.deltaY / ZOOM_PIXELS);
    const timer = setTimeout(() => {
      zoomGesture.current = null;
      commitEdit();
    }, ZOOM_SETTLE_MS);
    zoomGesture.current = { base, factor, timer };
    reframe({ scale: clampScale(base * factor) }, true);
  };
  const duration = shown.duration;
  const track = timeline && selected ? timeline.tracks.find((t) => t.id === selected.track) : undefined;
  const clip = track?.clips.find((c) => c.id === selected?.clip);
  const drafts = timeline ? draftCount(timeline) : 0;
  const hasVoice = timeline ? spokenCount(timeline) : 0;
  const stabilizeDrafts = timeline ? stabilizeDraftCount(timeline) : 0;
  const redoesDrafts = hasVoice > 0 || drafts > 0;
  const overlays = timeline ? overlayCount(timeline) : 0;
  const videoCount = timeline
    ? timeline.tracks.filter((tr) => tr.kind === "video").flatMap((tr) => tr.clips.filter((c) => c.src)).length
    : 0;

  const fitPps = duration > 0 ? Math.max(MIN_PPS, (laneWidth - 24) / duration) : 40;
  const pps = dragClipRef.current?.pps ?? zoom ?? fitPps;
  const contentWidth = Math.max(laneWidth, duration * pps + 24);
  const step = rulerStep(pps);
  const ticks = Array.from({ length: Math.floor(duration / step) + 1 }, (_, i) => i * step);
  const timeAt = (clientX: number) => {
    const el = scrollRef.current;
    if (!el) return 0;
    const t = (el.scrollLeft + clientX - el.getBoundingClientRect().left) / pps;
    return Math.max(0, Math.min(duration, t));
  };
  const zoomBy = (factor: number, aroundX?: number) => {
    const el = scrollRef.current;
    const next = Math.min(MAX_PPS, Math.max(MIN_PPS, pps * factor));
    if (el && aroundX !== undefined) {
      const t = (el.scrollLeft + aroundX) / pps;
      requestAnimationFrame(() => {
        el.scrollLeft = t * next - aroundX;
      });
    }
    setZoom(next);
  };
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      zoomBy(e.deltaY < 0 ? 1.15 : 1 / 1.15, e.clientX - el.getBoundingClientRect().left);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  });

  const beginDrag = (e: ReactPointerEvent<HTMLElement>, kind: "move" | "start" | "end", tr: Track, c: Clip) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    setSelected({ track: tr.id, clip: c.id });
    setSelectedKf(null);
    dragClipRef.current = { kind, track: tr.id, clip: c, x0: e.clientX, pps, moved: false };
    beginEdit();
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const dragTo = (e: ReactPointerEvent<HTMLElement>, c: Clip) => {
    const d = dragClipRef.current;
    if (!d || d.clip.id !== c.id) return;
    if (!d.moved && Math.abs(e.clientX - d.x0) < DRAG_SLOP_PX) return;
    d.moved = true;
    const dx = (e.clientX - d.x0) / pps;
    const tol = SNAP_PX / pps;
    const points = snapPoints(shown, c.id, time);
    if (d.kind === "move") {
      const len = d.clip.end - d.clip.start;
      const start = snapTime(d.clip.start + dx, points, tol);
      const end = snapTime(d.clip.end + dx, points, tol);
      preview(moveClip(shown, d.track, c.id, start !== d.clip.start + dx ? start : end - len));
      return;
    }
    const base = d.kind === "start" ? d.clip.start : d.clip.end;
    const el = mediaRefs.current.get(c.id);
    const sourceLength = el && Number.isFinite(el.duration) && el.duration > 0 ? el.duration : undefined;
    preview(trimClip(shown, d.track, c.id, d.kind, snapTime(base + dx, points, tol), sourceLength));
  };
  const endDrag = () => {
    if (!dragClipRef.current) return;
    dragClipRef.current = null;
    commitEdit();
    bump();
  };

  const beginKfDrag = (e: ReactPointerEvent<HTMLElement>, tr: Track, c: Clip, kfT: number) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    setSelected({ track: tr.id, clip: c.id });
    setSelectedKf({ clip: c.id, t: kfT });
    dragKfRef.current = {
      track: tr.id,
      clip: c.id,
      from: kfT,
      to: kfT,
      startAbs: c.start,
      x0: e.clientX,
      base: shown,
      moved: false,
    };
    beginEdit();
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const kfDragTo = (e: ReactPointerEvent<HTMLElement>) => {
    const d = dragKfRef.current;
    if (!d) return;
    if (!d.moved && Math.abs(e.clientX - d.x0) < DRAG_SLOP_PX) return;
    d.moved = true;
    d.to = d.from + (e.clientX - d.x0) / pps;
    preview(moveKf(d.base, d.clip, d.from, d.to));
  };
  const endKfDrag = (e: ReactPointerEvent<HTMLElement>) => {
    const d = dragKfRef.current;
    if (!d) return;
    dragKfRef.current = null;
    e.currentTarget.releasePointerCapture(e.pointerId);
    const clip = shown.tracks.flatMap((t) => t.clips).find((c) => c.id === d.clip);
    const at = Math.max(0, Math.min(d.moved ? d.to : d.from, clip ? clip.end - clip.start : d.from));
    setSelectedKf({ clip: d.clip, t: at });
    seek(d.startAbs + at);
    commitEdit();
    bump();
  };

  const generate = () => {
    const mode = timeline?.source_audio ?? "mute";
    const voice = `Use the voice sample each clip names, and ask me only about clips that name none. ${sourceAudioInstruction(mode)}`;
    const prompt = redoesDrafts
      ? [`Redo the draft clips in ${name}.`, hasVoice > 0 && voice, stabilizeDrafts > 0 && RESTABILIZE_DRAFTS]
          .filter(Boolean)
          .join(" ")
      : `Add my cloned voice to ${source ?? "the video in this project"}: write ${name || "<stem>.timeline.json"} and make the audio for every clip. ${sourceAudioInstruction(mode)}`;
    promptProject(project, prompt).catch((e) => setError(String(e)));
  };

  const addLaneClip = (tr: Track) => {
    const before = new Set(tr.clips.map((c) => c.id));
    const next = addEmptyClip(shown, tr.id, time);
    update(next);
    const fresh = next.tracks.find((t) => t.id === tr.id)?.clips.find((c) => !before.has(c.id));
    if (fresh) setSelected({ track: tr.id, clip: fresh.id });
  };

  const dropRedo = () => {
    redoStack.current = [];
    setCanRedo(false);
  };

  const captionize = () => {
    const style = captionStyle(captionTrack(shown)?.style);
    const prompt = `Add captions to ${name || DEFAULT_TIMELINE} in the "${style}" style: write a captions track following the captions rules in the skill, and leave every other track alone.`;
    dropRedo();
    promptProject(project, prompt).catch((e) => setError(String(e)));
  };

  const saveDraftAndAsk = (next: Timeline, prompt: string) => {
    dropRedo();
    dirtyRef.current = false;
    setTimeline(next);
    api
      .writeTimeline(project, name, serializeTimeline(next))
      .then(() => promptProject(project, prompt))
      .catch((e) => setError(String(e)));
  };

  const redoClip = (trackId: string, c: Clip) => {
    if (!timeline || !name) return;
    const track = timeline.tracks.find((tr) => tr.id === trackId);
    const sample = track && clipSample(track, c);
    const voice = sample ? `and the voice sample ${sample}` : "and ask me which voice sample to use first";
    saveDraftAndAsk(
      setClipText(timeline, trackId, c.id, c.text ?? ""),
      `Redo only the voice of clip ${c.id} in ${name}, using its current text ${voice}. Leave every other clip untouched.`,
    );
  };

  const restabilizeClip = (c: Clip) => {
    if (!timeline || !name) return;
    saveDraftAndAsk(
      redoStabilize(timeline, c.id),
      `Redo only the stabilisation of clip ${c.id} in ${name}: render it again with Gyroflow from its stabilize source, with its stabilize preset as it is now. Leave every other clip untouched.`,
    );
  };

  const speakCaption = (trackId: string, c: Clip) => {
    if (!timeline) return;
    update(speakClip(timeline, trackId, c.id));
    logActivity(project, "Draft voice clip", "done", 'use "Redo drafts" to voice it');
  };

  const importFiles = async (paths: string[]) => {
    const media = paths.filter((p) => MEDIA_EXT.test(p));
    const rejected = paths.filter((p) => !MEDIA_EXT.test(p)).map(fileName);
    if (rejected.length > 0) {
      setError(`Cannot use ${rejected.join(", ")}: the media pool takes video, audio, image and .cube LUT files`);
    }
    if (media.length === 0) return;
    setImporting(true);
    try {
      for (const path of media) {
        logActivity(project, "Import media", "running", fileName(path));
        await api.importProjectFile(project, path);
      }
      logActivity(project, "Import media", "done", `${media.length} file${media.length === 1 ? "" : "s"}`);
      await load();
    } catch (e) {
      logActivity(project, "Import media", "failed", String(e));
      setError(String(e));
    } finally {
      setImporting(false);
    }
  };

  const addRecording = () => {
    api
      .addProjectVideo(project)
      .then((added) => {
        if (added) load();
      })
      .catch((e) => setError(String(e)));
  };

  const removeMedia = (file: string) => {
    api
      .deleteProjectFile(project, file)
      .then(() => {
        setMedia((prev) => prev.filter((f) => f.name !== file));
        setSelectedFile((cur) => (cur === file ? null : cur));
        logActivity(project, "Delete media", "done", file);
      })
      .catch((e) => {
        logActivity(project, "Delete media", "failed", String(e));
        setError(String(e));
      });
  };

  const addVoiceTo = (video: string) => {
    const target =
      timeline && source === video && name
        ? name
        : `${video.replace(/^media\//, "").replace(VIDEO_EXT, "")}.timeline.json`;
    const prompt = `Add my cloned voice to ${video}: write ${target} and make the audio for every clip. Set "source_audio" yourself: "transcribe" only if the recording has speech that can be transcribed, otherwise "mute" and narrate what happens on screen from the keyframes. Never boost, filter or retry the audio.`;
    promptProject(project, prompt).catch((e) => setError(String(e)));
  };

  const laneAccepts = (tr: Track, file: string | null) => {
    if (!file || tr.kind === "captions" || LUT_EXT.test(file)) return false;
    const picture = VIDEO_EXT.test(file) || IMAGE_EXT.test(file);
    return picture ? tr.kind !== "audio" : tr.kind === "audio";
  };

  const dropOnLane = (file: string, target: string, clientX: number) => {
    const tr = shown.tracks.find((t) => laneTarget(t.id) === target);
    if (!tr || !laneAccepts(tr, file)) return;
    const at = duration > 0 ? timeAt(clientX) : 0;
    update(addClip(shown, tr.id, file, durations[file] ?? FALLBACK_CLIP_S, at));
  };

  return (
    <div id="timeline-view" className="flex min-w-0 flex-1 flex-col overflow-y-auto bg-background">
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2">
        {names.length > 1 ? (
          <select
            aria-label="Timeline"
            value={name}
            onChange={(e) => load(e.target.value)}
            className="h-8 rounded-md border border-input bg-transparent px-1 text-[0.85rem] font-semibold text-foreground"
          >
            {names.map((n) => (
              <option key={n} value={n}>
                {n.replace(/\.timeline\.json$/, "")}
              </option>
            ))}
          </select>
        ) : (
          <h2 className="truncate text-[0.95rem] font-semibold">
            {name ? name.replace(/\.timeline\.json$/, "") : project}
          </h2>
        )}
        {timeline && (
          <>
            <span className="font-mono text-[0.75rem] tabular-nums text-muted-foreground">
              {fmtTime(time)} / {fmtTime(duration)}
            </span>
            <button
              aria-label={playing ? "Pause" : "Play"}
              title="Play / pause (Space)"
              disabled={!playable}
              onClick={togglePlay}
              className="inline-flex size-7 items-center justify-center rounded-md text-foreground hover:bg-muted disabled:opacity-40"
            >
              {playing ? <Pause size={13} /> : <Play size={13} />}
            </button>
            {drafts > 0 && (
              <span className="rounded-full bg-amber-500/20 px-2 py-0.5 text-[0.7rem] font-medium text-amber-600 dark:text-amber-400">
                {drafts} draft{drafts === 1 ? "" : "s"}
              </span>
            )}
          </>
        )}
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {timeline && (
            <>
              <div
                role="group"
                aria-label="Frame size"
                title="The exported frame size: the recording is scaled to fit and padded, cards are placed in this frame"
                className="flex items-center gap-0.5 rounded-lg border border-input p-0.5"
              >
                {RESOLUTIONS.map((o) => {
                  const ratio = frameAspect({ resolution: o.value });
                  const Icon = ratio > 1 ? RectangleHorizontal : ratio < 1 ? RectangleVertical : Square;
                  const on = frameSize(timeline) === o.value;
                  return (
                    <Button
                      key={o.value}
                      size="icon-sm"
                      variant="ghost"
                      aria-pressed={on}
                      aria-label={o.label}
                      title={`Frame ${o.label}`}
                      className={on ? "ring-2 ring-primary" : "text-muted-foreground"}
                      onClick={() => update({ ...timeline, resolution: o.value })}
                    >
                      <Icon size={14} />
                    </Button>
                  );
                })}
              </div>
              <div
                role="group"
                aria-label="Recording audio"
                title="What happens to the recording's own soundtrack: the agent transcribes it and re-voices it with your clone, it is dropped, or it plays under the voice clips"
                className="flex items-center gap-0.5 rounded-lg border border-input p-0.5"
              >
                {SOURCE_AUDIO.map((o) => {
                  const Icon = AUDIO_ICON[o.value];
                  const on = (timeline.source_audio ?? "mute") === o.value;
                  return (
                    <Button
                      key={o.value}
                      size="icon-sm"
                      variant="ghost"
                      aria-pressed={on}
                      aria-label={o.label}
                      title={`Recording audio: ${o.label}`}
                      className={on ? "ring-2 ring-primary" : "text-muted-foreground"}
                      onClick={() => update({ ...timeline, source_audio: o.value })}
                    >
                      <Icon size={14} />
                    </Button>
                  );
                })}
              </div>
              <span className="mx-0.5 h-5 w-px bg-border" />
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Undo"
                title="Undo (Ctrl/Cmd+Z)"
                disabled={!canUndo}
                onClick={() => void doUndo()}
              >
                <Undo2 size={14} />
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Redo"
                title="Redo (Ctrl/Cmd+Shift+Z)"
                disabled={!canRedo}
                onClick={() => void doRedo()}
              >
                <Redo2 size={14} />
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Split"
                title="Split the clips under the playhead in two (S or Ctrl+B)"
                onClick={splitAtPlayhead}
              >
                <Scissors size={14} />
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Add captions"
                title="Ask for captions from the voice clips or the recording's transcript"
                onClick={captionize}
                disabled={running > 0}
              >
                <Type size={14} />
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={redoesDrafts ? "Redo drafts" : "Add voice"}
                title={redoesDrafts ? "Redo drafts" : "Add voice"}
                onClick={generate}
                disabled={running > 0}
              >
                <Sparkles size={14} />
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Export"
                title={exporting ? "Exporting..." : "Render the timeline to an MP4 with ffmpeg"}
                onClick={exportVideo}
                disabled={exporting || running > 0 || (hasVoice === 0 && overlays === 0 && videoCount === 0)}
              >
                {exporting ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
              </Button>
            </>
          )}
        </div>
      </div>

      <div className="flex flex-col gap-3 p-4">
        {loadError && <p className="text-[0.8rem] text-destructive">{loadError}</p>}

        <div className="relative flex h-[50vh] min-h-[200px] w-full items-center justify-center overflow-hidden rounded-lg bg-black">
          {timeline && (clipVideo.length > 0 || clipOverlays.length > 0 || captionTr) ? (
            <>
              <canvas
                ref={attachCanvas}
                onPointerDown={startPan}
                onPointerMove={movePan}
                onPointerUp={endPan}
                onPointerCancel={endPan}
                className={cn("absolute inset-0 size-full touch-none", framed && !exporting && "cursor-move")}
              />
              {clipVideo.map(({ clip: c, src }) => (
                <video
                  key={c.id}
                  crossOrigin="anonymous"
                  src={src}
                  muted={timeline.source_audio !== "keep"}
                  playsInline
                  preload="auto"
                  hidden
                  ref={(el) => {
                    if (el) mediaRefs.current.set(c.id, el);
                    else mediaRefs.current.delete(c.id);
                  }}
                  onLoadedMetadata={() => {
                    syncMedia(timeRef.current, playing);
                    paint(timeRef.current);
                    bump();
                  }}
                  onLoadedData={() => paint(timeRef.current)}
                  onSeeked={() => paint(timeRef.current)}
                />
              ))}
              {clipOverlays.map(({ clip: c, src }) => (
                <video
                  key={c.id}
                  crossOrigin="anonymous"
                  src={src}
                  muted
                  playsInline
                  preload="auto"
                  hidden
                  ref={(el) => {
                    if (el) mediaRefs.current.set(c.id, el);
                    else mediaRefs.current.delete(c.id);
                  }}
                  onLoadedMetadata={() => paint(timeRef.current)}
                  onLoadedData={() => paint(timeRef.current)}
                  onSeeked={() => paint(timeRef.current)}
                />
              ))}
              <span
                ref={grabRef}
                aria-label="Caption"
                title="Drag to place the captions, double-click to put them back"
                onPointerDown={(e) => {
                  const box = e.currentTarget.getBoundingClientRect();
                  grab.current = {
                    dx: e.clientX - (box.left + box.width / 2),
                    dy: e.clientY - (box.top + box.height / 2),
                  };
                  e.currentTarget.setPointerCapture(e.pointerId);
                  e.preventDefault();
                  beginEdit();
                }}
                onPointerMove={(e) => {
                  const held = grab.current;
                  const frame = frameRef.current;
                  const canvas = canvasRef.current;
                  if (!held || !frame || !canvas || !captions) return;
                  const box = canvas.getBoundingClientRect();
                  preview(
                    moveCaptions(
                      shown,
                      captions.id,
                      (e.clientX - held.dx - box.left - frame.x) / frame.w,
                      (e.clientY - held.dy - box.top - frame.y) / frame.h,
                    ),
                  );
                }}
                onPointerUp={(e) => {
                  grab.current = null;
                  e.currentTarget.releasePointerCapture(e.pointerId);
                  commitEdit();
                }}
                onPointerCancel={(e) => {
                  grab.current = null;
                  e.currentTarget.releasePointerCapture(e.pointerId);
                  commitEdit();
                }}
                onDoubleClick={() => captions && update(moveCaptions(shown, captions.id, undefined, undefined))}
                className="absolute cursor-move touch-none"
                style={{ display: "none" }}
              />
              {progress && (
                <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-black/70">
                  <p className="text-[0.8rem] font-medium text-zinc-100">{`Exporting ${progress.pct}%`}</p>
                  <div className="h-1.5 w-64 max-w-[70%] overflow-hidden rounded-full bg-white/15">
                    <div
                      className="h-full rounded-full bg-sky-400 transition-[width] duration-200 ease-out"
                      style={{ width: `${progress.pct}%` }}
                    />
                  </div>
                  <p className="text-[0.7rem] tabular-nums text-zinc-400">
                    {progress.frames ? `frame ${progress.frame} of ${progress.frames}` : "starting ffmpeg..."}
                  </p>
                  <Button size="sm" variant="secondary" onClick={() => abort.current?.abort()}>
                    Cancel
                  </Button>
                </div>
              )}
            </>
          ) : timeline && source ? (
            <p className="p-6 text-center text-[0.8rem] text-muted-foreground">
              Preview unavailable for {source} (only files under the default projects root can be previewed).
            </p>
          ) : (
            <p className="max-w-md p-6 text-center text-[0.8rem] text-muted-foreground">
              {media.length === 0
                ? "No media yet. Drop files on the media pool to start."
                : 'Nothing on the timeline yet. Ask the agent to arrange the media pool, e.g. "put intro.mp4 first, then demo.mov, with music.mp3 underneath".'}
            </p>
          )}
        </div>
        {framed && framedSize && (
          <div
            className="flex items-center justify-center gap-2 text-[0.7rem] text-muted-foreground"
            role="group"
            aria-label="Video framing"
          >
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label="Fit"
              title="Scale the whole recording to fit inside the export frame"
              onClick={() => reframe({ scale: fitScale(framedSize, ...frameDims(shown)), x: 0.5, y: 0.5 })}
            >
              <Minimize2 size={13} />
            </Button>
            <input
              type="range"
              aria-label="Video scale"
              title="Scale the recording in the export frame - arrow keys step it finely"
              min={MIN_FRAME_SCALE * 100}
              max={MAX_FRAME_SCALE * 100}
              step={0.5}
              value={asPercent(scaleOf(framed))}
              onFocus={beginEdit}
              onBlur={commitEdit}
              onPointerUp={commitEdit}
              onChange={(e) => reframe({ scale: Number(e.target.value) / 100 }, true)}
              className="h-1 w-56 accent-sky-400"
            />
            <span className="w-14 tabular-nums text-zinc-300">{`${asPercent(scaleOf(framed))}%`}</span>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label="Fill"
              title="Fill the export frame, cropping the recording"
              onClick={() => reframe({ scale: undefined, x: undefined, y: undefined })}
            >
              <Maximize2 size={13} />
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label="Add keyframe"
              title="Keyframe the framing here - scrub, change the zoom or position, and it animates between keyframes"
              onClick={() => framed && framedTrack && addKey(framedTrack.id, framed)}
              className={cn("ml-1", framedKeyed && "text-sky-400")}
            >
              <Diamond size={13} fill={framedKeyed ? "currentColor" : "none"} />
            </Button>
            <span className="ml-1 opacity-70">drag the video to move it</span>
          </div>
        )}
        {framed && (
          <div
            className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1.5 text-[0.7rem] text-muted-foreground"
            role="group"
            aria-label="Colour grade"
          >
            <Button
              size="sm"
              variant="ghost"
              aria-pressed={gradeTimeline}
              aria-label="Grade the whole timeline"
              title="Edit the grade every video clip starts from, instead of this clip's own"
              onClick={() => setGradeTimeline((on) => !on)}
              className={cn("h-6 px-2 text-[0.7rem]", gradeTimeline && "ring-2 ring-primary")}
            >
              Timeline
            </Button>
            {GRADE_SLIDERS.map(gradeSlider)}
            <select
              aria-label="LUT"
              title="A 3D .cube LUT from the media pool, applied after the adjustments above"
              value={grading?.lut ?? ""}
              onChange={(e) => regrade({ lut: e.target.value })}
              className="h-6 max-w-40 truncate rounded border border-input bg-transparent px-1 text-foreground"
            >
              <option value="">LUT: none</option>
              {lutFiles.map((f) => (
                <option key={f} value={f}>
                  LUT: {fileName(f)}
                </option>
              ))}
              {grading?.lut && !lutFiles.includes(grading.lut) && (
                <option value={grading.lut}>LUT: {fileName(grading.lut)}</option>
              )}
            </select>
            {grading?.lut && gradeSlider(INTENSITY_SLIDER)}
            <Button
              size="sm"
              variant="ghost"
              aria-label="Reset grade"
              title={gradeTimeline ? "Remove the timeline's grade" : "Remove this clip's own grade"}
              disabled={!ownGrade}
              onClick={() => update(clearGrade(shown, gradeTarget))}
              className="h-6 px-2 text-[0.7rem]"
            >
              Reset
            </Button>
            {lutNote && <span className="w-full text-center text-amber-500">{lutNote}</span>}
            {!canvasFiltersSupported() && (
              <span className="w-full text-center text-amber-500">
                This webview ignores canvas filters - brightness, contrast, saturation and hue do not show or export
              </span>
            )}
          </div>
        )}
        {clipAudio.map(({ clip: c, src }) => (
          <audio
            key={c.id}
            crossOrigin="anonymous"
            src={src}
            preload="auto"
            ref={(el) => {
              if (el) mediaRefs.current.set(c.id, el);
              else mediaRefs.current.delete(c.id);
            }}
          />
        ))}

        <div className="flex overflow-hidden rounded-md border border-zinc-800 bg-[#141416] text-zinc-200">
          <div className="flex w-40 shrink-0 flex-col border-r border-zinc-800 bg-[#1b1b1e]">
            <div className="flex h-7 items-center justify-end gap-0.5 border-b border-zinc-800 px-1">
              <button
                aria-label="Zoom out"
                title="Zoom out (⌘/Ctrl + wheel)"
                onClick={() => zoomBy(1 / ZOOM_STEP)}
                className={ZOOM_BTN}
              >
                <ZoomOut size={12} />
              </button>
              <button
                aria-label="Zoom in"
                title="Zoom in (⌘/Ctrl + wheel)"
                onClick={() => zoomBy(ZOOM_STEP)}
                className={ZOOM_BTN}
              >
                <ZoomIn size={12} />
              </button>
              <button
                aria-label="Zoom to fit"
                title="Zoom to fit"
                onClick={() => setZoom(null)}
                className={cn(ZOOM_BTN, "px-1 text-[0.62rem] font-medium")}
              >
                Fit
              </button>
            </div>
            {laneOrder(shown.tracks).map((tr) => (
              <div
                key={tr.id}
                className="flex h-14 items-center gap-1.5 border-b border-zinc-800/70 px-2 text-[0.72rem] font-medium"
              >
                <span className={cn("h-8 w-1 shrink-0 rounded-sm", TRACK_SWATCH[tr.kind])} />
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="truncate">
                    {TRACK_LABEL[tr.kind]} {tr.id.startsWith(tr.kind) ? tr.id.slice(tr.kind.length) : ""}
                  </span>
                  {tr.kind === "audio" && (tr.voice_sample || tr.clips.some(isSpoken)) && (
                    <VoiceSelect
                      label={`Voice sample for ${tr.id}`}
                      title="The voice sample this track's speech is cloned from (recorded in Settings > Voice samples)"
                      samples={samples}
                      value={tr.voice_sample}
                      onChange={(sample) =>
                        update({
                          ...shown,
                          tracks: shown.tracks.map((t) => (t.id === tr.id ? { ...t, voice_sample: sample } : t)),
                        })
                      }
                      className="h-5 w-full truncate rounded border border-zinc-700 bg-zinc-900 px-1 text-[0.65rem] font-normal text-zinc-300"
                    />
                  )}
                  {tr.kind === "captions" && (
                    <select
                      aria-label={`Caption style for ${tr.id}`}
                      title="The caption look: the preview and the burned-in export share these presets. Highlight and Karaoke need per-word timing from the agent"
                      value={captionStyle(tr.style)}
                      onChange={(e) =>
                        update({
                          ...shown,
                          tracks: shown.tracks.map((t) => (t.id === tr.id ? { ...t, style: e.target.value } : t)),
                        })
                      }
                      className="h-5 w-full truncate rounded border border-zinc-700 bg-zinc-900 px-1 text-[0.65rem] font-normal text-zinc-300"
                    >
                      {CAPTION_STYLES.map((s) => (
                        <option key={s.value} value={s.value}>
                          Captions: {s.label}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
                {(tr.kind === "audio" || tr.kind === "captions") && (
                  <button
                    aria-label={tr.kind === "captions" ? "Add caption" : "Add voice clip"}
                    title={
                      tr.kind === "captions"
                        ? "Add a caption at the playhead"
                        : "Add a clip at the playhead for the agent to voice"
                    }
                    onClick={() => addLaneClip(tr)}
                    className="shrink-0 rounded p-0.5 text-zinc-400 hover:bg-white/10 hover:text-zinc-100"
                  >
                    <Plus size={14} />
                  </button>
                )}
                <button
                  aria-label={`${hiddenLanes.has(tr.id) ? "Show" : "Hide"} ${tr.kind} lane ${tr.id}`}
                  title={hiddenLanes.has(tr.id) ? "Show this lane in the preview" : "Hide this lane from the preview"}
                  onClick={() => toggleLane(tr.id)}
                  className={cn(
                    "shrink-0 rounded p-0.5 hover:bg-white/10",
                    hiddenLanes.has(tr.id) ? "text-zinc-600 hover:text-zinc-300" : "text-zinc-400 hover:text-zinc-100",
                  )}
                >
                  {hiddenLanes.has(tr.id) ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
                <TrackIcon kind={tr.kind} />
              </div>
            ))}
            <div className="flex h-8 items-center gap-1 px-1.5">
              {(["video", "audio", "overlay"] as TrackKind[])
                .concat(shown.tracks.some((tr) => tr.kind === "captions") ? [] : (["captions"] as TrackKind[]))
                .map((k) => (
                  <button
                    key={k}
                    aria-label={`Add ${k} track`}
                    title={`Add ${k} track`}
                    onClick={() => update(addTrack(shown, k))}
                    className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[0.68rem] text-zinc-400 hover:bg-white/10 hover:text-zinc-100"
                  >
                    <Plus size={10} /> <TrackIcon kind={k} />
                  </button>
                ))}
            </div>
          </div>
          <div ref={scrollRef} className="relative min-w-0 flex-1 overflow-x-auto overflow-y-hidden">
            <div className="relative" style={{ width: contentWidth }}>
              <div
                role="slider"
                aria-label="Playhead"
                aria-valuemin={0}
                aria-valuemax={duration}
                aria-valuenow={time}
                className="relative h-7 cursor-ew-resize touch-none border-b border-zinc-800 bg-[#1b1b1e] font-mono text-[0.6rem] text-zinc-400 select-none"
                onPointerDown={(e) => {
                  if (e.button !== 0) return;
                  e.preventDefault();
                  scrubRef.current = true;
                  e.currentTarget.setPointerCapture(e.pointerId);
                  seek(timeAt(e.clientX));
                }}
                onPointerMove={(e) => scrubRef.current && seek(timeAt(e.clientX))}
                onPointerUp={() => {
                  scrubRef.current = false;
                }}
                onPointerCancel={() => {
                  scrubRef.current = false;
                }}
              >
                {ticks.map((t) => (
                  <span
                    key={t}
                    className="absolute bottom-0 h-3 border-l border-zinc-600 pl-1 leading-3"
                    style={{ left: t * pps }}
                  >
                    {fmtTime(t)}
                  </span>
                ))}
                {ticks.flatMap((t) =>
                  [1, 2, 3].map((k) => (
                    <span
                      key={`${t}-${k}`}
                      className="absolute bottom-0 h-1.5 border-l border-zinc-700"
                      style={{ left: (t + (step * k) / 4) * pps }}
                    />
                  )),
                )}
              </div>
              {laneOrder(shown.tracks).map((tr) => (
                <div
                  key={tr.id}
                  aria-label={`${TRACK_LABEL[tr.kind]} lane ${tr.id}`}
                  data-drop-target={laneTarget(tr.id)}
                  className={cn(
                    "relative h-14 border-b border-zinc-800/70",
                    drag.over === laneTarget(tr.id) &&
                      laneAccepts(tr, draggedFile.current) &&
                      "bg-primary/15 ring-1 ring-inset ring-primary",
                  )}
                >
                  {tr.clips.map((c) => {
                    const isSel = selected?.track === tr.id && selected.clip === c.id;
                    const layout = clipLayout(c, pps);
                    const missing = missingSrc(c.src, pool);
                    const mediaSrc =
                      c.src && !missing
                        ? tr.kind === "audio"
                          ? clipSrc(dir, c.src)
                          : safeProjectMediaSrc(resolveSrc(dir, c.src))
                        : null;
                    const sample = clipSample(tr, c);
                    const avatar = tr.kind === "video" ? c.avatar : undefined;
                    const stabilized = tr.kind === "video" ? c.stabilize : undefined;
                    const stripe = sample ?? avatar;
                    return (
                      <div key={c.id} className="group absolute top-1 bottom-1" style={layout}>
                        <button
                          title={[
                            c.text || c.src || c.id,
                            missing && "Missing from the media pool - import the file again to relink it",
                            sample && `Voice: ${sample}`,
                            avatar && `Avatar: ${avatar}`,
                            stabilized && `Stabilised from ${stabilized.source}`,
                          ]
                            .filter(Boolean)
                            .join("\n")}
                          aria-pressed={isSel}
                          onClick={() => setSelected({ track: tr.id, clip: c.id })}
                          onPointerDown={(e) => beginDrag(e, "move", tr, c)}
                          onPointerMove={(e) => dragTo(e, c)}
                          onPointerUp={endDrag}
                          onPointerCancel={endDrag}
                          className={cn(
                            "absolute inset-0 touch-none overflow-hidden rounded-[3px] border text-left text-[0.68rem] text-white/95 outline-none select-none cursor-grab active:cursor-grabbing",
                            clipClass(tr, c, missing),
                            isSel && "ring-2 ring-white",
                          )}
                        >
                          {mediaSrc &&
                            (tr.kind !== "audio" ? (
                              <Thumbnails
                                src={mediaSrc}
                                start={c.offset ?? 0}
                                length={c.end - c.start}
                                width={layout.width}
                                height={CLIP_H}
                              />
                            ) : (
                              <Waveform
                                src={mediaSrc}
                                offset={c.offset ?? 0}
                                length={c.end - c.start}
                                width={layout.width}
                                height={CLIP_H}
                              />
                            ))}
                          <span className="relative block truncate bg-black/35 px-1.5 leading-5">
                            {(avatar ? `${avatar}: ` : "") +
                              (c.text || c.src?.replace(/^media\//, "") || c.id) +
                              (missing ? " (missing)" : "") +
                              (stabilized ? " (stabilised)" : "")}
                          </span>
                          {stripe && (
                            <span
                              aria-hidden="true"
                              className="absolute inset-x-0 bottom-0 h-1"
                              style={{ background: sampleColour(stripe) }}
                            />
                          )}
                          <span
                            aria-hidden="true"
                            className="absolute inset-y-0 left-0 w-1.5 cursor-ew-resize hover:bg-white/40"
                            onPointerDown={(e) => beginDrag(e, "start", tr, c)}
                          />
                          <span
                            aria-hidden="true"
                            className="absolute inset-y-0 right-0 w-1.5 cursor-ew-resize hover:bg-white/40"
                            onPointerDown={(e) => beginDrag(e, "end", tr, c)}
                          />
                        </button>
                        {tr.kind === "video" && c.src && (
                          <button
                            aria-label={`Add voice to ${c.src}`}
                            title={
                              hasVoice ? "Redo the voice for this recording" : "Add my cloned voice to this recording"
                            }
                            disabled={running > 0}
                            onClick={() => addVoiceTo(c.src!)}
                            className="absolute top-1 right-1 z-10 hidden size-6 items-center justify-center rounded-md bg-primary text-primary-foreground shadow group-hover:flex hover:bg-primary-hover disabled:opacity-50"
                          >
                            <Sparkles size={13} />
                          </button>
                        )}
                        {isSel && tr.kind === "video" && (
                          <button
                            aria-label="Add keyframe"
                            title="Add a keyframe at the playhead - then drag it, or edit its values in the inspector below"
                            onPointerDown={(e) => e.stopPropagation()}
                            onClick={(e) => {
                              e.stopPropagation();
                              addKey(tr.id, c);
                            }}
                            className="absolute top-1 left-1 z-20 flex size-5 items-center justify-center rounded bg-black/60 text-amber-300 shadow hover:bg-black/80"
                          >
                            <Diamond size={12} />
                          </button>
                        )}
                        {isSel &&
                          tr.kind === "video" &&
                          keyTimes(c).map((kfT) => {
                            const picked = selectedKf?.clip === c.id && Math.abs(selectedKf.t - kfT) < 1e-3;
                            return (
                              <button
                                key={kfT}
                                aria-label={`Keyframe at ${fmtTime(c.start + kfT)}`}
                                aria-pressed={picked}
                                title="Drag to retime, click to select (Backspace deletes it)"
                                onPointerDown={(e) => beginKfDrag(e, tr, c, kfT)}
                                onPointerMove={kfDragTo}
                                onPointerUp={endKfDrag}
                                onPointerCancel={endKfDrag}
                                className={cn(
                                  "absolute bottom-0.5 z-20 -ml-[7px] size-3.5 rotate-45 cursor-grab touch-none rounded-[2px] border shadow active:cursor-grabbing",
                                  picked
                                    ? "border-white bg-sky-400 ring-2 ring-sky-300"
                                    : "border-zinc-900 bg-amber-300 hover:bg-amber-200",
                                )}
                                style={{ left: kfT * pps }}
                              />
                            );
                          })}
                      </div>
                    );
                  })}
                </div>
              ))}
              {duration > 0 && (
                <div className="pointer-events-none absolute top-0 bottom-0 z-10" style={{ left: time * pps }}>
                  <div className="absolute top-0 -ml-[5px] h-0 w-0 border-x-[5px] border-t-[7px] border-x-transparent border-t-red-500" />
                  <div className="absolute top-0 bottom-0 w-px bg-red-500" />
                </div>
              )}
            </div>
          </div>
        </div>

        {timeline && track && clip && track.kind === "video" && (
          <TransformPanel
            timeline={timeline}
            clip={clip}
            now={time}
            begin={beginEdit}
            live={preview}
            commit={update}
            end={commitEdit}
            seek={seek}
          />
        )}
        {timeline && track && clip && (
          <ClipEditor
            track={track}
            clip={clip}
            dir={dir}
            timeline={timeline}
            samples={samples}
            onChange={update}
            onType={preview}
            onTypeStart={beginEdit}
            onTypeEnd={commitEdit}
            onRedo={running > 0 ? undefined : () => redoClip(track.id, clip)}
            onRestabilize={running > 0 ? undefined : () => restabilizeClip(clip)}
            onSpeak={running > 0 ? undefined : () => speakCaption(track.id, clip)}
          />
        )}

        <div
          aria-label="Media pool"
          ref={poolDrop.ref}
          className={cn(
            "flex flex-col gap-1 rounded-lg border border-border bg-secondary/30 p-3",
            poolDrop.over && "border-dashed border-ring bg-primary/10",
          )}
        >
          <div className="flex items-center gap-2">
            <h3 className="text-[0.8rem] font-semibold" title="The project's media folder">
              Media pool
            </h3>
            <span className="text-[0.72rem] text-muted-foreground">
              {media.length} file{media.length === 1 ? "" : "s"}
            </span>
            <Button
              variant="outline"
              size="icon-sm"
              className="ml-auto"
              aria-label="Add recording"
              title="Add a recording to the pool"
              onClick={addRecording}
            >
              <FilePlus size={14} />
            </Button>
          </div>
          {importing && <p className="text-[0.78rem] text-muted-foreground">Importing...</p>}
          {media.length === 0 && !importing && (
            <p className="text-[0.78rem] text-muted-foreground">
              No media yet. Drop video, audio, image or .cube LUT files here, or add a recording. Files live in the
              project's media folder.
            </p>
          )}
          {media.map((f) => {
            const image = IMAGE_EXT.test(f.name);
            const video = VIDEO_EXT.test(f.name);
            const lut = LUT_EXT.test(f.name);
            const src = safeProjectMediaSrc(resolveSrc(dir, f.name));
            return (
              <div key={f.name} className="group flex flex-col gap-1">
                <div className="flex items-center gap-2 text-[0.8rem]">
                  <button
                    title={
                      lut
                        ? "A colour LUT - pick it in the grade controls under the preview"
                        : "Drag onto a lane, or click to select"
                    }
                    onPointerDown={(e) => {
                      if (lut) return;
                      draggedFile.current = f.name;
                      drag.start(e, f.name);
                    }}
                    onClick={() => setSelectedFile(f.name)}
                    className={cn(
                      "flex min-w-0 flex-1 items-center gap-2 rounded px-1.5 py-1 text-left hover:bg-primary/10",
                      selectedFile === f.name && "bg-primary/15",
                    )}
                  >
                    {lut ? (
                      <Palette size={13} className="shrink-0 text-fuchsia-500" />
                    ) : image ? (
                      <ImageIcon size={13} className="shrink-0 text-amber-500" />
                    ) : video ? (
                      <Film size={13} className="shrink-0 text-primary" />
                    ) : (
                      <Music size={13} className="shrink-0 text-emerald-500" />
                    )}
                    <span className="truncate">{f.name}</span>
                    <span className="ml-auto shrink-0 font-mono text-[0.7rem] tabular-nums text-muted-foreground">
                      {durations[f.name] !== undefined && `${fmtTime(durations[f.name])} · `}
                      {fmtBytes(f.size)}
                    </span>
                  </button>
                  {src &&
                    (image ? (
                      <img src={src} alt="" className="size-6 shrink-0 rounded object-cover" />
                    ) : (
                      <video
                        src={src}
                        preload="metadata"
                        className="hidden"
                        onLoadedMetadata={(e) => {
                          const d = e.currentTarget.duration;
                          setDurations((prev) => ({ ...prev, [f.name]: d }));
                        }}
                      />
                    ))}
                  <button
                    aria-label={`Delete ${f.name}`}
                    title={confirmDelete === f.name ? "Click again to delete" : "Remove this file from the project"}
                    onClick={() => {
                      if (confirmDelete !== f.name) {
                        setConfirmDelete(f.name);
                        return;
                      }
                      setConfirmDelete(null);
                      removeMedia(f.name);
                    }}
                    onMouseLeave={() => setConfirmDelete((cur) => (cur === f.name ? null : cur))}
                    className={cn(
                      "shrink-0 rounded p-1 opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
                      confirmDelete === f.name
                        ? "bg-destructive text-white opacity-100"
                        : "text-muted-foreground hover:text-destructive",
                    )}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
                {!video && !image && src && selectedFile === f.name && (
                  <AudioPlayer src={src} ariaLabel={f.name} path={resolveSrc(dir, f.name)} />
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

const TRANSFORM_ROWS: { prop: TransformProp; label: string; aria: string; unit: string }[] = [
  { prop: "scale", label: "Scale", aria: "Scale", unit: "%" },
  { prop: "x", label: "Pos X", aria: "Position X", unit: "" },
  { prop: "y", label: "Pos Y", aria: "Position Y", unit: "" },
];

// A number field that shows the value sampled at the playhead but leaves what
// the user is typing alone until they blur, so it never fights mid-keystroke.
function NumberField({
  value,
  aria,
  min,
  max,
  step,
  disabled,
  begin,
  change,
  end,
}: {
  value: number;
  aria: string;
  min: number;
  max: number;
  step: number;
  disabled: boolean;
  begin: () => void;
  change: (v: number) => void;
  end: () => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  return (
    <input
      type="number"
      aria-label={aria}
      value={editing ?? String(value)}
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      onFocus={() => {
        setEditing(String(value));
        begin();
      }}
      onChange={(e) => {
        setEditing(e.target.value);
        const n = Number(e.target.value);
        if (e.target.value !== "" && Number.isFinite(n)) change(n);
      }}
      onBlur={() => {
        setEditing(null);
        end();
      }}
      className="h-6 w-16 rounded border border-input bg-transparent px-1.5 text-right text-foreground tabular-nums outline-none focus-visible:border-ring disabled:opacity-40"
    />
  );
}

// The transform inspector for a video clip: Scale / X / Y each show the value
// sampled at the playhead, with a keyframe diamond that animates the property -
// editing an animated one writes a key at the playhead, a still one the static
// field. The header arrows jump between the clip's keys. Speed sits below as a
// per-clip value plus a constant/ease-in-out choice (it resizes the clip, so it
// is not a keyframe channel).
function TransformPanel({
  timeline,
  clip,
  now,
  begin,
  live,
  commit,
  end,
  seek,
}: {
  timeline: Timeline;
  clip: Clip;
  now: number;
  begin: () => void;
  live: (t: Timeline) => void;
  commit: (t: Timeline) => void;
  end: () => void;
  seek: (t: number) => void;
}) {
  const local = now - clip.start;
  const inside = now >= clip.start && now < clip.end;
  const f = framingAt(clip, now);
  const shown: Record<TransformProp, number> = {
    scale: asPercent(clampScale(f.scale && f.scale > 0 ? f.scale : 1)),
    x: Math.round((f.x ?? 0.5) * 1000) / 1000,
    y: Math.round((f.y ?? 0.5) * 1000) / 1000,
  };
  const bounds: Record<TransformProp, { min: number; max: number; step: number }> = {
    scale: { min: MIN_FRAME_SCALE * 100, max: MAX_FRAME_SCALE * 100, step: 0.5 },
    x: { min: 0, max: 1, step: 0.001 },
    y: { min: 0, max: 1, step: 0.001 },
  };
  const edit = (prop: TransformProp, raw: number) => {
    const v = prop === "scale" ? raw / 100 : raw;
    if (hasChannel(clip, prop)) live(setKf(timeline, clip.id, prop, local, v));
    else live(frameClip(timeline, clip.id, prop === "scale" ? { scale: v } : prop === "x" ? { x: v } : { y: v }));
  };
  const times = keyTimes(clip).map((t) => clip.start + t);
  const prev = [...times].reverse().find((t) => t < now - 1e-3);
  const nextKey = times.find((t) => t > now + 1e-3);
  return (
    <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-secondary/40 p-3 text-[0.75rem]">
      <div className="flex items-center gap-2 text-muted-foreground">
        <span className="font-medium text-foreground">Transform</span>
        <span className="ml-auto flex items-center gap-1">
          {keyTimes(clip).length > 0 && (
            <button
              aria-label="Clear all keyframes"
              title="Remove every keyframe on this clip"
              onClick={() => commit(clearKeys(timeline, clip.id))}
              className={cn(ZOOM_BTN, "mr-1 w-auto px-1.5 text-zinc-400 hover:text-destructive")}
            >
              Reset
            </button>
          )}
          <button
            aria-label="Previous keyframe"
            title="Jump to the previous keyframe"
            disabled={prev === undefined}
            onClick={() => prev !== undefined && seek(prev)}
            className={cn(ZOOM_BTN, "disabled:opacity-30")}
          >
            <ChevronLeft size={14} />
          </button>
          <button
            aria-label="Next keyframe"
            title="Jump to the next keyframe"
            disabled={nextKey === undefined}
            onClick={() => nextKey !== undefined && seek(nextKey)}
            className={cn(ZOOM_BTN, "disabled:opacity-30")}
          >
            <ChevronRight size={14} />
          </button>
        </span>
      </div>
      {TRANSFORM_ROWS.map(({ prop, label, aria, unit }) => {
        const animated = hasChannel(clip, prop);
        const on = keyAt(clip, prop, local);
        return (
          <div key={prop} className="flex items-center gap-2">
            <span className="w-12 text-muted-foreground">{label}</span>
            <NumberField
              value={shown[prop]}
              aria={aria}
              min={bounds[prop].min}
              max={bounds[prop].max}
              step={bounds[prop].step}
              disabled={!inside}
              begin={begin}
              change={(v) => edit(prop, v)}
              end={end}
            />
            <span className="w-3 text-muted-foreground">{unit}</span>
            <span className="ml-auto flex items-center gap-0.5">
              <button
                aria-label={`Keyframe ${prop}`}
                title={
                  animated ? (on ? "Remove the keyframe here" : "Add a keyframe here") : "Animate this with keyframes"
                }
                disabled={!inside}
                onClick={() => commit(toggleKf(timeline, clip.id, prop, local))}
                className={cn(
                  ZOOM_BTN,
                  "disabled:opacity-30",
                  on ? "text-sky-400" : animated ? "text-zinc-200" : "text-zinc-500",
                )}
              >
                <Diamond size={13} fill={on ? "currentColor" : "none"} />
              </button>
              <button
                aria-label={`Clear ${prop} keyframes`}
                title="Remove all keyframes for this property"
                onClick={() => commit(clearKeys(timeline, clip.id, prop))}
                className={cn(ZOOM_BTN, "text-zinc-500 hover:text-destructive", !animated && "invisible")}
              >
                <X size={12} />
              </button>
            </span>
          </div>
        );
      })}
      <div className="flex items-center gap-2 border-t border-border/60 pt-1.5">
        <span className="w-12 text-muted-foreground">Speed</span>
        <NumberField
          value={Math.round((clip.speed ?? 1) * 100) / 100}
          aria="Speed"
          min={MIN_SPEED}
          max={MAX_SPEED}
          step={0.05}
          disabled={false}
          begin={begin}
          change={(v) => live(setSpeed(timeline, clip.id, v, clip.speed_ease))}
          end={end}
        />
        <span className="w-3 text-muted-foreground">×</span>
        <select
          aria-label="Speed easing"
          title="Constant speed, or ease in and out to the target"
          value={clip.speed_ease === "easeInOut" ? "easeInOut" : "constant"}
          onChange={(e) => commit(setSpeed(timeline, clip.id, clip.speed ?? 1, e.target.value as SpeedEase))}
          className="ml-auto h-6 rounded border border-input bg-transparent px-1 text-foreground outline-none focus-visible:border-ring"
        >
          <option value="constant">Constant</option>
          <option value="easeInOut">Ease in-out</option>
        </select>
      </div>
      {!inside && <span className="text-muted-foreground">Move the playhead over the clip to keyframe it.</span>}
    </div>
  );
}

function ClipEditor({
  track,
  clip,
  dir,
  timeline,
  samples,
  onChange,
  onType,
  onTypeStart,
  onTypeEnd,
  onRedo,
  onRestabilize,
  onSpeak,
}: {
  track: Track;
  clip: Clip;
  dir: string;
  timeline: Timeline;
  samples: VoiceSample[];
  onChange: (t: Timeline) => void;
  onType: (t: Timeline) => void;
  onTypeStart: () => void;
  onTypeEnd: () => void;
  onRedo?: () => void;
  onRestabilize?: () => void;
  onSpeak?: () => void;
}) {
  const audio = clip.src && track.kind !== "video" ? safeAudioSrc(resolveSrc(dir, clip.src)) : null;
  const spoken = track.kind === "audio" && isSpoken(clip);
  const caption = track.kind === "captions";
  const stabilized = track.kind === "video" && clip.stabilize !== undefined;
  const sample = clipSample(track, clip);
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border bg-secondary/40 p-3">
      <div className="flex items-center gap-2 text-[0.75rem] text-muted-foreground">
        <span className="font-medium text-foreground">Clip {clip.id}</span>
        <span>
          {fmtTime(clip.start)} - {fmtTime(clip.end)}
        </span>
        {clip.status && <span className="rounded border border-border px-1">{clip.status}</span>}
        {spoken && (
          <span className="flex items-center gap-1">
            {sample && <span className="size-2 rounded-full" style={{ background: sampleColour(sample) }} />}
            <VoiceSelect
              label={`Voice sample for ${clip.id}`}
              title="The voice sample this clip is cloned from: pick another and redo the voice"
              samples={samples}
              value={sample}
              onChange={(pick) => onChange(setClipSample(timeline, track.id, clip.id, pick))}
              className="h-6 rounded border border-input bg-transparent px-1 text-[0.72rem] text-foreground"
            />
          </span>
        )}
        {spoken && (
          <Button
            variant="outline"
            size="sm"
            className="ml-auto h-6 px-2 text-[0.72rem]"
            title="Generate this clip's voice again with the text below"
            disabled={!onRedo}
            onClick={onRedo}
          >
            <RefreshCw size={12} /> Redo voice
          </Button>
        )}
        {caption && (
          <Button
            variant="outline"
            size="sm"
            className="ml-auto h-6 px-2 text-[0.72rem]"
            title='Voice this caption: a draft audio clip with this text and range, "Redo drafts" synthesizes it'
            disabled={!onSpeak}
            onClick={onSpeak}
          >
            <Sparkles size={12} /> Speak this
          </Button>
        )}
        {stabilized && (
          <Button
            variant="outline"
            size="sm"
            className="ml-auto h-6 px-2 text-[0.72rem]"
            title="Render this clip again with Gyroflow from its source, with the stabilize preset as it is now"
            disabled={!onRestabilize}
            onClick={onRestabilize}
          >
            <RefreshCw size={12} /> Redo stabilisation
          </Button>
        )}
        <button
          aria-label={`Delete clip ${clip.id}`}
          title="Delete clip"
          onClick={() => onChange(removeClip(timeline, track.id, clip.id))}
          className={cn(
            "text-muted-foreground hover:text-destructive",
            !spoken && !caption && !stabilized && "ml-auto",
          )}
        >
          <Trash2 size={14} />
        </button>
      </div>
      {track.kind === "audio" && (
        <div className="flex items-center gap-2">
          <span className="w-12 shrink-0">Volume</span>
          <input
            type="range"
            aria-label={`Volume for ${clip.id}`}
            title="This clip's own volume on top of the track's gain"
            min={MIN_VOLUME * 100}
            max={MAX_VOLUME * 100}
            step={1}
            value={Math.round((clip.volume ?? 1) * 100)}
            onFocus={onTypeStart}
            onBlur={onTypeEnd}
            onPointerUp={onTypeEnd}
            onChange={(e) => onType(setClipVolume(timeline, track.id, clip.id, Number(e.target.value) / 100))}
            className="h-1 flex-1 accent-sky-400"
          />
          <span className="w-14 text-right tabular-nums">{`${Math.round((clip.volume ?? 1) * 100)}%`}</span>
        </div>
      )}
      {(spoken || caption) && (
        <textarea
          id={`clip-text-${clip.id}`}
          aria-label={caption ? `Caption text for ${clip.id}` : `Voice text for ${clip.id}`}
          rows={3}
          value={clip.text ?? ""}
          placeholder={
            caption
              ? "What should this caption say?"
              : "What should be said here? Leave blank to let the agent suggest it."
          }
          onFocus={onTypeStart}
          onBlur={onTypeEnd}
          onChange={(e) => onType(setClipText(timeline, track.id, clip.id, e.target.value))}
          className="w-full resize-y rounded-lg border border-input bg-transparent px-2.5 py-1.5 text-[0.85rem] text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
        />
      )}
      {audio && (
        <AudioPlayer
          src={audio}
          ariaLabel={`Audio for ${clip.id}`}
          path={resolveSrc(dir, clip.src!)}
          volume={clip.volume}
        />
      )}
      {clip.src && !audio && track.kind !== "video" && (
        <p className="text-[0.75rem] text-muted-foreground">{clip.src}</p>
      )}
    </div>
  );
}
