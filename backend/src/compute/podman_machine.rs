use crate::compute::local_cluster::{self, Runtime};
use serde::{Deserialize, Serialize};

/// The only Podman machine provider that hands its machine this Mac's GPU.
pub(crate) const LIBKRUN: &str = "libkrun";
const BYTES_PER_GIB: u64 = 1 << 30;
const KIB_PER_GIB: u64 = 1 << 20;
const MIB_PER_GIB: u64 = 1 << 10;
const RECOMMENDED_PERCENT: u64 = 70;
const PERCENT: u64 = 100;
/// What a recommended size is rounded to, and the knots the sliders mark.
const STEPS: MachineSize = MachineSize {
    cpus: 1,
    memory_gib: 4,
    disk_gib: 50,
};
const DEFAULT_MACHINE: &str = "podman-machine-default";
const RECOMMENDED_DISK_GIB: u64 = 20;
const SMALLEST: MachineSize = MachineSize {
    cpus: 1,
    memory_gib: 2,
    disk_gib: 20,
};
const MOCK_SIZE: MachineSize = MachineSize {
    cpus: 4,
    memory_gib: 8,
    disk_gib: 100,
};
const MOCK_HOST: MachineSize = MachineSize {
    cpus: 8,
    memory_gib: 16,
    disk_gib: 500,
};
const REPLACE_REFUSED: &str = "The Podman machine runs on another provider than libkrun. Replacing it deletes it and all its containers, so confirm that first";

/// A Podman machine as `podman machine list --format json` prints it, its
/// memory and disk in bytes.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub(crate) struct Listed {
    name: String,
    pub(crate) running: bool,
    #[serde(rename = "VMType")]
    pub(crate) provider: String,
    #[serde(rename = "CPUs")]
    cpus: u64,
    memory: String,
    disk_size: String,
}

impl Listed {
    fn size(&self) -> MachineSize {
        MachineSize {
            cpus: self.cpus,
            memory_gib: gib(&self.memory),
            disk_gib: gib(&self.disk_size),
        }
    }

    fn summary(&self) -> MachineSummary {
        MachineSummary {
            name: self.name.clone(),
            provider: self.provider.clone(),
            running: self.running,
            size: self.size(),
        }
    }
}

/// One Podman machine as the Compute tab lists it.
#[derive(Debug, PartialEq, Serialize)]
pub(crate) struct MachineSummary {
    name: String,
    provider: String,
    running: bool,
    size: MachineSize,
}

/// How big a Podman machine is: its CPUs, and its memory and disk in GiB.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub(crate) struct MachineSize {
    cpus: u64,
    memory_gib: u64,
    disk_gib: u64,
}

impl MachineSize {
    fn at_least(self, other: MachineSize) -> MachineSize {
        MachineSize {
            cpus: self.cpus.max(other.cpus),
            memory_gib: self.memory_gib.max(other.memory_gib),
            disk_gib: self.disk_gib.max(other.disk_gib),
        }
    }
}

/// The Podman machine the local cluster runs on, as the Compute tab sizes it:
/// its name and provider, None while there is none, whether it runs and is
/// rootful, its size or what a new one gets, the size recommended for it and
/// the steps that is rounded to, the least and most its sliders offer, and
/// every machine on this Mac. A disk only grows, so its own is the least.
#[derive(Debug, PartialEq, Serialize)]
pub(crate) struct PodmanMachine {
    name: Option<String>,
    provider: Option<String>,
    running: bool,
    rootful: bool,
    size: MachineSize,
    recommended: MachineSize,
    steps: MachineSize,
    minimum: MachineSize,
    limits: MachineSize,
    machines: Vec<MachineSummary>,
}

fn gib(bytes: &str) -> u64 {
    bytes
        .trim()
        .parse::<u64>()
        .map_or(0, |bytes| bytes / BYTES_PER_GIB)
}

fn podman(args: &[&str]) -> Result<String, String> {
    local_cluster::run(Runtime::Podman, args)
}

