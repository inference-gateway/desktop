import {
  invoke as invokeCommand,
  Channel,
  convertFileSrc,
  type InvokeArgs,
  type InvokeOptions,
} from "@tauri-apps/api/core";
import type { ScreenInput } from "./screen-input";
import type { AgentMode, PlanAction } from "./agent-mode";

export { Channel, convertFileSrc };

/** A command's typed failure: the message worded for the person, and the kind
 * a caller can act on. It prints as its message, as a plain string error does. */
export class CommandError extends Error {
  constructor(
    readonly kind: string,
    message: string,
  ) {
    super(message);
  }

  override toString(): string {
    return this.message;
  }
}

/** A command's rejection as callers see it: a backend error with a kind becomes
 * a CommandError, and a plain string error stays as it is. */
export function commandError(error: unknown): unknown {
  if (typeof error === "object" && error !== null && "kind" in error && "message" in error) {
    return new CommandError(String(error.kind), String(error.message));
  }
  return error;
}

function invoke<T>(cmd: string, args?: InvokeArgs, options?: InvokeOptions): Promise<T> {
  return invokeCommand<T>(cmd, args, options).catch((error: unknown) => {
    throw commandError(error);
  });
}

export type ToolCallInfo = { id: string; name: string; args: string };

export type Shortcut = { name: string; description: string };

export type UserQuestion = {
  header: string;
  question: string;
  options: { label: string; description: string }[];
  multiSelect: boolean;
};

export type UserQuestionAnswer = {
  header: string;
  question: string;
  selectedLabels: string[];
  otherText?: string;
};

export type AgentEvent =
  | { kind: "SessionId"; session_id: string }
  | {
      kind: "AssistantMessage";
      content: string;
      reasoning_content: string | null;
      tool_calls: ToolCallInfo[];
      message_id?: string | null;
    }
  | { kind: "ToolResult"; content: string; tool_call_id: string }
  | { kind: "ApprovalRequest"; tool_name: string; tool_args: string; tool_call_id: string }
  | { kind: "UserQuestionRequest"; tool_call_id: string; questions: UserQuestion[] }
  | { kind: "PlanApprovalRequest"; plan_id: string; plan: string }
  | { kind: "RunStarted" }
  | { kind: "AgentError"; message: string }
  | { kind: "RawLine"; line: string }
  | { kind: "Done"; exit_code: number; stderr: string }
  | {
      kind: "TokenUsage";
      input: number;
      output: number;
      cached_read: number;
      total_tool_calls: number;
      last_input: number;
      context_window: number;
      cost: number;
    }
  | { kind: "Cancelled" }
  | { kind: "ToolCancelled"; tool_call_id: string }
  | { kind: "ConversationOptimized"; message: string; original_count: number; optimized_count: number }
  | { kind: "ComputerUsePaused" }
  | { kind: "ComputerUseResumed" }
  | { kind: "AgentStatus"; name: string; state: string; message: string; done: number; total: number }
  | { kind: "UserMessage"; content: string }
  | { kind: "BackgroundNote"; content: string }
  | { kind: "BackgroundTasks"; running: number; jobs: BackgroundJob[] }
  | { kind: "Todos"; todos: unknown[] }
  | { kind: "NextStepSuggestion"; text: string }
  | { kind: "RecordingStarted"; path: string; area: RecordedArea }
  | {
      kind: "ComputerUseAction";
      tool_call_id: string;
      action: string;
      x: number | null;
      y: number | null;
      screen_width: number;
      screen_height: number;
    }
  | { kind: "RecordingInput"; input: InputEvent }
  | { kind: "RecordingStopped" };

/** An agent recording's capture rectangle in the CLI's Computer frame space,
 * plus the frame size of the whole primary screen. */
export type RecordedArea = {
  x: number;
  y: number;
  width: number;
  height: number;
  frame_width: number;
  frame_height: number;
};

/** A key press or mouse click during an agent recording. `t` is seconds since
 * the recording started, click `x`/`y` are screen points. */
export type InputEvent =
  | { kind: "key"; t: number; keys: string; text: string }
  | { kind: "click"; t: number; button: string; x: number; y: number };

export type BackgroundJob = {
  id: string;
  kind: string;
  label: string;
  description: string;
  detail: string;
  status: string;
  output?: string;
};

export type ProgressEvent =
  | { kind: "Checking" }
  | { kind: "Downloading"; received: number; total: number }
  | { kind: "Verifying" }
  | { kind: "Installing" }
  | { kind: "Initializing" }
  | { kind: "Ready" };

export type UpdateInfo = {
  name: string;
  current: string;
  latest: string | null;
  outdated: boolean;
  /** Raw release tags of the component's repo, newest first and capped at 5.
   * Absent in cached updates from before this became a field. */
  versions?: string[];
};
export type VoiceSample = { name: string; path: string };
export type Avatar = { name: string; images: string[] };
export type HubModel = { id: string; downloads: number; likes: number; pipeline_tag: string };
export type HubFile = { path: string; size: number };
export type DownloadedModel = { id: string; path: string; files: number; bytes: number };
export type Artifact = { name: string; size: number; modified_at: string };
/** A file that landed on a session's computer: the name and path it got there and its size. */
export type DeliveredFile = { name: string; path: string; size: number };
/** An open GitHub issue of the project, as the `#` menu offers it. */
export type Issue = { number: number; title: string; state: string };

/** What a room member is doing: running a turn, waiting on an approval or a
 * question, or idle. */
export type RoomActivity = "idle" | "running" | "waiting";

/** A room member: its agent, the session it keeps in the room, the role its
 * agent file names and what it is doing. */
export type RoomMember = { agent: string; session_id: string; role?: string; activity?: RoomActivity };

