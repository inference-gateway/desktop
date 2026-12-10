use crate::cli::daemon::{Binding, ask};
use crate::cli::events::BackgroundJob;
use crate::cli::thread::{PANEL, uuid};
use crate::env::mock_mode;
use crate::error::Error;
use serde_json::{Value, json};
use std::path::Path;
use std::time::Duration;
use tauri::Manager;

/// The daemon probes every workspace for up to five seconds before it answers.
const LIST_TIMEOUT: Duration = Duration::from_secs(8);
/// A Kubernetes workspace pulls an image and boots a pod on its first teleport.
const TELEPORT_TIMEOUT: Duration = Duration::from_secs(600);
const FRAME_TIMEOUT: Duration = Duration::from_secs(5);
const BACKGROUND_JOBS_TIMEOUT: Duration = Duration::from_secs(10);
/// Taking a screen over can relaunch the session's worker first.
const SCREEN_TIMEOUT: Duration = Duration::from_secs(15);
/// Listing wakes a suspended workspace first.
const ARTIFACTS_TIMEOUT: Duration = Duration::from_secs(120);
const REWIND_TIMEOUT: Duration = Duration::from_secs(30);
const ARTIFACT_TIMEOUT: Duration = Duration::from_secs(300);
/// The daemon gives a workspace a minute to delete a session's machine.
const STOP_TIMEOUT: Duration = Duration::from_secs(70);

/// A computer a session can run on: an entry of the daemon's `workspaces`.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub(crate) struct Workspace {
    name: String,
    kind: String,
    reachable: bool,
    error: Option<String>,
}

/// The latest screen of a session's computer and the frame space a person's
/// pointer maps onto while they drive it.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub(crate) struct Screen {
    id: String,
    src: String,
    width: u64,
    height: u64,
}

/// A file a session produced, as the worker that owns the session lists it.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub(crate) struct Artifact {
    name: String,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    modified_at: String,
}

/// A chat whose machine is to be removed, with the project it runs in.
#[derive(Debug, serde::Deserialize)]
pub(crate) struct MachineSession {
    id: String,
    project: Option<String>,
}

/// Where a teleport stands, as the daemon reports it stage by stage.
#[derive(Debug, PartialEq)]
enum Stage {
    Progress(String),
    Ready,
    Failed(String),
}

fn teleport_frame(session_id: &str, project_dir: &str, target: &str, teleport_id: &str) -> Value {
    json!({
        "type": "teleport_session",
        "teleport_id": teleport_id,
        "project_dir": project_dir,
        "id": session_id,
        "target": target,
    })
}

fn read_frame_frame(session_id: &str, project_dir: &str, have: Option<&str>) -> Value {
    let mut frame = json!({ "type": "read_frame", "project_dir": project_dir, "id": session_id });
    if let Some(have) = have.filter(|id| !id.is_empty()) {
        frame["have"] = json!(have);
    }
    frame
}

fn screen_control_frame(session_id: &str, project_dir: &str, take_over: bool) -> Value {
    let action = if take_over { "take_over" } else { "hand_back" };
    json!({ "type": "screen_control", "project_dir": project_dir, "id": session_id, "action": action })
}

fn screen_input_frame(session_id: &str, project_dir: &str, input: &Value) -> Value {
    json!({ "type": "screen_input", "project_dir": project_dir, "id": session_id, "input": input })
}

/// A worker's refusal of a screen request: the stable code a current CLI
/// names it by, which older releases leave out, beside the message the
/// person reads.
#[derive(Debug, PartialEq)]
struct ScreenRefusal {
    code: String,
    message: String,
}

/// Whether the person holds the screen after a `screen_result`, or why the
/// worker refused. `None` is a frame of another kind.
fn parse_screen_result(frame: &Value) -> Option<Result<bool, ScreenRefusal>> {
    if frame["type"] != "screen_result" {
        return None;
    }
    Some(match frame["error"].as_str().filter(|e| !e.is_empty()) {
        Some(error) => Err(ScreenRefusal {
            code: frame["code"].as_str().unwrap_or("").to_owned(),
            message: error.to_owned(),
        }),
        None => Ok(frame["held"].as_bool().unwrap_or(false)),
    })
}

/// The stable code a CLI names a refused input kind by.
const UNSUPPORTED_INPUT_CODE: &str = "unsupported_input";

/// How an older CLI words its refusal of an input kind it does not know.
const UNSUPPORTED_INPUT: &str = "unsupported screen input";

/// A computer's refusal of a screen request. A refused input kind gets a kind
/// of its own, since the UI falls back to an older input: a CLI that carries
/// the code names it with that, and the match falls back to the wording for
/// one that does not.
fn screen_refusal(refusal: ScreenRefusal) -> Error {
    if refusal.code == UNSUPPORTED_INPUT_CODE || refusal.message.contains(UNSUPPORTED_INPUT) {
        Error::UnsupportedInput(refusal.message)
    } else {
        Error::Message(refusal.message)
    }
}

