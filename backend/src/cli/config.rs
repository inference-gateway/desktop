use crate::env::{config_path, home_dir, infer_dir_in};
use serde_norway::{Mapping, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// App-owned provider key store at ~/.infer/auth.yaml: a flat YAML map of
/// provider key env vars to values (`OPENAI_API_KEY: sk-...`). infer reads this
/// file too, as the lowest-precedence source after the system environment and
/// the project .env. The desktop additionally injects the pairs as env vars
/// when spawning `infer`.
fn auth_path(home: &Path) -> PathBuf {
    infer_dir_in(home).join("auth.yaml")
}

/// A missing or malformed file yields no keys, matching the CLI's own reader.
fn read_auth_in(home: &Path) -> BTreeMap<String, String> {
    std::fs::read_to_string(auth_path(home))
        .ok()
        .and_then(|s| serde_norway::from_str(&s).ok())
        .unwrap_or_default()
}

pub(crate) fn read_auth() -> BTreeMap<String, String> {
    read_auth_in(&home_dir())
}

/// Non-empty (KEY, value) pairs to inject as environment variables. An agent's
/// AgentMail owner key stays out, so no worker can change its allowlist, inboxes or keys.
/// A secret stays out too, since it goes only where Settings > Secrets assigns it,
/// and so does the RunPod key, which rents GPUs on the user's bill.
pub(crate) fn auth_env() -> Vec<(String, String)> {
    api_keys_in(read_auth())
}

fn api_keys_in(auth: BTreeMap<String, String>) -> Vec<(String, String)> {
    auth.into_iter()
        .filter(|(_, v)| !v.is_empty())
        .filter(|(k, _)| !k.starts_with(AGENT_KEY_PREFIX) && !k.starts_with(SECRET_KEY_PREFIX))
        .filter(|(k, _)| k != RUNPOD_API_KEY)
        .collect()
}

/// The auth.yaml key holding the RunPod API key the on-demand GPU under
/// Settings > Compute deploys pods with, the name the CLI's `infer compute gpus`
/// reads it under too.
pub(crate) const RUNPOD_API_KEY: &str = "RUNPOD_API_KEY";

/// The auth.yaml key prefix of a secret's value. It is no environment variable
/// name, so neither the CLI nor `auth_env` ever reads one as a provider key.
const SECRET_KEY_PREFIX: &str = "secret/";

fn secret_key_name(label: &str) -> String {
    format!("{SECRET_KEY_PREFIX}{label}")
}

/// The value of the secret `label`, empty when it has none.
pub(crate) fn secret_value_in(home: &Path, label: &str) -> String {
    read_auth_in(home)
        .remove(&secret_key_name(label))
        .unwrap_or_default()
}

/// Saves the value of the secret `label`. A blank value clears it.
pub(crate) fn set_secret_value_in(home: &Path, label: &str, value: &str) -> Result<(), String> {
    set_auth_key_in(home, &secret_key_name(label), value)
}

/// The auth.yaml key prefix that scopes store entries to one agent: an AgentMail
/// API key per agent, never a provider env var.
const AGENT_KEY_PREFIX: &str = "AGENTMAIL_API_KEY_";

/// The auth.yaml key holding agent `name`'s AgentMail API key: a secret
/// beside the provider keys, keyed by its full name and only read back by
/// the desktop, which provisions and syncs that agent's inbox with it.
pub(crate) fn agent_key_name(agent: &str) -> String {
    format!("{AGENT_KEY_PREFIX}{agent}")
}

pub(crate) fn agent_api_key_in(home: &Path, agent: &str) -> String {
    read_auth_in(home)
        .get(&agent_key_name(agent))
        .map(|key| key.trim())
        .unwrap_or("")
        .to_owned()
}

/// Saves one agent's AgentMail API key. A blank value clears the entry.
pub(crate) fn set_agent_api_key_in(home: &Path, agent: &str, key: &str) -> Result<(), String> {
    set_auth_key_in(home, &agent_key_name(agent), key)
}

/// Saves one auth.yaml entry, leaving every other one alone. A blank value
/// clears the entry.
fn set_auth_key_in(home: &Path, key: &str, value: &str) -> Result<(), String> {
    merge_auth_in(home, BTreeMap::from([(key.to_owned(), value.to_owned())]))
}

/// Saves `keys` over the stored ones and keeps every other entry, so saving
/// the API Keys never drops an agent's key or a secret. A blank value clears
/// its key. The file ends up readable by its owner only, which the CLI warns
/// about when it is broader - an existing file is re-tightened too.
pub(crate) fn merge_auth_in(home: &Path, keys: BTreeMap<String, String>) -> Result<(), String> {
    let path = auth_path(home);
    update_file(&path, |existing| merged_auth(existing, keys))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(OWNER_ONLY))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// auth.yaml with `keys` saved over the entries of `existing`, blank values
/// dropped. An entry that is not text is an error, so a save never drops a
/// key it could not read.
fn merged_auth(existing: Option<&str>, keys: BTreeMap<String, String>) -> Result<String, String> {
    let mut stored: BTreeMap<String, String> = match existing.filter(|text| !text.trim().is_empty())
    {
        Some(text) => serde_norway::from_str::<Option<_>>(text)
            .map_err(|e| {
                format!(
                    "auth.yaml is not a list of names and values, so it was left untouched: {e}"
                )
            })?
            .unwrap_or_default(),
        None => BTreeMap::new(),
    };
    for (key, value) in keys {
        match value.trim() {
            "" => stored.remove(&key),
            value => stored.insert(key, value.to_owned()),
        };
    }
    stored.retain(|_, value| !value.trim().is_empty());
    yaml_text(&stored)
}

/// The cap `agent_mail.allowed_recipients` in config.yaml puts on every agent's
/// allowed recipients: addresses or whole domains, empty for no cap.
/// ponytail: an unreadable config.yaml means no cap, like every other config key.
pub(crate) fn agent_mail_cap_in(home: &Path) -> Vec<String> {
    std::fs::read_to_string(infer_dir_in(home).join("config.yaml"))
        .ok()
        .and_then(|text| serde_norway::from_str::<serde_norway::Value>(&text).ok())
        .and_then(|config| {
            config
                .get("agent_mail")?
                .get("allowed_recipients")?
                .as_sequence()
                .cloned()
        })
        .unwrap_or_default()
        .iter()
        .filter_map(|entry| entry.as_str().map(str::to_owned))
        .collect()
}

/// Desktop-facing config fields read from ~/.infer/config.yaml - the Settings
/// UI's slice of the CLI config, serialized to/from the CLI verbatim. Field names
/// mirror the config keys (e.g. `postgres_host` for `postgres.host`). Empty
/// string fields mean unset, so the CLI keeps its own defaults, and relative
/// storage paths resolve only for spawned processes.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub(crate) struct DesktopConfig {
    pub(crate) storage_backend: String,
    pub(crate) storage_directory: String,
    pub(crate) gateway_url: String,
    pub(crate) default_model: String,
    pub(crate) sqlite_path: String,
    pub(crate) postgres_host: String,
    pub(crate) postgres_port: String,
    pub(crate) postgres_database: String,
    pub(crate) postgres_username: String,
    pub(crate) postgres_password: String,
    pub(crate) postgres_ssl_mode: String,
    pub(crate) redis_host: String,
    pub(crate) redis_port: String,
    pub(crate) redis_password: String,
    pub(crate) redis_db: String,
    pub(crate) d1_account_id: String,
    pub(crate) d1_database_id: String,
    pub(crate) d1_api_token: String,
    pub(crate) d1_base_url: String,
    pub(crate) extra_instructions: String,
    pub(crate) system_prompt: String,
    pub(crate) schedule_enabled: bool,
    pub(crate) scheduler_backend: String,
    pub(crate) scheduler_github_repository: String,
    pub(crate) scheduler_github_app_client_id_secret: String,
    pub(crate) scheduler_github_app_private_key_secret: String,
    pub(crate) scheduler_github_bot_name: String,
    pub(crate) scheduler_github_bot_email: String,
    pub(crate) scheduler_github_pull_requests: bool,
    pub(crate) scheduler_github_artifacts_enabled: bool,
    pub(crate) scheduler_github_artifacts_poll_interval: String,
    pub(crate) scheduler_github_artifacts_initial_delay: String,
    pub(crate) scheduler_github_artifacts_max_attempts: String,
    pub(crate) scheduler_github_artifacts_rate_limit_backoff: String,
    pub(crate) projects_root: String,
    pub(crate) projects_backend: String,
    pub(crate) projects_github_repository: String,
    pub(crate) projects_max_file_size_mb: String,
    pub(crate) projects_allowed_mimes: String,
    #[serde(default)]
    pub(crate) text_to_speech_enabled: bool,
    #[serde(default)]
    pub(crate) text_to_speech_model: String,
    #[serde(default)]
    pub(crate) text_to_speech_voice: String,
    #[serde(default = "enabled_by_default")]
    pub(crate) text_to_speech_auto_download: bool,
    #[serde(default)]
    pub(crate) text_to_speech_output_dir: String,
    #[serde(default)]
    pub(crate) text_to_speech_require_approval: bool,
    #[serde(default)]
    pub(crate) text_to_video_enabled: bool,
    #[serde(default)]
    pub(crate) text_to_video_avatar_model: String,
    #[serde(default)]
    pub(crate) vision_annotator_model: String,
    #[serde(default = "default_true")]
    pub(crate) status_bar_enabled: bool,
    #[serde(default)]
    pub(crate) next_step_suggestions_enabled: bool,
}