/** A room of rooms.yaml as the daemon resolves it, `mode` only on a snapshot. */
export type Room = { name: string; project?: string; mode?: string; members: RoomMember[] };

/** One line of a room's log. `author` is `user`, a member's agent or `room`
 * for the room's notes, `kind` is absent for a message, and `routes` are the
 * members it reached, best first. `approval` is the call an approval post
 * waits on and the decision post that closes it. */
export type RoomPost = {
  id: string;
  author: string;
  text: string;
  kind?: "join" | "approval" | "decision";
  mentions?: string[];
  routes?: { member: string; probability: number }[];
  approval?: { id: string; tool: string; arguments?: string; decision?: string };
  hop?: number;
  time?: string;
};

/** A frame a room's follow streams after its snapshot. */
export type RoomFrame =
  | { type: "room_post"; room: string; post: RoomPost }
  | { type: "room_activity"; room: string; member: string; activity: RoomActivity; mode?: string }
  | { type: "room_cleared"; room: string };

/** The answer to following a room: the room and its log so far. */
export type RoomSnapshot = { room: Room; posts: RoomPost[] | null };

/** A room as rooms.yaml holds it: `project` is its directory, empty for the
 * daemon's default, `project_name` the sidebar project there, and `agents` its
 * seats, `*` for every agent of the user's own. */
export type RoomEntry = { name: string; project: string; project_name: string | null; agents: string[] };

/** A room as the editor saves it: `project` is a sidebar project's name, a
 * directory kept as found, or empty. */
export type RoomEdit = { name: string; project: string; agents: string[] };

/** The rooms router: the decision model (empty routes mentions only), the
 * bar a member must reach and what happens when nobody does. */
export type RouterSettings = { model: string; min_confidence: number; fallback: "top" | "none" };

export type RoomsSettings = { router: RouterSettings; rooms: RoomEntry[] };

/** An agent a room can seat, the CLI's built-ins marked. */
export type RoomAgent = { name: string; built_in: boolean };

/** The answer to a post: the routed post and the notices for its author, such
 * as a pinged agent outside the room. */
export type RoomPosted = { post: RoomPost; notices: string[] | null };

/** The answer to stopping a room: the members that were at work and stopped. */
export type RoomStopped = { room: string; members: string[] };
/** A listed chat. The CLI records how it started: the orchestrator that spawned
 * it as a subagent, the agent it runs as, the label its orchestrator gave it,
 * and the chat whose message to that agent started it. */
export type Conversation = {
  id: string;
  title?: string | null;
  project?: string | null;
  parent_session_id?: string | null;
  agent?: string | null;
  label?: string | null;
  sent_by?: string | null;
};
export type A2aAgent = { name: string; url: string; run: boolean; model: string };
/** The composer's trigger table the CLI resolves from ~/.infer/composer.yaml: per
 * context, which sources (files, agents, issues) each trigger opens in menu order,
 * beside the status bar toggles the same file holds. */
export type ComposerSettings = {
  triggers: Record<string, Record<string, string[]>>;
  status_bar: { enabled: boolean; indicators: Record<string, boolean> };
};
/** What `infer agents suggest` proposed for a new agent: description and instructions only with a role. */
export type AgentSuggestion = { name: string; description: string; instructions: string };
/** One kept version of an agent file, as `infer agents revisions` lists it: the name a revert takes, its path, the RFC 3339 time of the write that replaced it and its size. */
export type AgentRevision = { name: string; path: string; time: string; size: number };
/** A Markdown agent (`<name>.md` in one of the agent dirs): frontmatter profile plus its instructions. */
export type MarkdownAgent = {
  name: string;
  description: string;
  /** The agent's job title, shown after its name as `jeff (tester)`, blank for none. */
  role: string;
  emoji: string;
  model: string;
  /** The daemon workspace the agent's chats run on, blank for this computer. */
  workspace: string;
  /** The project the agent's new chats open in, blank for none. */
  project: string;
  /** The agent's AgentMail inbox address, blank while it has none. */
  email: string;
  /** Addresses or domains the agent may mail. Empty lets it mail only itself. */
  allowed_recipients: string[];
  /** The MCP servers the agent uses, by name. Empty uses every server of its computer. */
  mcp_servers: string[];
  /** Tools the agent may not use, by name. Empty lets it use every tool. */
  disallowed_tools: string[];
  instructions: string;
  avatar: string | null;
  path: string;
};
/** The latest screen of a session's computer and the frame space a pointer maps onto, zero when unknown. */
export type Screen = { id: string; src: string; width: number; height: number };
/** One thing a Kubernetes workspace needs from its cluster, and what to do when it is missing. */
export type Prerequisite = { name: string; met: boolean; detail: string };
/** The state of a Kubernetes workspace's cluster. The session counts are null when it cannot list sessions. */
export type ClusterCheck = { prerequisites: Prerequisite[]; running: number | null; suspended: number | null };
/** One machine a workspace has in its cluster: a session's computer, ready or not, with the cluster's reason. */
export type Machine = { name: string; ready: boolean; reason: string };
/** A workspace entry of ~/.infer/daemon.yaml as Settings edits it. One that names a cluster in `compute` reads that
 * cluster's kind, context, namespace and provider keys. */
export type WorkspaceConfig = {
  name: string;
  compute: string;
  kind: string;
  context: string;
  namespace: string;
  image: string;
  storage: string;
  idle_ttl: string;
  retention: string;
  gateway_env: string[];
  forward_env: string[];
  /** Whether a teleport carries this machine's voice samples to the workspace's computers. */
  forward_voice_samples: boolean;
  env: Record<string, string>;
  /** The cloud-init script the pod runs as root when it boots, before the agent starts. */
  user_data: string;
  volumes: WorkspaceVolume[];
  resources: WorkspaceResources;
  /** Whether its computers go without the GPU their cluster gives every computer by default. */
  no_gpu: boolean;
};
/** What provisioning the local cluster ended with: the workspace it registered, and the secrets it could not put back
 * into the cluster, each with the reason. */