fn stop_thread_frame(session_id: &str, project_dir: &str) -> Value {
    json!({ "type": "stop_thread", "project_dir": project_dir, "id": session_id })
}

/// Whether a `thread_stopped` answer for `session_id` removed a machine, or why
/// the workspace kept it. `None` is a frame of another kind or session.
fn parse_thread_stopped(frame: &Value, session_id: &str) -> Option<Result<bool, String>> {
    if frame["type"] != "thread_stopped" || frame["id"] != session_id {
        return None;
    }
    Some(match frame["error"].as_str().filter(|e| !e.is_empty()) {
        Some(error) => Err(error.to_owned()),
        None => Ok(frame["workspace"].as_str().is_some_and(|w| !w.is_empty())),
    })
}

fn session_frame(kind: &str, session_id: &str, project_dir: &str) -> Value {
    json!({ "type": kind, "project_dir": project_dir, "id": session_id })
}

/// The files an `artifacts` answer lists, newest first as the worker sends them.
fn parse_artifacts(frame: &Value) -> Option<Vec<Artifact>> {
    if frame["type"] != "artifacts" {
        return None;
    }
    Some(serde_json::from_value(frame["artifacts"].clone()).unwrap_or_default())
}

/// One of the user's prompts as the worker finds it: by its text, and by which
/// of the times the user sent that text it is, 1 being the last.
#[derive(serde::Deserialize)]
pub(crate) struct PromptRef {
    text: String,
    occurrence: u32,
}

/// Whether a `conversation_rewound` answer says the worker rewound, or why it
/// left the conversation as it was.
fn parse_rewound(frame: &Value) -> Option<Result<(), String>> {
    if frame["type"] != "conversation_rewound" {
        return None;
    }
    Some(match frame["error"].as_str() {
        Some(error) if !error.is_empty() => Err(error.to_string()),
        _ => Ok(()),
    })
}

/// The background jobs a `tasks` answer lists, running and recently finished.
fn parse_background_jobs(frame: &Value) -> Option<Vec<BackgroundJob>> {
    if frame["type"] != "tasks" {
        return None;
    }
    Some(serde_json::from_value(frame["tasks"].clone()).unwrap_or_default())
}

/// The bytes of the file an `artifact` answer carries, or why the worker could
/// not send it. `None` is a frame of another kind.
fn parse_artifact(frame: &Value) -> Option<Result<Vec<u8>, String>> {
    use base64::Engine as _;
    if frame["type"] != "artifact" {
        return None;
    }
    if let Some(error) = frame["error"].as_str().filter(|e| !e.is_empty()) {
        return Some(Err(error.to_owned()));
    }
    let data = frame["data"].as_str().unwrap_or("");
    Some(
        base64::engine::general_purpose::STANDARD
            .decode(data)
            .map_err(|e| format!("the artifact did not arrive intact: {e}")),
    )
}

/// A file that landed on a session's computer: the name and path it got
/// there, which may carry a suffix when the name was taken, and its size.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub(crate) struct DeliveredFile {
    name: String,
    path: String,
    size: u64,
}

/// The `write_download` request that carries one file, base64 encoded, onto
/// the computer of a session.
fn write_download_frame(session_id: &str, project_dir: &str, name: &str, data: &str) -> Value {
    let mut request = session_frame("write_download", session_id, project_dir);
    request["name"] = json!(name);
    request["data"] = json!(data);
    request
}

/// Where a `download_written` answer says the file landed, or why the
/// computer refused it. `None` is a frame of another kind.
fn parse_download_written(frame: &Value) -> Option<Result<DeliveredFile, String>> {
    if frame["type"] != "download_written" {
        return None;
    }
    if let Some(error) = frame["error"].as_str().filter(|e| !e.is_empty()) {
        return Some(Err(error.to_owned()));
    }
    Some(
        serde_json::from_value(frame.clone())
            .map_err(|e| format!("the computer's answer did not say where the file landed: {e}")),
    )
}

