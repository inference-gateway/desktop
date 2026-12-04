import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { api, type MachineSize, type PodmanMachine } from "@/lib/tauri";
import { HINT_CLASS, Problem } from "./ClusterParts";

const LIBKRUN = "libkrun";
const SLIDERS: { key: keyof MachineSize; id: string; label: string; unit: string }[] = [
  { key: "cpus", id: "podman-cpus", label: "CPUs", unit: "" },
  { key: "memory_gib", id: "podman-memory", label: "Memory", unit: " GiB" },
  { key: "disk_gib", id: "podman-disk", label: "Disk", unit: " GiB" },
];

function actionOf(machine: PodmanMachine) {
  if (machine.provider === null) return "Create Podman machine";
  if (machine.provider !== LIBKRUN) return "Replace Podman machine";
  return machine.running ? "Apply and restart" : "Apply and start";
}

function hintOf(machine: PodmanMachine) {
  if (machine.provider === null)
    return "Podman has no machine yet. Size it for the local cluster - it is created rootful on libkrun, so its computers get this Mac's GPU. The first one downloads its image, which takes a few minutes.";
  if (machine.provider !== LIBKRUN)
    return `The machine runs on ${machine.provider}, which has no GPU. Replacing it with a libkrun one deletes it and all its containers.`;
  return "Applying restarts the machine, and the local cluster's computers with it. A disk only grows.";
}

/** The Podman machine the local cluster runs on, sized with sliders the way Docker Desktop sizes its VM. With no
 * machine this creates a rootful libkrun one, one on another provider is replaced once confirmed, and applying a size
 * to a libkrun one restarts it. It shows nothing while Podman or krunkit is missing. */
export function PodmanMachineSettings({ busy, onChanged }: { busy: boolean; onChanged: () => void }) {
  const [machine, setMachine] = useState<PodmanMachine | null>(null);
  const [size, setSize] = useState<MachineSize | null>(null);
  const [working, setWorking] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [problem, setProblem] = useState("");

  const load = useCallback(() => {
    api
      .podmanMachine()
      .then((read) => {
        setMachine(read);
        setSize(read.size);
      })
      .catch(() => setMachine(null));
  }, []);
  useEffect(load, [load]);

  if (!machine || !size) return null;
  const replacing = machine.provider !== null && machine.provider !== LIBKRUN;
  const unchanged = SLIDERS.every(({ key }) => size[key] === machine.size[key]);
  const settled = machine.provider === LIBKRUN && machine.running && machine.rootful && unchanged;
  const action = actionOf(machine);

  const apply = async () => {
    setConfirming(false);
    setWorking(true);
    setProblem("");
    try {
      await api.sizePodmanMachine(size, replacing);
      onChanged();
    } catch (e) {
      setProblem(String(e));
    } finally {
      setWorking(false);
      load();
    }
  };

  return (
    <section className="mt-6 flex flex-col gap-2">
      <h3 className="text-[0.9rem] font-semibold">Podman machine</h3>
      <p className={HINT_CLASS}>{hintOf(machine)}</p>
      <Problem text={problem} />
      {SLIDERS.map(({ key, id, label, unit }) => (
        <div key={key} className="flex items-center gap-3 text-[0.8rem]">
          <Label htmlFor={id} className="w-16">
            {label}
          </Label>
          <input
            id={id}
            type="range"
            min={machine.minimum[key]}
            max={machine.limits[key]}
            step={1}
            value={size[key]}
            disabled={working || busy}
            onChange={(e) => setSize({ ...size, [key]: Number(e.target.value) })}
            className="h-1 w-64 accent-primary"
          />
          <span className="w-20 tabular-nums">{`${size[key]}${unit}`}</span>
        </div>
      ))}
      <div className="flex items-center gap-2">
        {confirming ? (
          <>
            <Button variant="destructive" size="xs" disabled={working || busy} onClick={apply}>
              Delete it and replace
            </Button>
            <Button variant="outline" size="xs" onClick={() => setConfirming(false)}>
              Keep the machine
            </Button>
          </>
        ) : (
          <Button
            size="xs"
            disabled={working || busy || settled}
            onClick={replacing ? () => setConfirming(true) : apply}
          >
            {action}
          </Button>
        )}
        {working && (
          <span aria-live="polite" className={HINT_CLASS}>
            {machine.provider === LIBKRUN ? "Restarting the machine..." : "Creating the machine..."}
          </span>
        )}
      </div>
    </section>
  );
}
