import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { api, type MachineSize, type PodmanMachine } from "@/lib/tauri";
import { HINT_CLASS, Problem } from "./ClusterParts";

const LIBKRUN = "libkrun";
const THUMB_PX = 16;
const SLIDERS: { key: keyof MachineSize; id: string; label: string; unit: string }[] = [
  { key: "cpus", id: "podman-cpus", label: "CPUs", unit: "" },
  { key: "memory_gib", id: "podman-memory", label: "Memory", unit: " GiB" },
  { key: "disk_gib", id: "podman-disk", label: "Disk", unit: " GiB" },
];
const RECREATE_WARNING =
  "Recreating deletes the machine and everything on it, the local cluster included. Provision the cluster again afterwards with the container button.";

type Confirming = "replace" | "recreate" | null;

function actionOf(machine: PodmanMachine) {
  if (machine.provider === null) return "Create Podman machine";
  if (machine.provider !== LIBKRUN) return "Replace Podman machine";
  return machine.running ? "Apply and restart" : "Apply and start";
}

function hintOf(machine: PodmanMachine) {
  if (machine.provider === null)
    return "Podman has no machine yet. It is created at the recommended size unless you move the sliders - rootful on libkrun, so its computers get this Mac's GPU. The first one downloads its image, which takes a few minutes.";
  if (machine.provider !== LIBKRUN)
    return `The machine runs on ${machine.provider}, which has no GPU. Replacing it with a libkrun one deletes it and all its containers.`;
  return "Applying restarts the machine, and the local cluster's computers with it. A disk only grows.";
}

/** The size the sliders start at: the recommended one, unless the machine is bigger already. */
function proposedSize({ size, recommended }: PodmanMachine): MachineSize {
  return {
    cpus: Math.max(size.cpus, recommended.cpus),
    memory_gib: Math.max(size.memory_gib, recommended.memory_gib),
    disk_gib: Math.max(size.disk_gib, recommended.disk_gib),
  };
}

/** `(recommended)` under the point of a slider's track where the recommended value sits, which moves the slider
 * there. The native thumb's centre travels half a thumb in from each end of the track. */
function RecommendedMark({
  value,
  min,
  max,
  label,
  onPick,
}: {
  value: number;
  min: number;
  max: number;
  label: string;
  onPick: () => void;
}) {
  if (value < min || value > max) return null;
  const fraction = max > min ? (value - min) / (max - min) : 0;
  return (
    <button
      type="button"
      aria-label={`Use recommended ${label}`}
      onClick={onPick}
      style={{ left: `calc(${fraction} * (100% - ${THUMB_PX}px) + ${THUMB_PX / 2}px)` }}
      className="absolute top-full -translate-x-1/2 whitespace-nowrap text-[0.65rem] text-muted-foreground hover:text-foreground"
    >
      (recommended)
    </button>
  );
}

/** The Podman machine the local cluster runs on, sized with sliders the way Docker Desktop sizes its VM, starting at
 * the recommended size. With no machine this creates a rootful libkrun one, one on another provider is replaced once
 * confirmed, applying a size to a libkrun one restarts it, and recreating it deletes it first. It shows nothing while
 * Podman or krunkit is missing. */
export function PodmanMachineSettings({ busy, onChanged }: { busy: boolean; onChanged: () => void }) {
  const [machine, setMachine] = useState<PodmanMachine | null>(null);
  const [size, setSize] = useState<MachineSize | null>(null);
  const [working, setWorking] = useState("");
  const [confirming, setConfirming] = useState<Confirming>(null);
  const [problem, setProblem] = useState("");

  const load = useCallback(() => {
    api
      .podmanMachine()
      .then((read) => {
        setMachine(read);
        setSize(proposedSize(read));
      })
      .catch(() => setMachine(null));
  }, []);
  useEffect(load, [load]);

  if (!machine || !size) return null;
  const existing = machine.provider !== null;
  const onLibkrun = machine.provider === LIBKRUN;
  const replacing = existing && !onLibkrun;
  const unchanged = SLIDERS.every(({ key }) => size[key] === machine.size[key]);
  const settled = onLibkrun && machine.running && machine.rootful && unchanged;
  const blocked = working !== "" || busy;

  const apply = async (recreate: boolean, progress: string) => {
    setConfirming(null);
    setWorking(progress);
    setProblem("");
    try {
      await api.sizePodmanMachine(size, recreate);
      onChanged();
    } catch (e) {
      setProblem(String(e));
    } finally {
      setWorking("");
      load();
    }
  };

  const valueText = (key: keyof MachineSize, unit: string) =>
    existing && size[key] !== machine.size[key]
      ? `${size[key]}${unit} (now ${machine.size[key]}${unit})`
      : `${size[key]}${unit}`;

  return (
    <section className="mt-6 flex flex-col gap-2">
      <h3 className="text-[0.9rem] font-semibold">Podman machine</h3>
      <p className={HINT_CLASS}>{hintOf(machine)}</p>
      <Problem text={problem} />
      {SLIDERS.map(({ key, id, label, unit }) => (
        <div key={key} className="flex items-center gap-3 pb-4 text-[0.8rem]">
          <Label htmlFor={id} className="w-16">
            {label}
          </Label>
          <div className="relative flex h-4 w-64 items-center">
            <input
              id={id}
              type="range"
              min={machine.minimum[key]}
              max={machine.limits[key]}
              step={1}
              value={size[key]}
              disabled={blocked}
              onChange={(e) => setSize({ ...size, [key]: Number(e.target.value) })}
              className="h-1 w-full accent-primary"
            />
            <RecommendedMark
              value={machine.recommended[key]}
              min={machine.minimum[key]}
              max={machine.limits[key]}
              label={label}
              onPick={() => setSize({ ...size, [key]: machine.recommended[key] })}
            />
          </div>
          <span className="tabular-nums">{valueText(key, unit)}</span>
        </div>
      ))}
      {confirming === "recreate" && (
        <p role="alert" className="text-[0.8rem] text-destructive">
          {RECREATE_WARNING}
        </p>
      )}
      <div className="flex items-center gap-2">
        {confirming ? (
          <>
            <Button
              variant="destructive"
              size="xs"
              disabled={blocked}
              onClick={() =>
                apply(true, confirming === "replace" ? "Creating the machine..." : "Recreating the machine...")
              }
            >
              {confirming === "replace" ? "Delete it and replace" : "Delete it and recreate"}
            </Button>
            <Button variant="outline" size="xs" onClick={() => setConfirming(null)}>
              Keep the machine
            </Button>
          </>
        ) : (
          <>
            <Button
              size="xs"
              disabled={blocked || settled}
              onClick={
                replacing
                  ? () => setConfirming("replace")
                  : () => apply(false, existing ? "Restarting the machine..." : "Creating the machine...")
              }
            >
              {actionOf(machine)}
            </Button>
            {onLibkrun && (
              <Button variant="outline" size="xs" disabled={blocked} onClick={() => setConfirming("recreate")}>
                Recreate Podman machine
              </Button>
            )}
          </>
        )}
        {working && (
          <span aria-live="polite" className={HINT_CLASS}>
            {working}
          </span>
        )}
      </div>
    </section>
  );
}