fn podman_owned(args: &[String]) -> Result<String, String> {
    podman(&args.iter().map(String::as_str).collect::<Vec<_>>())
}

fn parse_listing(json: &str) -> Result<Vec<Listed>, String> {
    serde_json::from_str::<Option<Vec<Listed>>>(json.trim())
        .map(Option::unwrap_or_default)
        .map_err(|e| format!("podman machine list printed what is not a machine list: {e}"))
}

/// Every Podman machine on this Mac.
pub(crate) fn listed() -> Result<Vec<Listed>, String> {
    parse_listing(&podman(&["machine", "list", "--format", "json"])?)
}

/// The machine the local cluster runs on: the one that runs, else the first.
fn chosen(machines: Vec<Listed>) -> Option<Listed> {
    let running = machines.iter().position(|machine| machine.running);
    machines.into_iter().nth(running.unwrap_or(0))
}

fn rootful(name: &str) -> bool {
    podman(&["machine", "inspect", "--format", "{{.Rootful}}", name])
        .is_ok_and(|rootful| rootful.trim() == "true")
}

fn host_memory_gib() -> u64 {
    crate::env::command("sysctl")
        .args(["-n", "hw.memsize"])
        .output()
        .map_or(0, |output| gib(&String::from_utf8_lossy(&output.stdout)))
}

/// The KiB `df -k -P` reports available on its one volume.
fn available_kib(df: &str) -> Option<u64> {
    df.lines().nth(1)?.split_whitespace().nth(3)?.parse().ok()
}

fn free_disk_gib() -> u64 {
    crate::env::command("df")
        .args(["-k", "-P"])
        .arg(crate::env::home_dir())
        .output()
        .ok()
        .and_then(|output| available_kib(&String::from_utf8_lossy(&output.stdout)))
        .map_or(0, |kib| kib / KIB_PER_GIB)
}

/// The most this Mac can give a machine: its cores and memory, and the disk
/// free on the home volume, where Podman keeps the machine's disk.
fn host_limits() -> MachineSize {
    MachineSize {
        cpus: std::thread::available_parallelism().map_or(1, |cpus| cpus.get() as u64),
        memory_gib: host_memory_gib(),
        disk_gib: free_disk_gib(),
    }
}

/// `RECOMMENDED_PERCENT` of `total`, rounded to the nearest `step`.
fn rounded_share(total: u64, step: u64) -> u64 {
    (total * RECOMMENDED_PERCENT + step * PERCENT / 2) / (step * PERCENT) * step
}

/// The size the Compute tab recommends and gives a new machine: about 70% of
/// this Mac's cores and memory, rounded so the numbers read well, and a small
/// disk, since the disk can grow later and never shrinks.
fn recommended(host: MachineSize) -> MachineSize {
    MachineSize {
        cpus: rounded_share(host.cpus, STEPS.cpus),
        memory_gib: rounded_share(host.memory_gib, STEPS.memory_gib),
        disk_gib: RECOMMENDED_DISK_GIB.min(host.disk_gib),
    }
    .at_least(SMALLEST)
}

fn machine_of(listed: Vec<Listed>, host: MachineSize) -> PodmanMachine {
    let machines = listed.iter().map(Listed::summary).collect();
    let Some(machine) = chosen(listed) else {
        return PodmanMachine {
            name: None,
            provider: None,
            running: false,
            rootful: false,
            size: recommended(host),
            recommended: recommended(host),
            steps: STEPS,
            minimum: SMALLEST,
            limits: host.at_least(SMALLEST),
            machines,
        };
    };
    let size = machine.size();
    let on_libkrun = machine.provider == LIBKRUN;
    PodmanMachine {
        rootful: rootful(&machine.name),
        name: Some(machine.name),
        running: machine.running,
        size,
        recommended: recommended(host),
        steps: STEPS,
        minimum: if on_libkrun {
            MachineSize {
                disk_gib: size.disk_gib,
                ..SMALLEST
            }
        } else {
            SMALLEST
        },
        limits: host.at_least(size),
        provider: Some(machine.provider),
        machines,
    }
}