fn default_true() -> bool {
    true
}

/// Allowlist defaults written into config files by `merge_config` in earlier
/// releases. A stored value equal to one of these was never hand-edited, so it
/// reads as unset and the current default applies - otherwise every install
/// that ever saved Settings stays pinned to the list that was current then,
/// and an extended default never reaches it.
const SUPERSEDED_ALLOWED_MIMES: &[&str] =
    &["pdf,png,jpg,jpeg,heic,heif,gif,webp,mp4,mov,txt,md,csv"];

pub(crate) fn default_config() -> DesktopConfig {
    DesktopConfig {
        storage_backend: "jsonl".into(),
        storage_directory: String::new(),
        gateway_url: "http://localhost:8080".into(),
        default_model: String::new(),
        sqlite_path: String::new(),
        postgres_host: "localhost".into(),
        postgres_port: "5432".into(),
        postgres_database: "infer_conversations".into(),
        postgres_username: String::new(),
        postgres_password: String::new(),
        postgres_ssl_mode: "prefer".into(),
        redis_host: "localhost".into(),
        redis_port: "6379".into(),
        redis_password: String::new(),
        redis_db: "0".into(),
        d1_account_id: String::new(),
        d1_database_id: String::new(),
        d1_api_token: String::new(),
        d1_base_url: "https://api.cloudflare.com/client/v4".into(),
        extra_instructions: String::new(),
        system_prompt: String::new(),
        schedule_enabled: false,
        scheduler_backend: "local".into(),
        scheduler_github_repository: String::new(),
        scheduler_github_app_client_id_secret: "APP_CLIENT_ID".into(),
        scheduler_github_app_private_key_secret: "APP_PRIVATE_KEY".into(),
        scheduler_github_bot_name: "infer".into(),
        scheduler_github_bot_email: "infer@users.noreply.github.com".into(),
        scheduler_github_pull_requests: false,
        scheduler_github_artifacts_enabled: true,
        scheduler_github_artifacts_poll_interval: "10m".into(),
        scheduler_github_artifacts_initial_delay: "1m".into(),
        scheduler_github_artifacts_max_attempts: "3".into(),
        scheduler_github_artifacts_rate_limit_backoff: "1h".into(),
        projects_root: crate::projects::default_projects_root(&home_dir()),
        projects_backend: "local".into(),
        projects_github_repository: ".projects".into(),
        projects_max_file_size_mb: "500".into(),
        projects_allowed_mimes:
            "pdf,png,jpg,jpeg,heic,heif,gif,webp,mp4,mov,webm,mp3,wav,m4a,aac,txt,md,csv".into(),
        text_to_speech_enabled: false,
        text_to_speech_model: String::new(),
        text_to_speech_voice: String::new(),
        text_to_speech_auto_download: true,
        text_to_speech_output_dir: String::new(),
        text_to_speech_require_approval: false,
        text_to_video_enabled: false,
        text_to_video_avatar_model: String::new(),
        status_bar_enabled: true,
        next_step_suggestions_enabled: false,
        vision_annotator_model: String::new(),
    }
}

/// Pure core of `read_config`, split out so field extraction is testable
/// without touching ~/.infer.
pub(crate) fn config_from_value(
    val: &serde_norway::Value,
    home: &std::path::Path,
) -> DesktopConfig {
    let str_at = |path: &[&str]| -> Option<String> {
        let mut cur = val;
        for key in path {
            cur = cur.get(key)?;
        }
        cur.as_str().filter(|s| !s.is_empty()).map(str::to_string)
    };
    let int_at = |path: &[&str]| -> Option<i64> {
        let mut cur = val;
        for key in path {
            cur = cur.get(key)?;
        }
        cur.as_i64()
    };
    let bool_at = |path: &[&str]| -> Option<bool> {
        let mut cur = val;
        for key in path {
            cur = cur.get(key)?;
        }
        cur.as_bool()
    };
    let d = default_config();
    DesktopConfig {
        storage_backend: str_at(&["storage", "type"]).unwrap_or_else(|| "jsonl".into()),
        storage_directory: str_at(&["storage", "jsonl", "path"]).unwrap_or_default(),
        gateway_url: str_at(&["gateway", "url"]).unwrap_or_else(|| "http://localhost:8080".into()),
        default_model: str_at(&["agent", "model"])
            .or_else(|| str_at(&["default_model"]))
            .unwrap_or_default(),
        sqlite_path: str_at(&["storage", "sqlite", "path"]).unwrap_or(d.sqlite_path),
        postgres_host: str_at(&["storage", "postgres", "host"]).unwrap_or(d.postgres_host),
        postgres_port: int_at(&["storage", "postgres", "port"])
            .map(|p| p.to_string())
            .unwrap_or(d.postgres_port),
        postgres_database: str_at(&["storage", "postgres", "database"])
            .unwrap_or(d.postgres_database),
        postgres_username: str_at(&["storage", "postgres", "username"])
            .unwrap_or(d.postgres_username),
        postgres_password: str_at(&["storage", "postgres", "password"])
            .unwrap_or(d.postgres_password),
        postgres_ssl_mode: str_at(&["storage", "postgres", "ssl_mode"])
            .unwrap_or(d.postgres_ssl_mode),
        redis_host: str_at(&["storage", "redis", "host"]).unwrap_or(d.redis_host),
        redis_port: int_at(&["storage", "redis", "port"])
            .map(|p| p.to_string())
            .unwrap_or(d.redis_port),
        redis_password: str_at(&["storage", "redis", "password"]).unwrap_or(d.redis_password),
        redis_db: int_at(&["storage", "redis", "db"])
            .map(|p| p.to_string())
            .unwrap_or(d.redis_db),
        d1_account_id: str_at(&["storage", "d1", "account_id"]).unwrap_or(d.d1_account_id),
        d1_database_id: str_at(&["storage", "d1", "database_id"]).unwrap_or(d.d1_database_id),
        d1_api_token: str_at(&["storage", "d1", "api_token"]).unwrap_or(d.d1_api_token),
        d1_base_url: str_at(&["storage", "d1", "base_url"]).unwrap_or(d.d1_base_url),
        extra_instructions: str_at(&["extra_instructions"]).unwrap_or_default(),
        system_prompt: str_at(&["system_prompt"]).unwrap_or_default(),
        schedule_enabled: d.schedule_enabled,
        scheduler_backend: str_at(&["scheduler", "backend"]).unwrap_or(d.scheduler_backend),
        projects_root: str_at(&["projects", "root"])
            .unwrap_or_else(|| crate::projects::default_projects_root(home)),
        projects_backend: str_at(&["projects", "backend"]).unwrap_or(d.projects_backend),
        projects_github_repository: str_at(&["projects", "github", "repository"])
            .unwrap_or(d.projects_github_repository),
        projects_max_file_size_mb: int_at(&["projects", "max_file_size_mb"])
            .map(|p| p.to_string())
            .unwrap_or(d.projects_max_file_size_mb),
        projects_allowed_mimes: str_at(&["projects", "allowed_mimes"])
            .filter(|v| !SUPERSEDED_ALLOWED_MIMES.contains(&v.as_str()))
            .unwrap_or(d.projects_allowed_mimes),
        scheduler_github_repository: str_at(&["scheduler", "github", "repository"])
            .unwrap_or(d.scheduler_github_repository),
        scheduler_github_app_client_id_secret: str_at(&[
            "scheduler",
            "github",
            "app_client_id_secret",
        ])
        .unwrap_or(d.scheduler_github_app_client_id_secret),
        scheduler_github_app_private_key_secret: str_at(&[
            "scheduler",
            "github",
            "app_private_key_secret",
        ])
        .unwrap_or(d.scheduler_github_app_private_key_secret),
        scheduler_github_bot_name: str_at(&["scheduler", "github", "bot_name"])
            .unwrap_or(d.scheduler_github_bot_name),
        scheduler_github_bot_email: str_at(&["scheduler", "github", "bot_email"])
            .unwrap_or(d.scheduler_github_bot_email),
        scheduler_github_pull_requests: bool_at(&["scheduler", "github", "pull_requests"])
            .unwrap_or(d.scheduler_github_pull_requests),
        scheduler_github_artifacts_enabled: bool_at(&[
            "scheduler",
            "github",
            "artifacts",
            "enabled",
        ])
        .unwrap_or(d.scheduler_github_artifacts_enabled),
        scheduler_github_artifacts_poll_interval: str_at(&[
            "scheduler",
            "github",
            "artifacts",
            "poll_interval",
        ])
        .unwrap_or(d.scheduler_github_artifacts_poll_interval),
        scheduler_github_artifacts_initial_delay: str_at(&[
            "scheduler",
            "github",
            "artifacts",
            "initial_delay",
        ])
        .unwrap_or(d.scheduler_github_artifacts_initial_delay),
        scheduler_github_artifacts_max_attempts: int_at(&[
            "scheduler",
            "github",
            "artifacts",
            "max_attempts",
        ])
        .map(|n| n.to_string())
        .unwrap_or(d.scheduler_github_artifacts_max_attempts),
        scheduler_github_artifacts_rate_limit_backoff: str_at(&[
            "scheduler",
            "github",
            "artifacts",
            "rate_limit_backoff",
        ])
        .unwrap_or(d.scheduler_github_artifacts_rate_limit_backoff),
        text_to_speech_enabled: bool_at(&["text_to_speech", "enabled"]).unwrap_or(false),
        text_to_speech_model: str_at(&["text_to_speech", "model"]).unwrap_or_default(),
        text_to_speech_voice: str_at(&["text_to_speech", "voice"]).unwrap_or_default(),
        text_to_speech_auto_download: bool_at(&["text_to_speech", "auto_download"]).unwrap_or(true),
        text_to_speech_output_dir: str_at(&["text_to_speech", "output_dir"]).unwrap_or_default(),
        text_to_speech_require_approval: bool_at(&["text_to_speech", "require_approval"])
            .unwrap_or(false),
        text_to_video_enabled: bool_at(&["text_to_video", "enabled"]).unwrap_or(false),
        text_to_video_avatar_model: str_at(&["text_to_video", "avatar_model"]).unwrap_or_default(),
        status_bar_enabled: bool_at(&["chat", "status_bar", "enabled"]).unwrap_or(true),
        next_step_suggestions_enabled: bool_at(&["chat", "suggestions", "enabled"])
            .unwrap_or(false),
        vision_annotator_model: if bool_at(&["vision", "annotator", "enabled"]).unwrap_or(false) {
            str_at(&["vision", "annotator", "model"]).unwrap_or_default()
        } else {
            String::new()
        },
    }
}

