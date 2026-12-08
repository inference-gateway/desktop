import { useCallback, useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { api } from "@/lib/tauri";
import { downsample, encodeWav, mergeChunks } from "@/lib/audio";
import { autoGrow } from "@/lib/textarea";

const MAX_REC_MS = 30000;
const INTERIM_MS = 2000;
const TRANSCRIPTION_SAMPLE_RATE = 16000;

/** The microphone permission, or null where WebKit does not expose it and the
 * browser asks on first use instead. */
async function queryMicPermission(): Promise<PermissionStatus | null> {
  try {
    return (await navigator.permissions?.query({ name: "microphone" as PermissionName })) ?? null;
  } catch {
    return null;
  }
}

/** An interim transcription that fails is skipped - the final pass reports errors. */
function skipInterimFailure() {}

type Options = {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  running: boolean;
  setStatus: (text: string) => void;
  setError: (text: string) => void;
};

export type VoiceInput = {
  recording: boolean;
  disabled: boolean;
  title: string;
  onClick: () => void;
};

/** Voice-to-text: capture in the WebView, resample to 16kHz mono WAV and hand it
 * to the Rust transcribe_audio command, which the gateway transcribes. The mic
 * is greyed when permission is denied or the agent is running. */
export function useVoiceInput({ textareaRef, running, setStatus, setError }: Options): VoiceInput {
  const [micPermission, setMicPermission] = useState<string>("prompt");
  const [recording, setRecording] = useState(false);

  const recordingRef = useRef(false);
  const mediaStream = useRef<MediaStream | null>(null);
  const audioCtx = useRef<AudioContext | null>(null);
  const recNode = useRef<ScriptProcessorNode | null>(null);
  const recChunks = useRef<Float32Array[]>([]);
  const recSampleRate = useRef(48000);
  const recTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const interimTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const interimBusy = useRef(false);
  const interimFlight = useRef<Promise<void> | null>(null);
  const baseText = useRef("");

  useEffect(() => {
    queryMicPermission().then((st) => {
      if (!st) return;
      setMicPermission(st.state);
      st.onchange = () => setMicPermission(st.state);
    });
    return () => {
      if (recTimer.current) clearTimeout(recTimer.current);
      if (interimTimer.current) clearInterval(interimTimer.current);
      mediaStream.current?.getTracks().forEach((t) => t.stop());
      audioCtx.current?.close();
    };
  }, []);

  /** Composes dictated text into the composer over what was there before
   * dictation started. Null reverts to that base text (drops provisional text). */
  const setComposer = useCallback(
    (text: string | null) => {
      const el = textareaRef.current;
      if (!el) return;
      el.value =
        text === null
          ? baseText.current
          : baseText.current
            ? baseText.current.trimEnd() + " " + text.trim()
            : text.trim();
      autoGrow(el);
      el.focus();
    },
    [textareaRef],
  );

  const stopRecording = useCallback(async () => {
    if (!recordingRef.current) return;
    recordingRef.current = false;
    setRecording(false);
    if (recTimer.current) clearTimeout(recTimer.current);
    if (interimTimer.current) clearInterval(interimTimer.current);
    interimTimer.current = null;
    textareaRef.current?.removeAttribute("data-dictating");
    if (recNode.current) {
      recNode.current.disconnect();
      recNode.current.onaudioprocess = null;
      recNode.current = null;
    }
    mediaStream.current?.getTracks().forEach((t) => t.stop());
    mediaStream.current = null;
    const ctxRate = recSampleRate.current;
    if (audioCtx.current) {
      await audioCtx.current.close();
      audioCtx.current = null;
    }

    const flight = interimFlight.current;
    if (flight) await flight;

    const samples = mergeChunks(recChunks.current);
    recChunks.current = [];
    if (samples.length === 0) {
      setStatus("No audio captured");
      return;
    }
    const wav = encodeWav(downsample(samples, ctxRate, TRANSCRIPTION_SAMPLE_RATE), TRANSCRIPTION_SAMPLE_RATE);

    setStatus("Transcribing...");
    try {
      const text = await api.transcribeAudio(Array.from(wav));
      if (text && text.trim()) {
        setComposer(text);
        setStatus("Ready");
      } else {
        setComposer(null);
        setStatus("No speech detected");
      }
    } catch (err) {
      setComposer(null);
      setError(`Transcription failed: ${err}`);
    }
  }, [setStatus, setError, textareaRef, setComposer]);

  /** Periodically re-transcribe the whole buffer so words appear while talking.
   * ponytail: O(n²) in recording length. Fine under the 30 s cap. If the cap is
   * ever raised, keep a committed prefix and only re-run the last ~10 s window. */
  const tickInterim = useCallback(() => {
    if (!recordingRef.current || interimBusy.current) return;
    const samples = mergeChunks(recChunks.current);
    if (samples.length === 0) return;
    interimBusy.current = true;
    const wav = encodeWav(
      downsample(samples, recSampleRate.current, TRANSCRIPTION_SAMPLE_RATE),
      TRANSCRIPTION_SAMPLE_RATE,
    );
    interimFlight.current = api
      .transcribeAudio(Array.from(wav))
      .then((text) => {
        if (recordingRef.current && text.trim()) setComposer(text);
      })
      .catch(skipInterimFailure)
      .finally(() => {
        interimBusy.current = false;
        interimFlight.current = null;
      });
  }, [setComposer]);

  const startRecording = useCallback(async () => {
    try {
      mediaStream.current = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      setMicPermission("denied");
      setError("Microphone access denied");
      return;
    }
    setMicPermission("granted");
    const Ctx: typeof AudioContext =
      window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new Ctx();
    audioCtx.current = ctx;
    recSampleRate.current = ctx.sampleRate;
    recChunks.current = [];
    const source = ctx.createMediaStreamSource(mediaStream.current);
    const node = ctx.createScriptProcessor(4096, 1, 1);
    node.onaudioprocess = (e) => {
      recChunks.current.push(new Float32Array(e.inputBuffer.getChannelData(0)));
    };
    source.connect(node);
    node.connect(ctx.destination);
    recNode.current = node;
    recordingRef.current = true;
    setRecording(true);
    baseText.current = textareaRef.current?.value ?? "";
    textareaRef.current?.setAttribute("data-dictating", "true");
    interimBusy.current = false;
    interimFlight.current = null;
    setStatus("Listening...");
    interimTimer.current = setInterval(tickInterim, INTERIM_MS);
    recTimer.current = setTimeout(stopRecording, MAX_REC_MS);
  }, [setStatus, setError, stopRecording, tickInterim, textareaRef]);

  const onClick = useCallback(async () => {
    if (recordingRef.current) {
      await stopRecording();
      return;
    }
    if (running) return;
    await startRecording();
  }, [running, startRecording, stopRecording]);

  const denied = micPermission === "denied";
  const disabled = recording ? false : running || denied;
  const title = running
    ? "Wait for the current message to finish"
    : denied
      ? "Microphone access denied - enable it in System Settings"
      : recording
        ? "Stop recording"
        : "Voice input";

  return { recording, disabled, title, onClick: () => void onClick() };
}
