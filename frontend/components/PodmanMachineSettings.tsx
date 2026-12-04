import { useCallback, useEffect, useState } from "react";
import { Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { knotsOf } from "@/lib/podman-machine";
import { api, type MachineSize, type MachineSummary, type PodmanMachine } from "@/lib/tauri";
import { cn } from "@/lib/utils";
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

function sizeText(size: MachineSize) {
  return `${size.cpus} CPUs, ${size.memory_gib} GiB memory, ${size.disk_gib} GiB disk`;
}

/** Where `value` sits along a slider's track. The native thumb's centre travels half a thumb in from each end. */
function trackOffset(value: number, min: number, max: number) {
  const fraction = max > min ? (value - min) / (max - min) : 0;
  return `calc(${fraction} * (100% - ${THUMB_PX}px) + ${THUMB_PX / 2}px)`;
}

/** The knots under a slider's track: one per step, the recommended value's in the primary colour with
 * `(recommended)` under it, and the machine's current value, when there is a machine, in green with `(current)` above
 * the track, so the two labels never meet. */
function Knots({
  min,
  max,
  step,
  recommended,
  current,
}: {
  min: number;
  max: number;
  step: number;
  recommended: number;
  current: number | null;
}) {
  const within = (value: number) => value >= min && value <= max;
  return (
    <>
      <div aria-hidden className="pointer-events-none absolute inset-x-0 top-full h-1.5">
        {knotsOf(min, max, step).map((knot) => (
          <span
            key={knot}
            style={{ left: trackOffset(knot, min, max) }}
            className="absolute top-0 h-1.5 w-px -translate-x-1/2 bg-muted-foreground/40"
          />
        ))}
        {within(recommended) && (
          <span
            style={{ left: trackOffset(recommended, min, max) }}
            className="absolute top-0 h-2 w-0.5 -translate-x-1/2 bg-primary"
          />
        )}
        {current !== null && within(current) && (
          <span
            style={{ left: trackOffset(current, min, max) }}
            className="absolute top-0 h-2 w-0.5 -translate-x-1/2 bg-emerald-500"
          />
        )}
      </div>
      {within(recommended) && (
        <span
          style={{ left: trackOffset(recommended, min, max) }}
          className="pointer-events-none absolute top-full mt-2 -translate-x-1/2 select-none whitespace-nowrap text-[0.65rem] text-primary"
        >
          (recommended)
        </span>
      )}
      {current !== null && within(current) && (
        <span
          style={{ left: trackOffset(current, min, max) }}
          className="pointer-events-none absolute bottom-full -translate-x-1/2 select-none whitespace-nowrap text-[0.65rem] text-emerald-500"
        >
          (current)
        </span>
      )}
    </>
  );
}

/** One Podman machine: whether it runs, its provider and size, whether the local cluster uses it, and a delete that
 * asks for a second click. */
function MachineRow({
  machine,
  used,
  disabled,
  onDelete,
}: {
  machine: MachineSummary;
  used: boolean;
  disabled: boolean;
  onDelete: () => void;
}) {
  const [armed, setArmed] = useState(false);
  return (
    <li className="flex items-center gap-2 text-[0.8rem]">
      <span
        aria-hidden
        className={cn("size-2 shrink-0 rounded-full", machine.running ? "bg-emerald-500" : "bg-muted-foreground/40")}
      />
      <span className="font-medium">{machine.name}</span>
      <span className={HINT_CLASS}>
        {`${machine.running ? "running" : "stopped"} on ${machine.provider} - ${sizeText(machine.size)}`}
        {used && " - the local cluster's"}
      </span>
      <button
        aria-label={`Delete Podman machine ${machine.name}`}
        title={
          armed
            ? `Click again to delete ${machine.name} and everything on it${used ? ", the local cluster included" : ""}`
            : "Delete machine"
        }
        disabled={disabled}
        onClick={() => {
          if (!armed) return setArmed(true);
          setArmed(false);
          onDelete();
        }}
        onMouseLeave={() => setArmed(false)}
        className={cn(
          "inline-flex items-center justify-center rounded p-[0.15rem] text-muted-foreground hover:text-foreground disabled:opacity-50",
          armed && "text-destructive hover:text-destructive",
        )}
      >
        <Trash2 size={12} />
      </button>
    </li>
  );
}

/** The Podman machine the local cluster runs on, sized with sliders the way Docker Desktop sizes its VM, starting at
 * the recommended size, under a list of every machine on this Mac. With no machine this creates a rootful libkrun one,
 * one on another provider is replaced once confirmed, applying a size to a libkrun one restarts it, and recreating it
 * deletes it first. It shows nothing while Podman or krunkit is missing. */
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

  const run = async (work: () => Promise<void>, progress: string) => {
    setConfirming(null);
    setWorking(progress);
    setProblem("");
    try {
      await work();
      onChanged();
    } catch (e) {
      setProblem(String(e));
    } finally {
      setWorking("");
      load();
    }
  };
  const apply = (recreate: boolean, progress: string) => run(() => api.sizePodmanMachine(size, recreate), progress);

  const valueText = (key: keyof MachineSize, unit: string) =>
    existing && size[key] !== machine.size[key]
      ? `${size[key]}${unit} (now ${machine.size[key]}${unit})`
      : `${size[key]}${unit}`;

  return (
    <section className="mt-6 flex flex-col gap-2">
      <h3 className="text-[0.9rem] font-semibold">Podman machine</h3>
      <p className={HINT_CLASS}>{hintOf(machine)}</p>
      <Problem text={problem} />
      {machine.machines.length > 0 && (
        <ul className="flex flex-col gap-1">
          {machine.machines.map((listed) => (
            <MachineRow
              key={listed.name}
              machine={listed}
              used={listed.name === machine.name}
              disabled={blocked}
              onDelete={() => run(() => api.deletePodmanMachine(listed.name), `Deleting ${listed.name}...`)}
            />
          ))}
        </ul>
      )}
      {SLIDERS.map(({ key, id, label, unit }) => (
        <div key={key} className="flex items-center gap-3 pt-3 pb-5 text-[0.8rem]">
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
            <Knots
              min={machine.minimum[key]}
              max={machine.limits[key]}
              step={machine.steps[key]}
              recommended={machine.recommended[key]}
              current={existing ? machine.size[key] : null}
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