pub(crate) fn read_config() -> DesktopConfig {
    read_config_in(&home_dir())
}

/// `read_config` rooted at an arbitrary home so export/import can run
/// against a temp directory in tests.
pub(crate) fn read_config_in(home: &std::path::Path) -> DesktopConfig {
    let mut cfg = match std::fs::read_to_string(infer_dir_in(home).join("config.yaml"))
        .ok()
        .and_then(|text| serde_norway::from_str::<serde_norway::Value>(&text).ok())
    {
        Some(val) => config_from_value(&val, home),
        None => default_config(),
    };
    cfg.schedule_enabled = schedule_enabled_in(home);
    cfg
}

/// The CLI reads its tools policy, the Schedule tool's switch with it, from
/// `~/.infer/tools.yaml` alone, and the daemon runs its local scheduler only
/// while that switch is on.
const TOOLS_FILE: &str = "tools.yaml";

fn tools_path_in(home: &Path) -> PathBuf {
    infer_dir_in(home).join(TOOLS_FILE)
}

/// Whether `tools.yaml` turns the Schedule tool, and with it the daemon's
/// local scheduler, on. A missing file or key reads as off, the CLI's default.
fn schedule_enabled_in(home: &Path) -> bool {
    std::fs::read_to_string(tools_path_in(home))
        .ok()
        .and_then(|text| serde_norway::from_str::<Value>(&text).ok())
        .and_then(|val| val["tools"]["schedule"]["enabled"].as_bool())
        .unwrap_or(false)
}

/// `tools.yaml` with the Schedule tool switched to `enabled`, every other key
/// kept as found. A file holding only this key leaves the CLI's defaults for
/// the rest of the tools.
fn merge_schedule_enabled(existing: Option<&str>, enabled: bool) -> Result<String, String> {
    let mut map = config_mapping(existing);
    let tools = map
        .entry("tools".into())
        .or_insert_with(|| Value::Mapping(Default::default()));
    let tmap = tools
        .as_mapping_mut()
        .ok_or("the tools key of tools.yaml is not a mapping")?;
    set_section(tmap, "schedule", vec![("enabled", enabled.into())]);
    yaml_text(&map)
}

/// `tools.yaml` with the SendEmail tool set to `section`, every other key
/// kept as found.
fn merge_send_email(existing: Option<&str>, section: Value) -> Result<String, String> {
    let mut map = config_mapping(existing);
    let tools = map
        .entry("tools".into())
        .or_insert_with(|| Value::Mapping(Default::default()));
    tools
        .as_mapping_mut()
        .ok_or("the tools key of tools.yaml is not a mapping")?
        .insert("send_email".into(), section);
    yaml_text(&map)
}

/// Saves the SendEmail tool's settings where the CLI reads them, so this
/// computer mails as the inbox `section` names.
pub(crate) fn save_send_email_in(home: &Path, section: Value) -> Result<(), String> {
    update_file(&tools_path_in(home), |existing| {
        merge_send_email(existing, section)
    })
}

/// Saves the scheduling switch where the CLI reads it, touching `tools.yaml`
/// only when the switch changed, so a save of other settings never creates it.
pub(crate) fn save_schedule_enabled_in(home: &Path, enabled: bool) -> Result<(), String> {
    if schedule_enabled_in(home) == enabled {
        return Ok(());
    }
    update_file(&tools_path_in(home), |existing| {
        merge_schedule_enabled(existing, enabled)
    })
}

/// Parse `text` as a YAML mapping, or start from a fresh one, so a reader gets
/// defaults for a file it cannot use. A write never reaches this with such a
/// file: `update_file` refuses it first, and the file stays as it is.
pub(crate) fn config_mapping(text: Option<&str>) -> Mapping {
    match text.and_then(|t| serde_norway::from_str::<Value>(t).ok()) {
        Some(Value::Mapping(map)) => map,
        _ => Mapping::new(),
    }
}

/// `value` as YAML text, with the error as the string a command returns.
pub(crate) fn yaml_text(value: &impl serde::Serialize) -> Result<String, String> {
    serde_norway::to_string(value).map_err(|e| e.to_string())
}

pub(crate) fn scalar(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(text.clone()),
        Value::Bool(flag) => Some(flag.to_string()),
        Value::Number(number) => Some(number.to_string()),
        _ => None,
    }
}

pub(crate) fn text(entry: &Value, key: &str) -> String {
    entry.get(key).and_then(scalar).unwrap_or_default()
}

pub(crate) fn names(entry: &Value, key: &str) -> Vec<String> {
    entry
        .get(key)
        .and_then(Value::as_sequence)
        .map(|items| items.iter().filter_map(scalar).collect())
        .unwrap_or_default()
}

pub(crate) fn set_or_remove(entry: &mut Mapping, key: &str, value: Option<Value>) {
    match value {
        Some(value) => {
            entry.insert(key.into(), value);
        }
        None => {
            entry.remove(key);
        }
    }
}

pub(crate) fn filled(text: &str) -> Option<Value> {
    let text = text.trim();
    (!text.is_empty()).then(|| text.into())
}

pub(crate) fn listed(names: &[String]) -> Option<Value> {
    let names: Vec<Value> = names.iter().filter_map(|name| filled(name)).collect();
    (!names.is_empty()).then_some(Value::Sequence(names))
}

pub(crate) fn named(entry: &Value, name: &str) -> bool {
    text(entry, "name") == name
}

/// The list of named entries under `key`, created empty when the file has none.
pub(crate) fn named_entries<'a>(
    root: &'a mut Mapping,
    key: &str,
    file: &str,
) -> Result<&'a mut Vec<Value>, String> {
    root.entry(key.into())
        .or_insert_with(|| Value::Sequence(Vec::new()))
        .as_sequence_mut()
        .ok_or_else(|| format!("{key} in {file} is not a list"))
}

/// `yaml` without the entry called `name` in the list under `key`. Every
/// other entry and key stays as written.
pub(crate) fn remove_named(
    yaml: Option<&str>,
    key: &str,
    file: &str,
    name: &str,
) -> Result<String, String> {
    let mut root = config_mapping(yaml);
    named_entries(&mut root, key, file)?.retain(|entry| !named(entry, name));
    yaml_text(&root)
}

/// Parse `s` as an integer, falling back to `default` for empty/garbage input so
/// we never write a non-numeric value where infer's schema expects an int.
pub(crate) fn parse_int_or(s: &str, default: i64) -> i64 {
    s.trim().parse().unwrap_or(default)
}

/// Insert `kvs` into `storage.<name>` (creating the sub-mapping if absent),
/// leaving any keys infer manages but the desktop doesn't touch.
pub(crate) fn set_section(
    smap: &mut serde_norway::Mapping,
    name: &str,
    kvs: Vec<(&str, serde_norway::Value)>,
) {
    let section = smap
        .entry(name.into())
        .or_insert_with(|| serde_norway::Value::Mapping(Default::default()));
    if let Some(m) = section.as_mapping_mut() {
        for (k, v) in kvs {
            m.insert(k.into(), v);
        }
    }
}

