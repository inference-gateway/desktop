import { useCallback, useEffect, useState, type KeyboardEvent } from "react";
import { listen } from "@tauri-apps/api/event";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CopyButton } from "./CopyButton";
import { BACKEND_EVENTS } from "@/lib/events";
import { api, type CloudGpuPod, type GpuSettings } from "@/lib/tauri";
import { useBackend } from "@/stores/backend";

const RUNPOD_API_KEY = "RUNPOD_API_KEY";
const CUSTOM_MODEL = "custom";
const SELECT_CLASS = "max-w-sm rounded border border-border bg-secondary px-2 py-1.5 text-[0.8rem] text-foreground";

/** GPUs with room for a 7-14B GGUF at Q4, by the ids RunPod's pod create takes.
 * shortcut: a fixed list, read GET /v2/catalog/gpus once people ask for other GPUs. */
const GPU_TYPES = [
  { id: "NVIDIA GeForce RTX 4090", label: "RTX 4090 (24 GB)" },
  { id: "NVIDIA RTX A5000", label: "RTX A5000 (24 GB)" },
  { id: "NVIDIA RTX A6000", label: "RTX A6000 (48 GB)" },
  { id: "NVIDIA L40S", label: "L40S (48 GB)" },
  { id: "NVIDIA A100 80GB PCIe", label: "A100 (80 GB)" },
];

/** GGUF models llama.cpp pulls from Hugging Face by their owner/repo:quant reference. */
const LLAMA_MODELS = [
  { ref: "deepreinforce-ai/Ornith-1.0-9B-GGUF:Q4_K_M", label: "Ornith 1.0 9B (agentic)" },
  { ref: "bartowski/Meta-Llama-3.1-8B-Instruct-GGUF:Q4_K_M", label: "Llama 3.1 8B Instruct" },
  { ref: "bartowski/Qwen2.5-7B-Instruct-GGUF:Q4_K_M", label: "Qwen 2.5 7B Instruct" },
  { ref: "bartowski/Mistral-7B-Instruct-v0.3-GGUF:Q4_K_M", label: "Mistral 7B Instruct v0.3" },
  { ref: "bartowski/phi-4-GGUF:Q4_K_M", label: "Phi-4 14B" },
  { ref: "bartowski/gemma-2-9b-it-GGUF:Q4_K_M", label: "Gemma 2 9B Instruct" },
];

type Busy = "key" | "deploy" | "terminate" | "list" | null;

