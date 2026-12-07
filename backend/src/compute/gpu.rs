use crate::cli::config::{update_file, yaml_text};
use crate::env::{home_dir, infer_dir_in};
use crate::error::blocking;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::Emitter;

mod cloud;
mod pod;
mod runpod;

use cloud::{CloudPod, GpuCloud, cloud};
use pod::{ActivePod, GpuSettings, IdleClock, Look, ModelRef, PodSpec, look};

const SETTINGS_FILE: &str = "gpu.yaml";

/// Random bytes in a pod's llama.cpp token, 48 hex characters.
const POD_TOKEN_BYTES: usize = 24;

/// How often the watch looks at a starting pod, and at gpu.yaml while no pod
/// is deployed.
const STARTING_LOOK: Duration = Duration::from_secs(10);

/// How often the watch looks at a pod that serves, to see whether it still works.
const SERVING_LOOK: Duration = Duration::from_secs(30);

/// Serializes every change to the deployed pod - deploying, terminating and
/// the watch's looks - so gpu.yaml changes one step at a time and two clicks
/// never rent two pods. Taken before the file lock `update_file` takes.
static LIFECYCLE: Mutex<()> = Mutex::new(());

fn lifecycle() -> MutexGuard<'static, ()> {
    LIFECYCLE.lock().unwrap_or_else(PoisonError::into_inner)
}

fn settings_path(home: &Path) -> PathBuf {
    infer_dir_in(home).join(SETTINGS_FILE)
}

fn parse_settings(text: &str) -> Result<GpuSettings, String> {
    serde_norway::from_str::<Option<GpuSettings>>(text)
        .map(Option::unwrap_or_default)
        .map_err(|e| {
            format!("~/.infer/{SETTINGS_FILE} is not valid, so it was left untouched: {e}")
        })
}

/// The saved settings, the defaults while gpu.yaml is missing.
fn read_settings_in(home: &Path) -> Result<GpuSettings, String> {
    match std::fs::read_to_string(settings_path(home)) {
        Ok(text) => parse_settings(&text),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(GpuSettings::default()),
        Err(e) => Err(format!("~/.infer/{SETTINGS_FILE} cannot be read: {e}")),
    }
}

/// Applies `change` to the saved settings. A new gpu.yaml is readable by its
/// owner only, since it holds the pod's token.
fn update_settings_in(home: &Path, change: impl FnOnce(&mut GpuSettings)) -> Result<(), String> {
    update_file(&settings_path(home), |existing| {
        let mut settings = existing
            .map(parse_settings)
            .transpose()?
            .unwrap_or_default();
        change(&mut settings);
        yaml_text(&settings)
    })
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_secs())
}

fn new_token() -> String {
    hex::encode(rand::random::<[u8; POD_TOKEN_BYTES]>())
}

/// The env that points the gateway's llamacpp provider at the deployed pod,
/// none while no pod is deployed. The gateway reads it at spawn, so the window
/// restarts the gateway after a deploy or a terminate.
pub(crate) fn llamacpp_env() -> Vec<(&'static str, String)> {
    read_settings_in(&home_dir())
        .ok()
        .and_then(|settings| settings.pod)
        .map(|pod| pod.llamacpp_env())
        .unwrap_or_default()
}

/// Rents a GPU serving `model` and records it. One pod at a time: another
/// deploy waits for this one and is refused while it stands.
fn deploy(home: &Path, gpu_type: &str, model: &str) -> Result<ActivePod, String> {
    let spec = PodSpec::new(gpu_type, ModelRef::parse(model)?, new_token())?;
    let _lifecycle = lifecycle();
    if let Some(pod) = read_settings_in(home)?.pod {
        return Err(format!(
            "Pod {} is still deployed - terminate it before you deploy another",
            pod.id
        ));
    }
    let cloud = cloud()?;
    let placed = cloud.deploy(&spec)?;
    let pod = spec.deployed(placed, unix_now());
    if let Err(error) = update_settings_in(home, |settings| settings.pod = Some(pod.clone())) {
        return Err(abandon(cloud.as_ref(), &pod.id, error));
    }
    Ok(pod)
}

/// The error of a deploy whose pod could not be recorded, once that pod is
/// terminated so it does not bill unseen.
fn abandon(cloud: &dyn GpuCloud, id: &str, error: String) -> String {
    match cloud.terminate(id) {
        Ok(()) => format!("{error} - so pod {id} was terminated"),
        Err(stop) => format!(
            "{error}, and terminating pod {id} failed: {stop} - terminate it in the RunPod console"
        ),
    }
}

/// Terminates the deployed pod, and billing stops. The record goes only once
/// RunPod has let the pod go.
fn terminate(home: &Path) -> Result<(), String> {
    let _lifecycle = lifecycle();
    let Some(pod) = read_settings_in(home)?.pod else {
        return Ok(());
    };
    cloud()?.terminate(&pod.id)?;
    update_settings_in(home, |settings| settings.pod = None)
}

/// One look at the deployed pod, with its outcome recorded in gpu.yaml.
fn look_at_pod(home: &Path, clock: &mut Option<IdleClock>) -> Result<Look, String> {
    let _lifecycle = lifecycle();
    let settings = read_settings_in(home)?;
    if settings.pod.is_none() {
        *clock = None;
        return Ok(Look::NoPod);
    }
    let cloud = cloud()?;
    let found = look(&settings, cloud.as_ref(), clock, Instant::now(), unix_now())?;
    match found {
        Look::BecameReady => update_settings_in(home, |settings| {
            if let Some(pod) = &mut settings.pod {
                pod.ready = true;
            }
        })?,
        Look::Gone | Look::Ended => update_settings_in(home, |settings| settings.pod = None)?,
        Look::NoPod | Look::Starting | Look::Serving => {}
    }
    Ok(found)
}

