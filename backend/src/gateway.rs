use crate::AppState;
use crate::cli::config::auth_env;
use crate::cli::infer::gateway_url;
use crate::cli::launch::collector_env;
use crate::env::{gateway_bin_path, gateway_download_supported, local_gateway_build_from_env};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

// --- Gateway lifecycle (desktop-owned) ---
// The desktop installs the inference-gateway binary through the CLI and runs it itself so /v1/models
// stays served. Once it's up, `infer agent` detects it (its own isBinaryRunning
// health check) and won't start a competing gateway.

/// How the desktop wants the gateway brought up: keep whatever is already
/// serving the URL, respawn the owned process with fresh env (API keys,
/// AUDIO_ENABLED), or replace the binary first. The IPC `force` flag maps to
/// `Reinstall` because a fresh binary needs a restart, so the redundant
/// `(force, restart)` pair cannot be expressed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum GatewayStart {
    Reuse,
    Restart,
    Reinstall,
}

impl GatewayStart {
    /// Without download support (Windows) a reinstall has no new binary to
    /// install, so it becomes `Reuse`: the gateway already serving the URL -
    /// desktop-owned or external - keeps running instead of being stopped for
    /// a download that fails.
    fn from_flags(force: bool, restart: bool, download_supported: bool) -> Self {
        match (force, restart) {
            (false, false) => Self::Reuse,
            (false, true) => Self::Restart,
            (true, _) if download_supported => Self::Reinstall,
            (true, _) => Self::Reuse,
        }
    }
}

/// The local build the desktop was pointed at, or why it cannot run.
fn existing_local_build(build: PathBuf) -> Result<PathBuf, String> {
    if build.is_file() {
        return Ok(build);
    }
    Err(format!(
        "INFERENCE_GATEWAY_BIN names {}, which is not a file",
        build.display()
    ))
}

/// Probe timeout when testing whether the gateway port answers.
const GATEWAY_PROBE_TIMEOUT: Duration = Duration::from_millis(750);

pub(crate) fn gateway_reachable() -> bool {
    let url = format!("{}/v1/models", gateway_url().trim_end_matches('/'));
    let config = ureq::Agent::config_builder()
        .timeout_global(Some(GATEWAY_PROBE_TIMEOUT))
        .build();
    ureq::Agent::new_with_config(config)
        .get(&url)
        .call()
        .is_ok()
}

/// Whether a gateway already serving `url` can be reused. Decided once
/// everything the desktop owns has stopped, so whatever answers is foreign.
/// `Reuse` adopts it - that is how an externally run gateway is supported -
/// while `Restart` and `Reinstall` respawn with fresh env and cannot take a
/// held port, so a foreign gateway is an error the user can act on.
pub(crate) fn reuse_running_gateway(
    reachable: bool,
    mode: GatewayStart,
    url: &str,
) -> Result<bool, String> {
    if !reachable {
        return Ok(false);
    }
    if mode != GatewayStart::Reuse {
        return Err(format!(
            "{url} is already served by a gateway the desktop does not own, so it cannot be restarted with the current settings; stop that process and try again"
        ));
    }
    Ok(true)
}

/// The CLI's `gateway.version` that follows the newest gateway release.
const LATEST_GATEWAY_VERSION: &str = "latest";

/// The `gateway.version` a reinstall leaves in the CLI config: the release the
/// user picked, or the latest one. The CLI then keeps the gateway on it.
fn chosen_gateway_version(tag: Option<&str>) -> &str {
    tag.unwrap_or(LATEST_GATEWAY_VERSION)
}

/// The release a reinstall installs: the one picked, otherwise the newest the
/// update check sees. Naming it keeps the CLI from looking `latest` up itself,
/// a lookup it gives a few seconds and silently keeps the old binary after.
fn release_to_install(tag: Option<&str>) -> Option<String> {
    tag.map(str::to_owned).or_else(|| {
        crate::updates::recent_tags(crate::updates::GATEWAY_REPO)
            .into_iter()
            .next()
    })
}

fn gateway_install_args(release: Option<&str>) -> Vec<&str> {
    match release {
        Some(tag) => vec!["gateway", "install", "--version", tag],
        None => vec!["gateway", "install"],
    }
}

/// The binary a reinstall left behind, against the release it asked for.
fn installed_release_matches(bin: &Path, release: Option<&str>) -> Result<(), String> {
    let Some(wanted) = release.and_then(crate::updates::parse_version) else {
        return Ok(());
    };
    match crate::updates::installed_version(bin, "--version") {
        Some(installed) if installed != wanted => Err(format!(
            "infer gateway install left gateway {installed} in place instead of {wanted}"
        )),
        _ => Ok(()),
    }
}

