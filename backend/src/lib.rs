use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use tauri::Manager;

mod agent;
mod agent_mail;
mod agent_revisions;
mod auth_settings;
mod avatars;
mod cli;
mod cli_install;
mod cluster_provisioning;
mod composer;
mod compute;
mod download;
mod env;
mod error;
mod events;
mod export;
mod gateway;
mod hub_models;
mod input_capture;
mod markdown_agents;
mod observability;
mod permissions;
mod processes;
mod projects;
mod room_config;
mod rooms;
mod scheduler;
mod screen_records;
mod skills;
mod stt;
mod tasks;
mod timeline;
mod tools;
mod tts_samples;
mod updates;
mod updates_mock;

use observability::{StoredMetric, StoredSpan, start_collector};

pub(crate) struct AppState {
    processes: Arc<processes::ProcessSupervisor>,
    scheduler_log: std::sync::Arc<std::sync::Mutex<VecDeque<String>>>,
    stored_traces: std::sync::Arc<std::sync::Mutex<VecDeque<StoredSpan>>>,
    stored_metrics: std::sync::Arc<std::sync::Mutex<VecDeque<StoredMetric>>>,
    screen_recording: std::sync::Mutex<Option<screen_records::RecordingHandle>>,
    threads: cli::thread::Threads,
    /// The main webview's channel per chat, replaced on every prompt.
    channels: std::sync::Mutex<
        std::collections::HashMap<String, tauri::ipc::Channel<cli::events::AgentEvent>>,
    >,
    extension: std::sync::Mutex<cli::daemon::ExtensionStatus>,
    /// Chats that run on their agent's own computer, so the overlay and the
    /// monitor never draw their computer use over this machine's screen.
    remote_sessions: std::sync::Mutex<std::collections::HashSet<String>>,
}

/// Runs blocking work that needs the app state on the blocking pool, so a
/// command neither freezes the window nor holds an async worker while it waits.
pub(crate) async fn blocking_with_state<T: Send + 'static>(
    app: tauri::AppHandle,
    work: impl FnOnce(&AppState) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(move || work(&app.state::<AppState>()))
        .await
        .map_err(|error| format!("background task failed: {error}"))?
}

// Always-on-top (NSFloatingWindowLevel) still draws under the Dock; Tauri has no
// window-level API, so set NSStatusWindowLevel (25) directly. The overlay is
// also kept out of the accessibility tree: an ignored window hands its children
// to the application, so without empty children its full-screen web area and
// key-cast text lead every tree an agent reads for this app.
#[cfg(target_os = "macos")]
fn configure_overlay_window(app: &tauri::App) {
    let Some(overlay) = app.get_webview_window("overlay") else {
        return;
    };
    let Ok(ns_window) = overlay.ns_window() else {
        return;
    };
    unsafe {
        let win = ns_window as *mut objc2::runtime::AnyObject;
        let _: () = objc2::msg_send![win, setLevel: 25isize];
        let _: () = objc2::msg_send![win, setAccessibilityElement: false];
        let empty: *mut objc2::runtime::AnyObject = objc2::msg_send![objc2::class!(NSArray), array];
        let _: () = objc2::msg_send![win, setAccessibilityChildren: empty];
    }
}

/// Realizes the hidden overlay and monitor windows on Linux: tao's
/// set_ignore_cursor_events unwraps the GdkWindow, which a GTK window only
/// gets once realized, so calling it before the first show panics.
#[cfg(target_os = "linux")]
fn realize_hidden_windows(app: &tauri::App) {
    use gtk::prelude::WidgetExt;
    for label in ["overlay", "monitor"] {
        if let Some(window) = app
            .get_webview_window(label)
            .and_then(|w| w.gtk_window().ok())
        {
            window.realize();
        }
    }
}

/// Brings the running copy's main window forward when the app starts again.
/// Registered before every other plugin, so the new copy exits before they set up.
fn single_instance() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri_plugin_single_instance::init(|app, _args, _cwd| {
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.unminimize();
            let _ = main.set_focus();
        }
    })
}