/// Refuses a file the computer would refuse anyway, before its bytes are
/// read: a folder, or one over the daemon's download limit.
fn deliverable(path: &Path, limit: u64) -> Result<u64, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let name = file_name(path);
    if meta.is_dir() {
        return Err(format!("{name} is a folder, drop one file"));
    }
    if meta.len() > limit {
        return Err(format!(
            "{name} is {:.1} MB, over the {} MB daemon.max_download_mb allows",
            meta.len() as f64 / (1024.0 * 1024.0),
            limit / (1024 * 1024)
        ));
    }
    Ok(meta.len())
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// Sends one file from this machine onto the computer a session runs on,
/// where it lands in `~/.infer/artifacts/downloads/`. Answers where it landed.
#[tauri::command]
pub(crate) async fn send_file_to_computer(
    session_id: String,
    project: Option<String>,
    path: String,
) -> crate::error::Result<DeliveredFile> {
    use base64::Engine as _;
    crate::error::blocking(move || {
        let file = Path::new(&path);
        deliverable(file, crate::cli::daemon::download_limit())?;
        let bytes = std::fs::read(file)?;
        let data = base64::engine::general_purpose::STANDARD.encode(bytes);
        let project_dir = crate::agent::thread_dir(project.as_deref());
        let request = write_download_frame(
            &session_id,
            &project_dir.to_string_lossy(),
            &file_name(file),
            &data,
        );
        Ok(ask(
            crate::cli::daemon::binding,
            request,
            ARTIFACT_TIMEOUT,
            parse_download_written,
        )??)
    })
    .await
}

/// An artifact is a bare file name, or an absolute path to a media file the
/// workspace's daemon vets, so a saved one cannot land outside Downloads.
fn artifact_file_name(name: &str) -> Result<&str, String> {
    let file = if name.starts_with('/') {
        name.rsplit('/').next().unwrap_or_default()
    } else {
        name
    };
    let bare = !file.is_empty() && file != "." && file != ".." && !file.contains(['/', '\\']);
    bare.then_some(file)
        .ok_or_else(|| format!("{name:?} is not an artifact file name"))
}

fn parse_workspaces(frame: &Value) -> Option<Vec<Workspace>> {
    if frame["type"] != "workspaces" {
        return None;
    }
    let text = |entry: &Value, key: &str| entry[key].as_str().map(str::to_owned);
    let entries = frame["workspaces"].as_array()?;
    Some(
        entries
            .iter()
            .filter_map(|entry| {
                Some(Workspace {
                    name: text(entry, "name")?,
                    kind: text(entry, "kind").unwrap_or_default(),
                    reachable: entry["reachable"].as_bool().unwrap_or(false),
                    error: text(entry, "error"),
                })
            })
            .collect(),
    )
}

fn parse_stage(frame: &Value) -> Option<Stage> {
    if frame["type"] != "teleport_progress" {
        return None;
    }
    Some(match frame["stage"].as_str()? {
        "ready" => Stage::Ready,
        "failed" => Stage::Failed(frame["message"].as_str().unwrap_or("").to_owned()),
        stage => Stage::Progress(stage.to_owned()),
    })
}

/// The screen a `frame` answer carries, as a data URL. The outer `None` is a
/// frame of another kind, the inner one a session that streams no screen yet.
fn parse_screen(frame: &Value) -> Option<Option<Screen>> {
    if frame["type"] != "frame" {
        return None;
    }
    let screen = &frame["frame"];
    Some(screen["data"].as_str().map(|data| {
        let format = screen["format"].as_str().unwrap_or("jpeg");
        Screen {
            id: screen["id"].as_str().unwrap_or_default().to_owned(),
            src: format!("data:image/{format};base64,{data}"),
            width: screen["width"].as_u64().unwrap_or(0),
            height: screen["height"].as_u64().unwrap_or(0),
        }
    }))
}

/// A teleport ships a git bundle of `HEAD`, so a directory without a commit
/// gets a repository and an empty first commit.
fn ensure_commit(dir: &Path) -> Result<(), String> {
    use crate::projects::git_output;
    if git_output(dir, &["rev-parse", "--verify", "HEAD"]).is_ok() {
        return Ok(());
    }
    if git_output(dir, &["rev-parse", "--git-dir"]).is_err() {
        git_output(dir, &["init", "-b", "main"])?;
    }
    git_output(
        dir,
        &[
            "-c",
            "user.email=desktop@localhost",
            "-c",
            "user.name=Inference Gateway Desktop",
            "commit",
            "--allow-empty",
            "-m",
            "chore: start the workspace",
            "--no-verify",
        ],
    )
    .map(|_| ())
}

/// Places a session in the `target` workspace, reporting each stage on the
/// way. A failed teleport leaves the session where it was.
pub(crate) fn teleport(
    binding: &Binding,
    session_id: &str,
    project_dir: &Path,
    target: &str,
    mut on_stage: impl FnMut(&str),
) -> Result<(), String> {
    if mock_mode() {
        return Ok(());
    }
    ensure_commit(project_dir)?;
    let request = teleport_frame(session_id, &project_dir.to_string_lossy(), target, &uuid());
    PANEL
        .exchange(
            binding,
            request,
            TELEPORT_TIMEOUT,
            |frame| match parse_stage(frame)? {
                Stage::Progress(stage) => {
                    on_stage(&stage);
                    None
                }
                Stage::Ready => Some(Ok(())),
                Stage::Failed(message) => Some(Err(message)),
            },
        )?
        .map_err(|message| format!("teleport to {target} failed: {message}"))
}