/// The desktop's text_to_video keys. The avatar model is written only once
/// one is picked, so the CLI keeps its own default until then.
fn video_settings(cfg: &DesktopConfig) -> Vec<(&'static str, serde_norway::Value)> {
    let mut settings = vec![("enabled", cfg.text_to_video_enabled.into())];
    let avatar_model = cfg.text_to_video_avatar_model.trim();
    if !avatar_model.is_empty() {
        settings.push(("avatar_model", avatar_model.into()));
    }
    settings
}

fn enabled_by_default() -> bool {
    true
}

/// Write the CLI's `text_to_speech` block. An approval that is off is left
/// out, because the CLI reads a missing key as the tool's own policy.
fn set_speech_section(map: &mut serde_norway::Mapping, cfg: &DesktopConfig) {
    set_section(
        map,
        "text_to_speech",
        vec![
            ("enabled", cfg.text_to_speech_enabled.into()),
            ("model", cfg.text_to_speech_model.clone().into()),
            ("voice", cfg.text_to_speech_voice.clone().into()),
            ("auto_download", cfg.text_to_speech_auto_download.into()),
            ("output_dir", cfg.text_to_speech_output_dir.clone().into()),
        ],
    );
    let Some(speech) = map
        .get_mut("text_to_speech")
        .and_then(serde_norway::Value::as_mapping_mut)
    else {
        return;
    };
    if cfg.text_to_speech_require_approval {
        speech.insert("require_approval".into(), true.into());
    } else {
        speech.remove("require_approval");
    }
}

/// Write `storage.<name>.path`, or drop it when `path` is empty so the CLI's
/// own ~/.infer default applies. An emptied section is removed entirely.
fn set_path_section(smap: &mut serde_norway::Mapping, name: &str, path: &str) {
    if !path.is_empty() {
        set_section(smap, name, vec![("path", path.into())]);
        return;
    }
    let emptied = smap
        .get_mut(name)
        .and_then(|v| v.as_mapping_mut())
        .is_some_and(|m| {
            m.remove("path");
            m.is_empty()
        });
    if emptied {
        smap.remove(name);
    }
}

/// Writes the Settings UI's fields at the YAML top level so `config_from_value`
/// reads them back.
fn insert_settings_read_back_fields(map: &mut serde_norway::Mapping, cfg: &DesktopConfig) {
    map.insert(
        "extra_instructions".into(),
        cfg.extra_instructions.clone().into(),
    );
    map.insert("system_prompt".into(), cfg.system_prompt.clone().into());
    map.remove("agents_dir");
}

/// Merge the Settings-managed storage + gateway fields into the existing config
/// text, returning serialized YAML. The default model is deliberately not
/// touched here (`merge_default_model` owns it, so a stale Settings form cannot
/// clobber a newer model chosen from the composer). The file allowlist is
/// written only when it differs from the shipped default (see SUPERSEDED_ALLOWED_MIMES).
pub(crate) fn merge_config(existing: Option<&str>, cfg: &DesktopConfig) -> Result<String, String> {
    let mut root = config_mapping(existing);
    let map = &mut root;

    let storage = map
        .entry("storage".into())
        .or_insert_with(|| serde_norway::Value::Mapping(Default::default()));
    if let Some(smap) = storage.as_mapping_mut() {
        smap.insert("enabled".into(), true.into());
        smap.insert("type".into(), cfg.storage_backend.clone().into());
        smap.remove("backend");
        smap.remove("directory");

        set_path_section(smap, "jsonl", &cfg.storage_directory);
        set_path_section(smap, "sqlite", &cfg.sqlite_path);
        set_section(
            smap,
            "postgres",
            vec![
                ("host", cfg.postgres_host.clone().into()),
                ("port", parse_int_or(&cfg.postgres_port, 5432).into()),
                ("database", cfg.postgres_database.clone().into()),
                ("username", cfg.postgres_username.clone().into()),
                ("password", cfg.postgres_password.clone().into()),
                ("ssl_mode", cfg.postgres_ssl_mode.clone().into()),
            ],
        );
        set_section(
            smap,
            "redis",
            vec![
                ("host", cfg.redis_host.clone().into()),
                ("port", parse_int_or(&cfg.redis_port, 6379).into()),
                ("password", cfg.redis_password.clone().into()),
                ("db", parse_int_or(&cfg.redis_db, 0).into()),
            ],
        );
        set_section(
            smap,
            "d1",
            vec![
                ("account_id", cfg.d1_account_id.clone().into()),
                ("database_id", cfg.d1_database_id.clone().into()),
                ("api_token", cfg.d1_api_token.clone().into()),
                ("base_url", cfg.d1_base_url.clone().into()),
            ],
        );
    }

    let gateway = map
        .entry("gateway".into())
        .or_insert_with(|| serde_norway::Value::Mapping(Default::default()));
    if let Some(gmap) = gateway.as_mapping_mut() {
        gmap.insert("url".into(), cfg.gateway_url.clone().into());
    }

    insert_settings_read_back_fields(map, cfg);

    set_speech_section(map, cfg);
    set_section(map, "text_to_video", video_settings(cfg));
    set_section(map, "transcribe", vec![("enabled", true.into())]);

    let chat = map
        .entry("chat".into())
        .or_insert_with(|| serde_norway::Value::Mapping(Default::default()));
    if let Some(cmap) = chat.as_mapping_mut() {
        set_section(
            cmap,
            "status_bar",
            vec![("enabled", cfg.status_bar_enabled.into())],
        );
        set_section(
            cmap,
            "suggestions",
            vec![("enabled", cfg.next_step_suggestions_enabled.into())],
        );
    }

    let annotator_model = cfg.vision_annotator_model.trim();
    let vision = map
        .entry("vision".into())
        .or_insert_with(|| serde_norway::Value::Mapping(Default::default()));
    if let Some(vmap) = vision.as_mapping_mut() {
        let mut kvs = vec![("enabled", (!annotator_model.is_empty()).into())];
        if !annotator_model.is_empty() {
            kvs.push(("model", annotator_model.into()));
        }
        set_section(vmap, "annotator", kvs);
    }

    let scheduler = map
        .entry("scheduler".into())
        .or_insert_with(|| serde_norway::Value::Mapping(Default::default()));
    if let Some(scmap) = scheduler.as_mapping_mut() {
        scmap.insert("backend".into(), cfg.scheduler_backend.clone().into());
        set_section(
            scmap,
            "github",
            vec![
                ("repository", cfg.scheduler_github_repository.clone().into()),
                (
                    "app_client_id_secret",
                    cfg.scheduler_github_app_client_id_secret.clone().into(),
                ),
                (
                    "app_private_key_secret",
                    cfg.scheduler_github_app_private_key_secret.clone().into(),
                ),
                ("bot_name", cfg.scheduler_github_bot_name.clone().into()),
                ("bot_email", cfg.scheduler_github_bot_email.clone().into()),
                ("pull_requests", cfg.scheduler_github_pull_requests.into()),
            ],
        );
        if let Some(gmap) = scmap.get_mut("github").and_then(|g| g.as_mapping_mut()) {
            set_section(
                gmap,
                "artifacts",
                vec![
                    ("enabled", cfg.scheduler_github_artifacts_enabled.into()),
                    (
                        "poll_interval",
                        cfg.scheduler_github_artifacts_poll_interval.clone().into(),
                    ),
                    (
                        "initial_delay",
                        cfg.scheduler_github_artifacts_initial_delay.clone().into(),
                    ),
                    (
                        "max_attempts",
                        parse_int_or(&cfg.scheduler_github_artifacts_max_attempts, 3).into(),
                    ),
                    (
                        "rate_limit_backoff",
                        cfg.scheduler_github_artifacts_rate_limit_backoff
                            .clone()
                            .into(),
                    ),
                ],
            );
        }
    }

    let projects = map
        .entry("projects".into())
        .or_insert_with(|| serde_norway::Value::Mapping(Default::default()));
    if let Some(pmap) = projects.as_mapping_mut() {
        pmap.insert("root".into(), cfg.projects_root.clone().into());
        pmap.insert("backend".into(), cfg.projects_backend.clone().into());
        pmap.insert(
            "max_file_size_mb".into(),
            parse_int_or(&cfg.projects_max_file_size_mb, 10).into(),
        );
        if cfg.projects_allowed_mimes.is_empty()
            || cfg.projects_allowed_mimes == default_config().projects_allowed_mimes
        {
            pmap.remove("allowed_mimes");
        } else {
            pmap.insert(
                "allowed_mimes".into(),
                cfg.projects_allowed_mimes.clone().into(),
            );
        }
        set_section(
            pmap,
            "github",
            vec![("repository", cfg.projects_github_repository.clone().into())],
        );
    }

    yaml_text(&root)
}

/// Merge only the top-level `default_model` key into the existing config text.
pub(crate) fn merge_default_model(existing: Option<&str>, model: &str) -> Result<String, String> {
    let mut map = config_mapping(existing);
    map.remove("default_model");
    let agent = map
        .entry("agent".into())
        .or_insert_with(|| serde_norway::Value::Mapping(Default::default()));
    if !agent.is_mapping() {
        *agent = serde_norway::Value::Mapping(Default::default());
    }
    agent
        .as_mapping_mut()
        .ok_or("agent is not a mapping")?
        .insert("model".into(), model.to_string().into());
    yaml_text(&map)
}