export type Provisioned = { workspace: string; unrestored: string[] };
/** The CPU and memory each computer of a workspace asks for and may use, as Kubernetes quantities. An empty one
 * leaves that amount to the cluster. */
export type WorkspaceResources = {
  cpu_request: string;
  cpu_limit: string;
  memory_request: string;
  memory_limit: string;
};
/** What a running computer was given when it started. An empty amount was left to the cluster. */
export type ComputerResources = { cpu: string; memory: string; gpus: number };
/** What runs the local cluster's node. Podman on a libkrun machine is the one that reaches this Mac's GPU. */
export type ClusterRuntime = "docker" | "podman";
/** The local cluster: the runtime chosen for it and the ones on offer, the one it runs on, why it cannot be
 * provisioned, and whether what is saved only applies once it is recreated. */
export type LocalCluster = {
  runtime: ClusterRuntime;
  runtimes: ClusterRuntime[];
  running: ClusterRuntime | null;
  problem: string | null;
  pending: boolean;
};
/** How big a Podman machine is: its CPUs, and its memory and disk in GiB. */
export type MachineSize = { cpus: number; memory_gib: number; disk_gib: number };
/** One Podman machine on this Mac. */
export type MachineSummary = { name: string; provider: string; running: boolean; size: MachineSize };
/** The Podman machine the local cluster runs on: its name and provider, null while there is none, whether it runs and
 * is rootful, its size or what a new one gets, the size recommended for it (about 70% of this Mac's cores and memory,
 * and a 20 GiB disk) and the knots its sliders mark, the least and most they offer, and every machine on this Mac. */
export type PodmanMachine = {
  name: string | null;
  provider: string | null;
  running: boolean;
  rootful: boolean;
  size: MachineSize;
  recommended: MachineSize;
  steps: MachineSize;
  minimum: MachineSize;
  limits: MachineSize;
  machines: MachineSummary[];
};
/** A folder of this computer the local cluster's workspaces can mount. A read-only one cannot be changed from any
 * workspace. */
export type ClusterFolder = { name: string; path: string; read_only: boolean };
/** How the worker is told which prompt to rewind to: its text, and which of the
 * times the user sent that text it is, counted from the newest, which is 1.
 * A transcript and the worker's conversation share no message ids. */
export type PromptRef = { text: string; occurrence: number };

/** An existing PersistentVolumeClaim of the workspace's namespace that each of its computers mounts. Read-only is for
 * content an agent copies before it changes it. */
export type WorkspaceVolume = { name: string; claim: string; mount_path: string; read_only: boolean };
/** Something a workspace's agents may do on its computers. A workspace has it when its environment holds every
 * entry of `env`. */
export type Capability = {
  id: string;
  label: string;
  hint: string;
  env: [string, string][];
  /** Whether the capability needs the user's voice samples on the computer. */
  forward_voice_samples: boolean;
};
export type Workspace = { name: string; kind: string; reachable: boolean; error: string | null };
/** A cluster of ~/.infer/compute.yaml as the Compute tab edits it. Every workspace on it shares its namespace and
 * gateway. */
export type ClusterConfig = { name: string; context: string; namespace: string; gateway_env: string[] };
/** A secret of Settings > Secrets: its label, the variable it becomes, and where it goes. Its value never comes back
 * from the backend. `mcp_servers` names the mcp.yaml servers whose headers expand the variable. */
export type Secret = {
  label: string;
  variable: string;
  computer: boolean;
  workspaces: string[];
  mcp_servers: string[];
};
/** The secret an agent's inbox key was saved as, where it went, and the clusters it could not reach. */
export type InboxSecret = { label: string; workspaces: string[]; failures: string[] };
/** One server's row of `infer mcp status`. */
export type McpServerStatus = { name: string; connected: boolean; tools: number; error: string };
export type McpStatus = {
  enabled: boolean;
  total_servers: number;
  connected_servers: number;
  total_tools: number;
  servers: McpServerStatus[];
};
/** A hosted server's header, written as `<prefix>${<variable>}`. A header written otherwise in mcp.yaml reads back as
 * `literal`, without its value. */
export type McpHeader = { name: string; prefix: string; variable: string; literal: boolean };
/** A server of ~/.infer/mcp.yaml as the MCPs tab edits it. `enabled` is whether this computer connects to it, and
 * `workspaces` the Kubernetes workspaces whose pods get it. */