/// The daemon's workspaces. A daemon that cannot answer, such as a CLI from
/// before workspaces, has none.
#[tauri::command]
pub(crate) async fn list_workspaces(app: tauri::AppHandle) -> Vec<Workspace> {
    tokio::task::spawn_blocking(move || {
        ask(
            || {
                let state = app.state::<crate::AppState>();
                crate::cli::daemon::ensure_running(&state.processes, &state.scheduler_log)
            },
            json!({ "type": "list_workspaces" }),
            LIST_TIMEOUT,
            parse_workspaces,
        )
    })
    .await
    .ok()
    .and_then(Result::ok)
    .unwrap_or_default()
}

/// The files a session produced, read from wherever the session runs.
#[tauri::command]
pub(crate) async fn list_artifacts(
    session_id: String,
    project: Option<String>,
) -> Result<Vec<Artifact>, String> {
    tokio::task::spawn_blocking(move || {
        let project_dir = crate::agent::thread_dir(project.as_deref());
        let request = session_frame(
            "list_artifacts",
            &session_id,
            &project_dir.to_string_lossy(),
        );
        ask(
            crate::cli::daemon::binding,
            request,
            ARTIFACTS_TIMEOUT,
            parse_artifacts,
        )
    })
    .await
    .map_err(|e| format!("artifacts task failed: {e}"))?
}

/// Drops a prompt of the session's conversation and everything after it, as
/// the CLI's message history does, so the prompt can be sent again. An infer
/// from before the frame never answers.
#[tauri::command]
pub(crate) async fn rewind_conversation(
    session_id: String,
    project: Option<String>,
    prompt: PromptRef,
) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let project_dir = crate::agent::thread_dir(project.as_deref());
        let mut request = session_frame(
            "rewind_conversation",
            &session_id,
            &project_dir.to_string_lossy(),
        );
        request["content"] = prompt.text.into();
        request["occurrence"] = prompt.occurrence.into();
        ask(
            crate::cli::daemon::binding,
            request,
            REWIND_TIMEOUT,
            parse_rewound,
        )
        .map_err(|e| format!("the session's infer did not rewind the conversation: {e}"))?
    })
    .await
    .map_err(|e| format!("rewind task failed: {e}"))?
}

/// A session's background jobs with what each printed so far, asked of the
/// worker that runs them - on this computer or on the session's workspace.
#[tauri::command]
pub(crate) async fn list_background_jobs(
    session_id: String,
    project: Option<String>,
) -> Result<Vec<BackgroundJob>, String> {
    tokio::task::spawn_blocking(move || {
        let project_dir = crate::agent::thread_dir(project.as_deref());
        let request = session_frame("list_tasks", &session_id, &project_dir.to_string_lossy());
        ask(
            crate::cli::daemon::binding,
            request,
            BACKGROUND_JOBS_TIMEOUT,
            parse_background_jobs,
        )
    })
    .await
    .map_err(|e| format!("background jobs task failed: {e}"))?
}

fn fetch_artifact(session_id: &str, project: Option<&str>, name: &str) -> Result<Vec<u8>, String> {
    let project_dir = crate::agent::thread_dir(project);
    let mut request = session_frame("read_artifact", session_id, &project_dir.to_string_lossy());
    request["name"] = json!(name);
    ask(
        crate::cli::daemon::binding,
        request,
        ARTIFACT_TIMEOUT,
        parse_artifact,
    )?
}

/// Saves one of a session's artifacts to the Downloads folder, fetching it from
/// the session's workspace, and shows it in the file manager. Answers its path.
#[tauri::command]
pub(crate) async fn save_artifact(
    session_id: String,
    project: Option<String>,
    name: String,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let file_name = artifact_file_name(&name)?;
        let bytes = fetch_artifact(&session_id, project.as_deref(), &name)?;
        let downloads = crate::env::home_dir().join("Downloads");
        std::fs::create_dir_all(&downloads).map_err(|e| e.to_string())?;
        let saved = downloads.join(file_name);
        std::fs::write(&saved, bytes).map_err(|e| format!("saving {}: {e}", saved.display()))?;
        if !mock_mode() {
            let _ = crate::timeline::reveal(&saved);
        }
        Ok(saved.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| format!("artifact task failed: {e}"))?
}

/// The bytes of one of a session's artifacts, so the app can play or show it
/// without saving it first. Answers raw bytes, not a JSON array.
#[tauri::command]
pub(crate) async fn read_artifact(
    session_id: String,
    project: Option<String>,
    name: String,
) -> Result<tauri::ipc::Response, String> {
    tokio::task::spawn_blocking(move || {
        artifact_file_name(&name)?;
        fetch_artifact(&session_id, project.as_deref(), &name).map(tauri::ipc::Response::new)
    })
    .await
    .map_err(|e| format!("artifact task failed: {e}"))?
}

