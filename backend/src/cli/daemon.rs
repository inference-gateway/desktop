use crate::cli::launch::infer_env;
use crate::cli::thread::Threads;
use crate::env::{DAEMON_FILE, agent_cwd, home_dir, infer_bin_path, infer_dir_in, mock_mode};
use crate::processes::ProcessSupervisor;
use serde::Serialize;
use std::collections::VecDeque;
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::Emitter;

/// The binding's port when no config names one. It sits below every OS's
/// ephemeral range (Linux starts at 32768, macOS and Windows at 49152), so no
/// program handed a free port by the OS can hold it while the daemon is down.
pub(crate) const DEFAULT_PORT: u16 = 27789;
/// The former default, which `infer init` and this app wrote into the config.
/// It lies in the ephemeral range, so a binding still on it is moved.
const LEGACY_DEFAULT_PORT: u16 = 52789;
const BROWSER_USE_FILE: &str = "browser_use.yaml";
const BOOT_WAIT: Duration = Duration::from_secs(15);
const PROBE: Duration = Duration::from_millis(300);
const BOOT_POLL: Duration = Duration::from_millis(100);

/// The daemon's recent output lines, shared with the readers of its pipes.
pub(crate) type SchedulerLog = Arc<Mutex<VecDeque<String>>>;

/// Where the daemon's binding listens and the token its clients present.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Binding {
    pub(crate) port: u16,
    pub(crate) token: String,
}

/// The extension's connection to the daemon, as the last
/// `browser_extension_status` frame reported it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ExtensionStatus {
    pub(crate) connected: bool,
    pub(crate) version: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct BridgeStatus {
    pub(crate) enabled: bool,
    pub(crate) connected: bool,
    pub(crate) port: u16,
    pub(crate) token: String,
}

fn read_yaml(path: &Path) -> Option<serde_norway::Value> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_norway::from_str(&text).ok()
}

fn port_of(section: Option<&serde_norway::Value>) -> Option<u16> {
    section?
        .get("port")?
        .as_u64()
        .and_then(|p| u16::try_from(p).ok())
        .filter(|p| *p > 0)
}

fn token_of(section: Option<&serde_norway::Value>) -> Option<String> {
    section?
        .get("token")?
        .as_str()
        .filter(|t| !t.is_empty())
        .map(str::to_owned)
}

/// The binding from `daemon.yaml`, falling back to `browser_use.yaml`'s
/// extension port and token. Without a token anywhere, `daemon.yaml` is
/// seeded with the binding on and a fresh token. A binding on the former
/// default port is moved to the default in `daemon.yaml`.
pub(crate) fn binding() -> Result<Binding, String> {
    binding_in(&home_dir())
}

/// The most a client may send onto a session's computer in one file, in
/// bytes: `max_download_mb` of `daemon.yaml`, 10 MB unless it says otherwise.
pub(crate) fn download_limit() -> u64 {
    download_limit_in(&home_dir())
}

const DEFAULT_DOWNLOAD_MB: u64 = 10;

fn download_limit_in(home: &Path) -> u64 {
    read_yaml(&infer_dir_in(home).join(DAEMON_FILE))
        .and_then(|v| v.get("max_download_mb")?.as_u64())
        .filter(|mb| *mb > 0)
        .unwrap_or(DEFAULT_DOWNLOAD_MB)
        * 1024
        * 1024
}

fn binding_in(home: &Path) -> Result<Binding, String> {
    let daemon_path = infer_dir_in(home).join(DAEMON_FILE);
    let daemon = read_yaml(&daemon_path).and_then(|v| v.get("binding").cloned());
    let browser = read_yaml(&infer_dir_in(home).join(BROWSER_USE_FILE))
        .and_then(|v| v.get("extension").cloned());
    let configured = port_of(daemon.as_ref())
        .or_else(|| port_of(browser.as_ref()))
        .unwrap_or(DEFAULT_PORT);
    let port = if configured == LEGACY_DEFAULT_PORT {
        DEFAULT_PORT
    } else {
        configured
    };
    let token = token_of(daemon.as_ref()).or_else(|| token_of(browser.as_ref()));
    match token {
        Some(token) if port == configured => Ok(Binding { port, token }),
        Some(token) => {
            write_binding(&daemon_path, vec![("port", u64::from(port).into())])?;
            Ok(Binding { port, token })
        }
        None => {
            let token = hex::encode(rand::random::<[u8; 16]>());
            write_binding(
                &daemon_path,
                vec![
                    ("enabled", true.into()),
                    ("port", u64::from(port).into()),
                    ("token", token.as_str().into()),
                ],
            )?;
            Ok(Binding { port, token })
        }
    }
}