fn mock_machine() -> PodmanMachine {
    PodmanMachine {
        name: Some(DEFAULT_MACHINE.into()),
        provider: Some(LIBKRUN.into()),
        running: true,
        rootful: true,
        size: MOCK_SIZE,
        recommended: recommended(MOCK_HOST),
        steps: STEPS,
        minimum: MachineSize {
            disk_gib: MOCK_SIZE.disk_gib,
            ..SMALLEST
        },
        limits: MOCK_HOST,
        machines: vec![MachineSummary {
            name: DEFAULT_MACHINE.into(),
            provider: LIBKRUN.into(),
            running: true,
            size: MOCK_SIZE,
        }],
    }
}

fn machine_now() -> Result<PodmanMachine, String> {
    if crate::env::mock_mode() {
        return Ok(mock_machine());
    }
    if !crate::compute::cluster_gpu::krunkit_installed() {
        return Err("krunkit is not installed".into());
    }
    Ok(machine_of(listed()?, host_limits()))
}

fn size_args(size: MachineSize) -> [String; 4] {
    [
        "--cpus".into(),
        size.cpus.to_string(),
        "--memory".into(),
        (size.memory_gib * MIB_PER_GIB).to_string(),
    ]
}

fn init_args(size: MachineSize) -> Vec<String> {
    let mut args: Vec<String> = [
        "machine",
        "init",
        "--provider",
        LIBKRUN,
        "--rootful",
        "--now",
    ]
    .map(String::from)
    .to_vec();
    args.extend(size_args(size));
    args.extend(["--disk-size".into(), size.disk_gib.to_string()]);
    args
}

/// `podman machine set` for `name` at `size`. It only grows a disk, so the
/// disk is left out unless it grows.
fn set_args(name: &str, current: MachineSize, size: MachineSize) -> Vec<String> {
    let mut args: Vec<String> = ["machine", "set", "--rootful"].map(String::from).to_vec();
    args.extend(size_args(size));
    if size.disk_gib > current.disk_gib {
        args.extend(["--disk-size".into(), size.disk_gib.to_string()]);
    }
    args.push(name.into());
    args
}

fn resize(machine: &Listed, size: MachineSize) -> Result<(), String> {
    if machine.running {
        podman(&["machine", "stop", &machine.name])?;
    }
    podman_owned(&set_args(&machine.name, machine.size(), size))?;
    podman(&["machine", "start", &machine.name])?;
    local_cluster::restart_node(Runtime::Podman)
}

/// Gives the local cluster a rootful libkrun machine of `size` that runs. A
/// machine is deleted and created anew only when `recreate` says so, because
/// that deletes its containers, the local cluster's node among them. One on
/// another provider can only be recreated, and resizing a machine restarts it.
fn size_machine(size: MachineSize, recreate: bool) -> Result<(), String> {
    if crate::env::mock_mode() {
        return Ok(());
    }
    match chosen(listed()?) {
        None => podman_owned(&init_args(size)).map(drop),
        Some(machine) if recreate => {
            podman(&["machine", "rm", "--force", &machine.name])?;
            podman_owned(&init_args(size)).map(drop)
        }
        Some(machine) if machine.provider != LIBKRUN => Err(REPLACE_REFUSED.into()),
        Some(machine) => resize(&machine, size),
    }
}

/// Deletes the Podman machine `name` and every container on it. Only a
/// machine `podman machine list` shows is deleted.
fn delete_machine(name: &str) -> Result<(), String> {
    if crate::env::mock_mode() {
        return Ok(());
    }
    if !listed()?.iter().any(|machine| machine.name == name) {
        return Err(format!("There is no Podman machine named {name}"));
    }
    podman(&["machine", "rm", "--force", name]).map(drop)
}

/// The Podman machine the local cluster runs on, its size and the most this
/// Mac can give it. Fails while Podman or krunkit is missing.
#[tauri::command]
pub(crate) async fn podman_machine() -> Result<PodmanMachine, String> {
    tokio::task::spawn_blocking(machine_now)
        .await
        .map_err(|e| format!("reading the Podman machine stopped: {e}"))?
}