/// Has the daemon delete the machine of one chat and release its lease, so the
/// chat starts on this computer next time. Answers whether a machine went.
fn remove_machine(session: &MachineSession) -> Result<bool, String> {
    let project_dir = crate::agent::thread_dir(session.project.as_deref());
    let request = stop_thread_frame(&session.id, &project_dir.to_string_lossy());
    ask(
        crate::cli::daemon::binding,
        request,
        STOP_TIMEOUT,
        |frame| parse_thread_stopped(frame, &session.id),
    )?
}

/// ponytail: one chat after another, each waiting on its workspace. Stop them
/// side by side with `std::thread::scope` once a clean-up of many chats is slow.
fn remove_machines(sessions: &[MachineSession]) -> Result<usize, String> {
    let of_chats = sessions.iter().map(|session| {
        remove_machine(session)
            .map(usize::from)
            .map_err(|error| format!("{}: {error}", session.id))
    });
    let configs = crate::compute::workspace_settings::workspace_configs();
    let left_behind = configs
        .iter()
        .map(crate::compute::workspace_settings::delete_machines);
    let (removed, failures): (Vec<_>, Vec<_>) =
        of_chats.chain(left_behind).partition(Result::is_ok);
    if failures.is_empty() {
        Ok(removed.into_iter().flatten().sum())
    } else {
        let reasons: Vec<String> = failures.into_iter().filter_map(Result::err).collect();
        Err(reasons.join("\n"))
    }
}

/// Removes every machine of the workspaces: those of the given chats through
/// the daemon, which also releases their leases, then any a cluster still has.
/// Answers how many machines went.
#[tauri::command]
pub(crate) async fn clean_machines(sessions: Vec<MachineSession>) -> Result<usize, String> {
    tokio::task::spawn_blocking(move || remove_machines(&sessions))
        .await
        .map_err(|e| format!("clean-up task failed: {e}"))?
}

/// Has the daemon delete the machine of one chat, with the transcript on it.
/// The chat's next message starts it over. Answers whether a machine went.
#[tauri::command]
pub(crate) async fn delete_machine(session: MachineSession) -> Result<bool, String> {
    tokio::task::spawn_blocking(move || remove_machine(&session))
        .await
        .map_err(|e| format!("delete task failed: {e}"))?
}

/// The latest screen of the computer a session runs on. `have` names the frame
/// the view already shows, and a screen that is still that frame answers `None`.
/// ponytail: one connection per poll, keep one open if tiles outgrow a dozen.
#[tauri::command]
pub(crate) async fn screen_frame(
    session_id: String,
    project: Option<String>,
    have: Option<String>,
) -> Option<Screen> {
    tokio::task::spawn_blocking(move || {
        let project_dir = crate::agent::thread_dir(project.as_deref());
        let request =
            read_frame_frame(&session_id, &project_dir.to_string_lossy(), have.as_deref());
        ask(
            crate::cli::daemon::binding,
            request,
            FRAME_TIMEOUT,
            parse_screen,
        )
        .ok()?
    })
    .await
    .ok()
    .flatten()
}

/// Sends one screen request for a session and answers whether the person
/// holds its screen afterwards.
async fn screen_request(
    project: Option<String>,
    request: impl FnOnce(&str) -> Value + Send + 'static,
) -> crate::error::Result<bool> {
    crate::error::blocking(move || {
        let project_dir = crate::agent::thread_dir(project.as_deref());
        let request = request(&project_dir.to_string_lossy());
        ask(
            crate::cli::daemon::binding,
            request,
            SCREEN_TIMEOUT,
            parse_screen_result,
        )?
        .map_err(screen_refusal)
    })
    .await
}

/// Takes the screen of a session's computer over for the person, or hands it
/// back to the agent. Answers whether the person holds it afterwards.
#[tauri::command]
pub(crate) async fn screen_control(
    session_id: String,
    project: Option<String>,
    take_over: bool,
) -> crate::error::Result<bool> {
    screen_request(project, move |dir| {
        screen_control_frame(&session_id, dir, take_over)
    })
    .await
}