pub fn run() {
    let stored_traces: Arc<Mutex<VecDeque<StoredSpan>>> = Arc::new(Mutex::new(VecDeque::new()));
    let stored_metrics: Arc<Mutex<VecDeque<StoredMetric>>> = Arc::new(Mutex::new(VecDeque::new()));
    let _collector = start_collector(Arc::clone(&stored_traces), Arc::clone(&stored_metrics));
    let processes = Arc::new(processes::ProcessSupervisor::new());

    let app = tauri::Builder::default()
        .plugin(single_instance())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .manage(timeline::ProjectWatcher(std::sync::Mutex::new(None)))
        .manage(timeline::Export::default())
        .manage(projects::GitWatcher(std::sync::Mutex::new(None)))
        .manage(composer::ComposerWatcher(std::sync::Mutex::new(None)))
        .manage(rooms::RoomFollows::default())
        .manage(AppState {
            processes: Arc::clone(&processes),
            scheduler_log: std::sync::Arc::new(std::sync::Mutex::new(VecDeque::new())),
            stored_traces,
            stored_metrics,
            screen_recording: std::sync::Mutex::new(None),
            threads: cli::thread::Threads::default(),
            channels: std::sync::Mutex::new(std::collections::HashMap::new()),
            extension: std::sync::Mutex::new(cli::daemon::ExtensionStatus::default()),
            remote_sessions: std::sync::Mutex::new(std::collections::HashSet::new()),
        })
        .setup(|app| {
            #[cfg(target_os = "macos")]
            configure_overlay_window(app);
            #[cfg(target_os = "linux")]
            realize_hidden_windows(app);
            skills::install_bundled_skills();
            compute::rented_gpu::watch_pod(app.handle().clone());
            let handle = app.handle().clone();
            match composer::watch_composer_file(handle.clone()) {
                Ok(watcher) => {
                    *handle
                        .state::<composer::ComposerWatcher>()
                        .0
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(watcher);
                }
                Err(e) => eprintln!("watching composer.yaml failed: {e}"),
            }
            std::thread::spawn(move || {
                let state = handle.state::<AppState>();
                if let Err(e) = cli::daemon::ensure_running(&state.processes, &state.scheduler_log)
                {
                    eprintln!("infer daemon autostart failed: {e}");
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            cli_install::check_and_install_cli,
            agent::send_message,
            markdown_agents::list_markdown_agents,
            markdown_agents::save_markdown_agent,
            markdown_agents::create_agent_from_role,
            markdown_agents::suggest_agent,
            agent_revisions::list_agent_revisions,
            agent_revisions::revert_agent,
            markdown_agents::delete_markdown_agent,
            markdown_agents::pick_agent_avatar,
            markdown_agents::remove_agent_avatar,
            markdown_agents::set_agent_avatar_from_url,
            agent_mail::create_agent_inbox,
            agent_mail::set_agent_email_key,
            agent_mail::move_agent_email_key,
            agent_mail::sync_agent_mail,
            agent::send_approval,
            agent::move_session,
            agent::send_user_message,
            agent::send_question_answers,
            agent::send_plan_decision,
            agent::resume_agent,
            agent::cancel_agent,
            agent::open_thread,
            agent::close_thread,
            agent::conversations::list_conversations,
            agent::conversations::delete_conversation,
            agent::conversations::move_conversation,
            projects::read_projects,
            projects::write_projects,
            projects::read_projects_if_edited,
            agent::models::list_models,
            auth_settings::get_auth,
            auth_settings::set_auth,
            cli::secrets::list_secrets,
            cli::secrets::save_secret,
            cli::secrets::delete_secret,
            cli::mcp::mcp_settings,
            cli::mcp::save_mcp_server,
            cli::mcp::delete_mcp_server,
            cli::mcp::set_mcp_enabled,
            agent_mail::save_inbox_secret,
            cli::config::get_config,
            cli::config::set_config,
            cli::config::set_default_model,
            export::export_desktop_file,
            export::export_desktop_github,
            export::import_desktop_file,
            export::import_desktop_github,
            export::read_desktop_data,
            export::save_desktop_snippets,
            export::save_skills_registry_url,
            gateway::start_gateway,
            scheduler::start_scheduler,
            scheduler::stop_scheduler,
            scheduler::get_scheduler_status,
            scheduler::get_scheduler_log,
            scheduler::list_schedules,
            scheduler::github_auth_status,
            scheduler::github_owners,
            scheduler::github_repo_exists,
            scheduler::github_create_repo,
            scheduler::github_list_secrets,
            scheduler::github_set_secret,
            scheduler::github_list_repos,
            tasks::github_check_workflow,
            tasks::github_install_workflow,
            tasks::github_bump_workflow,
            tasks::github_list_task_issues,
            tasks::github_list_task_pulls,
            tasks::github_list_workflow_runs,
            tasks::github_create_task_issue,
            tasks::github_run_task_issue,
            scheduler::open_url,
            updates::check_updates,
            updates::install_desktop_update,
            stt::transcribe_audio,
            tts_samples::list_voice_samples,
            tts_samples::add_voice_sample,
            tts_samples::save_voice_sample,
            tts_samples::delete_voice_sample,
            tts_samples::test_voice_sample,
            avatars::list_avatars,
            avatars::import_avatar,
            avatars::snapshot_avatar,
            avatars::delete_avatar,
            avatars::test_avatar,
            hub_models::search_hub_models,
            hub_models::list_hub_model_files,
            hub_models::download_hub_model,
            hub_models::list_downloaded_models,
            hub_models::delete_downloaded_model,
            timeline::list_timelines,
            timeline::watch_project,
            timeline::read_timeline,
            timeline::write_timeline,
            timeline::reveal_project_file,
            timeline::delete_project_file,
            timeline::add_project_video,
            timeline::import_project_file,
            timeline::list_project_media,
            timeline::prepare_content_tools,
            timeline::gyroflow_path,
            timeline::export_begin,
            timeline::export_frame,
            timeline::export_end,
            timeline::export_cancel,
            agent::a2a::list_a2a_agents,
            agent::a2a::add_a2a_agent,
            agent::a2a::remove_a2a_agent,
            agent::a2a::set_a2a_agent_model,
            agent::files::save_image,
            agent::files::save_audio,
            projects::create_project_dir,
            projects::move_project,
            projects::git::scan_git_repos,
            projects::git::clone_github_repo,
            projects::git::git_project_status,
            projects::git::sync_default_branch,
            projects::git::cleanup_project,
            projects::project_dir_exists,
            projects::open_in_vs_code,
            projects::refresh_project_context,
            projects::attachments::attach_pick,
            projects::attachments::attach_path,
            projects::attachments::attach_bytes,
            projects::attachments::list_project_files,
            projects::checkpoints::checkpoint_content_project,
            projects::checkpoints::undo_content_project,
            projects::checkpoints::redo_content_project,
            projects::checkpoints::content_can_undo,
            skills::install_skill,
            skills::uninstall_skill,
            skills::list_installed_skills,
            tools::list_tools,
            composer::list_files,
            composer::list_issues,
            composer::list_history,
            composer::get_composer,
            rooms::list_rooms,
            rooms::post_room,
            rooms::stop_room,
            rooms::follow_room,
            rooms::leave_room,
            room_config::read_rooms_settings,
            room_config::save_room,
            room_config::delete_room,
            room_config::save_room_router,
            room_config::list_room_agents,
            tools::list_shortcuts,
            tools::mcp_status,
            tools::a2a_status,
            tools::start_services,
            observability::get_traces,
            observability::get_metrics,
            permissions::computer_use_permission_status,
            permissions::set_computer_use_enabled,
            cli::daemon::browser_use_status,
            cli::daemon::set_browser_use_enabled,
            permissions::request_accessibility_permission,
            permissions::request_screen_recording_permission,
            screen_records::start_screen_recording,
            screen_records::stop_screen_recording,
            screen_records::screen_recording_status,
            compute::workspaces::list_workspaces,
            compute::workspaces::screen_frame,
            compute::workspaces::list_artifacts,
            compute::workspaces::rewind_conversation,
            compute::workspaces::list_background_jobs,
            compute::workspaces::save_artifact,
            compute::workspaces::read_artifact,
            compute::workspaces::send_file_to_computer,
            compute::workspaces::clean_machines,
            compute::workspaces::delete_machine,
            compute::workspaces::screen_control,
            compute::workspaces::screen_input,
            compute::workspace_settings::workspace_configs,
            compute::workspace_settings::save_workspace,
            compute::workspace_settings::delete_workspace,
            compute::workspace_settings::kube_contexts,
            cli::compute::cluster_configs,
            cli::compute::save_cluster,
            cli::compute::delete_cluster,
            compute::workspace_settings::check_cluster,
            cli::compute::compute_supported,
            compute::workspace_settings::detect_clusters,
            compute::workspace_settings::check_workspace,
            compute::workspace_settings::prepull_workspace_image,
            compute::workspace_settings::workspace_machines,
            compute::workspace_settings::delete_workspace_machine,
            compute::workspace_settings::default_workspace_image,
            compute::workspace_capabilities::workspace_capabilities,
            compute::workspace_settings::local_cluster_status,
            compute::workspace_settings::save_local_cluster_runtime,
            compute::podman_machine::podman_machine,
            compute::podman_machine::size_podman_machine,
            compute::podman_machine::delete_podman_machine,
            compute::computer_resources::computer_resources,
            cluster_provisioning::provision_local_cluster,
            compute::cluster_folders::cluster_folders,
            compute::cluster_folders::save_cluster_folders,
            compute::rented_gpu::gpu_settings,
            compute::rented_gpu::deploy_gpu_pod,
            compute::rented_gpu::terminate_gpu_pod,
            compute::rented_gpu::list_gpu_pods,
            compute::rented_gpu::set_gpu_idle_timeout,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    let signal_processes = Arc::clone(&processes);
    let signal_app = app.handle().clone();
    ctrlc::set_handler(move || {
        if let Err(error) = signal_processes.shutdown() {
            eprintln!("process shutdown after signal failed: {error}");
        }
        signal_app.exit(0);
    })
    .expect("failed to install SIGINT/SIGTERM handler");

    app.run(|app_handle, event| match event {
        tauri::RunEvent::WindowEvent {
            label,
            event: tauri::WindowEvent::Destroyed,
            ..
        } if label == "main" => app_handle.exit(0),
        tauri::RunEvent::Exit => {
            let state = app_handle.state::<AppState>();
            tools::stop_services();
            if let Err(error) = state.processes.shutdown() {
                eprintln!("process shutdown during Tauri exit failed: {error}");
            }
            screen_records::stop_on_exit(&state);
            app_handle.state::<timeline::Export>().cancel();
            state.threads.close_all();
        }
        _ => {}
    });
}

#[cfg(test)]
mod window_permissions {
    use std::collections::BTreeSet;

    fn allowed(permission_file: &str) -> BTreeSet<String> {
        let parsed: toml::Value = toml::from_str(permission_file).unwrap();
        parsed["permission"][0]["commands"]["allow"]
            .as_array()
            .unwrap()
            .iter()
            .map(|command| command.as_str().unwrap().to_string())
            .collect()
    }

    fn registered() -> BTreeSet<String> {
        let (_, after) = include_str!("lib.rs")
            .split_once("generate_handler![")
            .unwrap();
        let (list, _) = after.split_once(']').unwrap();
        list.split(',')
            .map(str::trim)
            .filter(|path| !path.is_empty())
            .map(|path| path.rsplit("::").next().unwrap().to_string())
            .collect()
    }

    #[test]
    fn the_main_window_is_granted_exactly_the_registered_commands() {
        assert_eq!(
            allowed(include_str!("../permissions/main-window.toml")),
            registered()
        );
    }

    #[test]
    fn the_monitor_window_is_granted_only_registered_commands() {
        let monitor = allowed(include_str!("../permissions/monitor-window.toml"));
        assert!(monitor.is_subset(&registered()));
    }
}

#[cfg(test)]
pub(crate) mod test_support {
    use std::ops::Deref;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicUsize, Ordering};

    static NEXT_ID: AtomicUsize = AtomicUsize::new(0);

    /// Scratch directory under the system temp dir, removed on Drop so a
    /// failing assertion cannot leak it. The name carries the pid plus a
    /// counter so tests never share or collide on one.
    pub(crate) struct TempDir(PathBuf);

    impl TempDir {
        pub(crate) fn new(tag: &str) -> Self {
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!("igd-{tag}-{}-{id}", std::process::id()));
            std::fs::create_dir_all(&dir).expect("temp test dir should be creatable");
            Self(dir)
        }

        pub(crate) fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Deref for TempDir {
        type Target = Path;

        fn deref(&self) -> &Path {
            &self.0
        }
    }

    impl AsRef<Path> for TempDir {
        fn as_ref(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn drop_removes_the_directory_and_its_files() {
        let dir = TempDir::new("guard");
        let path = dir.path().to_path_buf();
        std::fs::write(path.join("file.txt"), b"x").unwrap();
        std::fs::create_dir(path.join("nested")).unwrap();
        assert!(path.is_dir());
        drop(dir);
        assert!(!path.exists());
    }
}