export type McpServerConfig = {
  name: string;
  enabled: boolean;
  run: boolean;
  url: string;
  headers: McpHeader[];
  image: string;
  port: number;
  workspaces: string[];
};
export type McpSettings = { enabled: boolean; servers: McpServerConfig[] };
export type A2aStatus = { total_agents: number; ready_agents: number };
export type ProjectFile = { name: string; size: number };
export type GitRepo = { name: string; path: string; group: string; context: string | null };
export type GitProjectStatus = {
  git: string[];
  dirty: string[];
  branches: Record<string, string>;
  default_branches: Record<string, string>;
  remotes: Record<string, string>;
};
export type DesktopConfig = {
  storage_backend: string;
  storage_directory: string;
  gateway_url: string;
  default_model: string;
  sqlite_path: string;
  postgres_host: string;
  postgres_port: string;
  postgres_database: string;
  postgres_username: string;
  postgres_password: string;
  postgres_ssl_mode: string;
  redis_host: string;
  redis_port: string;
  redis_password: string;
  redis_db: string;
  d1_account_id: string;
  d1_database_id: string;
  d1_api_token: string;
  d1_base_url: string;
  extra_instructions: string;
  system_prompt: string;
  schedule_enabled: boolean;
  scheduler_backend: string;
  scheduler_github_repository: string;
  scheduler_github_app_client_id_secret: string;
  scheduler_github_app_private_key_secret: string;
  scheduler_github_bot_name: string;
  scheduler_github_bot_email: string;
  scheduler_github_pull_requests: boolean;
  scheduler_github_artifacts_enabled: boolean;
  scheduler_github_artifacts_poll_interval: string;
  scheduler_github_artifacts_initial_delay: string;
  scheduler_github_artifacts_max_attempts: string;
  scheduler_github_artifacts_rate_limit_backoff: string;
  projects_root: string;
  projects_backend: string;
  projects_github_repository: string;
  projects_max_file_size_mb: string;
  projects_allowed_mimes: string;
  text_to_speech_enabled: boolean;
  text_to_speech_model: string;
  text_to_speech_voice: string;
  text_to_speech_auto_download: boolean;
  text_to_speech_output_dir: string;
  text_to_speech_require_approval: boolean;
  text_to_video_enabled: boolean;
  text_to_video_avatar_model: string;
  status_bar_enabled: boolean;
  next_step_suggestions_enabled: boolean;
  vision_annotator_model: string;
};
export type Timelines = { dir: string; names: string[] };
export type UndoResult = { popped: string; base: string; canUndo: boolean };
export type ExportPlan = { width: number; height: number; fps: number; frames: number; output: string };
export type GithubAuthStatus = { installed: boolean; authenticated: boolean };
export type DesktopUiData = {
  snippets: { id: string; label: string; prompt: string }[];
  skills_registry_url: string;
};
export type ImportReport = { imported: string[]; warnings: string[] };
export type ExportResult = { location: string | null; warnings: string[] };
export type OsPermissionState = "granted" | "not_granted" | "unavailable" | "not_applicable";
export type ComputerUsePermissionStatus = {
  computer_use_enabled: boolean;
  accessibility: OsPermissionState;
  screen_recording: OsPermissionState;
};
export type BrowserUseStatus = { enabled: boolean; connected: boolean; port: number; token: string };
export type WorkflowStatus = {
  installed: boolean;
  url: string | null;
  sha: string | null;
  version: string | null;
  latest: string | null;
};
export type RepoEntry = {
  name: string;
  open: number;
};
export type TaskIssue = {
  number: number;
  title: string;
  state: string;
  html_url: string;
  created_at: string;
};
export type TaskPull = {
  number: number;
  title: string;
  html_url: string;
  body: string | null;
};
export type WorkflowRun = {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  html_url: string;
  created_at: string;
};
export type ScheduleJob = {
  id: string;
  name: string;
  description: string;
  cron_expression: string;
  prompt: string;
  run_once: boolean;
  last_run: string;
  last_error: string;
};
/** One message of the thread's MESSAGES_SNAPSHOT, as the daemon's worker
 * restored it: assistant toolCalls, tool toolCallId, error when the tool failed. */
export type SnapshotMessage = {
  id?: string;
  role: string;
  content?: unknown;
  toolCalls?: { id: string; function: { name: string; arguments: string } }[];
  toolCallId?: string;
  error?: string | null;
};

export type StoredSpan = {
  trace_id: string;
  span_id: string;
  parent_span_id: string;
  name: string;
  kind: number;
  start_time_unix_nano: number;
  end_time_unix_nano: number;
  attributes: [string, string][];
  status_code: number;
  service_name: string;
};

export type StoredMetric = {
  name: string;
  unit: string;
  value: number;
  count: number;
  attributes: [string, string][];
  time_unix_nano: number;
};

/** The RunPod pod the desktop deployed, as recorded in ~/.infer/gpu.yaml. `ready`
 * turns true once its llama.cpp serves, and `created_at` is unix seconds. */
export type ActiveGpuPod = {
  id: string;
  gpu_type: string;
  model: string;
  endpoint: string;
  token: string;
  created_at: number;
  ready: boolean;
};

/** The on-demand GPU settings: minutes a pod may idle (0 never ends it) and the deployed pod. */
export type GpuSettings = {
  idle_timeout_minutes: number;
  pod?: ActiveGpuPod;
};

/** One pod of the RunPod account, whoever started it, its hourly rate in USD when known. */
export type CloudGpuPod = {
  id: string;
  name: string;
  status: string;
  gpu: string;
  cost_per_hour: number | null;
};

export const isMacOS = navigator.platform.toUpperCase().includes("MAC");

export const SCREEN_RECORD_KEEP_KEY = "screenRecordKeep";
export const DEFAULT_SCREEN_RECORD_KEEP = 5;

export function screenRecordKeep(): number {
  const n = parseInt(localStorage.getItem(SCREEN_RECORD_KEEP_KEY) || "", 10);
  return Number.isFinite(n) && n >= 1 ? n : DEFAULT_SCREEN_RECORD_KEEP;
}

const hexEncode = (value: string) =>
  Array.from(new TextEncoder().encode(value), (b) => b.toString(16).padStart(2, "0")).join("");

/** Typed wrapper around the Rust backend. Command args are camelCase, as Tauri
 * camelCases them, while event and return payloads keep their Rust serde
 * snake_case names - so the discriminated unions use snake_case fields. */
