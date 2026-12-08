import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useComputerFacts } from "@/hooks/useComputerFacts";
import { computerTiles, type ComputerTile } from "@/lib/computers";
import { useChatStream, useDesktop } from "@/store";
import { useAgents } from "@/stores/agents";
import { useSidebar } from "@/stores/sidebar";
import { ComputerCard } from "./ComputerCard";

const INTRODUCTION_MS = 5000;
const SLIDE_MS = 300;

/** The chats whose computer already had its first showing, so opening one again starts minimized. */
const introduced = new Set<string>();

type View = "introduction" | "shown" | "full" | "closing" | "minimized";

const CARD_WIDTH = "w-[min(22rem,60cqw,max(10rem,calc((100cqh_-_8rem)_*_1.6)))]";
const FULL_WIDTH = "w-[min(100cqw,max(10rem,calc((100cqh_-_8rem)_*_1.6)))]";

const TAB_CLASS =
  "flex h-12 w-5 shrink-0 items-center justify-center rounded-l-md border border-r-0 border-border-strong bg-card text-muted-foreground shadow-md hover:border-primary/60 hover:text-foreground";

function ShownComputer({
  tile,
  project,
  view,
  onMinimize,
  onToggleFull,
}: {
  tile: ComputerTile;
  project?: string;
  view: View;
  onMinimize: () => void;
  onToggleFull: () => void;
}) {
  const { takeOver, deleteMachine } = useDesktop();
  const { resources, sandboxes } = useComputerFacts([tile.sessionId]);
  const full = view === "full";
  return (
    <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-end overflow-hidden py-2 pr-4 [container-type:size]">
      <div
        className={`pointer-events-auto flex max-h-full items-center transition-[width,transform] duration-300 ease-out starting:translate-x-full ${
          view === "closing" ? "translate-x-full" : ""
        } ${full ? FULL_WIDTH : CARD_WIDTH}`}
      >
        <button
          aria-label={`Minimize computer ${tile.agent.name}`}
          title={`Slide the computer of ${tile.agent.name} away`}
          onClick={onMinimize}
          className={TAB_CLASS}
        >
          <ChevronRight size={14} aria-hidden="true" />
        </button>
        <div className="max-h-full min-w-0 flex-1 overflow-y-auto rounded-lg shadow-md">
          <ComputerCard
            tile={tile}
            project={project}
            sandbox={sandboxes.has(tile.workspace)}
            resources={resources[tile.sessionId]}
            openLabel={`${full ? "Shrink" : "Expand"} computer ${tile.agent.name}`}
            onOpen={onToggleFull}
            onTakeOver={() => takeOver(tile.sessionId)}
            onDelete={() => deleteMachine(tile.sessionId)}
          />
        </div>
      </div>
    </div>
  );
}

function WatchedComputer({ tile, project }: { tile: ComputerTile; project?: string }) {
  const { sessionId } = tile;
  const [view, setView] = useState<View>(() => (introduced.has(sessionId) ? "minimized" : "introduction"));
  useEffect(() => {
    if (view !== "introduction") introduced.add(sessionId);
    if (view === "introduction") {
      const timer = setTimeout(() => setView("closing"), INTRODUCTION_MS);
      return () => clearTimeout(timer);
    }
    if (view === "closing") {
      const timer = setTimeout(() => setView("minimized"), SLIDE_MS);
      return () => clearTimeout(timer);
    }
  }, [view, sessionId]);

  if (view !== "minimized") {
    return (
      <ShownComputer
        tile={tile}
        project={project}
        view={view}
        onMinimize={() => setView("closing")}
        onToggleFull={() => setView(view === "full" ? "shown" : "full")}
      />
    );
  }
  return (
    <button
      aria-label={`Show computer ${tile.agent.name}`}
      title={`Show the computer of ${tile.agent.name} on ${tile.workspace}`}
      onClick={() => setView("shown")}
      className={`absolute right-0 top-1/2 z-10 -translate-y-1/2 ${TAB_CLASS}`}
    >
      <ChevronLeft size={14} aria-hidden="true" />
    </button>
  );
}

/**
 * The computer of the open chat, inside its transcript: the same tile the Computers view shows. It slides in
 * for a moment the first time, then minimizes to a tab on the right edge that brings it back. A click on the
 * tile fills the transcript with it and another click shrinks it, while the chevron on its left slides it away.
 */
export function ChatComputer() {
  const { sessionId, runningIds } = useDesktop();
  const { workspaceOf, agentOf, projects } = useSidebar();
  const { agents } = useAgents();
  const { transcripts } = useChatStream();
  const tile = computerTiles(workspaceOf, agentOf, agents, transcripts, runningIds).find(
    (computer) => computer.sessionId === sessionId,
  );
  if (!tile) return null;
  return <WatchedComputer key={tile.sessionId} tile={tile} project={projects[tile.sessionId]} />;
}