fn run_infer(args: &[&str]) -> Result<(), String> {
    let output = crate::cli::launch::infer_base_command()
        .args(args)
        .output()
        .map_err(|e| format!("Failed to run infer {}: {e}", args.join(" ")))?;
    if output.status.success() {
        return Ok(());
    }
    Err(crate::cli::binaries::cli_error(&output.stderr))
}

/// Install the gateway binary through the CLI, the single owner of it, when
/// it is missing or a reinstall is asked for. A reinstall first records the
/// release to run as the CLI's `gateway.version`, so the CLI does not replace
/// it with another one later. The desktop downloads nothing itself.
pub(crate) fn ensure_gateway_binary(
    mode: GatewayStart,
    tag: Option<&str>,
) -> Result<PathBuf, String> {
    if let Some(build) = local_gateway_build_from_env() {
        return existing_local_build(build);
    }
    let bin = gateway_bin_path();
    if bin.exists() && mode != GatewayStart::Reinstall {
        return Ok(bin);
    }
    if !gateway_download_supported() {
        return Err("Automatic gateway download is not supported on Windows yet".into());
    }

    let release = match mode {
        GatewayStart::Reinstall => {
            crate::cli::config::update_config_file(|existing| {
                crate::cli::config::merge_gateway_version(existing, chosen_gateway_version(tag))
            })?;
            release_to_install(tag)
        }
        _ => None,
    };
    run_infer(&gateway_install_args(release.as_deref()))?;

    if !bin.exists() {
        return Err("infer gateway install left no gateway binary".into());
    }
    installed_release_matches(&bin, release.as_deref())?;
    Ok(bin)
}

/// Env vars that switch on /v1/audio/speech in the gateway so the CLI's
/// TextToSpeech tool (engine "gateway") can reach it. The gateway defaults
/// audio off. Read at spawn, so toggling TTS needs a gateway restart.
pub(crate) fn audio_env(
    tts_enabled: bool,
    auto_download: bool,
) -> Vec<(&'static str, &'static str)> {
    if tts_enabled {
        vec![
            ("AUDIO_ENABLED", "true"),
            (
                "AUDIO_LOCAL_AUTO_DOWNLOAD",
                if auto_download { "true" } else { "false" },
            ),
        ]
    } else {
        vec![]
    }
}

/// Env var that serves the gateway's Videos API for the CLI's TextToVideo
/// tool. The gateway defaults it off. Read at spawn, like `audio_env`.
fn video_env(ttv_enabled: bool) -> Option<(&'static str, &'static str)> {
    ttv_enabled.then_some(("VIDEOS_ENABLED", "true"))
}

/// Env var that serves the gateway's Decisions API, which the CLI's rooms
/// router asks whom an unmentioned post is for. The CLI routes on its default
/// model unless rooms.yaml empties `router.model`. Read at spawn, like `audio_env`.
fn decisions_env(rooms_yaml: Option<&str>) -> Option<(&'static str, &'static str)> {
    let rooms: Option<serde_norway::Value> =
        rooms_yaml.and_then(|text| serde_norway::from_str(text).ok());
    let model = rooms.as_ref().and_then(|r| r["router"]["model"].as_str());
    (model != Some("")).then_some(("DECISIONS_ENABLED", "true"))
}

fn rooms_yaml() -> Option<String> {
    std::fs::read_to_string(crate::room_config::rooms_path()).ok()
}

pub(crate) fn spawn_gateway(bin: &Path) -> Result<std::process::Child, String> {
    let cfg = crate::cli::config::read_config();
    crate::env::command(bin)
        .envs(auth_env())
        .envs(crate::compute::rented_gpu::llamacpp_env())
        .envs(collector_env())
        .envs(audio_env(
            cfg.text_to_speech_enabled,
            cfg.text_to_speech_auto_download,
        ))
        .envs(video_env(cfg.text_to_video_enabled))
        .envs(decisions_env(rooms_yaml().as_deref()))
        .env("TELEMETRY_ENABLED", "true")
        .env("TELEMETRY_TRACING_ENABLED", "true")
        .env("IMAGES_ENABLED", "true")
        .env("TRANSCRIPTIONS_ENABLED", "true")
        .env("CLIENT_RESPONSE_HEADER_TIMEOUT", "200s")
        .env("SERVER_WRITE_TIMEOUT", "200s")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| format!("Failed to start gateway: {e}"))
}