/// Merge only `gateway.version` into the existing config text. `infer config
/// set` would rewrite the whole file from the CLI's own schema and drop the
/// keys only the desktop knows, such as `projects.root`.
pub(crate) fn merge_gateway_version(
    existing: Option<&str>,
    version: &str,
) -> Result<String, String> {
    let mut map = config_mapping(existing);
    let gateway = map
        .entry("gateway".into())
        .or_insert_with(|| serde_norway::Value::Mapping(Default::default()));
    if !gateway.is_mapping() {
        *gateway = serde_norway::Value::Mapping(Default::default());
    }
    gateway
        .as_mapping_mut()
        .ok_or("gateway is not a mapping")?
        .insert("version".into(), version.to_string().into());
    yaml_text(&map)
}

/// Serializes every `update_file`, so two edits of one file at once never drop
/// each other's change. `f` must not call `update_file` itself.
static FILE_EDITS: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Read the YAML file at `path`, apply `f` to its text (`None` when missing),
/// and replace it with the result, creating the parent dir as needed. A file
/// `editable_text` refuses is left as it is.
pub(crate) fn update_file(
    path: &Path,
    f: impl FnOnce(Option<&str>) -> Result<String, String>,
) -> Result<(), String> {
    let _edit = FILE_EDITS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let existing = editable_text(path)?;
    let text = f(existing.as_deref())?;
    replace_file(path, &text)
        .map_err(|error| format!("failed to write {}: {error}", path.display()))
}

/// The text of the YAML file at `path`, `None` when there is none yet. A file
/// that cannot be read, or that holds anything but a mapping, is an error: a
/// save that took it for a missing one would replace what the person wrote.
pub(crate) fn editable_text(path: &Path) -> Result<Option<String>, String> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("{} cannot be read: {error}", path.display())),
    };
    match serde_norway::from_str::<serde_norway::Value>(&text) {
        Ok(serde_norway::Value::Mapping(_) | serde_norway::Value::Null) => Ok(Some(text)),
        Ok(_) => Err(format!(
            "{} is not a YAML mapping, so it was left untouched - fix or remove it",
            path.display()
        )),
        Err(error) => Err(format!(
            "{} is not valid YAML, so it was left untouched - fix or remove it: {error}",
            path.display()
        )),
    }
}

#[cfg(unix)]
const OWNER_ONLY: u32 = 0o600;
const TEMPORARY_SUFFIX: &str = ".tmp";

/// Replaces the file at `path` with `text` in one step, so a crash leaves the
/// old file or the new one and never half of either. A symlink keeps pointing
/// at its target and an existing file keeps its permissions.
fn replace_file(path: &Path, text: &str) -> std::io::Result<()> {
    let target = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let mut temporary = target.clone().into_os_string();
    temporary.push(TEMPORARY_SUFFIX);
    let temporary = PathBuf::from(temporary);
    let replaced = write_beside(&temporary, &target, text);
    if replaced.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    replaced
}

fn write_beside(temporary: &Path, target: &Path, text: &str) -> std::io::Result<()> {
    use std::io::Write;
    let _ = std::fs::remove_file(temporary);
    let mut file = private_file(temporary)?;
    file.write_all(text.as_bytes())?;
    file.sync_all()?;
    #[cfg(unix)]
    if let Ok(existing) = std::fs::metadata(target) {
        file.set_permissions(existing.permissions())?;
    }
    drop(file);
    std::fs::rename(temporary, target)
}

/// A new file only its owner can read, so a secret on its way into place is
/// never in a file others can open.
fn private_file(path: &Path) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(OWNER_ONLY);
    }
    options.open(path)
}

/// Read ~/.infer/config.yaml, apply `f` to its text, and write the result back,
/// creating the parent dir as needed.
pub(crate) fn update_config_file(
    f: impl FnOnce(Option<&str>) -> Result<String, String>,
) -> Result<(), String> {
    update_file(&config_path(), f)
}

#[tauri::command]
pub(crate) async fn get_config() -> Result<DesktopConfig, String> {
    Ok(read_config())
}

#[tauri::command]
pub(crate) async fn set_config(cfg: DesktopConfig) -> Result<(), String> {
    update_config_file(|existing| merge_config(existing, &cfg))?;
    save_schedule_enabled_in(&home_dir(), cfg.schedule_enabled)
}