/// Creates, replaces or resizes the Podman machine the local cluster runs on.
/// Creating one downloads its image, so it takes minutes.
#[tauri::command]
pub(crate) async fn size_podman_machine(size: MachineSize, recreate: bool) -> Result<(), String> {
    tokio::task::spawn_blocking(move || size_machine(size, recreate))
        .await
        .map_err(|e| format!("sizing the Podman machine stopped: {e}"))?
}

/// Deletes a Podman machine and everything on it.
#[tauri::command]
pub(crate) async fn delete_podman_machine(name: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || delete_machine(&name))
        .await
        .map_err(|e| format!("deleting the Podman machine stopped: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    const LISTING: &str = r#"[
        {"Name": "old", "Running": false, "VMType": "applehv", "CPUs": 2, "Memory": "2147483648", "DiskSize": "107374182400"},
        {"Name": "podman-machine-default", "Running": true, "VMType": "libkrun", "CPUs": 7, "Memory": "8589934592", "DiskSize": "107374182400"}
    ]"#;

    fn host() -> MachineSize {
        MachineSize {
            cpus: 14,
            memory_gib: 48,
            disk_gib: 400,
        }
    }

    #[test]
    fn the_running_machine_is_chosen_with_its_size_in_gib() {
        let machine = chosen(parse_listing(LISTING).unwrap()).unwrap();
        assert_eq!(machine.provider, LIBKRUN);
        assert_eq!(
            machine.size(),
            MachineSize {
                cpus: 7,
                memory_gib: 8,
                disk_gib: 100
            }
        );
        assert!(chosen(parse_listing("[]").unwrap()).is_none());
        assert!(chosen(parse_listing("null").unwrap()).is_none());
    }

    #[test]
    fn a_new_machine_gets_70_percent_of_cores_and_memory_rounded_and_a_small_disk() {
        let machine = machine_of(Vec::new(), host());
        assert_eq!(machine.provider, None);
        let recommended = MachineSize {
            cpus: 10,
            memory_gib: 32,
            disk_gib: RECOMMENDED_DISK_GIB,
        };
        assert_eq!(machine.size, recommended);
        assert_eq!(machine.recommended, recommended);
        assert_eq!(machine.minimum, SMALLEST);
        assert_eq!(machine.limits, host());
        assert!(machine.machines.is_empty());
    }

    #[test]
    fn the_recommended_size_rounds_to_whole_cpus_and_4_gib_of_memory() {
        assert_eq!(rounded_share(16, STEPS.memory_gib), 12);
        assert_eq!(rounded_share(8, STEPS.memory_gib), 4);
        assert_eq!(rounded_share(8, STEPS.cpus), 6);
        assert_eq!(
            recommended(MachineSize {
                cpus: 1,
                memory_gib: 0,
                disk_gib: 0
            }),
            SMALLEST
        );
    }

    #[test]
    fn a_new_machine_is_a_rootful_libkrun_one_that_starts() {
        let args = init_args(MOCK_SIZE).join(" ");
        assert_eq!(
            args,
            "machine init --provider libkrun --rootful --now --cpus 4 --memory 8192 --disk-size 100"
        );
    }

    #[test]
    fn resizing_turns_rootful_and_only_grows_the_disk() {
        let bigger = MachineSize {
            disk_gib: 200,
            ..MOCK_SIZE
        };
        assert_eq!(
            set_args("m", MOCK_SIZE, bigger).join(" "),
            "machine set --rootful --cpus 4 --memory 8192 --disk-size 200 m"
        );
        assert_eq!(
            set_args("m", bigger, MOCK_SIZE).join(" "),
            "machine set --rootful --cpus 4 --memory 8192 m"
        );
    }

    #[test]
    fn the_free_disk_is_read_from_df() {
        let df = "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk3s5 1948455240 12 520093696 3% /System/Volumes/Data\n";
        assert_eq!(available_kib(df), Some(520_093_696));
        assert_eq!(available_kib(""), None);
    }
}