fn next_look(look: Look) -> Duration {
    match look {
        Look::Serving | Look::BecameReady => SERVING_LOOK,
        Look::NoPod | Look::Starting | Look::Gone | Look::Ended => STARTING_LOOK,
    }
}

/// Watches the deployed pod for the app's lifetime, telling the windows each
/// change. An ended pod leaves the gateway running, so a chat on another
/// provider is not cut, and the gateway skips the pod's models once it is gone.
/// The thread holds nothing to release, so the app's exit ends it.
pub(crate) fn watch_pod(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        let mut clock = None;
        loop {
            let next = match look_at_pod(&home_dir(), &mut clock) {
                Ok(found) => {
                    if found.changes_pod() {
                        let _ = app.emit(crate::events::GPU_POD_CHANGED, ());
                    }
                    next_look(found)
                }
                Err(error) => {
                    eprintln!("watching the GPU pod failed: {error}");
                    STARTING_LOOK
                }
            };
            std::thread::sleep(next);
        }
    });
}

#[tauri::command]
pub(crate) async fn gpu_settings() -> crate::error::Result<GpuSettings> {
    blocking(|| Ok(read_settings_in(&home_dir())?)).await
}

#[tauri::command]
pub(crate) async fn deploy_gpu_pod(
    gpu_type: String,
    model: String,
) -> crate::error::Result<ActivePod> {
    blocking(move || Ok(deploy(&home_dir(), &gpu_type, &model)?)).await
}

#[tauri::command]
pub(crate) async fn terminate_gpu_pod() -> crate::error::Result<()> {
    blocking(|| Ok(terminate(&home_dir())?)).await
}

#[tauri::command]
pub(crate) async fn list_gpu_pods() -> crate::error::Result<Vec<CloudPod>> {
    blocking(|| Ok(cloud()?.list()?)).await
}

/// Minutes a serving pod may idle before the watch ends it, 0 for never.
#[tauri::command]
pub(crate) fn set_gpu_idle_timeout(minutes: u32) -> crate::error::Result<()> {
    Ok(update_settings_in(&home_dir(), |settings| {
        settings.idle_timeout_minutes = minutes
    })?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TempDir;

    fn recorded_pod() -> ActivePod {
        serde_norway::from_str(
            "id: abc123\ngpu_type: NVIDIA L40S\nmodel: bartowski/phi-4-GGUF:Q4_K_M\nendpoint: https://abc123-8080.proxy.runpod.net\ntoken: t0k3n\ncreated_at: 1000\nready: true\n",
        )
        .unwrap()
    }

    #[test]
    fn settings_start_at_the_defaults_and_keep_what_is_saved() {
        let home = TempDir::new("gpu-settings");
        assert_eq!(read_settings_in(&home), Ok(GpuSettings::default()));

        update_settings_in(&home, |settings| settings.idle_timeout_minutes = 15).unwrap();
        update_settings_in(&home, |settings| settings.pod = Some(recorded_pod())).unwrap();
        let saved = read_settings_in(&home).unwrap();
        assert_eq!(saved.idle_timeout_minutes, 15);
        assert_eq!(saved.pod, Some(recorded_pod()));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(settings_path(&home))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600, "gpu.yaml holds the pod's token");
        }
    }

    #[test]
    fn a_broken_gpu_yaml_is_refused_and_left_as_it_is() {
        let home = TempDir::new("gpu-broken");
        std::fs::create_dir_all(infer_dir_in(&home)).unwrap();
        std::fs::write(settings_path(&home), "idle_timeout_minutes: [").unwrap();
        assert!(read_settings_in(&home).is_err());
        assert!(update_settings_in(&home, |settings| settings.pod = None).is_err());
        assert_eq!(
            std::fs::read_to_string(settings_path(&home)).unwrap(),
            "idle_timeout_minutes: ["
        );
    }

    #[test]
    fn a_second_pod_is_refused_while_one_is_deployed() {
        let home = TempDir::new("gpu-second");
        update_settings_in(&home, |settings| settings.pod = Some(recorded_pod())).unwrap();
        let refused = deploy(&home, "NVIDIA L40S", "bartowski/phi-4-GGUF:Q4_K_M").unwrap_err();
        assert!(refused.contains("abc123"), "{refused}");
    }

    #[test]
    fn a_deploy_checks_the_model_and_gpu_before_anything_else() {
        let home = TempDir::new("gpu-invalid");
        assert!(deploy(&home, "NVIDIA L40S", "phi-4").is_err());
        assert!(deploy(&home, " ", "bartowski/phi-4-GGUF:Q4_K_M").is_err());
    }

    #[test]
    fn a_pod_token_is_48_hex_characters_and_never_repeats() {
        let token = new_token();
        assert_eq!(token.len(), 2 * POD_TOKEN_BYTES);
        assert!(token.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(token, new_token());
    }

    #[test]
    fn a_serving_pod_is_looked_at_less_often_than_a_starting_one() {
        assert_eq!(next_look(Look::Serving), SERVING_LOOK);
        assert_eq!(next_look(Look::Starting), STARTING_LOOK);
        assert!(STARTING_LOOK < SERVING_LOOK);
    }
}