fn write_binding(path: &Path, keys: Vec<(&str, serde_norway::Value)>) -> Result<(), String> {
    crate::cli::config::update_file(path, |existing| {
        let mut map = crate::cli::config::config_mapping(existing);
        crate::cli::config::set_section(&mut map, "binding", keys);
        crate::cli::config::yaml_text(&map)
    })
}

/// One request to the daemon and its parsed answer. In mock mode the requests
/// that need a workspace are answered by `daemon_mock` through the same
/// parser, so no workspace has to exist. The rest still reach the daemon.
pub(crate) fn ask<T>(
    binding: impl FnOnce() -> Result<Binding, String>,
    request: serde_json::Value,
    timeout: Duration,
    mut parse: impl FnMut(&serde_json::Value) -> Option<T>,
) -> Result<T, String> {
    if mock_mode()
        && let Some(answer) = crate::cli::daemon_mock::answer(&request)
    {
        return parse(&answer)
            .ok_or_else(|| format!("no parser took the mock answer to {}", request["type"]));
    }
    crate::cli::thread::PANEL.exchange(&binding()?, request, timeout, parse)
}

pub(crate) fn reachable(port: u16) -> bool {
    TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), PROBE).is_ok()
}

/// Makes sure a daemon listens on the binding: one that already does is
/// reused, else `infer daemon` starts with the app's env and the binding
/// switched on, and the port is awaited. Wire contract:
/// cli/docs/browser-extension-protocol.md.
pub(crate) fn ensure_running(
    processes: &ProcessSupervisor,
    scheduler_log: &SchedulerLog,
) -> Result<Binding, String> {
    let binding = binding()?;
    if reachable(binding.port) {
        return Ok(binding);
    }
    let log = Arc::clone(scheduler_log);
    let spawn_binding = binding.clone();
    processes.restart_scheduler(move || {
        log.lock()
            .map_err(|error| format!("scheduler log mutex poisoned: {error}"))?
            .clear();
        let mut child = crate::env::command(infer_bin_path())
            .arg("daemon")
            .current_dir(agent_cwd())
            .envs(infer_env())
            .env("INFER_DAEMON_BINDING_ENABLED", "true")
            .env("INFER_DAEMON_BINDING_PORT", spawn_binding.port.to_string())
            .env("INFER_DAEMON_BINDING_TOKEN", &spawn_binding.token)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .map_err(|e| format!("Failed to start infer daemon: {e}"))?;
        if let Some(stdout) = child.stdout.take() {
            crate::scheduler::pipe_logger(stdout, Arc::clone(&log));
        }
        if let Some(stderr) = child.stderr.take() {
            crate::scheduler::pipe_logger(stderr, log);
        }
        Ok(child)
    })?;
    let deadline = Instant::now() + BOOT_WAIT;
    while !reachable(binding.port) {
        if Instant::now() >= deadline {
            return Err(format!(
                "infer daemon did not start listening on port {} (another daemon may hold the pid file)",
                binding.port
            ));
        }
        std::thread::sleep(BOOT_POLL);
    }
    Ok(binding)
}

/// Stops the daemon the app started and closes every thread, so the next chat
/// starts a daemon that sees the new env (auth keys, an updated binary).
pub(crate) fn restart(
    processes: &ProcessSupervisor,
    scheduler_log: &SchedulerLog,
    threads: &Threads,
) -> Result<(), String> {
    threads.close_all();
    processes.stop_scheduler()?;
    ensure_running(processes, scheduler_log).map(|_| ())
}