export const api = {
  checkAndInstallCli: (onEvent: Channel<ProgressEvent>, force = false, restart = false, tag: string | null = null) =>
    invoke<void>("check_and_install_cli", { onEvent, force, restart, tag }),
  sendMessage: (args: {
    prompt: string;
    model: string;
    sessionId: string;
    onEvent: Channel<AgentEvent>;
    systemPrompt?: string;
    extraInstructions?: string;
    mode: AgentMode;
    project?: string;
    workspace?: string;
    agent?: string;
  }) => invoke<void>("send_message", args),
  /** Opens (or reuses) the chat's daemon thread and returns its history. */
  openThread: (args: {
    sessionId: string;
    model: string;
    onEvent: Channel<AgentEvent>;
    systemPrompt?: string;
    extraInstructions?: string;
    mode: AgentMode;
    project?: string;
    agent?: string;
  }) => invoke<string>("open_thread", args).then((json) => JSON.parse(json) as SnapshotMessage[]),
  /** Stops following a chat the user left, so the daemon may idle its worker out. */
  closeThread: (sessionId: string) => invoke<void>("close_thread", { sessionId }),
  sendApproval: (sessionId: string, toolCallId: string, approved: boolean) =>
    invoke<void>("send_approval", { sessionId, toolCallId, approved }),
  sendUserMessage: (sessionId: string, content: string) => invoke<void>("send_user_message", { sessionId, content }),
  sendQuestionAnswers: (sessionId: string, toolCallId: string, answers: UserQuestionAnswer[] | null) =>
    invoke<void>("send_question_answers", { sessionId, toolCallId, answers }),
  sendPlanDecision: (sessionId: string, planId: string, action: PlanAction) =>
    invoke<void>("send_plan_decision", { sessionId, planId, action }),
  /** Continues a thread after a stop with a new run (resumes paused computer use). */
  resumeAgent: (sessionId: string) => invoke<void>("resume_agent", { sessionId }),
  cancelAgent: (sessionId: string) => invoke<void>("cancel_agent", { sessionId }),
  listConversations: () => invoke<string>("list_conversations"),
  deleteConversation: (sessionId: string, cwd?: string) =>
    invoke<void>("delete_conversation", { sessionId, cwd: cwd ?? null }),
  moveConversation: (sessionId: string, fromCwd?: string, toProject?: string) =>
    invoke<void>("move_conversation", { sessionId, fromCwd: fromCwd ?? null, toProject: toProject ?? null }),
  listModels: () => invoke<string[]>("list_models"),
  getAuth: () => invoke<Record<string, string>>("get_auth"),
  setAuth: (keys: Record<string, string>) => invoke<void>("set_auth", { keys }),
  getConfig: () => invoke<DesktopConfig>("get_config"),
  setConfig: (cfg: DesktopConfig) => invoke<void>("set_config", { cfg }),
  setDefaultModel: (model: string) => invoke<void>("set_default_model", { model }),
  readDesktopData: () => invoke<DesktopUiData>("read_desktop_data"),
  saveDesktopSnippets: (snippets: DesktopUiData["snippets"]) => invoke<void>("save_desktop_snippets", { snippets }),
  saveSkillsRegistryUrl: (url: string) => invoke<void>("save_skills_registry_url", { url }),
  exportDesktopFile: (format: string, path?: string | null) =>
    invoke<ExportResult>("export_desktop_file", { format, path: path ?? null }),
  exportDesktopGithub: (repo: string, format: string, token: string) =>
    invoke<ExportResult>("export_desktop_github", { repo, format, token: token || null }),
  importDesktopFile: (path?: string | null) => invoke<ImportReport>("import_desktop_file", { path: path ?? null }),
  importDesktopGithub: (repo: string, token: string) =>
    invoke<ImportReport>("import_desktop_github", { repo, token: token || null }),
  startGateway: (force = false, restart = false, tag: string | null = null) =>
    invoke<void>("start_gateway", { force, restart, tag }),
  startScheduler: () => invoke<void>("start_scheduler"),
  stopScheduler: () => invoke<void>("stop_scheduler"),
  getSchedulerStatus: () => invoke<boolean>("get_scheduler_status"),
  getSchedulerLog: () => invoke<string[]>("get_scheduler_log"),
  listSchedules: () => invoke<ScheduleJob[]>("list_schedules"),
  computerUsePermissionStatus: () => invoke<ComputerUsePermissionStatus>("computer_use_permission_status"),
  setComputerUseEnabled: (enabled: boolean) => invoke<void>("set_computer_use_enabled", { enabled }),
  browserUseStatus: () => invoke<BrowserUseStatus>("browser_use_status"),
  setBrowserUseEnabled: (enabled: boolean) => invoke<BrowserUseStatus>("set_browser_use_enabled", { enabled }),
  requestAccessibilityPermission: () => invoke<void>("request_accessibility_permission"),
  requestScreenRecordingPermission: () => invoke<void>("request_screen_recording_permission"),
  startScreenRecording: (keep: number) => invoke<string>("start_screen_recording", { keep }),
  stopScreenRecording: () => invoke<string>("stop_screen_recording"),
  screenRecordingStatus: () => invoke<boolean>("screen_recording_status"),
  githubAuthStatus: () => invoke<GithubAuthStatus>("github_auth_status"),
  githubOwners: () => invoke<string[]>("github_owners"),
  githubRepoExists: (repo: string) => invoke<boolean>("github_repo_exists", { repo }),
  githubCreateRepo: (repo: string) => invoke<void>("github_create_repo", { repo }),
  githubListSecrets: (repo: string) => invoke<string[]>("github_list_secrets", { repo }),
  githubSetSecret: (repo: string, name: string, value: string) =>
    invoke<void>("github_set_secret", { repo, name, value }),
  githubListRepos: (owner: string) => invoke<RepoEntry[]>("github_list_repos", { owner }),
  githubCheckWorkflow: (repo: string) => invoke<WorkflowStatus>("github_check_workflow", { repo }),
  githubInstallWorkflow: (repo: string, model: string, apt: string, visionModel: string, imageModel: string) =>
    invoke<string>("github_install_workflow", { repo, model, apt, visionModel, imageModel }),
  githubBumpWorkflow: (repo: string) => invoke<string>("github_bump_workflow", { repo }),
  githubListTaskIssues: (repo: string) => invoke<TaskIssue[]>("github_list_task_issues", { repo }),
  githubListTaskPulls: (repo: string) => invoke<TaskPull[]>("github_list_task_pulls", { repo }),
  githubListWorkflowRuns: (repo: string) => invoke<WorkflowRun[]>("github_list_workflow_runs", { repo }),
  githubCreateTaskIssue: (repo: string, title: string, body: string) =>
    invoke<string>("github_create_task_issue", { repo, title, body }),
  githubRunTaskIssue: (repo: string, number: number, body: string) =>
    invoke<string>("github_run_task_issue", { repo, number, body }),
  openUrl: (url: string) => invoke<void>("open_url", { url }),
  checkUpdates: () => invoke<UpdateInfo[]>("check_updates"),
  installDesktopUpdate: (onEvent: Channel<ProgressEvent>, tag: string | null = null) =>
    invoke<void>("install_desktop_update", { onEvent, tag }),
  transcribeAudio: (wav: number[]) => invoke<string>("transcribe_audio", { wav }),
  listVoiceSamples: () => invoke<VoiceSample[]>("list_voice_samples"),
  addVoiceSample: () => invoke<VoiceSample | null>("add_voice_sample"),
  saveVoiceSample: (name: string, wav: number[]) => invoke<VoiceSample>("save_voice_sample", { name, wav }),
  deleteVoiceSample: (name: string) => invoke<void>("delete_voice_sample", { name }),
  testVoiceSample: (name: string, text: string) => invoke<string>("test_voice_sample", { name, text }),
  listAvatars: () => invoke<Avatar[]>("list_avatars"),
  importAvatar: (name: string, onLine: Channel<string>) => invoke<boolean>("import_avatar", { name, onLine }),
  snapshotAvatar: (name: string, jpeg: number[], onLine: Channel<string>) =>
    invoke<void>("snapshot_avatar", { name, jpeg, onLine }),
  deleteAvatar: (name: string) => invoke<void>("delete_avatar", { name }),
  testAvatar: (name: string, text: string, voiceSample: string | null) =>
    invoke<string>("test_avatar", { name, text, voiceSample }),
  searchHubModels: (query: string) => invoke<HubModel[]>("search_hub_models", { query }),
  listHubModelFiles: (id: string) => invoke<HubFile[]>("list_hub_model_files", { id }),
  downloadHubModel: (id: string, files: string[], onLine: Channel<string>) =>
    invoke<void>("download_hub_model", { id, files, onLine }),
  listDownloadedModels: () => invoke<DownloadedModel[]>("list_downloaded_models"),
  deleteDownloadedModel: (id: string) => invoke<void>("delete_downloaded_model", { id }),
  gpuSettings: () => invoke<GpuSettings>("gpu_settings"),
  deployGpuPod: (gpuType: string, model: string) => invoke<ActiveGpuPod>("deploy_gpu_pod", { gpuType, model }),
  terminateGpuPod: () => invoke<void>("terminate_gpu_pod"),
  listGpuPods: () => invoke<CloudGpuPod[]>("list_gpu_pods"),
  setGpuIdleTimeout: (minutes: number) => invoke<void>("set_gpu_idle_timeout", { minutes }),
  listTimelines: (project: string) => invoke<Timelines>("list_timelines", { project }),
  watchProject: (project: string) => invoke<void>("watch_project", { project }),
  readTimeline: (project: string, name: string) => invoke<string>("read_timeline", { project, name }),
  writeTimeline: (project: string, name: string, data: string) =>
    invoke<void>("write_timeline", { project, name, data }),
  checkpointContentProject: (project: string, message: string) =>
    invoke<boolean>("checkpoint_content_project", { name: project, message }),
  undoContentProject: (project: string) => invoke<UndoResult>("undo_content_project", { name: project }),
  redoContentProject: (project: string, sha: string, base: string) =>
    invoke<boolean>("redo_content_project", { name: project, sha, base }),
  contentCanUndo: (project: string) => invoke<boolean>("content_can_undo", { name: project }),
  revealProjectFile: (project: string, name: string) => invoke<void>("reveal_project_file", { project, name }),
  deleteProjectFile: (project: string, name: string) => invoke<void>("delete_project_file", { project, name }),
  addProjectVideo: (project: string) => invoke<string | null>("add_project_video", { project }),
  importProjectFile: (project: string, path: string) => invoke<string>("import_project_file", { project, path }),
  prepareContentTools: (onEvent: Channel<ProgressEvent>) => invoke<void>("prepare_content_tools", { onEvent }),
  gyroflowPath: () => invoke<string | null>("gyroflow_path"),
  exportBegin: (project: string, name: string, timeline: string) =>
    invoke<ExportPlan>("export_begin", { project, name, timeline }),
  exportFrame: (frame: ArrayBuffer) => invoke<void>("export_frame", frame),
  exportEnd: () => invoke<string>("export_end"),
  exportCancel: () => invoke<void>("export_cancel"),
  readProjects: () => invoke<string>("read_projects"),
  readProjectsIfEdited: () => invoke<string | null>("read_projects_if_edited"),
  writeProjects: (data: string) => invoke<void>("write_projects", { data }),
  saveImage: (path: string) => invoke<string>("save_image", { path }),
  saveAudio: (path: string) => invoke<string>("save_audio", { path }),
  attachPick: (project: string | null) => invoke<string | null>("attach_pick", { project }),
  attachPath: (project: string | null, path: string) => invoke<string>("attach_path", { project, path }),
  attachBytes: (project: string | null, name: string, bytes: ArrayBuffer) =>
    invoke<string>("attach_bytes", bytes, {
      headers: { "x-project": project ? hexEncode(project) : "", "x-name": hexEncode(name) },
    }),
  createProjectDir: (name: string, group?: string) => invoke<string>("create_project_dir", { name, group }),
  moveProject: (name: string, group: string) => invoke<string>("move_project", { name, group }),
  listProjectFiles: (project: string) => invoke<ProjectFile[]>("list_project_files", { project }),
  listProjectMedia: (project: string) => invoke<ProjectFile[]>("list_project_media", { project }),
  scanGitRepos: (root: string) => invoke<GitRepo[]>("scan_git_repos", { root }),
  cloneGithubRepo: (repo: string) => invoke<GitRepo>("clone_github_repo", { repo }),
  gitProjectStatus: () => invoke<GitProjectStatus>("git_project_status"),
  syncDefaultBranch: (name: string) => invoke<string>("sync_default_branch", { name }),
  cleanupProject: (name: string) => invoke<string>("cleanup_project", { name }),
  projectDirExists: (name: string) => invoke<boolean>("project_dir_exists", { name }),
  openInVsCode: (name: string) => invoke<void>("open_in_vs_code", { name }),
  refreshProjectContext: (name: string) => invoke<string | null>("refresh_project_context", { name }),
  installSkill: (name: string) => invoke<void>("install_skill", { name }),
  uninstallSkill: (name: string) => invoke<void>("uninstall_skill", { name }),
  listInstalledSkills: () => invoke<string[]>("list_installed_skills"),
  listTools: () => invoke<string[]>("list_tools"),
  listFiles: (project: string | null) => invoke<string[]>("list_files", { project }),
  listIssues: (project: string | null) => invoke<Issue[]>("list_issues", { project }),
  getComposer: () => invoke<ComposerSettings>("get_composer"),
  listRooms: () => invoke<Room[]>("list_rooms"),
  postRoom: (room: string, text: string) => invoke<RoomPosted>("post_room", { room, text }),
  stopRoom: (room: string, member: string | null) => invoke<RoomStopped>("stop_room", { room, member }),
  followRoom: (room: string, onEvent: Channel<RoomFrame>) => invoke<RoomSnapshot>("follow_room", { room, onEvent }),
  leaveRoom: (room: string) => invoke<void>("leave_room", { room }),
  readRoomsSettings: () => invoke<RoomsSettings>("read_rooms_settings"),
  saveRoom: (room: RoomEdit, previous: string | null) => invoke<void>("save_room", { room, previous }),
  deleteRoom: (name: string) => invoke<void>("delete_room", { name }),
  saveRoomRouter: (router: RouterSettings) => invoke<void>("save_room_router", { router }),
  listRoomAgents: () => invoke<RoomAgent[]>("list_room_agents"),
  createAgentFromRole: (agent: MarkdownAgent) => invoke<MarkdownAgent>("create_agent_from_role", { agent }),
  suggestAgent: (role: string, name: string, instructions: string) =>
    invoke<AgentSuggestion>("suggest_agent", { role, name, instructions }),
  listAgentRevisions: (name: string) => invoke<AgentRevision[]>("list_agent_revisions", { name }),
  revertAgent: (name: string, revision: string) => invoke<MarkdownAgent>("revert_agent", { name, revision }),
  listHistory: (project: string | null) => invoke<string[]>("list_history", { project }),
  listShortcuts: () => invoke<Shortcut[]>("list_shortcuts"),
  mcpStatus: () => invoke<McpStatus>("mcp_status"),
  a2aStatus: () => invoke<A2aStatus>("a2a_status"),
  startServices: () => invoke<void>("start_services"),
  getTraces: () => invoke<StoredSpan[]>("get_traces"),
  getMetrics: () => invoke<StoredMetric[]>("get_metrics"),
  listA2aAgents: () => invoke<A2aAgent[]>("list_a2a_agents"),
  addA2aAgent: (name: string, url: string) => invoke<void>("add_a2a_agent", { name, url }),
  removeA2aAgent: (name: string) => invoke<void>("remove_a2a_agent", { name }),
  setA2aAgentModel: (name: string, model: string) => invoke<void>("set_a2a_agent_model", { name, model }),
  listWorkspaces: () => invoke<Workspace[]>("list_workspaces"),
  workspaceConfigs: () => invoke<WorkspaceConfig[]>("workspace_configs"),
  mcpSettings: () => invoke<McpSettings>("mcp_settings"),
  /** Answers whether daemon.yaml changed, beside the container start or stop that failed. */
  saveMcpServer: (server: McpServerConfig, isNew: boolean) =>
    invoke<[boolean, string[]]>("save_mcp_server", { server, isNew }),
  deleteMcpServer: (name: string) => invoke<[boolean, string[]]>("delete_mcp_server", { name }),
  setMcpEnabled: (enabled: boolean) => invoke<void>("set_mcp_enabled", { enabled }),
  listSecrets: () => invoke<Secret[]>("list_secrets"),
  saveSecret: (secret: Secret, value: string, isNew: boolean) =>
    invoke<string[]>("save_secret", { secret, value, isNew }),
  deleteSecret: (label: string) => invoke<string[]>("delete_secret", { label }),
  saveInboxSecret: (name: string, ownerKey: string) => invoke<InboxSecret>("save_inbox_secret", { name, ownerKey }),
  saveWorkspace: (config: WorkspaceConfig, previousName?: string) =>
    invoke<void>("save_workspace", { config, previousName }),
  deleteWorkspace: (name: string) => invoke<void>("delete_workspace", { name }),
  kubeContexts: () => invoke<string[]>("kube_contexts"),
  defaultWorkspaceImage: () => invoke<string>("default_workspace_image"),
  workspaceCapabilities: () => invoke<Capability[]>("workspace_capabilities"),
  clusterConfigs: () => invoke<ClusterConfig[]>("cluster_configs"),
  saveCluster: (config: ClusterConfig, previousName?: string) => invoke<void>("save_cluster", { config, previousName }),
  deleteCluster: (name: string) => invoke<void>("delete_cluster", { name }),
  checkCluster: (name: string) => invoke<ClusterCheck>("check_cluster", { name }),
  /** Whether the installed infer reads compute.yaml, which every cluster action needs. */
  computeSupported: () => invoke<boolean>("compute_supported"),
  detectClusters: () => invoke<string[]>("detect_clusters"),
  localClusterStatus: () => invoke<LocalCluster>("local_cluster_status"),
  saveLocalClusterRuntime: (runtime: ClusterRuntime) => invoke<void>("save_local_cluster_runtime", { runtime }),
  /** The Podman machine the local cluster runs on. Fails while Podman or krunkit is missing. */
  podmanMachine: () => invoke<PodmanMachine>("podman_machine"),
  /** Gives the local cluster a rootful libkrun machine of `size` that runs: creates one, or resizes and restarts it.
   * `recreate` deletes the machine and its containers first, the only way to replace one on another provider. */
  sizePodmanMachine: (size: MachineSize, recreate: boolean) => invoke<void>("size_podman_machine", { size, recreate }),
  /** Deletes a Podman machine and every container on it. */
  deletePodmanMachine: (name: string) => invoke<void>("delete_podman_machine", { name }),
  /** What the computer of each chat on a Kubernetes workspace was given, by chat, read from the running pod. */
  computerResources: () => invoke<Record<string, ComputerResources>>("computer_resources"),
  /** Provisions a k3s cluster on the chosen runtime, registers it with a Debian desktop workspace and answers the workspace's
   * name. One that runs with other folders, without its resolver or on another runtime than saved is replaced
   * only when `recreate` is set. */
  provisionLocalCluster: (onStage: (stage: string) => void, recreate = false) => {
    const stages = new Channel<string>();
    stages.onmessage = onStage;
    return invoke<Provisioned>("provision_local_cluster", { onStage: stages, recreate });
  },
  clusterFolders: () => invoke<ClusterFolder[]>("cluster_folders"),
  saveClusterFolders: (folders: ClusterFolder[]) => invoke<void>("save_cluster_folders", { folders }),
  checkWorkspace: (context: string, namespace: string, name: string) =>
    invoke<ClusterCheck>("check_workspace", { context, namespace, name }),
  /** Pulls the saved workspace's image on every node of its cluster, one line per node state change. */
  prepullWorkspaceImage: (name: string, onLine: Channel<string>) =>
    invoke<void>("prepull_workspace_image", { name, onLine }),
  workspaceMachines: (context: string, namespace: string, name: string) =>
    invoke<Machine[]>("workspace_machines", { context, namespace, name }),
  deleteWorkspaceMachine: (context: string, namespace: string, machine: string) =>
    invoke<void>("delete_workspace_machine", { context, namespace, machine }),
  moveSession: (
    sessionId: string,
    project: string | undefined,
    target: string,
    remote: boolean,
    onStage: (stage: string) => void,
  ) => {
    const stages = new Channel<string>();
    stages.onmessage = onStage;
    return invoke<void>("move_session", { sessionId, project, target, remote, onStage: stages });
  },
  listArtifacts: (sessionId: string, project?: string) => invoke<Artifact[]>("list_artifacts", { sessionId, project }),
  rewindConversation: (sessionId: string, project: string | undefined, prompt: PromptRef) =>
    invoke<void>("rewind_conversation", { sessionId, project, prompt }),
  listBackgroundJobs: (sessionId: string, project?: string) =>
    invoke<BackgroundJob[]>("list_background_jobs", { sessionId, project }),
  saveArtifact: (sessionId: string, project: string | undefined, name: string) =>
    invoke<string>("save_artifact", { sessionId, project, name }),
  readArtifact: (sessionId: string, project: string | undefined, name: string) =>
    invoke<ArrayBuffer>("read_artifact", { sessionId, project, name }),
  sendFileToComputer: (sessionId: string, project: string | undefined, path: string) =>
    invoke<DeliveredFile>("send_file_to_computer", { sessionId, project, path }),
  cleanMachines: (sessions: { id: string; project?: string }[]) => invoke<number>("clean_machines", { sessions }),
  deleteMachine: (session: { id: string; project?: string }) => invoke<boolean>("delete_machine", { session }),
  screenFrame: (sessionId: string, project?: string, have?: string) =>
    invoke<Screen | null>("screen_frame", { sessionId, project, have }),
  screenControl: (sessionId: string, project: string | undefined, takeOver: boolean) =>
    invoke<boolean>("screen_control", { sessionId, project, takeOver }),
  screenInput: (sessionId: string, project: string | undefined, input: ScreenInput) =>
    invoke<boolean>("screen_input", { sessionId, project, input }),
  listMarkdownAgents: () => invoke<MarkdownAgent[]>("list_markdown_agents"),
  saveMarkdownAgent: (agent: MarkdownAgent, previousName?: string) =>
    invoke<string>("save_markdown_agent", { agent, previousName }),
  deleteMarkdownAgent: (name: string) => invoke<void>("delete_markdown_agent", { name }),
  pickAgentAvatar: (name: string) => invoke<boolean>("pick_agent_avatar", { name }),
  removeAgentAvatar: (name: string) => invoke<void>("remove_agent_avatar", { name }),
  setAgentAvatarFromUrl: (name: string, url: string) => invoke<void>("set_agent_avatar_from_url", { name, url }),
  createAgentInbox: (name: string, apiKey: string) => invoke<string>("create_agent_inbox", { name, apiKey }),
  setAgentEmailKey: (name: string, apiKey: string) => invoke<void>("set_agent_email_key", { name, apiKey }),
  moveAgentEmailKey: (from: string, to: string) => invoke<void>("move_agent_email_key", { from, to }),
  syncAgentMail: (name: string) => invoke<string[]>("sync_agent_mail", { name }),
};