/// Drives a held screen with one input of the person, in frame space.
/// ponytail: one connection per input, keep one open if typing feels slow.
#[tauri::command]
pub(crate) async fn screen_input(
    session_id: String,
    project: Option<String>,
    input: Value,
) -> crate::error::Result<bool> {
    screen_request(project, move |dir| {
        screen_input_frame(&session_id, dir, &input)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TempDir;

    fn mock_answer(request: Value) -> Value {
        crate::cli::daemon_mock::answer(&request).expect("the mock daemon answers this request")
    }

    #[test]
    fn only_an_unknown_input_kind_is_refused_as_unsupported_input() {
        let refusal = |code: &str, message: &str| {
            screen_refusal(ScreenRefusal {
                code: code.into(),
                message: message.into(),
            })
        };
        assert!(matches!(
            refusal(
                UNSUPPORTED_INPUT_CODE,
                r#"unsupported screen input "press""#
            ),
            Error::UnsupportedInput(_)
        ));
        assert!(matches!(
            refusal("", r#"unsupported screen input "mouse_down""#),
            Error::UnsupportedInput(_)
        ));
        assert!(matches!(
            refusal("held_by_worker", "the screen is not held by the person"),
            Error::Message(_)
        ));
    }

    #[test]
    fn a_rewound_answer_says_it_rewound_or_why_it_was_refused() {
        let rewound = json!({ "type": "conversation_rewound", "id": "s", "messages": [] });
        assert_eq!(parse_rewound(&rewound), Some(Ok(())));
        let refused =
            json!({ "type": "conversation_rewound", "messages": null, "error": "no such prompt" });
        assert_eq!(parse_rewound(&refused), Some(Err("no such prompt".into())));
        assert_eq!(parse_rewound(&json!({ "type": "artifacts" })), None);
    }

    #[test]
    fn the_mock_daemon_answers_in_the_wire_format_the_parsers_read() {
        let workspaces = parse_workspaces(&mock_answer(json!({ "type": "list_workspaces" })));
        assert_eq!(
            workspaces,
            Some(vec![Workspace {
                name: "mock-computer".into(),
                kind: "kubernetes".into(),
                reachable: true,
                error: None,
            }])
        );

        let listed = parse_artifacts(&mock_answer(session_frame("list_artifacts", "s", "/p")));
        assert_eq!(
            listed.map(|artifacts| artifacts.iter().any(|a| a.name == "demo.gif")),
            Some(false),
            "a mock session lists no artifact it did not produce"
        );

        let file = parse_artifact(&mock_answer(session_frame("read_artifact", "s", "/p")));
        assert_eq!(
            file,
            Some(Ok(crate::screen_records::PLACEHOLDER_JPEG.to_vec()))
        );

        let stopped = mock_answer(stop_thread_frame("s", "/p"));
        assert_eq!(parse_thread_stopped(&stopped, "s"), Some(Ok(true)));

        let screen = parse_screen(&mock_answer(read_frame_frame("s", "/p", None)))
            .flatten()
            .expect("the mock daemon streams a screen");
        assert!(screen.src.starts_with("data:image/jpeg;base64,"));
    }

    #[test]
    fn the_mock_daemon_hands_the_screen_over_and_back_and_takes_input() {
        let held = |request| parse_screen_result(&mock_answer(request));
        assert_eq!(held(screen_control_frame("s", "/p", true)), Some(Ok(true)));
        assert_eq!(
            held(screen_control_frame("s", "/p", false)),
            Some(Ok(false))
        );
        assert_eq!(
            held(screen_input_frame("s", "/p", &json!({}))),
            Some(Ok(true))
        );
        assert_eq!(
            held(screen_input_frame(
                "s",
                "/p",
                &json!({ "kind": "mouse_down" })
            )),
            Some(Err(ScreenRefusal {
                code: UNSUPPORTED_INPUT_CODE.into(),
                message: r#"unsupported screen input "mouse_down""#.into(),
            }))
        );
    }

    #[test]
    fn the_mock_daemon_leaves_background_jobs_to_the_real_one() {
        let request = session_frame("list_tasks", "s", "/p");
        assert_eq!(crate::cli::daemon_mock::answer(&request), None);
    }

    #[test]
    fn an_artifacts_answer_lists_the_files_and_an_artifact_answer_carries_one() {
        let listed = json!({ "type": "artifacts", "artifacts": [
            { "name": "x.mp4", "size": 60416, "modified_at": "2026-10-28T20:25:18Z" }
        ]});
        assert_eq!(
            parse_artifacts(&listed),
            Some(vec![Artifact {
                name: "x.mp4".into(),
                size: 60416,
                modified_at: "2026-10-28T20:25:18Z".into(),
            }])
        );
        assert_eq!(
            parse_artifacts(&json!({ "type": "artifacts" })),
            Some(vec![])
        );
        assert_eq!(parse_artifacts(&json!({ "type": "frame" })), None);

        let file = json!({ "type": "artifact", "name": "x.txt", "data": "aGk=" });
        assert_eq!(parse_artifact(&file), Some(Ok(b"hi".to_vec())));
        let refused = json!({ "type": "artifact", "error": "too large" });
        assert_eq!(parse_artifact(&refused), Some(Err("too large".into())));
        assert_eq!(parse_artifact(&json!({ "type": "artifacts" })), None);
    }

    #[test]
    fn a_file_sent_to_a_computer_travels_as_write_download_and_lands_as_download_written() {
        assert_eq!(
            write_download_frame("s1", "/proj", "report.pdf", "cGRm"),
            json!({ "type": "write_download", "project_dir": "/proj", "id": "s1", "name": "report.pdf", "data": "cGRm" })
        );
        let landed = json!({ "type": "download_written", "id": "s1", "name": "report-2.pdf", "path": "/home/agent/.infer/artifacts/downloads/report-2.pdf", "size": 3 });
        assert_eq!(
            parse_download_written(&landed),
            Some(Ok(DeliveredFile {
                name: "report-2.pdf".into(),
                path: "/home/agent/.infer/artifacts/downloads/report-2.pdf".into(),
                size: 3,
            }))
        );
        let refused = json!({ "type": "download_written", "id": "s1", "name": "big.bin", "error": "too large" });
        assert_eq!(
            parse_download_written(&refused),
            Some(Err("too large".into()))
        );
        assert_eq!(parse_download_written(&json!({ "type": "artifact" })), None);
    }

    #[test]
    fn a_folder_or_a_file_over_the_limit_is_refused_before_it_is_read() {
        let dir = TempDir::new("deliverable");
        let small = dir.join("small.bin");
        std::fs::write(&small, [0u8; 10]).unwrap();
        assert_eq!(deliverable(&small, 10), Ok(10));
        let refusal = deliverable(&small, 9).unwrap_err();
        assert!(
            refusal.contains("small.bin") && refusal.contains("daemon.max_download_mb"),
            "{refusal}"
        );
        assert!(deliverable(&dir, 10).unwrap_err().contains("folder"));
        assert!(deliverable(&dir.join("missing"), 10).is_err());
    }

    #[test]
    fn the_mock_computer_takes_a_file_in_the_wire_format_the_parser_reads() {
        let dir = TempDir::new("mock-download");
        let answer = |name: &str| {
            crate::cli::daemon_mock::written_download(
                &dir,
                &write_download_frame("s", "/p", name, "aGk="),
            )
        };
        let landed = parse_download_written(&answer("note.txt"))
            .unwrap()
            .unwrap();
        assert_eq!(landed.name, "note.txt");
        assert_eq!(landed.size, 2);
        assert_eq!(std::fs::read(&landed.path).unwrap(), b"hi");
        let again = parse_download_written(&answer("note.txt"))
            .unwrap()
            .unwrap();
        assert_eq!(
            again.name, "note-2.txt",
            "a taken name gets a suffix, never overwritten"
        );
        assert!(
            parse_download_written(&answer("../escape"))
                .unwrap()
                .is_err(),
            "a path is refused like the daemon refuses it"
        );
    }

    #[test]
    fn a_tasks_answer_lists_each_job_with_its_output() {
        let answer = json!({ "type": "tasks", "tasks": [
            { "id": "shell-1", "kind": "shell", "label": "shell-1", "detail": "sleep 20",
              "status": "running", "output": "tick\n" },
        ] });
        let jobs = parse_background_jobs(&answer).unwrap();
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].id, "shell-1");
        assert_eq!(jobs[0].output, "tick\n");
        assert!(parse_background_jobs(&json!({ "type": "frame" })).is_none());
    }

    #[test]
    fn an_artifact_is_a_bare_file_name_or_an_absolute_path() {
        assert_eq!(artifact_file_name("demo.gif"), Ok("demo.gif"));
        assert_eq!(
            artifact_file_name("/home/a/.infer/tmp/media/tts/line.wav"),
            Ok("line.wav")
        );
        for name in ["", ".", "..", "../x", "a/b", "a\\b", "/", "/x/.."] {
            assert!(artifact_file_name(name).is_err(), "{name}");
        }
    }

    #[test]
    fn a_stopped_thread_tells_whether_its_machine_went() {
        let stopped = |extra: Value| {
            let mut frame = json!({ "type": "thread_stopped", "id": "s1" });
            frame
                .as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            parse_thread_stopped(&frame, "s1")
        };
        assert_eq!(stopped(json!({ "workspace": "k8s" })), Some(Ok(true)));
        assert_eq!(stopped(json!({ "workspace": "" })), Some(Ok(false)));
        assert_eq!(
            stopped(json!({ "error": "cluster unreachable" })),
            Some(Err("cluster unreachable".into()))
        );
        assert_eq!(stopped(json!({ "id": "s2", "workspace": "k8s" })), None);
        assert_eq!(
            parse_thread_stopped(&json!({ "type": "frame" }), "s1"),
            None
        );
    }

    #[test]
    fn teleport_frame_names_the_session_and_its_target() {
        assert_eq!(
            teleport_frame("s1", "/proj", "ubuntu-desktop", "t1"),
            json!({
                "type": "teleport_session",
                "teleport_id": "t1",
                "project_dir": "/proj",
                "id": "s1",
                "target": "ubuntu-desktop",
            })
        );
        assert_eq!(
            read_frame_frame("s1", "/proj", None),
            json!({ "type": "read_frame", "project_dir": "/proj", "id": "s1" })
        );
        assert_eq!(
            read_frame_frame("s1", "/proj", Some("f1")),
            json!({ "type": "read_frame", "project_dir": "/proj", "id": "s1", "have": "f1" })
        );
        assert_eq!(
            read_frame_frame("s1", "/proj", Some("")),
            json!({ "type": "read_frame", "project_dir": "/proj", "id": "s1" })
        );
    }

    #[test]
    fn workspaces_keep_their_reachability_and_error() {
        let frame = json!({"type": "workspaces", "workspaces": [
            {"name": "laptop", "kind": "local", "reachable": true},
            {"name": "k8s", "kind": "kubernetes", "reachable": false, "error": "no operator"},
            {"kind": "daemon"},
        ]});
        let workspaces = parse_workspaces(&frame).unwrap();
        assert_eq!(workspaces.len(), 2);
        assert_eq!(workspaces[0].name, "laptop");
        assert!(workspaces[0].reachable);
        assert_eq!(workspaces[1].error.as_deref(), Some("no operator"));
        assert_eq!(parse_workspaces(&json!({"type": "frame"})), None);
    }

    #[test]
    fn stages_end_on_ready_or_failed() {
        let stage = |stage: &str| json!({"type": "teleport_progress", "stage": stage});
        assert_eq!(
            parse_stage(&stage("provisioning")),
            Some(Stage::Progress("provisioning".into()))
        );
        assert_eq!(parse_stage(&stage("ready")), Some(Stage::Ready));
        assert_eq!(
            parse_stage(
                &json!({"type": "teleport_progress", "stage": "failed", "message": "no pod"})
            ),
            Some(Stage::Failed("no pod".into()))
        );
        assert_eq!(parse_stage(&json!({"type": "session_teleported"})), None);
    }

    #[test]
    fn a_frame_becomes_a_data_url_and_an_error_is_no_screen() {
        let frame = json!({"type": "frame", "frame": {"id": "f1", "data": "QUJD", "format": "png", "width": 1280, "height": 800}});
        assert_eq!(
            parse_screen(&frame),
            Some(Some(Screen {
                id: "f1".into(),
                src: "data:image/png;base64,QUJD".into(),
                width: 1280,
                height: 800,
            }))
        );
        assert_eq!(
            parse_screen(&json!({"type": "frame", "error": "no screen"})),
            Some(None)
        );
        assert_eq!(
            parse_screen(&json!({"type": "frame", "unchanged": true})),
            Some(None)
        );
        assert_eq!(parse_screen(&json!({"type": "thread_activity"})), None);
    }

    #[test]
    fn screen_frames_name_the_session_and_what_the_person_does() {
        assert_eq!(
            screen_control_frame("s1", "/proj", true),
            json!({"type": "screen_control", "project_dir": "/proj", "id": "s1", "action": "take_over"})
        );
        assert_eq!(
            screen_control_frame("s1", "/proj", false)["action"],
            "hand_back"
        );
        let click = json!({"kind": "click", "x": 64, "y": 32});
        assert_eq!(
            screen_input_frame("s1", "/proj", &click),
            json!({"type": "screen_input", "project_dir": "/proj", "id": "s1", "input": click})
        );
    }

    #[test]
    fn a_screen_result_says_who_holds_the_screen_or_why_not() {
        let result = |held: bool| json!({"type": "screen_result", "held": held});
        assert_eq!(parse_screen_result(&result(true)), Some(Ok(true)));
        assert_eq!(parse_screen_result(&result(false)), Some(Ok(false)));
        assert_eq!(
            parse_screen_result(
                &json!({"type": "screen_result", "held": true, "error": "already held"})
            ),
            Some(Err(ScreenRefusal {
                code: "".into(),
                message: "already held".into(),
            }))
        );
        assert_eq!(
            parse_screen_result(&json!({
                "type": "screen_result",
                "held": true,
                "error": r#"unsupported screen input "press""#,
                "code": "unsupported_input",
            })),
            Some(Err(ScreenRefusal {
                code: UNSUPPORTED_INPUT_CODE.into(),
                message: r#"unsupported screen input "press""#.into(),
            }))
        );
        assert_eq!(parse_screen_result(&json!({"type": "frame"})), None);
    }

    #[test]
    fn ensure_commit_gives_an_empty_directory_a_first_commit_once() {
        let dir = TempDir::new("workspace");
        ensure_commit(&dir).unwrap();
        let head = crate::projects::git_output(&dir, &["rev-parse", "HEAD"]).unwrap();
        ensure_commit(&dir).unwrap();
        assert_eq!(
            crate::projects::git_output(&dir, &["rev-parse", "HEAD"]).unwrap(),
            head
        );
    }
}