/// Records the extension's state from a `browser_extension_status` frame and
/// tells every window.
pub(crate) fn extension_status(app: &tauri::AppHandle, status: ExtensionStatus) {
    let state = tauri::Manager::state::<crate::AppState>(app);
    if let Ok(mut current) = state.extension.lock() {
        *current = status;
    }
    let _ = app.emit(
        crate::events::BROWSER_BRIDGE,
        bridge_status(&state.extension),
    );
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(crate) struct Settings {
    pub(crate) enabled: bool,
    pub(crate) backend: String,
    pub(crate) port: u16,
    pub(crate) token: String,
}

impl Settings {
    pub(crate) fn active(&self) -> bool {
        self.enabled && self.backend == "extension"
    }
}

fn browser_use_path(home: &Path) -> PathBuf {
    infer_dir_in(home).join(BROWSER_USE_FILE)
}

fn parse_settings(text: &str) -> Settings {
    let Ok(value) = serde_norway::from_str::<serde_norway::Value>(text) else {
        return Settings::default();
    };
    let ext = value.get("extension");
    Settings {
        enabled: value
            .get("enabled")
            .and_then(serde_norway::Value::as_bool)
            .unwrap_or(false),
        backend: value
            .get("backend")
            .and_then(serde_norway::Value::as_str)
            .unwrap_or("")
            .to_owned(),
        port: port_of(ext).unwrap_or(DEFAULT_PORT),
        token: token_of(ext).unwrap_or_default(),
    }
}

pub(crate) fn read_settings() -> Settings {
    std::fs::read_to_string(browser_use_path(&home_dir()))
        .map(|text| parse_settings(&text))
        .unwrap_or_default()
}

/// Flip `enabled`, and on enable also force `backend: extension` and seed a
/// token if none is set. Every other key the CLI owns is preserved.
fn merge_enabled(existing: Option<&str>, enabled: bool, seed: &str) -> Result<String, String> {
    let mut map = crate::cli::config::config_mapping(existing);
    map.insert("enabled".into(), enabled.into());
    if enabled {
        map.insert("backend".into(), "extension".into());
        let has_token = map
            .get("extension")
            .and_then(|e| e.get("token"))
            .and_then(serde_norway::Value::as_str)
            .is_some_and(|t| !t.is_empty());
        if !has_token {
            crate::cli::config::set_section(&mut map, "extension", vec![("token", seed.into())]);
        }
    }
    crate::cli::config::yaml_text(&map)
}

fn write_enabled(path: &Path, enabled: bool) -> Result<(), String> {
    let seed = hex::encode(rand::random::<[u8; 16]>());
    crate::cli::config::update_file(path, |existing| merge_enabled(existing, enabled, &seed))
}

fn bridge_status(extension: &Mutex<ExtensionStatus>) -> BridgeStatus {
    let settings = read_settings();
    let binding = binding().unwrap_or(Binding {
        port: settings.port,
        token: settings.token.clone(),
    });
    let connected = extension.lock().map(|s| s.connected).unwrap_or(false);
    BridgeStatus {
        enabled: settings.active(),
        connected,
        port: binding.port,
        token: binding.token,
    }
}

#[tauri::command]
pub(crate) fn browser_use_status(state: tauri::State<'_, crate::AppState>) -> BridgeStatus {
    bridge_status(&state.extension)
}

/// Switches browser use through the extension on or off in browser_use.yaml.
/// The daemon reads it when it starts, so the one the app owns is restarted.
#[tauri::command]
pub(crate) async fn set_browser_use_enabled(
    enabled: bool,
    app: tauri::AppHandle,
) -> Result<BridgeStatus, String> {
    let current = crate::blocking_with_state(app.clone(), move |state| {
        write_enabled(&browser_use_path(&home_dir()), enabled)?;
        restart(&state.processes, &state.scheduler_log, &state.threads)?;
        Ok(bridge_status(&state.extension))
    })
    .await?;
    let _ = app.emit(crate::events::BROWSER_BRIDGE, current.clone());
    Ok(current)
}

pub(crate) fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TempDir;

    #[test]
    fn download_limit_reads_daemon_yaml_and_defaults_to_ten_megabytes() {
        let home = TempDir::new("daemon-download-limit");
        let infer = infer_dir_in(&home);
        std::fs::create_dir_all(&infer).unwrap();
        assert_eq!(download_limit_in(&home), 10 * 1024 * 1024);

        std::fs::write(infer.join(DAEMON_FILE), "max_download_mb: 25\n").unwrap();
        assert_eq!(download_limit_in(&home), 25 * 1024 * 1024);

        std::fs::write(infer.join(DAEMON_FILE), "max_download_mb: 0\n").unwrap();
        assert_eq!(download_limit_in(&home), 10 * 1024 * 1024);
    }

    #[test]
    fn binding_prefers_daemon_yaml_then_browser_use_then_seeds() {
        let home = TempDir::new("daemon-binding");
        let infer = infer_dir_in(&home);
        std::fs::create_dir_all(&infer).unwrap();

        let seeded = binding_in(&home).unwrap();
        assert_eq!(seeded.port, DEFAULT_PORT);
        assert_eq!(seeded.token.len(), 32);
        let written = std::fs::read_to_string(infer.join(DAEMON_FILE)).unwrap();
        assert!(written.contains("enabled: true"));
        assert!(written.contains(&seeded.token));
        assert_eq!(binding_in(&home).unwrap(), seeded);

        std::fs::write(
            infer.join(BROWSER_USE_FILE),
            "enabled: true\nbackend: extension\nextension:\n  port: 6000\n  token: ext\n",
        )
        .unwrap();
        std::fs::remove_file(infer.join(DAEMON_FILE)).unwrap();
        assert_eq!(
            binding_in(&home).unwrap(),
            Binding {
                port: 6000,
                token: "ext".into()
            }
        );

        std::fs::write(
            infer.join(DAEMON_FILE),
            "binding:\n  enabled: true\n  port: 7000\n  token: dae\n",
        )
        .unwrap();
        assert_eq!(
            binding_in(&home).unwrap(),
            Binding {
                port: 7000,
                token: "dae".into()
            }
        );
    }

    #[test]
    fn binding_moves_off_the_former_default_port() {
        let home = TempDir::new("daemon-binding-legacy");
        let infer = infer_dir_in(&home);
        std::fs::create_dir_all(&infer).unwrap();
        let moved = Binding {
            port: DEFAULT_PORT,
            token: "ext".into(),
        };

        std::fs::write(
            infer.join(BROWSER_USE_FILE),
            "extension:\n  port: 52789\n  token: ext\n",
        )
        .unwrap();
        assert_eq!(binding_in(&home).unwrap(), moved);
        let written = std::fs::read_to_string(infer.join(DAEMON_FILE)).unwrap();
        assert!(
            written.contains(&format!("port: {DEFAULT_PORT}")),
            "{written}"
        );
        assert!(!written.contains("token"), "{written}");
        assert_eq!(binding_in(&home).unwrap(), moved);

        std::fs::write(
            infer.join(DAEMON_FILE),
            "binding:\n  enabled: false\n  port: 52789\n  token: dae\n",
        )
        .unwrap();
        assert_eq!(binding_in(&home).unwrap().port, DEFAULT_PORT);
        let written = std::fs::read_to_string(infer.join(DAEMON_FILE)).unwrap();
        assert!(written.contains("enabled: false"), "{written}");
        assert!(written.contains("token: dae"), "{written}");
    }

    #[test]
    fn merge_enabled_seeds_token_and_preserves_other_keys() {
        let existing = "enabled: false\nheadless: true\nextension:\n  port: 1234\n";
        let out = merge_enabled(Some(existing), true, "seed").unwrap();
        let v: serde_norway::Value = serde_norway::from_str(&out).unwrap();
        assert_eq!(v["enabled"].as_bool(), Some(true));
        assert_eq!(v["backend"].as_str(), Some("extension"));
        assert_eq!(v["headless"].as_bool(), Some(true));
        assert_eq!(v["extension"]["port"].as_u64(), Some(1234));
        assert_eq!(v["extension"]["token"].as_str(), Some("seed"));

        let kept = merge_enabled(Some(&out), true, "other").unwrap();
        let v: serde_norway::Value = serde_norway::from_str(&kept).unwrap();
        assert_eq!(v["extension"]["token"].as_str(), Some("seed"));

        let off = merge_enabled(Some(&kept), false, "x").unwrap();
        let v: serde_norway::Value = serde_norway::from_str(&off).unwrap();
        assert_eq!(v["enabled"].as_bool(), Some(false));
        assert_eq!(v["extension"]["token"].as_str(), Some("seed"));
    }
}
