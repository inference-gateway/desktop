import {
  ArrowUp,
  Bot,
  Check,
  FileText,
  Film,
  Folder,
  Hash,
  Mic,
  MonitorUp,
  Music,
  Plus,
  Reply,
  Square,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { withReply } from "@/lib/reply";
import { stopCommand } from "@/lib/rooms";
import { subagentParentId } from "@/lib/transcript";
import { useDesktop } from "@/store";
import { useAgents } from "@/stores/agents";
import { useRooms } from "@/stores/rooms";
import { useSidebar } from "@/stores/sidebar";
import { useBackend } from "@/stores/backend";
import { useStatusActions } from "@/stores/status";
import { useComputers } from "@/stores/computers";
import { StatusBar } from "./StatusBar";
import { SnippetBar } from "./SnippetBar";
import { useVoiceInput } from "@/hooks/useVoiceInput";
import { useFileDrop } from "@/hooks/useFileDrop";
import { useDismiss } from "@/hooks/useDismiss";
import { convertFileSrc } from "@tauri-apps/api/core";
import { autoGrow } from "@/lib/textarea";
import { isBashCommand } from "@/lib/tools";
import { fetchSkillsCatalog, type SkillMetadata } from "@/lib/skills";
import { insertMention, mentionAt, menuKey, menuRows, type Mention } from "@/lib/mentions";
import { tableFor, triggersFor } from "@/lib/composer";
import { useComposer } from "@/stores/composer";
import { api, type Issue, type Workspace, type WorkspaceConfig } from "@/lib/tauri";
import { agentPinsModel, agentThreadModel } from "@/lib/agents";
import { workspaceModel } from "@/lib/workspace-model";
import { chatWorkspace, THIS_COMPUTER } from "@/lib/computers";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { AgentAvatar } from "./AgentAvatar";
import { ModelSelect } from "./ModelSelect";

type SlashItem = { name: string; description: string; kind: "command" | "skill" };

const ROUND = "inline-flex h-[2.2rem] w-[2.2rem] items-center justify-center rounded-full";

type PendingFile = { id: string; path: string; preview?: string };

/** Labels a file by extension for the chip preview and the prompt marker wording
 * (`[Attached image|video|audio|file: <path>]`). Acceptance itself is owned by
 * the backend (`projects_allowed_mimes`) - this only labels. */
const kindOf = (name: string) => {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  if (["mp4", "mov", "webm"].includes(ext)) return "video" as const;
  if (["mp3", "wav", "m4a", "aac"].includes(ext)) return "audio" as const;
  if (["png", "jpg", "jpeg", "heic", "heif", "gif", "webp", "svg"].includes(ext)) return "image" as const;
  return "file" as const;
};

/** Chip face for a non-image attachment: an icon plus the file's base name, so the
 * user sees which file they attached instead of a bare "audio"/"video" label. */
const KIND_ICON = { video: Film, audio: Music, file: FileText } as const;

const baseName = (path: string) => path.split("/").pop() || path;

const MENU_ITEM =
  "flex items-center gap-2 rounded px-2 py-1.5 text-left text-[0.8rem] hover:bg-secondary disabled:cursor-not-allowed disabled:opacity-50";

// Moves the open chat to a workspace of the daemon or back to this computer.
// The workspaces are asked for when the menu opens, so it shows what the
// daemon can reach right now.
function MoveToWorkspace({
  sessionId,
  runsOn,
  model,
  fixed,
}: {
  sessionId: string;
  runsOn: string;
  model: string;
  fixed: boolean;
}) {
  const { moveChat } = useDesktop();
  const { moving } = useComputers();
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  useDismiss(menuRef, open, setOpen);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [configs, setConfigs] = useState<WorkspaceConfig[]>([]);
  const stage = moving[sessionId];

  const toggle = () => {
    if (!open) {
      api
        .listWorkspaces()
        .then((all) => setWorkspaces(all.filter((workspace) => workspace.kind !== "local")))
        .catch(() => {});
      api
        .workspaceConfigs()
        .then(setConfigs)
        .catch(() => {});
    }
    setOpen(!open);
  };

  const modelWarning = (name: string) => {
    const there = workspaceModel(
      model,
      configs.find((config) => config.name === name),
      fixed,
    );
    return "problem" in there ? there.problem : there.note;
  };

  const target = (name: string, label: string, reachable: boolean, hint?: string) => (
    <button
      key={name}
      aria-label={`Move to ${label}`}
      aria-pressed={runsOn === name}
      disabled={!reachable || runsOn === name}
      title={runsOn === name ? "The chat runs here" : (hint ?? modelWarning(name))}
      aria-description={modelWarning(name)}
      onClick={() => {
        setOpen(false);
        moveChat(sessionId, name);
      }}
      className={MENU_ITEM}
    >
      <Check size={13} className={runsOn === name ? "shrink-0" : "invisible shrink-0"} aria-hidden="true" />
      <span className="flex min-w-0 flex-col">
        <span className="truncate">{reachable ? label : `${label} (unreachable)`}</span>
        {modelWarning(name) && (
          <span className="whitespace-normal text-[0.7rem] text-amber-600 dark:text-amber-400">
            {modelWarning(name)}
          </span>
        )}
      </span>
    </button>
  );

  return (
    <div ref={menuRef} className="relative">
      <button
        aria-label="Move to workspace"
        aria-expanded={open}
        title={stage ?? `Runs on ${runsOn || "this computer"} - move this chat`}
        disabled={Boolean(stage)}
        onClick={toggle}
        className={cn(
          ROUND,
          runsOn ? "text-primary" : "text-muted-foreground",
          "hover:bg-secondary hover:text-foreground disabled:cursor-wait disabled:opacity-60",
        )}
      >
        <MonitorUp size={16} className={stage ? "animate-pulse" : ""} />
      </button>
      {stage && (
        <span
          aria-live="polite"
          className="absolute bottom-full left-0 mb-1 whitespace-nowrap rounded-md border border-border bg-card px-2 py-1 text-[0.72rem] text-muted-foreground shadow-sm"
        >
          {stage}
        </span>
      )}
      {open && !stage && (
        <div className="absolute bottom-full left-0 z-10 mb-1 flex w-[18rem] flex-col rounded-md border border-border bg-card p-1 shadow-md">
          {target(THIS_COMPUTER, "this computer", true)}
          {workspaces.map((workspace) =>
            target(workspace.name, workspace.name, workspace.reachable, workspace.error ?? undefined),
          )}
        </div>
      )}
    </div>
  );
}

/** Switches the chat to one of the agents, or back to the main agent, the
 * current one checked. An open chat keeps its conversation and the agent
 * answers its next message. Before the first message the agent's new chat
 * opens in the current project. */
function AgentSwitchMenu() {
  const { agents } = useAgents();
  const { sessionId, currentProject, currentAgent, switchAgent, selectAgent } = useDesktop();
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  useDismiss(menuRef, open, setOpen);

  const pick = (name: string | null) => {
    setOpen(false);
    if (sessionId) void switchAgent(sessionId, name);
    else selectAgent(name, currentProject ?? undefined);
  };

  return (
    <div ref={menuRef} className="relative shrink-0">
      <button
        aria-label="Switch agent"
        aria-expanded={open}
        title="Switch this chat to an agent"
        onClick={() => setOpen(!open)}
        className="inline-flex items-center justify-center rounded-full p-0.5 hover:bg-card hover:text-foreground"
      >
        <Bot size={13} />
      </button>
      {open && (
        <div className="absolute bottom-full right-0 z-10 mb-1 flex max-h-[18rem] w-[18rem] flex-col overflow-y-auto rounded-md border border-border bg-card p-1 shadow-md">
          <button
            aria-label="Switch to main agent"
            aria-pressed={!currentAgent}
            onClick={() => pick(null)}
            className={MENU_ITEM}
          >
            <Check size={13} className={currentAgent ? "invisible shrink-0" : "shrink-0"} aria-hidden="true" />
            <Bot size={16} className="shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">Main agent</span>
          </button>
          {agents.length === 0 && (
            <span className="px-2 py-1.5 text-[0.8rem] text-muted-foreground">No agents yet</span>
          )}
          {agents.map((agent) => (
            <button
              key={agent.name}
              aria-label={`Switch to agent ${agent.name}`}
              aria-pressed={agent.name === currentAgent}
              onClick={() => pick(agent.name)}
              className={MENU_ITEM}
            >
              <Check
                size={13}
                className={agent.name === currentAgent ? "shrink-0" : "invisible shrink-0"}
                aria-hidden="true"
              />
              <AgentAvatar agent={agent} size={16} />
              <span className="min-w-0 flex-1 truncate">{agent.name}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Picks the chat's project, or none. A new chat opens in it, and an open chat
 * moves there with its history, as dragging it onto the project does. */
function ProjectMenu() {
  const { projectNames, setActiveProject } = useSidebar();
  const { sessionId, currentProject, assignProject, unassignProject } = useDesktop();
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  useDismiss(menuRef, open, setOpen);

  const pick = (project: string | null) => {
    setOpen(false);
    if (project === currentProject) return;
    const moved = !sessionId || (project ? assignProject(sessionId, project) : unassignProject(sessionId));
    if (moved) setActiveProject(project);
  };

  const choice = (project: string | null, label: string) => (
    <button
      key={label}
      aria-label={label}
      aria-pressed={currentProject === project}
      onClick={() => pick(project)}
      className={MENU_ITEM}
    >
      <Check size={13} className={currentProject === project ? "shrink-0" : "invisible shrink-0"} aria-hidden="true" />
      <span className="truncate">{project ?? "No project"}</span>
    </button>
  );

  return (
    <div ref={menuRef} className="relative shrink-0">
      <button
        aria-label="Choose project"
        aria-expanded={open}
        title="Choose the project of this chat"
        onClick={() => setOpen(!open)}
        className="inline-flex items-center justify-center rounded-full p-0.5 hover:bg-card hover:text-foreground"
      >
        <Folder size={13} />
      </button>
      {open && (
        <div className="absolute bottom-full right-0 z-10 mb-1 flex max-h-[18rem] w-[16rem] flex-col overflow-y-auto rounded-md border border-border bg-card p-1 shadow-md">
          {choice(null, "No project")}
          {projectNames.map((name) => choice(name, `Use project ${name}`))}
        </div>
      )}
    </div>
  );
}

export function Composer() {
  const { ready, model, tools, shortcuts } = useBackend();
  const { activeProject, setActiveProject, agentOf, workspaceOf, initSelection } = useSidebar();
  const { agents, activeAgent } = useAgents();
  const {
    composerRef,
    enabled,
    running,
    send,
    cancel,
    queuedPrompt,
    discardQueued,
    popQueued,
    history,
    currentProject,
    currentAgent,
    selectAgent,
    sessionId,
    handBack,
    initSelecting,
    cancelInitSelection,
    suggestion,
    dismissSuggestion,
    reply,
    setReply,
  } = useDesktop();
  const { drivenId } = useComputers();
  const { setStatus, setError } = useStatusActions();
  const { composer } = useComposer();
  const { openRoom, postToRoom, stopMembers } = useRooms();
  const menuContext = openRoom ? "room" : "chat";
  const menuAgents = openRoom
    ? openRoom.room.members.map(
        (m) => agents.find((a) => a.name === m.agent) ?? { name: m.agent, emoji: "", avatar: "" },
      )
    : agents;
  const selCount = initSelection.size;
  const broadcasting = initSelecting && selCount > 0;
  const voice = useVoiceInput({ textareaRef: composerRef, running, setStatus, setError });
  const cursorRef = useRef(-1);
  const draftRef = useRef("");
  const [pending, setPending] = useState<PendingFile[]>([]);
  const [skills, setSkills] = useState<SkillMetadata[]>([]);
  const [installedSkills, setInstalledSkills] = useState<Set<string>>(new Set());
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState("");
  const [showSkills, setShowSkills] = useState(false);
  const [skillQuery, setSkillQuery] = useState("");
  const [activeSkillIdx, setActiveSkillIdx] = useState(0);
  const [pendingDownload, setPendingDownload] = useState<SlashItem | null>(null);
  const skillsRef = useRef<HTMLDivElement>(null);
  const [toolQuery, setToolQuery] = useState("");
  const [showTools, setShowTools] = useState(false);
  const [activeToolIdx, setActiveToolIdx] = useState(0);
  const [bashMode, setBashMode] = useState(false);
  const [toolMode, setToolMode] = useState(false);
  const toolsRef = useRef<HTMLDivElement>(null);
  const [files, setFiles] = useState<string[]>([]);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [mention, setMention] = useState<Mention | null>(null);
  const [activeMentionIdx, setActiveMentionIdx] = useState(0);
  const mentionsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    for (const list of [toolsRef.current, skillsRef.current, mentionsRef.current]) {
      list?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
    }
  }, [activeToolIdx, activeSkillIdx, activeMentionIdx]);

  useEffect(() => {
    if (!ready) return;
    let current = true;
    api
      .listFiles(currentProject)
      .then((listed) => current && setFiles(listed))
      .catch(() => {});
    api
      .listIssues(currentProject)
      .then((listed) => current && setIssues(listed))
      .catch(() => {});
    return () => {
      current = false;
      setFiles([]);
      setIssues([]);
    };
  }, [ready, currentProject]);

  const loadSkills = useCallback(async () => {
    try {
      const cat = await fetchSkillsCatalog();
      setSkills(cat.skills);
      setInstalledSkills(new Set(await api.listInstalledSkills()));
    } catch {}
  }, []);

  useEffect(() => {
    if (skills.length === 0) loadSkills();
  }, [loadSkills]);

  useEffect(() => {
    if (!showSkills) return;
    api
      .listInstalledSkills()
      .then((names) => setInstalledSkills(new Set(names)))
      .catch(() => {});
  }, [showSkills]);

  /** Drop, paste and picker all land here: the backend saves the file at attach
   * time (media pool or uploads, and validates the allowlist), so a rejection
   * surfaces immediately instead of at send time. */
  const attach = async (save: () => Promise<string>, preview?: string) => {
    try {
      const path = await save();
      setPending((prev) => [...prev, { id: crypto.randomUUID(), path, preview }]);
    } catch (e) {
      setError(`Failed to attach: ${e}`);
    }
  };

  const drop = useFileDrop<HTMLDivElement>((paths) => {
    for (const path of paths) {
      attach(() => api.attachPath(currentProject, path), kindOf(path) === "image" ? convertFileSrc(path) : undefined);
    }
  });

  const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const file = e.clipboardData.files?.[0];
    if (!file) return;
    e.preventDefault();
    attach(
      async () => api.attachBytes(currentProject, file.name, await file.arrayBuffer()),
      kindOf(file.name) === "image" ? URL.createObjectURL(file) : undefined,
    );
  };

  const onAttachPick = async () => {
    try {
      const path = await api.attachPick(currentProject);
      if (path) setPending((prev) => [...prev, { id: crypto.randomUUID(), path }]);
    } catch (e) {
      setError(`Failed to attach: ${e}`);
    }
  };

  const handleInput = (e: React.FormEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget;
    if (suggestion) dismissSuggestion();
    if ((e.nativeEvent as InputEvent).inputType === "insertText") {
      if (el.value === "!") el.value = "! ";
      else if (el.value === "! !") el.value = "!! ";
    }
    autoGrow(el);
    setToolMode(el.value.startsWith("!!"));
    if (isBashCommand(el.value)) {
      setShowSkills(false);
      setShowTools(false);
      setMention(null);
      setBashMode(true);
      return;
    }
    setBashMode(false);
    if (el.value.startsWith("!!")) {
      setShowSkills(false);
      setMention(null);
      if (!el.value.slice(2).includes("(")) {
        setToolQuery(el.value.slice(2).trimStart().toLowerCase());
        setShowTools(true);
        setActiveToolIdx(0);
      } else {
        setShowTools(false);
      }
      return;
    }
    const found = mentionAt(el.value, el.selectionStart, triggersFor(composer, menuContext));
    setMention(found);
    setActiveMentionIdx(0);
    if (found) {
      setShowSkills(false);
      return;
    }
    const pos = el.selectionStart;
    const text = el.value;
    let i = pos - 1;
    while (i >= 0 && text[i] !== "/" && text[i] !== " " && text[i] !== "\n") i--;
    if (i >= 0 && text[i] === "/") {
      const query = text.slice(i + 1, pos).toLowerCase();
      setSkillQuery(query);
      setShowSkills(true);
      setActiveSkillIdx(0);
    } else {
      setShowSkills(false);
    }
  };

  const selectSkill = (item: SlashItem) => {
    const el = composerRef.current;
    if (!el) return;
    const pos = el.selectionStart;
    const text = el.value;
    let i = pos - 1;
    while (i >= 0 && text[i] !== "/") i--;
    el.value = text.slice(0, i) + "/" + item.name + " ";
    autoGrow(el);
    setShowSkills(false);
    if (item.kind === "skill" && !installedSkills.has(item.name)) {
      setInstallError("");
      setPendingDownload(item);
    }
  };

  const selectMention = (value: string) => {
    const el = composerRef.current;
    if (!el || !mention) return;
    const next = insertMention(el.value, el.selectionStart, mention, value);
    el.value = next.text;
    el.focus();
    el.setSelectionRange(next.cursor, next.cursor);
    autoGrow(el);
    setMention(null);
  };

  const selectTool = (tool: string) => {
    const el = composerRef.current;
    if (!el) return;
    el.value = "!! " + tool + "(";
    autoGrow(el);
    setShowTools(false);
  };

  const localOnlySkills = Array.from(installedSkills)
    .filter((name) => !skills.some((s) => s.name === name))
    .sort()
    .map((name) => ({ name, description: "" }));
  const slashItems: SlashItem[] = [
    ...shortcuts.map((c) => ({ ...c, kind: "command" as const })),
    ...[...skills, ...localOnlySkills].map((s) => ({
      name: s.name,
      description: s.description,
      kind: "skill" as const,
    })),
  ];
  const filteredSkills = showSkills
    ? slashItems.filter(
        (s) => s.name.toLowerCase().includes(skillQuery) || s.description.toLowerCase().includes(skillQuery),
      )
    : [];

  const filteredTools = showTools ? tools.filter((t) => t.toLowerCase().includes(toolQuery)) : [];

  const mentionRows = menuRows(mention, tableFor(composer, menuContext), { files, issues, agents: menuAgents });

  useEffect(() => {
    setReply(null);
  }, [sessionId, setReply]);

  const onSend = () => {
    const composer = composerRef.current;
    if (openRoom && composer) {
      const text = composer.value.trim();
      const stop = stopCommand(text);
      void (stop ? stopMembers(stop.member) : postToRoom(text));
      composer.value = "";
      autoGrow(composer);
      setMention(null);
      return;
    }
    if (composer && reply) {
      composer.value = withReply(reply, composer.value.trim());
      setReply(null);
    }
    if (composer && composer.value.trimStart().startsWith("!!")) {
      composer.value = composer.value.replace(/[\u201c\u201d]/g, '"');
    }
    if (composer) composer.value = composer.value.replace(/^(!!?) +/, "$1");
    if (pending.length > 0) {
      const el = composerRef.current;
      if (!el) return;
      const text = el.value.trim();
      const refs = pending.map((item) => `[Attached ${kindOf(item.path)}: ${item.path}]`).join("\n");
      el.value = text ? `${refs}\n\n${text}` : refs;
      autoGrow(el);
      setPending([]);
    }
    send();
    setBashMode(false);
    setToolMode(false);
    setMention(null);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget;
    if (showTools && filteredTools.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveToolIdx((prev) => Math.min(prev + 1, filteredTools.length - 1));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveToolIdx((prev) => Math.max(prev - 1, 0));
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        selectTool(filteredTools[activeToolIdx]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setShowTools(false);
        return;
      }
    }
    if (mentionRows.length > 0) {
      const action = menuKey(e.key, activeMentionIdx, mentionRows.length);
      if (action !== null) {
        e.preventDefault();
        if (action === "pick") selectMention(mentionRows[activeMentionIdx].value);
        else if (action === "close") setMention(null);
        else setActiveMentionIdx(action);
        return;
      }
    }
    if (showSkills && filteredSkills.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveSkillIdx((prev) => Math.min(prev + 1, filteredSkills.length - 1));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveSkillIdx((prev) => Math.max(prev - 1, 0));
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        selectSkill(filteredSkills[activeSkillIdx]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setShowSkills(false);
        return;
      }
    }
    if (suggestion && el.value === "" && (e.key === "Tab" || e.key === "ArrowRight" || e.key === "Escape")) {
      e.preventDefault();
      if (e.key !== "Escape") {
        el.value = suggestion;
        autoGrow(el);
      }
      dismissSuggestion();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      cursorRef.current = -1;
      draftRef.current = "";
      onSend();
      return;
    }
    if (e.key === "ArrowUp") {
      const queued = popQueued();
      if (queued != null) {
        e.preventDefault();
        cursorRef.current = -1;
        draftRef.current = "";
        el.value = queued;
        autoGrow(el);
        return;
      }
    }
    if (e.key === "ArrowUp" && history.length > 0) {
      e.preventDefault();
      if (cursorRef.current === -1) {
        draftRef.current = el.value;
        cursorRef.current = history.length - 1;
      } else if (cursorRef.current > 0) {
        cursorRef.current--;
      } else {
        return;
      }
      el.value = history[cursorRef.current];
      autoGrow(el);
      return;
    }
    if (e.key === "ArrowDown" && history.length > 0 && cursorRef.current !== -1) {
      e.preventDefault();
      if (cursorRef.current < history.length - 1) {
        cursorRef.current++;
        el.value = history[cursorRef.current];
      } else {
        cursorRef.current = -1;
        el.value = draftRef.current;
      }
      autoGrow(el);
      return;
    }
  };

  const runsOn = sessionId !== null ? chatWorkspace(sessionId, workspaceOf, agentOf, agents) : THIS_COMPUTER;
  const driving = sessionId !== null && drivenId === sessionId;
  const ownChat = !subagentParentId(sessionId ?? "");
  const agentEmail = agents.find((a) => a.name === currentAgent)?.email.trim() ?? "";

  return (
    <div id="input-area" className="border-t border-border bg-card px-4 pb-4 pt-[0.6rem]">
      <StatusBar />
      {openRoom && (
        <div className="mx-auto -mb-3 flex w-[calc(100%-1.5rem)] max-w-[50rem] items-center gap-2 rounded-t-[1rem] bg-secondary px-4 pb-4 pt-2 text-[0.85rem] text-muted-foreground">
          <Hash size={14} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate">{`Posting to #${openRoom.room.name} - @ a member, or the router picks who answers`}</span>
        </div>
      )}
      {!openRoom && currentAgent && (
        <div className="mx-auto -mb-3 flex w-[calc(100%-1.5rem)] max-w-[50rem] items-center gap-2 rounded-t-[1rem] bg-secondary px-4 pb-4 pt-2 text-[0.85rem] text-muted-foreground">
          <AgentAvatar
            agent={agents.find((a) => a.name === currentAgent) ?? { name: currentAgent, emoji: "", avatar: null }}
            size={18}
          />
          <span className="min-w-0 flex-1 truncate">
            {currentProject ? `${currentAgent} (${currentProject})` : currentAgent}
            {driving && " - you are driving its computer"}
            {agentEmail && <span className="block truncate text-[0.7rem] text-muted-foreground/70">{agentEmail}</span>}
          </span>
          <ModelSelect />
          {ownChat && <AgentSwitchMenu />}
          {ownChat && runsOn === THIS_COMPUTER && <ProjectMenu />}
          {driving && (
            <button
              onClick={handBack}
              title="Hand the screen back to the agent"
              className="shrink-0 rounded-md border border-border-strong bg-card px-2 py-0.5 text-[0.75rem] font-medium text-foreground hover:border-primary/60"
            >
              Hand back
            </button>
          )}
          {currentAgent === activeAgent && (
            <button
              aria-label={`Leave agent ${currentAgent}`}
              title={`Leave agent ${currentAgent}`}
              onClick={() => selectAgent(null)}
              className="inline-flex shrink-0 items-center justify-center rounded-full p-0.5 hover:bg-card hover:text-foreground"
            >
              <X size={13} />
            </button>
          )}
        </div>
      )}
      {!openRoom && !currentAgent && (
        <div className="mx-auto -mb-3 flex w-[calc(100%-1.5rem)] max-w-[50rem] items-center gap-2 rounded-t-[1rem] bg-secondary px-4 pb-4 pt-2 text-[0.85rem] text-muted-foreground">
          <Folder size={14} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate">{currentProject ?? "No project"}</span>
          <ModelSelect />
          {ownChat && <AgentSwitchMenu />}
          {ownChat && runsOn === THIS_COMPUTER && <ProjectMenu />}
          {currentProject && currentProject === activeProject && (
            <button
              aria-label={`Leave project ${currentProject}`}
              title={`Leave project ${currentProject}`}
              onClick={() => setActiveProject(null)}
              className="inline-flex shrink-0 items-center justify-center rounded-full p-0.5 hover:bg-card hover:text-foreground"
            >
              <X size={13} />
            </button>
          )}
        </div>
      )}
      <div
        id="composer"
        ref={drop.ref}
        className={cn(
          "relative mx-auto flex max-w-[52rem] flex-col rounded-[1.6rem] border border-border-strong bg-background shadow-sm transition-colors focus-within:border-primary focus-within:ring-[3px] focus-within:ring-primary/20",
          bashMode && "border-tool focus-within:border-tool focus-within:ring-tool/20",
          toolMode && "border-warn focus-within:border-warn focus-within:ring-warn/20",
          drop.over && "border-dashed border-primary",
        )}
      >
        {drop.over && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-[1.6rem] border-2 border-dashed border-primary bg-background/80 text-sm font-medium text-primary">
            Drop to attach
          </div>
        )}
        {queuedPrompt && (
          <div className="flex items-center gap-2 border-b border-border px-4 py-1.5 text-[0.8rem] text-muted-foreground">
            <span className="min-w-0 flex-1 truncate">Queued: {queuedPrompt}</span>
            <button
              aria-label="Discard queued prompt"
              title="Discard queued prompt"
              onClick={discardQueued}
              className="shrink-0 rounded p-0.5 hover:bg-secondary hover:text-foreground"
            >
              <X size={13} />
            </button>
          </div>
        )}
        {bashMode && (
          <div className="flex items-center gap-2 border-b border-tool/30 px-4 py-1.5 text-[0.8rem] text-muted-foreground">
            <Terminal size={13} className="shrink-0 text-tool" />
            <span>
              <span className="font-medium text-tool">bash mode</span> - Enter runs the command in the workspace, output
              lands in the conversation
            </span>
          </div>
        )}
        {toolMode && (
          <div className="flex items-center gap-2 border-b border-warn/30 px-4 py-1.5 text-[0.8rem] text-muted-foreground">
            <Wrench size={13} className="shrink-0 text-warn" />
            <span>
              <span className="font-medium text-warn">tool mode</span> - Enter runs the tool call directly
            </span>
          </div>
        )}
        {reply && (
          <div className="flex items-center gap-2 border-b border-border px-3 py-2 text-[0.78rem] text-muted-foreground">
            <Reply size={13} className="shrink-0" />
            <span className="min-w-0 flex-1 truncate" title={reply}>
              {reply}
            </span>
            <button
              aria-label="Clear reply"
              onClick={() => setReply(null)}
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full hover:bg-background hover:text-foreground"
            >
              <X size={12} />
            </button>
          </div>
        )}
        {pending.length > 0 && (
          <div className="flex flex-wrap gap-2 border-b border-border px-3 pt-2 pb-2">
            {pending.map((item) => {
              const kind = kindOf(item.path);
              const Icon = kind === "image" ? FileText : KIND_ICON[kind];
              return (
                <div
                  key={item.id}
                  title={item.path}
                  className="relative flex h-9 max-w-[13rem] shrink-0 items-center gap-2 overflow-hidden rounded-lg border border-border bg-secondary pl-1 pr-7"
                >
                  {item.preview ? (
                    <img src={item.preview} alt="" className="h-7 w-7 shrink-0 rounded object-cover" />
                  ) : (
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded bg-background/60">
                      <Icon size={14} className="text-muted-foreground" />
                    </span>
                  )}
                  <span className="min-w-0 flex-1 truncate text-[0.72rem] font-medium text-foreground">
                    {baseName(item.path)}
                  </span>
                  <button
                    aria-label="Remove attachment"
                    onClick={() => setPending((prev) => prev.filter((p) => p.id !== item.id))}
                    className="absolute right-1 flex h-5 w-5 items-center justify-center rounded-full text-muted-foreground hover:bg-background hover:text-foreground"
                  >
                    <X size={12} />
                  </button>
                </div>
              );
            })}
          </div>
        )}
        {filteredTools.length > 0 && (
          <div
            ref={toolsRef}
            className="mx-2 mb-2 max-h-[40vh] overflow-y-auto rounded-lg border border-border bg-popover p-1 shadow-lg"
          >
            {filteredTools.map((t, i) => (
              <button
                key={t}
                aria-selected={i === activeToolIdx}
                onClick={() => selectTool(t)}
                className={cn(
                  "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[0.82rem]",
                  i === activeToolIdx
                    ? "bg-primary/15 text-primary"
                    : "text-muted-foreground hover:bg-secondary hover:text-foreground",
                )}
              >
                <span className="min-w-0 flex-1 truncate font-medium">{t}</span>
              </button>
            ))}
          </div>
        )}
        {mentionRows.length > 0 && (
          <div
            ref={mentionsRef}
            className="mx-2 mb-2 max-h-[40vh] overflow-y-auto rounded-lg border border-border bg-popover p-1 shadow-lg"
          >
            {mentionRows.map((row, i) => (
              <button
                key={row.value}
                aria-selected={i === activeMentionIdx}
                onClick={() => selectMention(row.value)}
                className={cn(
                  "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[0.82rem]",
                  i === activeMentionIdx
                    ? "bg-primary/15 text-primary"
                    : "text-muted-foreground hover:bg-secondary hover:text-foreground",
                )}
              >
                {row.agent && <AgentAvatar agent={row.agent} size={16} />}
                <span className="min-w-0 flex-1 truncate font-medium">{row.label}</span>
              </button>
            ))}
          </div>
        )}
        {filteredSkills.length > 0 && (
          <div
            ref={skillsRef}
            className="mx-2 mb-2 max-h-[40vh] overflow-y-auto rounded-lg border border-border bg-popover p-1 shadow-lg"
          >
            {filteredSkills.map((s, i) => {
              const isConfigured = s.kind === "command" || installedSkills.has(s.name);
              const label = s.kind === "command" ? "command" : isConfigured ? "skill" : "remote skill";
              return (
                <button
                  key={s.name}
                  aria-selected={i === activeSkillIdx}
                  onClick={() => selectSkill(s)}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[0.82rem]",
                    i === activeSkillIdx
                      ? isConfigured
                        ? "bg-primary/15 text-primary"
                        : "bg-secondary text-foreground"
                      : isConfigured
                        ? "text-primary"
                        : "text-muted-foreground hover:bg-secondary hover:text-foreground",
                  )}
                >
                  <span className="shrink-0 font-medium">{s.name}</span>
                  <span className="min-w-0 flex-1 truncate text-muted-foreground">{s.description}</span>
                  <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[0.65rem] text-muted-foreground">
                    {label}
                  </span>
                </button>
              );
            })}
          </div>
        )}
        {pendingDownload && (
          <Dialog open onOpenChange={() => !installing && setPendingDownload(null)}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Download skill</DialogTitle>
                <DialogDescription>
                  The skill <strong>{pendingDownload.name}</strong> is not yet downloaded locally. Would you like to
                  download it now?
                </DialogDescription>
              </DialogHeader>
              {installError && <p className="text-[0.8rem] text-err">{installError}</p>}
              <DialogFooter>
                <Button variant="outline" disabled={installing} onClick={() => setPendingDownload(null)}>
                  Deny
                </Button>
                <Button
                  disabled={installing}
                  onClick={async () => {
                    setInstalling(true);
                    setInstallError("");
                    try {
                      await api.installSkill(pendingDownload.name);
                      setInstalledSkills(new Set(await api.listInstalledSkills()));
                      setPendingDownload(null);
                    } catch (e) {
                      setInstallError(String(e));
                    } finally {
                      setInstalling(false);
                    }
                  }}
                >
                  {installing ? "Installing..." : "Approve"}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        )}
        {initSelecting && (
          <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-1.5 text-[0.8rem] text-muted-foreground">
            <span>
              {selCount === 0
                ? "Select projects to broadcast to"
                : `Broadcasting to ${selCount} project${selCount === 1 ? "" : "s"}`}
            </span>
            <button
              onClick={cancelInitSelection}
              aria-label="Exit multi-project mode"
              className="rounded px-1.5 py-0.5 hover:bg-secondary hover:text-foreground"
            >
              Exit
            </button>
          </div>
        )}
        <div className="flex items-end gap-[0.35rem] px-[0.4rem] py-[0.35rem]">
          {sessionId !== null && (
            <MoveToWorkspace
              sessionId={sessionId}
              runsOn={runsOn}
              model={agentThreadModel(
                agents.find((a) => a.name === agentOf[sessionId]),
                model,
              )}
              fixed={agentPinsModel(agents.find((a) => a.name === agentOf[sessionId]))}
            />
          )}
          <button
            aria-label="Attach file"
            title="Attach image or file"
            disabled={!enabled}
            onClick={onAttachPick}
            className={cn(
              ROUND,
              "text-muted-foreground hover:bg-secondary hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35",
            )}
          >
            <Plus size={16} />
          </button>
          <textarea
            id="prompt-input"
            ref={composerRef}
            rows={1}
            placeholder={
              openRoom
                ? `Message #${openRoom.room.name}...`
                : broadcasting
                  ? `Message ${selCount} selected project${selCount === 1 ? "" : "s"}...`
                  : suggestion
                    ? suggestion
                    : running
                      ? "Write a follow-up..."
                      : currentAgent
                        ? `Message ${currentAgent}...`
                        : "Message the orchestrator..."
            }
            disabled={!ready}
            onPaste={onPaste}
            onInput={handleInput}
            onKeyDown={onKeyDown}
            className="max-h-[40vh] min-h-[2.2rem] flex-1 resize-none overflow-y-auto bg-transparent py-[0.44rem] text-[0.95rem] leading-[1.4] text-foreground outline-none placeholder:text-muted-foreground disabled:opacity-60"
          />
          <div id="composer-actions" className="flex items-center gap-1">
            <button
              aria-label="Voice input"
              title={voice.title}
              disabled={voice.disabled}
              onClick={voice.onClick}
              className={cn(
                ROUND,
                "disabled:cursor-not-allowed disabled:opacity-35",
                voice.recording
                  ? "mic-recording bg-destructive text-white"
                  : "text-muted-foreground hover:bg-secondary hover:text-foreground",
              )}
            >
              <Mic size={18} />
            </button>
            {running && !initSelecting ? (
              <button
                aria-label="Stop"
                title="Stop (Esc)"
                onClick={cancel}
                className={cn(ROUND, "bg-destructive text-white hover:bg-danger-hover")}
              >
                <Square size={16} fill="currentColor" strokeWidth={0} />
              </button>
            ) : (
              <button
                aria-label="Send"
                title="Send"
                disabled={initSelecting ? !ready || selCount === 0 : !enabled}
                onClick={onSend}
                className={cn(
                  ROUND,
                  "bg-primary text-primary-foreground hover:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-35",
                )}
              >
                <ArrowUp size={18} />
              </button>
            )}
          </div>
        </div>
      </div>
      <SnippetBar />
    </div>
  );
}