// Rent a RunPod GPU serving a GGUF with llama.cpp, backed by the gpu commands
// (backend/src/gpu.rs). The backend records the pod in ~/.infer/gpu.yaml,
// hands it to the gateway as its llamacpp provider and ends it once idle.
export function GpuTab() {
  const { startGatewayThenModels } = useBackend();
  const [key, setKey] = useState("");
  const [hasKey, setHasKey] = useState(false);
  const [settings, setSettings] = useState<GpuSettings | null>(null);
  const [gpuType, setGpuType] = useState(GPU_TYPES[0].id);
  const [modelChoice, setModelChoice] = useState(LLAMA_MODELS[0].ref);
  const [customModel, setCustomModel] = useState("");
  const [idle, setIdle] = useState("");
  const [pods, setPods] = useState<CloudGpuPod[] | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState("");

  const refresh = useCallback(() => {
    api
      .gpuSettings()
      .then(setSettings)
      .catch((e) => setError(String(e)));
  }, []);

  useEffect(() => {
    api
      .getAuth()
      .then((auth) => {
        const saved = auth[RUNPOD_API_KEY] ?? "";
        setKey(saved);
        setHasKey(saved !== "");
      })
      .catch((e) => setError(String(e)));
    api
      .gpuSettings()
      .then((loaded) => {
        setSettings(loaded);
        setIdle(String(loaded.idle_timeout_minutes));
      })
      .catch((e) => setError(String(e)));
    const unlisten = listen(BACKEND_EVENTS.gpuPodChanged, refresh);
    return () => {
      unlisten.then((f) => f());
    };
  }, [refresh]);

  const run = async (what: Exclude<Busy, null>, action: () => Promise<void>) => {
    setBusy(what);
    setError("");
    try {
      await action();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(null);
    }
  };

  const saveKey = () =>
    run("key", async () => {
      const trimmed = key.trim();
      await api.setAuth({ [RUNPOD_API_KEY]: trimmed });
      setHasKey(trimmed !== "");
    });

  const model = modelChoice === CUSTOM_MODEL ? customModel.trim() : modelChoice;

  const deploy = () =>
    run("deploy", async () => {
      await api.deployGpuPod(gpuType, model);
      refresh();
      await startGatewayThenModels(false, true);
    });

  const terminate = () =>
    run("terminate", async () => {
      await api.terminateGpuPod();
      refresh();
      await startGatewayThenModels(false, true);
    });

  const listPods = () =>
    run("list", async () => {
      setPods(await api.listGpuPods());
    });

  const saveIdle = async () => {
    const minutes = Number(idle);
    if (idle.trim() === "" || !Number.isInteger(minutes) || minutes < 0) {
      setError("The idle timeout is a whole number of minutes, 0 for never");
      return;
    }
    if (minutes === settings?.idle_timeout_minutes) return;
    setError("");
    try {
      await api.setGpuIdleTimeout(minutes);
      refresh();
    } catch (e) {
      setError(String(e));
    }
  };

  const onEnter = (action: () => unknown) => (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") void action();
  };

  const pod = settings?.pod;

  return (
    <>
      <h2 className="text-[1.05rem] font-semibold">On-demand GPU</h2>
      <p className="mb-5 text-[0.8rem] text-muted-foreground">
        Rent a RunPod GPU that serves a GGUF model with llama.cpp. While the pod runs, the gateway reaches it as its
        llamacpp provider and its model shows up in the model pickers. RunPod bills the pod by the hour until it is
        terminated.
      </p>
      {error && (
        <p role="status" className="mb-4 text-[0.8rem] text-err">
          {error}
        </p>
      )}

      <h3 className="mb-2 text-[0.9rem] font-semibold">RunPod API key</h3>
      <div className="mb-1 flex items-center gap-2">
        <Input
          id="runpod-api-key"
          type="password"
          autoComplete="off"
          autoFocus
          aria-label="RunPod API key"
          placeholder={RUNPOD_API_KEY}
          value={key}
          onChange={(e) => setKey(e.target.value)}
          onKeyDown={onEnter(saveKey)}
          className="h-7 w-72 text-[0.8rem]"
        />
        <Button size="sm" disabled={busy !== null} onClick={() => void saveKey()}>
          {busy === "key" && <Loader2 size={14} className="animate-spin" />}
          Save RunPod key
        </Button>
      </div>
      <p className="mb-6 text-[0.75rem] text-muted-foreground">
        Kept in ~/.infer/auth.yaml. The desktop never hands it to the gateway, an agent or an MCP server.
      </p>

      {pod ? (
        <div className="mb-6 rounded-lg border border-border bg-card p-3 text-[0.8rem]">
          <div className="mb-2 flex items-center gap-2">
            <span className={pod.ready ? "font-medium text-green-600 dark:text-green-500" : "font-medium"}>
              {pod.ready ? "Running" : "Starting"}
            </span>
            <span className="text-muted-foreground">{`${pod.gpu_type}, pod ${pod.id}`}</span>
            <Button
              variant="outline"
              size="sm"
              className="ml-auto"
              disabled={busy !== null}
              onClick={() => void terminate()}
            >
              {busy === "terminate" && <Loader2 size={14} className="animate-spin" />}
              Terminate GPU pod
            </Button>
          </div>
          {!pod.ready && (
            <p className="mb-2 text-muted-foreground">
              llama.cpp is downloading the model. The pod shows as running once it serves.
            </p>
          )}
          <dl className="grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-1">
            <dt className="text-muted-foreground">Model</dt>
            <dd className="truncate">{`llamacpp/${pod.model}`}</dd>
            <dt className="text-muted-foreground">Endpoint</dt>
            <dd className="flex min-w-0 items-center gap-1">
              <span className="truncate">{pod.endpoint}</span>
              <CopyButton text={pod.endpoint} label="Copy endpoint" />
            </dd>
            <dt className="text-muted-foreground">API key</dt>
            <dd className="flex items-center gap-1">
              <span>{"•".repeat(12)}</span>
              <CopyButton text={pod.token} label="Copy API key" />
            </dd>
            <dt className="text-muted-foreground">Deployed</dt>
            <dd>{new Date(pod.created_at * 1000).toLocaleString()}</dd>
          </dl>
        </div>
      ) : (
        hasKey && (
          <div className="mb-6 flex flex-col gap-2">
            <h3 className="text-[0.9rem] font-semibold">Deploy a pod</h3>
            <label htmlFor="gpu-type" className="text-[0.8rem] font-medium">
              GPU type
            </label>
            <select id="gpu-type" value={gpuType} onChange={(e) => setGpuType(e.target.value)} className={SELECT_CLASS}>
              {GPU_TYPES.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.label}
                </option>
              ))}
            </select>
            <label htmlFor="gpu-model" className="text-[0.8rem] font-medium">
              Model to serve
            </label>
            <select
              id="gpu-model"
              value={modelChoice}
              onChange={(e) => setModelChoice(e.target.value)}
              className={SELECT_CLASS}
            >
              {LLAMA_MODELS.map((m) => (
                <option key={m.ref} value={m.ref}>
                  {m.label}
                </option>
              ))}
              <option value={CUSTOM_MODEL}>Another GGUF from Hugging Face</option>
            </select>
            {modelChoice === CUSTOM_MODEL && (
              <Input
                id="gpu-custom-model"
                aria-label="Hugging Face GGUF"
                placeholder="owner/repo:quant, e.g. bartowski/phi-4-GGUF:Q4_K_M"
                value={customModel}
                onChange={(e) => setCustomModel(e.target.value)}
                onKeyDown={onEnter(deploy)}
                className="h-7 max-w-sm text-[0.8rem]"
              />
            )}
            <div>
              <Button size="sm" disabled={busy !== null || model === ""} onClick={() => void deploy()}>
                {busy === "deploy" && <Loader2 size={14} className="animate-spin" />}
                {busy === "deploy" ? "Deploying..." : "Deploy GPU pod"}
              </Button>
            </div>
          </div>
        )
      )}

      <h3 className="mb-2 text-[0.9rem] font-semibold">Idle timeout</h3>
      <div className="mb-1 flex items-center gap-2">
        <Input
          id="gpu-idle-timeout"
          type="number"
          min={0}
          aria-label="Idle timeout in minutes"
          value={idle}
          onChange={(e) => setIdle(e.target.value)}
          onBlur={() => void saveIdle()}
          onKeyDown={onEnter(saveIdle)}
          className="h-7 w-24 text-[0.8rem]"
        />
        <span className="text-[0.8rem] text-muted-foreground">minutes</span>
      </div>
      <p className="mb-6 text-[0.75rem] text-muted-foreground">
        A pod that serves nothing this long is terminated, and so is one that never serves within 30 minutes. 0 keeps it
        until you terminate it. The desktop watches only while it is open.
      </p>

      <h3 className="mb-2 text-[0.9rem] font-semibold">Pods on this account</h3>
      <Button variant="outline" size="sm" className="mb-3" disabled={busy !== null} onClick={() => void listPods()}>
        {busy === "list" && <Loader2 size={14} className="animate-spin" />}
        List RunPod pods
      </Button>
      {pods && pods.length === 0 && <p className="text-[0.8rem] text-muted-foreground">No pods on this account.</p>}
      {pods && pods.length > 0 && (
        <ul className="flex flex-col gap-2">
          {pods.map((p) => (
            <li
              key={p.id}
              className="flex items-center gap-2 rounded-lg border border-border bg-card p-3 text-[0.8rem]"
            >
              <span className="font-medium">{p.name || p.id}</span>
              <span className="text-muted-foreground">{p.status}</span>
              <span className="text-muted-foreground">{p.gpu}</span>
              {p.cost_per_hour !== null && (
                <span className="ml-auto text-muted-foreground">{`$${p.cost_per_hour.toFixed(2)}/h`}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