#[tauri::command]
pub(crate) async fn set_default_model(model: String) -> Result<(), String> {
    update_config_file(|existing| merge_default_model(existing, &model))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TempDir;

    #[test]
    fn the_agent_mail_cap_reads_a_block_list_and_defaults_to_none() {
        let home = TempDir::new("mail-cap");
        assert!(agent_mail_cap_in(&home).is_empty());
        std::fs::create_dir_all(infer_dir_in(&home)).unwrap();
        std::fs::write(
            infer_dir_in(&home).join("config.yaml"),
            "gateway:\n  url: http://localhost:8080\nagent_mail:\n  allowed_recipients:\n    - example.com\n    - boss@corp.example\n",
        )
        .unwrap();
        assert_eq!(
            agent_mail_cap_in(&home),
            vec!["example.com".to_owned(), "boss@corp.example".to_owned()]
        );
    }

    #[test]
    fn auth_round_trips_yaml_and_ignores_legacy_json() {
        let home = TempDir::new("auth");
        assert!(read_auth_in(&home).is_empty());

        std::fs::create_dir_all(infer_dir_in(&home)).unwrap();
        std::fs::write(
            infer_dir_in(&home).join("auth.json"),
            r#"{"OPENAI_API_KEY": "from-json"}"#,
        )
        .unwrap();
        assert!(read_auth_in(&home).is_empty());

        merge_auth_in(
            &home,
            BTreeMap::from([
                ("OPENAI_API_KEY".to_string(), "sk-test".to_string()),
                ("GROQ_API_KEY".to_string(), "  ".to_string()),
            ]),
        )
        .unwrap();

        let path = auth_path(&home);
        assert!(path.ends_with(".infer/auth.yaml"));
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "OPENAI_API_KEY: sk-test\n"
        );
        assert_eq!(
            read_auth_in(&home),
            BTreeMap::from([("OPENAI_API_KEY".to_string(), "sk-test".to_string())])
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
            merge_auth_in(
                &home,
                BTreeMap::from([("OPENAI_API_KEY".to_string(), "sk-test".to_string())]),
            )
            .unwrap();
            assert_eq!(
                std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }

    #[test]
    fn saving_the_api_keys_keeps_agent_keys_and_secrets() {
        let home = TempDir::new("auth-merge");
        set_agent_api_key_in(&home, "code-reviewer", "am_us_owner").unwrap();
        set_secret_value_in(&home, "code-reviewer-inbox", "am_inbox").unwrap();
        merge_auth_in(
            &home,
            BTreeMap::from([
                ("OPENAI_API_KEY".to_string(), " sk-test ".to_string()),
                ("GROQ_API_KEY".to_string(), "".to_string()),
                (RUNPOD_API_KEY.to_string(), "rpa_billing".to_string()),
            ]),
        )
        .unwrap();
        assert_eq!(agent_api_key_in(&home, "code-reviewer"), "am_us_owner");
        assert_eq!(secret_value_in(&home, "code-reviewer-inbox"), "am_inbox");
        assert_eq!(read_auth_in(&home)[RUNPOD_API_KEY], "rpa_billing");
        assert_eq!(
            api_keys_in(read_auth_in(&home)),
            vec![("OPENAI_API_KEY".to_string(), "sk-test".to_string())]
        );
        set_secret_value_in(&home, "code-reviewer-inbox", " ").unwrap();
        assert_eq!(secret_value_in(&home, "code-reviewer-inbox"), "");
    }

    fn parse_yaml(text: &str) -> serde_norway::Value {
        serde_norway::from_str(text).unwrap()
    }

    fn str_field<'a>(val: &'a serde_norway::Value, path: &[&str]) -> Option<&'a str> {
        let mut cur = val;
        for key in path {
            cur = cur.get(key)?;
        }
        cur.as_str()
    }

    #[test]
    fn config_from_value_reads_fields_verbatim() {
        let home = PathBuf::from("/home/tester");
        let val = parse_yaml(
            "storage:\n  type: postgres\n  jsonl:\n    path: ~/conv\n  sqlite:\n    path: /db/conv.db\n  postgres:\n    host: db.example\n    port: 6543\n    database: mydb\n    username: alice\n    password: secret\n    ssl_mode: require\n  redis:\n    host: cache\n    port: 6380\n    password: rpw\n    db: 3\n  d1:\n    account_id: acc\n    database_id: dbid\n    api_token: tok\n    base_url: https://d1.example\ngateway:\n  url: http://gw:9000\ndefault_model: gpt-x\n",
        );
        let cfg = config_from_value(&val, &home);
        assert_eq!(cfg.storage_backend, "postgres");
        assert_eq!(cfg.storage_directory, "~/conv");
        assert_eq!(cfg.gateway_url, "http://gw:9000");
        assert_eq!(cfg.default_model, "gpt-x");
        assert_eq!(cfg.sqlite_path, "/db/conv.db");
        assert_eq!(cfg.postgres_host, "db.example");
        assert_eq!(cfg.postgres_port, "6543");
        assert_eq!(cfg.postgres_database, "mydb");
        assert_eq!(cfg.postgres_username, "alice");
        assert_eq!(cfg.postgres_password, "secret");
        assert_eq!(cfg.postgres_ssl_mode, "require");
        assert_eq!(cfg.redis_host, "cache");
        assert_eq!(cfg.redis_port, "6380");
        assert_eq!(cfg.redis_password, "rpw");
        assert_eq!(cfg.redis_db, "3");
        assert_eq!(cfg.d1_account_id, "acc");
        assert_eq!(cfg.d1_database_id, "dbid");
        assert_eq!(cfg.d1_api_token, "tok");
        assert_eq!(cfg.d1_base_url, "https://d1.example");
    }

    /// The CLI anchors a relative storage.jsonl.path at its own cwd and only
    /// expands a leading `~`. The desktop reads the value verbatim so the two
    /// agree on what the file says and saving Settings never rewrites it.
    #[test]
    fn config_from_value_keeps_relative_storage_path_verbatim() {
        let home = PathBuf::from("/home/tester");
        let val = parse_yaml("storage:\n  jsonl:\n    path: .infer/conversations\n");
        let cfg = config_from_value(&val, &home);
        assert_eq!(cfg.storage_directory, ".infer/conversations");
    }

    #[test]
    fn merge_config_preserves_relative_storage_path_verbatim() {
        let existing = "storage:\n  type: jsonl\n  jsonl:\n    path: .infer/conversations\n";
        let cfg = config_from_value(&parse_yaml(existing), &PathBuf::from("/home/tester"));
        let val = parse_yaml(&merge_config(Some(existing), &cfg).unwrap());
        assert_eq!(
            str_field(&val, &["storage", "jsonl", "path"]),
            Some(".infer/conversations")
        );
    }

    #[test]
    fn config_from_value_defaults_when_missing() {
        let home = PathBuf::from("/home/tester");
        let cfg = config_from_value(&serde_norway::Value::Mapping(Default::default()), &home);
        assert_eq!(cfg.storage_backend, "jsonl");
        assert_eq!(cfg.storage_directory, "");
        assert_eq!(cfg.gateway_url, "http://localhost:8080");
        assert_eq!(cfg.default_model, "");
        assert_eq!(cfg.postgres_host, "localhost");
        assert_eq!(cfg.postgres_port, "5432");
        assert_eq!(cfg.postgres_database, "infer_conversations");
        assert_eq!(cfg.postgres_username, "");
        assert_eq!(cfg.postgres_password, "");
        assert_eq!(cfg.postgres_ssl_mode, "prefer");
        assert_eq!(cfg.sqlite_path, "");
        assert_eq!(cfg.redis_host, "localhost");
        assert_eq!(cfg.redis_port, "6379");
        assert_eq!(cfg.redis_db, "0");
        assert_eq!(cfg.d1_base_url, "https://api.cloudflare.com/client/v4");
        assert!(!cfg.schedule_enabled);
        assert_eq!(cfg.projects_backend, "local");
        assert_eq!(cfg.projects_max_file_size_mb, "500");
        assert_eq!(cfg.projects_github_repository, ".projects");
        assert!(cfg.projects_root.ends_with("Inference Gateway Desktop"));
        assert!(!cfg.text_to_speech_enabled);
        assert!(!cfg.text_to_video_enabled);
        assert_eq!(cfg.vision_annotator_model, "");
    }

    #[test]
    fn merge_config_round_trips_vision_annotator() {
        let existing = "vision:\n  annotator:\n    enabled: true\n    model: anthropic/claude-haiku-4-5-20251001\n    max_tokens: 512\n";
        let mut cfg = default_config();
        cfg.vision_annotator_model = "ollama/qwen3-vl:2b".into();
        let val = parse_yaml(&merge_config(Some(existing), &cfg).unwrap());
        assert_eq!(
            str_field(&val, &["vision", "annotator", "model"]),
            Some("ollama/qwen3-vl:2b")
        );
        assert_eq!(
            val.get("vision")
                .and_then(|v| v.get("annotator"))
                .and_then(|a| a.get("max_tokens"))
                .and_then(|v| v.as_u64()),
            Some(512)
        );
        assert_eq!(
            config_from_value(&val, std::path::Path::new("/home/tester")).vision_annotator_model,
            "ollama/qwen3-vl:2b"
        );

        cfg.vision_annotator_model = String::new();
        let val = parse_yaml(&merge_config(Some(existing), &cfg).unwrap());
        assert_eq!(
            val.get("vision")
                .and_then(|v| v.get("annotator"))
                .and_then(|a| a.get("enabled"))
                .and_then(|v| v.as_bool()),
            Some(false)
        );
        assert_eq!(
            config_from_value(&val, std::path::Path::new("/home/tester")).vision_annotator_model,
            ""
        );
    }

    #[test]
    fn merge_config_round_trips_status_bar() {
        let existing = "chat:\n  theme: dark\n";
        let val = parse_yaml(&merge_config(Some(existing), &default_config()).unwrap());
        assert_eq!(
            val.get("chat")
                .and_then(|c| c.get("status_bar"))
                .and_then(|s| s.get("enabled"))
                .and_then(|v| v.as_bool()),
            Some(true)
        );
        assert_eq!(str_field(&val, &["chat", "theme"]), Some("dark"));

        let mut cfg = default_config();
        cfg.status_bar_enabled = false;
        let val = parse_yaml(&merge_config(Some(existing), &cfg).unwrap());
        let cfg2 = config_from_value(&val, std::path::Path::new("/home/tester"));
        assert!(!cfg2.status_bar_enabled);
    }

    #[test]
    fn merge_config_round_trips_next_step_suggestions_and_keeps_their_model() {
        let existing = "chat:\n  suggestions:\n    model: openai/gpt-4o-mini\n";
        let mut cfg = default_config();
        cfg.next_step_suggestions_enabled = true;
        let val = parse_yaml(&merge_config(Some(existing), &cfg).unwrap());
        assert_eq!(
            str_field(&val, &["chat", "suggestions", "model"]),
            Some("openai/gpt-4o-mini")
        );
        let cfg2 = config_from_value(&val, std::path::Path::new("/home/tester"));
        assert!(cfg2.next_step_suggestions_enabled);
        assert!(!default_config().next_step_suggestions_enabled);
    }

    #[test]
    fn merge_config_round_trips_text_to_speech() {
        let existing = "text_to_speech:\n  engine: qwen3-tts\n";
        let val = parse_yaml(&merge_config(Some(existing), &default_config()).unwrap());
        assert_eq!(
            val.get("text_to_speech")
                .and_then(|t| t.get("enabled"))
                .and_then(|v| v.as_bool()),
            Some(false)
        );
        assert_eq!(
            str_field(&val, &["text_to_speech", "engine"]),
            Some("qwen3-tts")
        );

        let mut cfg = default_config();
        cfg.text_to_speech_enabled = true;
        let val = parse_yaml(&merge_config(Some(existing), &cfg).unwrap());
        assert_eq!(
            val.get("text_to_speech")
                .and_then(|t| t.get("enabled"))
                .and_then(|v| v.as_bool()),
            Some(true)
        );

        let cfg2 = config_from_value(&val, std::path::Path::new("/home/tester"));
        assert!(cfg2.text_to_speech_enabled);
    }

    #[test]
    fn merge_config_round_trips_the_speech_model_and_voice() {
        let mut cfg = default_config();
        cfg.text_to_speech_model = "elevenlabs/eleven_v4_turbo".into();
        cfg.text_to_speech_voice = "voice-id".into();
        let val =
            parse_yaml(&merge_config(Some("text_to_speech:\n  engine: gateway\n"), &cfg).unwrap());
        assert_eq!(
            str_field(&val, &["text_to_speech", "engine"]),
            Some("gateway")
        );

        let read_back = config_from_value(&val, std::path::Path::new("/home/tester"));
        assert_eq!(read_back.text_to_speech_model, "elevenlabs/eleven_v4_turbo");
        assert_eq!(read_back.text_to_speech_voice, "voice-id");
    }

    #[test]
    fn merge_config_round_trips_the_speech_download_output_and_approval() {
        let home = std::path::Path::new("/home/tester");
        let by_hand =
            "text_to_speech:\n  auto_download: false\n  output_dir: /x\n  require_approval: true\n";
        let read = config_from_value(&parse_yaml(by_hand), home);
        assert!(!read.text_to_speech_auto_download);
        assert_eq!(read.text_to_speech_output_dir, "/x");
        assert!(read.text_to_speech_require_approval);

        let kept = config_from_value(
            &parse_yaml(&merge_config(Some(by_hand), &read).unwrap()),
            home,
        );
        assert!(!kept.text_to_speech_auto_download);
        assert_eq!(kept.text_to_speech_output_dir, "/x");
        assert!(kept.text_to_speech_require_approval);

        let defaults = parse_yaml(&merge_config(Some(by_hand), &default_config()).unwrap());
        let speech = defaults.get("text_to_speech").unwrap();
        assert_eq!(
            speech.get("auto_download").and_then(|v| v.as_bool()),
            Some(true)
        );
        assert!(speech.get("require_approval").is_none());
        assert!(
            config_from_value(&defaults, home)
                .text_to_speech_output_dir
                .is_empty()
        );
    }

    #[test]
    fn merge_config_round_trips_the_avatar_model_once_one_is_picked() {
        let existing = "text_to_video:\n  avatar_model: elevenlabs/creatify-aurora\n";
        let mut cfg = default_config();
        cfg.text_to_video_avatar_model = "local/musetalk".into();
        let val = parse_yaml(&merge_config(Some(existing), &cfg).unwrap());
        let cfg2 = config_from_value(&val, std::path::Path::new("/home/tester"));
        assert_eq!(cfg2.text_to_video_avatar_model, "local/musetalk");
    }

    #[test]
    fn merge_config_round_trips_text_to_video_and_keeps_its_other_keys() {
        let existing = "text_to_video:\n  avatar_model: elevenlabs/creatify-aurora\n";
        let mut cfg = default_config();
        cfg.text_to_video_enabled = true;
        let val = parse_yaml(&merge_config(Some(existing), &cfg).unwrap());
        assert_eq!(
            str_field(&val, &["text_to_video", "avatar_model"]),
            Some("elevenlabs/creatify-aurora")
        );
        let cfg2 = config_from_value(&val, std::path::Path::new("/home/tester"));
        assert!(cfg2.text_to_video_enabled);
    }

    #[test]
    fn merge_config_drops_storage_paths_left_at_cli_default() {
        let existing = "storage:\n  jsonl:\n    path: /old/conv\n  sqlite:\n    path: /old/conv.db\n    busy_timeout: 5\n";
        let val = parse_yaml(&merge_config(Some(existing), &default_config()).unwrap());
        let storage = val.get("storage").unwrap();
        assert!(storage.get("jsonl").is_none());
        assert!(storage.get("sqlite").and_then(|s| s.get("path")).is_none());
        assert_eq!(
            storage
                .get("sqlite")
                .and_then(|s| s.get("busy_timeout"))
                .and_then(|v| v.as_i64()),
            Some(5)
        );
    }

    #[test]
    fn merge_config_preserves_unrelated_fields_and_skips_default_model() {
        let existing = "gateway:\n  run: true\n  standalone_binary: /x\nother_top: keep\nstorage:\n  backend: jsonl\n  directory: /old\n";
        let mut cfg = default_config();
        cfg.storage_backend = "postgres".into();
        cfg.storage_directory = "/data".into();
        cfg.gateway_url = "http://gw".into();
        cfg.default_model = "ignored".into();
        cfg.postgres_host = "pg.host".into();
        cfg.postgres_port = "6543".into();
        let val = parse_yaml(&merge_config(Some(existing), &cfg).unwrap());
        assert_eq!(str_field(&val, &["other_top"]), Some("keep"));
        assert_eq!(
            val.get("gateway")
                .and_then(|g| g.get("run"))
                .and_then(|v| v.as_bool()),
            Some(true)
        );
        assert_eq!(
            str_field(&val, &["gateway", "standalone_binary"]),
            Some("/x")
        );
        assert_eq!(str_field(&val, &["storage", "type"]), Some("postgres"));
        assert_eq!(
            val.get("storage")
                .and_then(|s| s.get("enabled"))
                .and_then(|v| v.as_bool()),
            Some(true)
        );
        assert_eq!(
            str_field(&val, &["storage", "jsonl", "path"]),
            Some("/data")
        );
        assert_eq!(
            str_field(&val, &["storage", "postgres", "host"]),
            Some("pg.host")
        );
        assert_eq!(
            val.get("storage")
                .and_then(|s| s.get("postgres"))
                .and_then(|p| p.get("port"))
                .and_then(|v| v.as_i64()),
            Some(6543)
        );
        assert!(val.get("storage").and_then(|s| s.get("backend")).is_none());
        assert!(
            val.get("storage")
                .and_then(|s| s.get("directory"))
                .is_none()
        );
        assert_eq!(str_field(&val, &["gateway", "url"]), Some("http://gw"));
        assert!(val.get("default_model").is_none());
        assert!(val.get("prompts").is_none());
        assert!(val.get("tools").and_then(|t| t.get("schedule")).is_none());
    }

    #[test]
    fn merge_config_writes_every_backend_section() {
        let mut cfg = default_config();
        cfg.storage_backend = "redis".into();
        cfg.sqlite_path = "/db/c.db".into();
        cfg.redis_host = "cache".into();
        cfg.redis_port = "6380".into();
        cfg.redis_db = "3".into();
        cfg.d1_account_id = "acc".into();
        let val = parse_yaml(&merge_config(None, &cfg).unwrap());
        let int_at = |path: &[&str]| -> Option<i64> {
            let mut cur = &val;
            for key in path {
                cur = cur.get(key)?;
            }
            cur.as_i64()
        };
        assert_eq!(str_field(&val, &["storage", "type"]), Some("redis"));
        assert_eq!(
            str_field(&val, &["storage", "sqlite", "path"]),
            Some("/db/c.db")
        );
        assert_eq!(
            str_field(&val, &["storage", "redis", "host"]),
            Some("cache")
        );
        assert_eq!(int_at(&["storage", "redis", "port"]), Some(6380));
        assert_eq!(int_at(&["storage", "redis", "db"]), Some(3));
        assert_eq!(
            str_field(&val, &["storage", "d1", "account_id"]),
            Some("acc")
        );
        assert_eq!(
            str_field(&val, &["storage", "d1", "base_url"]),
            Some("https://api.cloudflare.com/client/v4")
        );
    }

    #[test]
    fn merge_config_round_trips_scheduler_section() {
        let mut cfg = default_config();
        cfg.scheduler_backend = "github".into();
        cfg.scheduler_github_repository = "alice/.routines".into();
        cfg.scheduler_github_pull_requests = true;
        cfg.scheduler_github_artifacts_max_attempts = "5".into();
        cfg.scheduler_github_artifacts_poll_interval = "15m".into();
        let val = parse_yaml(&merge_config(None, &cfg).unwrap());
        assert_eq!(str_field(&val, &["scheduler", "backend"]), Some("github"));
        assert_eq!(
            str_field(&val, &["scheduler", "github", "repository"]),
            Some("alice/.routines")
        );
        assert_eq!(
            val.get("scheduler")
                .and_then(|s| s.get("github"))
                .and_then(|g| g.get("artifacts"))
                .and_then(|a| a.get("max_attempts"))
                .and_then(|v| v.as_i64()),
            Some(5)
        );

        let cfg2 = config_from_value(&val, std::path::Path::new("/home/tester"));
        assert_eq!(cfg2.scheduler_backend, "github");
        assert_eq!(cfg2.scheduler_github_repository, "alice/.routines");
        assert!(cfg2.scheduler_github_pull_requests);
        assert!(cfg2.scheduler_github_artifacts_enabled);
        assert_eq!(cfg2.scheduler_github_artifacts_max_attempts, "5");
        assert_eq!(cfg2.scheduler_github_artifacts_poll_interval, "15m");
        assert_eq!(cfg2.scheduler_github_artifacts_rate_limit_backoff, "1h");
    }

    #[test]
    fn merge_config_drops_the_retired_agents_dir() {
        let existing = "agents_dir: /srv/agents\n";
        let val = parse_yaml(&merge_config(Some(existing), &default_config()).unwrap());
        assert_eq!(str_field(&val, &["agents_dir"]), None);
    }

    #[test]
    fn merge_config_round_trips_projects_section() {
        let mut cfg = default_config();
        cfg.projects_root = "/data/projects".into();
        cfg.projects_backend = "github".into();
        cfg.projects_github_repository = "alice/.projects".into();
        cfg.projects_max_file_size_mb = "25".into();
        cfg.projects_allowed_mimes = "pdf,txt".into();
        let val = parse_yaml(&merge_config(None, &cfg).unwrap());
        assert_eq!(
            str_field(&val, &["projects", "root"]),
            Some("/data/projects")
        );
        assert_eq!(str_field(&val, &["projects", "backend"]), Some("github"));
        assert_eq!(
            str_field(&val, &["projects", "github", "repository"]),
            Some("alice/.projects")
        );
        assert_eq!(
            val.get("projects")
                .and_then(|p| p.get("max_file_size_mb"))
                .and_then(|v| v.as_i64()),
            Some(25)
        );
        assert_eq!(
            str_field(&val, &["projects", "allowed_mimes"]),
            Some("pdf,txt")
        );

        let cfg2 = config_from_value(&val, std::path::Path::new("/home/tester"));
        assert_eq!(cfg2.projects_root, "/data/projects");
        assert_eq!(cfg2.projects_backend, "github");
        assert_eq!(cfg2.projects_github_repository, "alice/.projects");
        assert_eq!(cfg2.projects_max_file_size_mb, "25");
        assert_eq!(cfg2.projects_allowed_mimes, "pdf,txt");
    }

    #[test]
    fn merge_default_model_writes_agent_model_and_drops_legacy_key() {
        let existing = "storage:\n  type: jsonl\nagent:\n  max_turns: 5\ndefault_model: old\n";
        let val = parse_yaml(&merge_default_model(Some(existing), "claude-x").unwrap());
        assert_eq!(str_field(&val, &["agent", "model"]), Some("claude-x"));
        assert_eq!(val.get("default_model"), None);
        assert_eq!(val["agent"]["max_turns"].as_i64(), Some(5));
        assert_eq!(str_field(&val, &["storage", "type"]), Some("jsonl"));
    }

    #[test]
    fn merge_gateway_version_keeps_the_keys_only_the_desktop_knows() {
        let existing = "gateway:\n  url: http://localhost:8080\nprojects:\n  root: /home/x/repos\n";
        let val = parse_yaml(&merge_gateway_version(Some(existing), "v0.30.0").unwrap());
        assert_eq!(str_field(&val, &["gateway", "version"]), Some("v0.30.0"));
        assert_eq!(
            str_field(&val, &["gateway", "url"]),
            Some("http://localhost:8080")
        );
        assert_eq!(
            str_field(&val, &["projects", "root"]),
            Some("/home/x/repos")
        );
    }

    #[test]
    fn config_reads_agent_model_before_legacy_default_model() {
        let home = PathBuf::from("/home/tester");
        let val = parse_yaml("agent:\n  model: new\ndefault_model: old\n");
        assert_eq!(config_from_value(&val, &home).default_model, "new");
        let legacy = parse_yaml("default_model: old\n");
        assert_eq!(config_from_value(&legacy, &home).default_model, "old");
    }

    /// A stored allowlist that is only an earlier release's default is read as
    /// unset, so an install that saved Settings before the video/audio formats
    /// existed still accepts them. A hand-edited list is kept as written.
    #[test]
    fn superseded_default_allowlist_reads_as_the_current_default() {
        let home = Path::new("/home/tester");
        let stale = parse_yaml(
            "projects:\n  allowed_mimes: pdf,png,jpg,jpeg,heic,heif,gif,webp,mp4,mov,txt,md,csv\n",
        );
        let upgraded = config_from_value(&stale, home).projects_allowed_mimes;
        assert_eq!(upgraded, default_config().projects_allowed_mimes);
        assert!(upgraded.contains("mp3"), "{upgraded}");
        assert!(
            config_from_value(&parse_yaml("projects:\n  allowed_mimes: pdf,txt\n"), home)
                .projects_allowed_mimes
                == "pdf,txt",
            "a hand-edited allowlist is not touched"
        );
        assert!(
            !merge_config(None, &default_config())
                .unwrap()
                .contains("allowed_mimes"),
            "the shipped default is never written into the config file"
        );
    }

    #[test]
    fn merge_config_replaces_non_mapping_root() {
        let cfg = default_config();
        let val = parse_yaml(&merge_config(Some("just a scalar"), &cfg).unwrap());
        assert_eq!(str_field(&val, &["storage", "type"]), Some("jsonl"));
    }

    const UNPARSABLE: &str = "gateway:\n\turl: http://localhost:8080\n";

    fn replace_with_a_model(path: &Path) -> Result<(), String> {
        update_file(path, |existing| {
            merge_default_model(existing, "openai/gpt-5")
        })
    }

    #[test]
    fn a_file_that_does_not_parse_is_left_untouched() {
        let home = TempDir::new("unparsable");
        let path = home.join("config.yaml");
        for kept in [UNPARSABLE, "just a scalar\n", "- a\n- list\n"] {
            std::fs::write(&path, kept).unwrap();
            let refused = replace_with_a_model(&path).unwrap_err();
            assert!(refused.contains("left untouched"), "{refused}");
            assert_eq!(std::fs::read_to_string(&path).unwrap(), kept);
        }
    }

    #[test]
    fn a_file_that_cannot_be_read_is_not_taken_for_a_missing_one() {
        let home = TempDir::new("unreadable");
        let path = home.join("config.yaml");
        std::fs::create_dir(&path).unwrap();
        let refused = replace_with_a_model(&path).unwrap_err();
        assert!(refused.contains("cannot be read"), "{refused}");
        assert!(path.is_dir());
    }

    #[test]
    fn a_missing_or_empty_file_starts_fresh_and_leaves_no_temporary_file() {
        let home = TempDir::new("fresh");
        let path = home.join("nested").join("config.yaml");
        replace_with_a_model(&path).unwrap();
        for empty in ["", "# only a note\n"] {
            std::fs::write(&path, empty).unwrap();
            replace_with_a_model(&path).unwrap();
            let saved = parse_yaml(&std::fs::read_to_string(&path).unwrap());
            assert_eq!(str_field(&saved, &["agent", "model"]), Some("openai/gpt-5"));
        }
        let left: Vec<_> = std::fs::read_dir(path.parent().unwrap())
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(left, ["config.yaml"]);
    }

    #[cfg(unix)]
    #[test]
    fn a_save_keeps_the_mode_of_a_file_and_the_link_to_it() {
        use std::os::unix::fs::PermissionsExt;
        let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        let home = TempDir::new("mode");
        let real = home.join("dotfiles-config.yaml");
        let link = home.join("config.yaml");
        std::fs::write(&real, "gateway:\n  url: http://localhost:8080\n").unwrap();
        std::fs::set_permissions(&real, std::fs::Permissions::from_mode(0o644)).unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();

        replace_with_a_model(&link).unwrap();

        assert!(link.symlink_metadata().unwrap().file_type().is_symlink());
        assert_eq!(mode(&real), 0o644);
        let saved = parse_yaml(&std::fs::read_to_string(&real).unwrap());
        assert_eq!(str_field(&saved, &["agent", "model"]), Some("openai/gpt-5"));
        assert_eq!(
            str_field(&saved, &["gateway", "url"]),
            Some("http://localhost:8080")
        );

        let created = home.join("created.yaml");
        replace_with_a_model(&created).unwrap();
        assert_eq!(mode(&created), OWNER_ONLY);
    }

    #[test]
    fn saving_a_key_never_drops_the_keys_of_an_auth_file_it_cannot_read() {
        let home = TempDir::new("auth-kept");
        std::fs::create_dir_all(infer_dir_in(&home)).unwrap();
        let key = BTreeMap::from([("GROQ_API_KEY".to_string(), "gsk-test".to_string())]);
        for kept in [
            "OPENAI_API_KEY: [sk-unclosed\n",
            "OPENAI_API_KEY: sk-test\nNESTED:\n  key: value\n",
        ] {
            std::fs::write(auth_path(&home), kept).unwrap();
            let refused = merge_auth_in(&home, key.clone()).unwrap_err();
            assert!(refused.contains("left untouched"), "{refused}");
            assert_eq!(std::fs::read_to_string(auth_path(&home)).unwrap(), kept);
        }
        std::fs::write(auth_path(&home), "").unwrap();
        merge_auth_in(&home, key).unwrap();
        assert_eq!(
            std::fs::read_to_string(auth_path(&home)).unwrap(),
            "GROQ_API_KEY: gsk-test\n"
        );
    }

    #[test]
    fn the_scheduling_switch_merges_into_tools_yaml_and_keeps_the_rest() {
        let existing = "enabled: true\ntools:\n  bash:\n    enabled: false\n";
        let merged = parse_yaml(&merge_schedule_enabled(Some(existing), true).unwrap());
        assert_eq!(merged["enabled"].as_bool(), Some(true));
        assert_eq!(merged["tools"]["bash"]["enabled"].as_bool(), Some(false));
        assert_eq!(merged["tools"]["schedule"]["enabled"].as_bool(), Some(true));
    }

    #[test]
    fn the_send_email_section_replaces_the_old_one_and_keeps_the_rest() {
        let existing = "tools:\n  bash:\n    enabled: false\n  send_email:\n    provider: smtp\n    smtp:\n      host: old\n";
        let section: Value = serde_norway::from_str("enabled: true\nprovider: http\n").unwrap();
        let merged = parse_yaml(&merge_send_email(Some(existing), section).unwrap());
        assert_eq!(merged["tools"]["bash"]["enabled"].as_bool(), Some(false));
        assert_eq!(
            merged["tools"]["send_email"]["provider"].as_str(),
            Some("http")
        );
        assert!(merged["tools"]["send_email"]["smtp"].is_null());
    }

    #[test]
    fn the_scheduling_switch_is_saved_and_read_where_the_cli_reads_it() {
        let home = TempDir::new("schedule-switch");
        save_schedule_enabled_in(&home, false).unwrap();
        assert!(!tools_path_in(&home).exists());

        save_schedule_enabled_in(&home, true).unwrap();
        assert!(read_config_in(&home).schedule_enabled);
        assert!(!infer_dir_in(&home).join("config.yaml").exists());

        save_schedule_enabled_in(&home, false).unwrap();
        assert!(!read_config_in(&home).schedule_enabled);
    }
}