#[tauri::command]
pub(crate) async fn start_gateway(
    state: tauri::State<'_, AppState>,
    force: bool,
    restart: bool,
    tag: Option<String>,
) -> Result<(), String> {
    let processes = Arc::clone(&state.processes);
    tokio::task::spawn_blocking(move || {
        processes.start_gateway(
            GatewayStart::from_flags(force, restart, gateway_download_supported()),
            tag.as_deref(),
        )
    })
    .await
    .map_err(|error| format!("gateway startup task failed: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_local_gateway_build_has_to_be_a_file() {
        let dir = crate::test_support::TempDir::new("local-gateway");
        let build = dir.join("inference-gateway");
        let missing = existing_local_build(build.clone()).unwrap_err();
        assert!(missing.contains("INFERENCE_GATEWAY_BIN"), "{missing}");

        std::fs::write(&build, "").unwrap();
        assert_eq!(existing_local_build(build.clone()), Ok(build));
    }

    #[test]
    fn a_reinstall_records_the_picked_release_or_the_latest() {
        assert_eq!(chosen_gateway_version(Some("v0.63.1")), "v0.63.1");
        assert_eq!(chosen_gateway_version(None), LATEST_GATEWAY_VERSION);
    }

    #[test]
    fn a_reinstall_names_the_release_the_cli_installs() {
        assert_eq!(
            gateway_install_args(Some("v0.71.3")),
            ["gateway", "install", "--version", "v0.71.3"]
        );
        assert_eq!(gateway_install_args(None), ["gateway", "install"]);
    }

    #[test]
    fn a_missing_gateway_only_counts_against_the_release_asked_for() {
        let missing = Path::new("/nonexistent/inference-gateway");
        assert_eq!(installed_release_matches(missing, None), Ok(()));
        assert_eq!(installed_release_matches(missing, Some("v0.71.3")), Ok(()));
    }

    #[test]
    fn from_flags_maps_flag_pairs_to_start_modes() {
        for (force, restart, mode) in [
            (false, false, GatewayStart::Reuse),
            (false, true, GatewayStart::Restart),
            (true, false, GatewayStart::Reinstall),
            (true, true, GatewayStart::Reinstall),
        ] {
            assert_eq!(GatewayStart::from_flags(force, restart, true), mode);
        }
    }

    #[test]
    fn from_flags_keeps_the_gateway_up_when_it_cannot_be_downloaded() {
        for (force, restart, mode) in [
            (false, false, GatewayStart::Reuse),
            (false, true, GatewayStart::Restart),
            (true, false, GatewayStart::Reuse),
            (true, true, GatewayStart::Reuse),
        ] {
            assert_eq!(GatewayStart::from_flags(force, restart, false), mode);
        }
    }

    #[test]
    fn reuse_running_gateway_adopts_a_foreign_gateway_only_in_reuse_mode() {
        for (mode, reachable, reuse) in [
            (GatewayStart::Reuse, false, false),
            (GatewayStart::Restart, false, false),
            (GatewayStart::Reinstall, false, false),
            (GatewayStart::Reuse, true, true),
        ] {
            assert_eq!(reuse_running_gateway(reachable, mode, "u"), Ok(reuse));
        }
        for mode in [GatewayStart::Restart, GatewayStart::Reinstall] {
            let err = reuse_running_gateway(true, mode, "http://localhost:8080")
                .expect_err("a foreign gateway cannot be restarted");
            assert!(err.contains("http://localhost:8080"), "{err}");
        }
    }

    #[test]
    fn decisions_are_served_unless_rooms_yaml_empties_the_router_model() {
        let on = Some(("DECISIONS_ENABLED", "true"));
        assert_eq!(decisions_env(None), on);
        assert_eq!(decisions_env(Some("rooms:\n  - name: release\n")), on);
        assert_eq!(
            decisions_env(Some("router:\n  model: ollama_cloud/glm-5.3-flash\n")),
            on
        );
        assert_eq!(decisions_env(Some("router:\n  model: \"\"\n")), None);
    }

    #[test]
    fn audio_env_sets_audio_vars_only_when_tts_enabled() {
        assert!(audio_env(false, true).is_empty());
        assert_eq!(
            audio_env(true, true),
            vec![
                ("AUDIO_ENABLED", "true"),
                ("AUDIO_LOCAL_AUTO_DOWNLOAD", "true")
            ]
        );
        assert_eq!(
            audio_env(true, false)[1],
            ("AUDIO_LOCAL_AUTO_DOWNLOAD", "false")
        );
    }
}
