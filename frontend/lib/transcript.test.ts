import { expect, test } from "bun:test";
import {
  autoApproves,
  backgroundNoteHeader,
  chatReducer,
  promptRef,
  delegationsFrom,
  chatOrigin,
  conversationParentId,
  delegationSessionId,
  followsBottom,
  initialChatState,
  pendingInput,
  subagentParentId,
  descendantIds,
  subagentsByParent,
  currentTodo,
  todoElapsedMs,
  todosDiffer,
  todosFrom,
  type ChatAction,
  type ChatState,
  type Delegation,
  type TodoItem,
  type TranscriptItem,
  visibleItems,
} from "./transcript";
import type { AgentEvent } from "./tauri";

const ev = (event: AgentEvent): { type: "event"; event: AgentEvent } => ({ type: "event", event });

function run(actions: Parameters<typeof chatReducer>[1][]): ChatState {
  return actions.reduce((state, action) => chatReducer(state, action), initialChatState);
}

function runAt(steps: [number, Parameters<typeof chatReducer>[1]][]): ChatState {
  return steps.reduce((state, [now, action]) => chatReducer(state, action, now), initialChatState);
}

test("the time stat is a running total across turns, paused while idle", () => {
  const running = runAt([[1000, { type: "userSend", text: "hi" }]]);
  expect(running.turnStartedAt).toBe(1000);
  const done = chatReducer(running, ev({ kind: "Done", exit_code: 0, stderr: "" }), 13000);
  expect(done.turnStartedAt).toBeNull();
  expect(done.elapsedMs).toBe(12000);
  const resumed = chatReducer(done, { type: "userSend", text: "more" }, 60000);
  expect(resumed.turnStartedAt).toBe(48000);
});

test("the Done after Cancelled keeps the cancelled turn's duration", () => {
  const s = runAt([
    [1000, { type: "userSend", text: "hi" }],
    [4000, ev({ kind: "Cancelled" })],
    [9000, ev({ kind: "Done", exit_code: 0, stderr: "" })],
  ]);
  expect(s.elapsedMs).toBe(3000);
});

test("the send after Cancelled resumes the clock from the paused duration", () => {
  const s = runAt([
    [1000, { type: "userSend", text: "hi" }],
    [31000, ev({ kind: "Cancelled" })],
    [35000, ev({ kind: "Done", exit_code: 0, stderr: "" })],
    [60000, { type: "userSend", text: "go on" }],
  ]);
  expect(s.turnStartedAt).toBe(30000);
});

test("RunStarted starts the clock and a follow-up mid-turn does not restart it", () => {
  const s = runAt([
    [2000, ev({ kind: "RunStarted" })],
    [5000, { type: "userSend", text: "also this" }],
  ]);
  expect(s.turnStartedAt).toBe(2000);
});

test("userSend adds a user bubble and starts the typing indicator", () => {
  const s = run([{ type: "userSend", text: "hi" }]);
  expect(s.items).toHaveLength(1);
  expect(s.items[0]).toMatchObject({ kind: "user", text: "hi" });
  expect(s.typing).toBe(true);
});

test("a next-step suggestion lasts until the user sends or dismisses it", () => {
  const suggested = run([ev({ kind: "NextStepSuggestion", text: "run the failing test" })]);
  expect(suggested.suggestion).toBe("run the failing test");
  expect(chatReducer(suggested, { type: "userSend", text: "next" }).suggestion).toBe("");
  expect(chatReducer(suggested, { type: "dismissSuggestion" }).suggestion).toBe("");
  expect(chatReducer(suggested, { type: "newChat" }).suggestion).toBe("");
  expect(chatReducer(suggested, ev({ kind: "NextStepSuggestion", text: "" })).suggestion).toBe("");
});

test("a streamed token replaces only the item it grows, so the rest skip their render", () => {
  const token = (content: string) => ev({ kind: "AssistantMessage", content, reasoning_content: null, tool_calls: [] });
  const before = run([
    { type: "userSend", text: "hi" },
    token("first answer"),
    ev({ kind: "Done", exit_code: 0, stderr: "" }),
    { type: "userSend", text: "more" },
    token("sec"),
  ]);
  const after = chatReducer(before, token("ond"));
  const growing = after.items.length - 1;
  expect(after.items[growing]).toMatchObject({ kind: "assistant", chunks: ["sec", "ond"] });
  expect(after.items[growing]).not.toBe(before.items[growing]);
  after.items.slice(0, growing).forEach((item, i) => expect(item).toBe(before.items[i]));
  expect(visibleItems(after.items)).toBe(after.items);
});

test("assistant content chunks accumulate into one bubble, then reset on tool call", () => {
  const s = run([
    { type: "userSend", text: "hi" },
    ev({ kind: "AssistantMessage", content: "Hel", reasoning_content: null, tool_calls: [] }),
    ev({ kind: "AssistantMessage", content: "lo", reasoning_content: null, tool_calls: [] }),
  ]);
  const assistant = s.items.filter((i) => i.kind === "assistant");
  expect(assistant).toHaveLength(1);
  expect(assistant[0]).toMatchObject({ chunks: ["Hel", "lo"] });
  const dotsPersistUntilTerminalEvent = s.typing;
  expect(dotsPersistUntilTerminalEvent).toBe(true);
});

test("distinct streamed assistant messages start new bubbles", () => {
  const s = run([
    { type: "userSend", text: "hi" },
    ev({
      kind: "AssistantMessage",
      content: "First ",
      reasoning_content: null,
      tool_calls: [],
      message_id: "m1",
    }),
    ev({
      kind: "AssistantMessage",
      content: "message.",
      reasoning_content: null,
      tool_calls: [],
      message_id: "m1",
    }),
    ev({
      kind: "AssistantMessage",
      content: "Second message.",
      reasoning_content: null,
      tool_calls: [],
      message_id: "m2",
    }),
  ]);
  const assistant = s.items.filter((i) => i.kind === "assistant");
  expect(assistant).toHaveLength(2);
  expect(assistant[0]).toMatchObject({ chunks: ["First ", "message."] });
  expect(assistant[1]).toMatchObject({ chunks: ["Second message."] });
});

test("streamed reasoning deltas accumulate into one block and keep the dots on", () => {
  const s = run([
    { type: "userSend", text: "think" },
    ev({ kind: "AssistantMessage", content: "", reasoning_content: "Let me ", tool_calls: [] }),
    ev({ kind: "AssistantMessage", content: "", reasoning_content: "think.", tool_calls: [] }),
  ]);
  const reasoning = s.items.filter((i) => i.kind === "reasoning");
  expect(reasoning).toHaveLength(1);
  if (reasoning[0]?.kind === "reasoning") {
    expect(reasoning[0].paragraphs).toEqual(["Let me ", "think."]);
  }
  expect(s.typing).toBe(true);
});

test("dots persist through reasoning then content and only stop on Done", () => {
  let s = run([
    { type: "userSend", text: "go" },
    ev({ kind: "AssistantMessage", content: "", reasoning_content: "reasoning", tool_calls: [] }),
    ev({ kind: "AssistantMessage", content: "answer", reasoning_content: null, tool_calls: [] }),
  ]);
  expect(s.typing).toBe(true);
  s = chatReducer(s, ev({ kind: "Done", exit_code: 0, stderr: "" }));
  expect(s.typing).toBe(false);
});

test("approval decision turns the working dots back on", () => {
  let s = run([
    { type: "userSend", text: "write" },
    ev({ kind: "ApprovalRequest", tool_name: "Write", tool_args: "{}", tool_call_id: "c1" }),
  ]);
  expect(s.typing).toBe(false);
  s = chatReducer(s, { type: "setApproval", callId: "c1", status: "approved" });
  expect(s.typing).toBe(true);
});

test("a running tool call resolves by tool_call_id", () => {
  const s = run([
    { type: "userSend", text: "write" },
    ev({
      kind: "AssistantMessage",
      content: "",
      reasoning_content: null,
      tool_calls: [{ id: "c1", name: "Write", args: '{"path":"a"}' }],
    }),
    ev({
      kind: "ToolResult",
      tool_call_id: "c1",
      content: '{"tool_name":"Write","data":{"output":"ok"},"success":true}',
    }),
  ]);
  const tool = s.items.find((i) => i.kind === "tool");
  expect(tool).toMatchObject({ callId: "c1", state: "done", output: "ok", skeleton: false });
  expect(s.currentAssistantId).toBeNull();
});

test("a TextToSpeech result with a tts wav path adds an inline audio item", () => {
  (globalThis as Record<string, unknown>).window = {
    __TAURI_INTERNALS__: { convertFileSrc: (p: string) => `asset://localhost/${p}` },
  };
  try {
    const s = run([
      { type: "userSend", text: "speak" },
      ev({
        kind: "AssistantMessage",
        content: "",
        reasoning_content: null,
        tool_calls: [{ id: "c1", name: "TextToSpeech", args: '{"text":"hi"}' }],
      }),
      ev({
        kind: "ToolResult",
        tool_call_id: "c1",
        content:
          '{"tool_name":"TextToSpeech","data":{"path":"/Users/x/.infer/tmp/media/tts/speech-20260102-150405-123.wav","text":"hi","duration_seconds":1.5},"success":true}',
      }),
    ]);
    const audio = s.items.find((i) => i.kind === "audio");
    expect(audio).toMatchObject({
      kind: "audio",
      filename: "speech-20260102-150405-123.wav",
      path: "/Users/x/.infer/tmp/media/tts/speech-20260102-150405-123.wav",
    });
    const other = run([
      ev({
        kind: "ToolResult",
        tool_call_id: "c2",
        content: '{"tool_name":"Write","data":{"path":"/Users/x/.infer/tmp/out.wav"},"success":true}',
      }),
    ]);
    expect(other.items.some((i) => i.kind === "audio")).toBe(false);
  } finally {
    delete (globalThis as Record<string, unknown>).window;
  }
});

test("a failed tool call retains its top-level error", () => {
  const s = run([
    { type: "userSend", text: "read" },
    ev({
      kind: "AssistantMessage",
      content: "",
      reasoning_content: null,
      tool_calls: [{ id: "c1", name: "Read", args: '{"file_path":"/outside/file"}' }],
    }),
    ev({
      kind: "ToolResult",
      tool_call_id: "c1",
      content: '{"tool_name":"Read","success":false,"error":"path is outside configured sandbox directories"}',
    }),
  ]);
  const tool = s.items.find((i) => i.kind === "tool");
  expect(tool).toMatchObject({
    callId: "c1",
    state: "failed",
    output: "path is outside configured sandbox directories",
  });
});

test("a mismatched tool_call_id attaches to the unresolved tool card instead of duplicating", () => {
  const s = run([
    { type: "userSend", text: "read" },
    ev({
      kind: "AssistantMessage",
      content: "",
      reasoning_content: null,
      tool_calls: [{ id: "c1", name: "Read", args: '{"file_path":"a"}' }],
    }),
    ev({
      kind: "ToolResult",
      tool_call_id: "",
      content: '{"tool_name":"Read","data":{"output":"file"},"success":true}',
    }),
  ]);
  const tools = s.items.filter((i) => i.kind === "tool");
  expect(tools).toHaveLength(1);
  expect(tools[0]).toMatchObject({ callId: "c1", state: "done", output: "file" });
});

test("Done expires pending approvals so their buttons go away", () => {
  const s = run([
    { type: "userSend", text: "capture" },
    ev({ kind: "ApprovalRequest", tool_name: "Bash", tool_args: "{}", tool_call_id: "c1" }),
    ev({ kind: "Done", exit_code: 0, stderr: "" }),
  ]);
  const approval = s.items.find((i) => i.kind === "approval");
  expect(approval).toMatchObject({ status: "expired" });
});

test("approval request then resolution flips status", () => {
  let s = run([ev({ kind: "ApprovalRequest", tool_name: "Write", tool_args: "{}", tool_call_id: "c9" })]);
  expect(s.items[0]).toMatchObject({ kind: "approval", status: "pending" });
  s = chatReducer(s, { type: "setApproval", callId: "c9", status: "approved" });
  expect(s.items[0]).toMatchObject({ kind: "approval", status: "approved" });
});

test("a duplicate setApproval is a no-op and cannot restart the dots", () => {
  let s = run([
    { type: "userSend", text: "write" },
    ev({ kind: "ApprovalRequest", tool_name: "Write", tool_args: "{}", tool_call_id: "c1" }),
    { type: "setApproval", callId: "c1", status: "approved" },
    ev({ kind: "Done", exit_code: 0, stderr: "" }),
  ]);
  expect(s.typing).toBe(false);
  const echoed = chatReducer(s, { type: "setApproval", callId: "c1", status: "approved" });
  expect(echoed).toBe(s);
});

const question = {
  header: "Lang",
  question: "Which language?",
  options: [{ label: "Go", description: "" }],
  multiSelect: false,
};

test("question request renders pending, answering restarts the dots, duplicates are no-ops", () => {
  let s = run([
    { type: "userSend", text: "ask" },
    ev({ kind: "UserQuestionRequest", tool_call_id: "q1", questions: [question] }),
  ]);
  expect(s.items[1]).toMatchObject({ kind: "question", status: "pending", callId: "q1" });
  expect(s.typing).toBe(false);
  const answers = [{ header: "Lang", question: "Which language?", selectedLabels: ["Go"] }];
  s = chatReducer(s, { type: "setQuestion", callId: "q1", answers });
  expect(s.items[1]).toMatchObject({ kind: "question", status: "answered", answers });
  expect(s.typing).toBe(true);
  expect(chatReducer(s, { type: "setQuestion", callId: "q1", answers })).toBe(s);
});

test("a pending question blocks the run like a pending approval", () => {
  const s = run([ev({ kind: "UserQuestionRequest", tool_call_id: "q1", questions: [question] })]);
  expect(pendingInput(s.items)).toBe("question");
  expect(pendingInput(chatReducer(s, { type: "setQuestion", callId: "q1", answers: null }).items)).toBeNull();
});

test("skipping a question and expiring it on run end", () => {
  let s = run([ev({ kind: "UserQuestionRequest", tool_call_id: "q1", questions: [question] })]);
  expect(chatReducer(s, { type: "setQuestion", callId: "q1", answers: null }).items[0]).toMatchObject({
    status: "skipped",
  });
  s = chatReducer(s, ev({ kind: "Done", exit_code: 0, stderr: "" }));
  expect(s.items[0]).toMatchObject({ kind: "question", status: "expired" });
});

test("a plan waits for its decision, records it once and expires on run end", () => {
  let s = run([
    { type: "userSend", text: "plan it" },
    ev({ kind: "PlanApprovalRequest", plan_id: "p1", plan: "## Changes" }),
  ]);
  expect(s.items[1]).toMatchObject({ kind: "plan", status: "pending", planId: "p1", plan: "## Changes" });
  expect(pendingInput(s.items)).toBe("plan");
  const decided = chatReducer(s, { type: "setPlan", planId: "p1", action: "accept_standard" });
  expect(decided.items[1]).toMatchObject({ kind: "plan", status: "accept_standard" });
  expect(pendingInput(decided.items)).toBeNull();
  expect(chatReducer(decided, { type: "setPlan", planId: "p1", action: "reject" })).toBe(decided);
  s = chatReducer(s, ev({ kind: "Done", exit_code: 0, stderr: "" }));
  expect(s.items[1]).toMatchObject({ kind: "plan", status: "expired" });
});

test("a plan decision whose reply lands after the run already ended still records it", () => {
  let s = run([
    { type: "userSend", text: "plan it" },
    ev({ kind: "PlanApprovalRequest", plan_id: "p1", plan: "## Changes" }),
    ev({ kind: "Done", exit_code: 0, stderr: "" }),
  ]);
  expect(s.items[1]).toMatchObject({ kind: "plan", status: "expired" });
  s = chatReducer(s, { type: "setPlan", planId: "p1", action: "reject" });
  expect(s.items[1]).toMatchObject({ kind: "plan", status: "reject" });
  expect(s.typing).toBe(false);
});

test("a plan card replaces the row of the call that submitted it, a reopened chat keeps the row", () => {
  const planCall = ev({
    kind: "AssistantMessage",
    content: "",
    reasoning_content: null,
    tool_calls: [{ id: "c1", name: "RequestPlanApproval", args: '{"title":"Ship"}' }],
  });
  const reopened = run([planCall]);
  expect(visibleItems(reopened.items)).toEqual(reopened.items);
  const live = chatReducer(reopened, ev({ kind: "PlanApprovalRequest", plan_id: "p1", plan: "## Changes" }));
  expect(live.items.find((i) => i.kind === "plan")).toMatchObject({ callId: "c1" });
  expect(visibleItems(live.items).map((i) => i.kind)).toEqual(["plan"]);
});

test("setApproval for an unknown callId leaves state untouched", () => {
  const s = run([{ type: "userSend", text: "write" }]);
  expect(chatReducer(s, { type: "setApproval", callId: "nope", status: "denied" })).toBe(s);
});

test("Done stops typing and finalizes running tools", () => {
  const s = run([
    { type: "userSend", text: "x" },
    ev({
      kind: "AssistantMessage",
      content: "",
      reasoning_content: null,
      tool_calls: [{ id: "c1", name: "ImageGeneration", args: "{}" }],
    }),
    ev({ kind: "Done", exit_code: 0, stderr: "" }),
  ]);
  const tool = s.items.find((i) => i.kind === "tool");
  expect(tool).toMatchObject({ state: "done", skeleton: false });
  expect(s.typing).toBe(false);
});

test("a cancelled tool call stays cancelled when the run ends", () => {
  const s = run([
    { type: "userSend", text: "x" },
    ev({
      kind: "AssistantMessage",
      content: "",
      reasoning_content: null,
      tool_calls: [
        { id: "c1", name: "Bash", args: "{}" },
        { id: "c2", name: "ImageGeneration", args: "{}" },
      ],
    }),
    ev({ kind: "ToolCancelled", tool_call_id: "c2" }),
    ev({ kind: "ToolCancelled", tool_call_id: "unknown" }),
    ev({ kind: "Done", exit_code: 0, stderr: "" }),
  ]);
  const tools = s.items.filter((i) => i.kind === "tool");
  expect(tools).toHaveLength(2);
  expect(tools[0]).toMatchObject({ callId: "c1", state: "done" });
  expect(tools[1]).toMatchObject({ callId: "c2", state: "cancelled", skeleton: false });
});

test("a cancelled activity for a call finalized by an earlier run marks it cancelled", () => {
  const s = run([
    { type: "userSend", text: "x" },
    ev({
      kind: "AssistantMessage",
      content: "",
      reasoning_content: null,
      tool_calls: [{ id: "c1", name: "Write", args: "{}" }],
    }),
    ev({ kind: "Done", exit_code: 0, stderr: "" }),
    { type: "userSend", text: "y" },
    ev({ kind: "ToolCancelled", tool_call_id: "c1" }),
  ]);
  expect(s.items.find((i) => i.kind === "tool")).toMatchObject({ state: "cancelled" });
});

test("a conversation optimization lands as an info line with both counts", () => {
  const s = run([
    { type: "userSend", text: "x" },
    ev({ kind: "ConversationOptimized", message: "Conversation optimized", original_count: 40, optimized_count: 12 }),
    ev({ kind: "AssistantMessage", content: "hi", reasoning_content: null, tool_calls: [] }),
  ]);
  expect(s.items.map((i) => i.kind)).toEqual(["user", "info", "assistant"]);
  expect(s.items[1]).toMatchObject({ kind: "info", text: "Conversation optimized - 40 to 12 messages" });
  expect(new Set(s.items.map((i) => i.id)).size).toBe(3);
});

test("stopping a run marks a tool call still waiting for its result cancelled, not done", () => {
  const s = run([
    { type: "userSend", text: "x" },
    ev({
      kind: "AssistantMessage",
      content: "",
      reasoning_content: null,
      tool_calls: [
        { id: "c1", name: "Read", args: "{}" },
        { id: "c2", name: "Write", args: "{}" },
      ],
    }),
    ev({ kind: "ToolResult", tool_call_id: "c1", content: "ok" }),
    ev({ kind: "ApprovalRequest", tool_name: "Write", tool_args: "{}", tool_call_id: "c2" }),
    ev({ kind: "Cancelled" }),
    ev({ kind: "Done", exit_code: 0, stderr: "" }),
  ]);
  expect(s.items.filter((i) => i.kind === "tool").map((i) => i.kind === "tool" && i.state)).toEqual([
    "done",
    "cancelled",
  ]);
  expect(s.items.find((i) => i.kind === "approval")).toMatchObject({ status: "expired" });
});

test("max_turns_reached is rendered as a recoverable message", () => {
  const s = run([ev({ kind: "AgentError", message: "max_turns_reached" })]);
  expect(s.items[0]).toMatchObject({
    kind: "error",
    text: 'Turn limit reached. Send a message (e.g. "continue") to keep going.',
  });
});

test("AgentError before ApprovalRequest puts approval before the error", () => {
  const s = run([
    { type: "userSend", text: "write" },
    ev({
      kind: "AssistantMessage",
      content: "",
      reasoning_content: null,
      tool_calls: [{ id: "c1", name: "Write", args: '{"path":"a"}' }],
    }),
    ev({ kind: "AgentError", message: "something went wrong" }),
    ev({
      kind: "ApprovalRequest",
      tool_name: "Write",
      tool_args: '{"path":"a"}',
      tool_call_id: "c1",
    }),
  ]);
  expect(s.items.map((i) => i.kind)).toEqual(["user", "tool", "approval", "error"]);
});

test("ApprovalRequest before AgentError keeps the natural order", () => {
  const s = run([
    { type: "userSend", text: "write" },
    ev({
      kind: "AssistantMessage",
      content: "",
      reasoning_content: null,
      tool_calls: [{ id: "c1", name: "Write", args: '{"path":"a"}' }],
    }),
    ev({
      kind: "ApprovalRequest",
      tool_name: "Write",
      tool_args: '{"path":"a"}',
      tool_call_id: "c1",
    }),
    ev({ kind: "AgentError", message: "something went wrong" }),
  ]);
  expect(s.items.map((i) => i.kind)).toEqual(["user", "tool", "approval", "error"]);
});

test("approval record renders above its tool card once the result arrives", () => {
  const actions = (assistantFirst: boolean): ChatAction[] => [
    { type: "userSend", text: "write" },
    ...(assistantFirst
      ? [
          ev({
            kind: "AssistantMessage",
            content: "",
            reasoning_content: null,
            tool_calls: [{ id: "c1", name: "Write", args: '{"path":"a"}' }],
          }),
          ev({ kind: "ApprovalRequest", tool_name: "Write", tool_args: '{"path":"a"}', tool_call_id: "c1" }),
        ]
      : [ev({ kind: "ApprovalRequest", tool_name: "Write", tool_args: '{"path":"a"}', tool_call_id: "c1" })]),
    { type: "setApproval", callId: "c1", status: "approved" },
    ...(assistantFirst
      ? []
      : [
          ev({
            kind: "AssistantMessage",
            content: "",
            reasoning_content: null,
            tool_calls: [{ id: "c1", name: "Write", args: '{"path":"a"}' }],
          }),
        ]),
    ev({ kind: "ToolResult", tool_call_id: "c1", content: '{"tool_name":"Write","success":false,"error":"nope"}' }),
  ];
  for (const assistantFirst of [false, true]) {
    const s = run(actions(assistantFirst));
    expect(s.items.map((i) => i.kind)).toEqual(["user", "approval", "tool"]);
    expect(s.items[1]).toMatchObject({ status: "approved", toolName: "Write" });
    expect(s.items[2]).toMatchObject({ callId: "c1", state: "failed" });
  }
});

test("loadHistory rebuilds user/assistant/tool items from the thread's snapshot", () => {
  const messages = [
    { id: "1", role: "user", content: "hello" },
    {
      id: "2",
      role: "assistant",
      content: "hi there",
      toolCalls: [{ id: "c1", type: "function", function: { name: "Read", arguments: '{"file_path":"/tmp/x"}' } }],
    },
    {
      id: "3",
      role: "tool",
      toolCallId: "c1",
      content: "Read(file_path=/tmp/x)\n\u251c\u2500\u2500 Status: \u2713 Success",
    },
    { id: "4", role: "assistant", content: "done" },
  ];
  const s = chatReducer(initialChatState, { type: "loadHistory", messages });
  expect(s.items.map((i) => i.kind)).toEqual(["user", "assistant", "tool", "assistant"]);
  expect(s.items[2]).toMatchObject({
    kind: "tool",
    callId: "c1",
    name: "Read",
    args: '{"file_path":"/tmp/x"}',
    state: "done",
  });
  expect(s.items[2]).toMatchObject({ output: expect.stringContaining("Success") });
});

test("loadHistory keeps the usage the daemon sent and counts the tool rows it rebuilds", () => {
  const withUsage = chatReducer(
    initialChatState,
    ev({
      kind: "TokenUsage",
      input: 4821,
      output: 310,
      cached_read: 3100,
      total_tool_calls: 0,
      last_input: 4821,
      context_window: 128000,
      cost: 0.04,
    }),
  );
  const messages = [
    { id: "1", role: "user", content: "hello" },
    {
      id: "2",
      role: "assistant",
      content: "",
      toolCalls: [
        { id: "c1", type: "function", function: { name: "Read", arguments: "{}" } },
        { id: "c2", type: "function", function: { name: "Bash", arguments: "{}" } },
      ],
    },
  ];
  const s = chatReducer(withUsage, { type: "loadHistory", messages });
  expect(s.usage).toMatchObject({ input: 4821, output: 310, cached_read: 3100, total_tool_calls: 2, cost: 0.04 });
});

test("loadHistory keeps an error the thread reported before its history arrived", () => {
  const errored = chatReducer(initialChatState, ev({ kind: "AgentError", message: "history stayed on workspace k8s" }));
  const s = chatReducer(errored, { type: "loadHistory", messages: [{ id: "1", role: "user", content: "hello" }] });
  expect(s.items.map((i) => i.kind)).toEqual(["user", "error"]);
});

test("loadHistory skips system-reminder user messages and keeps task results", () => {
  const messages = [
    { id: "1", role: "user", content: "<system-reminder>\ninjected context\n</system-reminder>" },
    { id: "2", role: "user", content: "[A2A Task Completed: t1]\n\nok" },
    { id: "3", role: "user", content: "hello" },
  ];
  const s = chatReducer(initialChatState, { type: "loadHistory", messages });
  expect(s.items.map((i) => i.kind)).toEqual(["task_result", "user"]);
});

test("loadHistory marks a tool failed when its message carries error", () => {
  const messages = [
    {
      id: "2",
      role: "assistant",
      content: "",
      toolCalls: [{ id: "c1", type: "function", function: { name: "Bash", arguments: '{"command":"false"}' } }],
    },
    { id: "3", role: "tool", toolCallId: "c1", content: "Bash(command=false)", error: "exit status 1" },
  ];
  const s = chatReducer(initialChatState, { type: "loadHistory", messages });
  expect(s.items[0]).toMatchObject({ kind: "tool", name: "Bash", state: "failed", output: "exit status 1" });
});

test("loadHistory keeps an orphan tool message as a bare tool row", () => {
  const messages = [{ id: "3", role: "tool", toolCallId: "zzz", content: "Performed read" }];
  const s = chatReducer(initialChatState, { type: "loadHistory", messages });
  expect(s.items[0]).toMatchObject({ kind: "tool", callId: null, name: "tool", args: "Performed read", state: "done" });
});

// Older CLIs do not project tool_execution; that path must keep working.

test("loadHistory recovers audio players from pretty-printed v2 tool results", () => {
  (globalThis as Record<string, unknown>).window = {
    __TAURI_INTERNALS__: { convertFileSrc: (p: string) => `asset://localhost/${p}` },
  };
  try {
    const content =
      "TextToSpeech(text=hi)\n╰── Result:\n    Speech saved to /Users/me/.infer/tmp/media/tts/speech-1.wav (1.0s of audio)";
    const s = chatReducer(initialChatState, {
      type: "loadHistory",
      messages: [{ id: "1", role: "tool", toolCallId: "zzz", content }],
    });
    expect(s.items.map((i) => i.kind)).toEqual(["tool", "audio"]);
    expect(s.items[1]).toMatchObject({
      kind: "audio",
      filename: "speech-1.wav",
      path: "/Users/me/.infer/tmp/media/tts/speech-1.wav",
    });
  } finally {
    delete (globalThis as Record<string, unknown>).window;
  }
});

test("computer-use tool call renders through the generic tool path", () => {
  const s = run([
    { type: "userSend", text: "click it" },
    ev({
      kind: "AssistantMessage",
      content: "",
      reasoning_content: null,
      tool_calls: [{ id: "c1", name: "Computer", args: '{"action":"click","x":100,"y":200}' }],
    }),
    ev({
      kind: "ToolResult",
      tool_call_id: "c1",
      content: '{"tool_name":"Computer","data":{"output":"clicked"},"success":true}',
    }),
  ]);
  const tool = s.items.find((i) => i.kind === "tool");
  expect(tool).toMatchObject({ callId: "c1", name: "Computer", state: "done", output: "clicked" });
});

test("computer-use pause and resume toggle the paused flag", () => {
  let s = run([{ type: "userSend", text: "go" }, ev({ kind: "ComputerUsePaused" })]);
  expect(s.paused).toBe(true);
  s = chatReducer(s, ev({ kind: "ComputerUseResumed" }));
  expect(s.paused).toBe(false);
  s = chatReducer(s, ev({ kind: "ComputerUsePaused" }));
  s = chatReducer(s, ev({ kind: "Done", exit_code: 0, stderr: "" }));
  expect(s.paused).toBe(false);
});

const toolItem = (name: string, args: string, state: "running" | "done" | "failed" = "running"): TranscriptItem => ({
  kind: "tool",
  id: "1",
  callId: "c1",
  name,
  args,
  output: null,
  state,
  skeleton: false,
});

test("delegationsFrom expands a running Agent tasks array into subagent rows", () => {
  const args = JSON.stringify({
    tasks: [
      { description: "map the repo", label: "repo-overview" },
      { description: "a very long description that should be truncated because it exceeds the label limit" },
    ],
  });
  const d = delegationsFrom([toolItem("Agent", args)]);
  expect(d).toHaveLength(2);
  expect(d[0]).toMatchObject({ label: "repo-overview", kind: "subagent" });
  expect(d[1].kind).toBe("subagent");
  expect(d[1].label.endsWith("…")).toBe(true);
});

test("delegationsFrom handles single-task Agent args and malformed args", () => {
  expect(delegationsFrom([toolItem("Agent", '{"description":"one task"}')])).toMatchObject([
    { label: "one task", kind: "subagent" },
  ]);
  expect(delegationsFrom([toolItem("Agent", "not json")])).toMatchObject([{ label: "agent", kind: "subagent" }]);
});

test("delegationsFrom maps A2A tool calls to a2a rows", () => {
  expect(delegationsFrom([toolItem("A2A_QueryAgent", '{"agent":"docs-agent"}')])).toMatchObject([
    { label: "docs-agent", kind: "a2a" },
  ]);
  expect(delegationsFrom([toolItem("A2A_SubmitTask", "{}")])).toMatchObject([{ label: "SubmitTask", kind: "a2a" }]);
});

test("delegationsFrom ignores finished delegations and unrelated tools", () => {
  expect(delegationsFrom([toolItem("Agent", '{"tasks":[{"label":"x"}]}', "done")])).toHaveLength(0);
  expect(delegationsFrom([toolItem("Read", '{"path":"a"}')])).toHaveLength(0);
});

test("subagentParentId extracts the orchestrator id from subagent session ids", () => {
  expect(subagentParentId("subagent-28f1b14b-7b10-4950-9487-8c0e10bf4917-464d7ff2-5da8-4d97-bedb-a3c86e78daff")).toBe(
    "28f1b14b-7b10-4950-9487-8c0e10bf4917",
  );
  expect(subagentParentId("28f1b14b-7b10-4950-9487-8c0e10bf4917")).toBeNull();
  expect(subagentParentId("subagent-not-a-uuid")).toBeNull();
});

test("subagentsByParent groups each listed orchestrator's subagent chats under it", () => {
  const parent = "28f1b14b-7b10-4950-9487-8c0e10bf4917";
  const gone = "9a0e7c1d-1111-4222-8333-444455556666";
  const conversations = [
    { id: "child-a", parent_session_id: parent },
    { id: parent, parent_session_id: "" },
    { id: "other-chat", parent_session_id: null },
    { id: "child-b", parent_session_id: parent },
    { id: "orphan", parent_session_id: gone },
    { id: `subagent-${parent}-464d7ff2-5da8-4d97-bedb-a3c86e78daff` },
  ];
  expect(subagentsByParent(conversations)).toEqual({ [parent]: [0, 3] });
});

test("descendantIds lists a chat's subagent chats and theirs, deepest first", () => {
  const conversations = [
    { id: "lead", parent_session_id: "" },
    { id: "worker", parent_session_id: "lead" },
    { id: "helper", parent_session_id: "worker" },
    { id: "reviewer", parent_session_id: "lead" },
    { id: "other", parent_session_id: null },
  ];
  expect(descendantIds(conversations, "lead")).toEqual(["helper", "worker", "reviewer"]);
  expect(descendantIds(conversations, "worker")).toEqual(["helper"]);
  expect(descendantIds(conversations, "other")).toEqual([]);
});

test("descendantIds stops at a parent cycle", () => {
  const conversations = [
    { id: "a", parent_session_id: "b" },
    { id: "b", parent_session_id: "a" },
  ];
  expect(descendantIds(conversations, "a")).toEqual(["b"]);
});

test("conversationParentId reads an empty parent_session_id as no parent", () => {
  expect(conversationParentId({ parent_session_id: "p1" })).toBe("p1");
  expect(conversationParentId({ parent_session_id: "" })).toBeNull();
  expect(conversationParentId({ parent_session_id: null })).toBeNull();
  expect(conversationParentId({})).toBeNull();
});

test("chatOrigin tells who started a chat", () => {
  const conversations = [
    { id: "researcher-chat", title: "Can you send a message to the tester agent?" },
    { id: "gone-chat-id", title: null },
  ];
  const cases: [Parameters<typeof chatOrigin>[0], string][] = [
    [
      { id: "s1", title: "Survey the fixtures", parent_session_id: "researcher-chat", label: "survey" },
      "Survey the fixtures - invoked by orchestrator: Can you send a message to the tester agent? as survey",
    ],
    [
      { id: "s2", title: "Unlabelled", parent_session_id: "unlisted-parent" },
      "Unlabelled - invoked by orchestrator: unlis",
    ],
    [
      { id: "p1", title: "test example.org", sent_by: "researcher-chat" },
      "test example.org - sent by Can you send a message to the tester agent?",
    ],
    [{ id: "h1", title: null }, "h1 - invoked by human"],
  ];
  for (const [conv, want] of cases) expect(chatOrigin(conv, conversations)).toBe(want);
});

test("todosFrom returns the latest TodoWrite list with sane status defaults", () => {
  const first = toolItem("TodoWrite", JSON.stringify({ todos: [{ content: "a", status: "completed" }] }));
  const second = toolItem(
    "TodoWrite",
    JSON.stringify({ todos: [{ id: "1", content: "b", status: "in_progress" }, { content: "c" }] }),
  );
  expect(todosFrom([first, second])).toEqual([
    { id: "1", content: "b", status: "in_progress" },
    { content: "c", status: "pending" },
  ]);
  expect(todosFrom([first, toolItem("TodoWrite", "not json")])).toEqual([{ content: "a", status: "completed" }]);
  expect(todosFrom([toolItem("TodoWrite", '{"todos":"nope"}')])).toEqual([]);
  expect(todosFrom([toolItem("TodoWrite", '{"todos":[{"status":"completed"}]}')])).toEqual([]);
  expect(todosFrom([toolItem("Read", "{}")])).toEqual([]);
  expect(todosFrom([])).toEqual([]);
});

test("todosDiffer compares content and status in order", () => {
  const a: TodoItem[] = [{ content: "a", status: "pending" }];
  expect(todosDiffer(a, a)).toBe(false);
  expect(todosDiffer(a, [{ content: "a", status: "completed" }])).toBe(true);
  expect(todosDiffer(a, [{ content: "b", status: "pending" }])).toBe(true);
  expect(todosDiffer(a, [])).toBe(true);
  expect(todosDiffer([], [])).toBe(false);
  expect(
    todosDiffer(a, [
      { content: "a", status: "pending" },
      { content: "b", status: "pending" },
    ]),
  ).toBe(true);
});

test("todosFrom survives a history reload of the last TodoWrite call", () => {
  const args = JSON.stringify({ todos: [{ content: "ship it", status: "in_progress" }] });
  const messages = [
    { id: "1", role: "user", content: "make a plan" },
    {
      id: "2",
      role: "assistant",
      content: "",
      toolCalls: [{ id: "t1", type: "function", function: { name: "TodoWrite", arguments: args } }],
    },
    { id: "3", role: "tool", toolCallId: "t1", content: "Todos updated" },
  ];
  const reloaded = chatReducer(initialChatState, { type: "loadHistory", messages });
  expect(todosFrom(reloaded.items)).toEqual(todosFrom([toolItem("TodoWrite", args)]));
});

test("TokenUsage keeps the CLI's session totals per conversation and resets on newChat", () => {
  const usage = (input: number, output: number) =>
    ev({
      kind: "TokenUsage",
      input,
      output,
      cached_read: 1,
      total_tool_calls: 1,
      last_input: input,
      context_window: 128000,
      cost: input / 1000,
    });
  const a = run([usage(10, 5), usage(11, 6)]);
  const b = run([usage(100, 50)]);
  expect(a.usage).toEqual({
    input: 11,
    output: 6,
    cached_read: 1,
    total_tool_calls: 1,
    last_input: 11,
    context_window: 128000,
    cost: 0.011,
  });
  expect(b.usage).toEqual({
    input: 100,
    output: 50,
    cached_read: 1,
    total_tool_calls: 1,
    last_input: 100,
    context_window: 128000,
    cost: 0.1,
  });
  expect(chatReducer(a, { type: "newChat" }).usage).toEqual(initialChatState.usage);
});

test("tool calls climb live while the run streams; RUN_FINISHED overwrites with the total", () => {
  const s = run([
    ev({
      kind: "AssistantMessage",
      content: "",
      reasoning_content: null,
      tool_calls: [{ id: "c1", name: "Bash", args: "{}" }],
      message_id: "m1",
    }),
    ev({ kind: "ToolResult", content: "ok", tool_call_id: "c1" }),
    ev({
      kind: "AssistantMessage",
      content: "",
      reasoning_content: null,
      tool_calls: [{ id: "c2", name: "Read", args: "{}" }],
      message_id: "m1",
    }),
  ]);
  expect(s.usage.total_tool_calls).toBe(2);
  const midRun = chatReducer(
    s,
    ev({
      kind: "TokenUsage",
      input: 10,
      output: 5,
      cached_read: 0,
      total_tool_calls: 0,
      last_input: 10,
      context_window: 0,
      cost: 0,
    }),
  );
  expect(midRun.usage.total_tool_calls).toBe(2);
  expect(midRun.usage.input).toBe(10);
  expect(
    chatReducer(s, {
      type: "event",
      event: {
        kind: "TokenUsage",
        input: 10,
        output: 5,
        cached_read: 0,
        total_tool_calls: 7,
        last_input: 10,
        context_window: 128000,
        cost: 0.01,
      },
    }).usage.total_tool_calls,
  ).toBe(7);
});

test("an uncorrelated tool result counts as a tool call", () => {
  const result = JSON.stringify({ tool_name: "Read", success: true });
  const s = run([ev({ kind: "ToolResult", content: result, tool_call_id: "gone" })]);
  expect(s.usage.total_tool_calls).toBe(1);
});

test("a background note lands as its own task_result item and ends the open assistant bubble", () => {
  const note = "[A2A Task Completed: delay]\n\nslow done";
  const s = run([
    ev({ kind: "AssistantMessage", content: "submitted", reasoning_content: null, tool_calls: [], message_id: "m1" }),
    ev({ kind: "BackgroundNote", content: note }),
    ev({ kind: "AssistantMessage", content: "it finished", reasoning_content: null, tool_calls: [], message_id: "m1" }),
  ]);
  expect(s.items.map((i) => i.kind)).toEqual(["assistant", "task_result", "assistant"]);
  expect(s.items[1]).toMatchObject({ kind: "task_result", text: note });
  expect(backgroundNoteHeader(note)).toEqual({ kind: "A2A Task", status: "completed", failed: false, label: "delay" });
  expect(backgroundNoteHeader("[Background Shell Failed: build]\n\nexit 1")?.failed).toBe(true);
  expect(backgroundNoteHeader("plain text")).toBeNull();
});

test("a stored subagent's completed and closed notes load as task_result cards, not user bubbles", () => {
  const completed = "[Subagent Completed: support-meta]\n\nTools: 39 succeeded\n\nthe report";
  const closed = "[Subagent Closed: support-meta]\n\nclosed after 5m0s of inactivity\n\nthe report";
  const s = chatReducer(initialChatState, {
    type: "loadHistory",
    messages: [
      { id: "1", role: "user", content: completed },
      { id: "2", role: "user", content: closed },
    ],
  });
  expect(s.items.map((i) => i.kind)).toEqual(["task_result", "task_result"]);
  expect(backgroundNoteHeader(completed)).toEqual({
    kind: "Subagent",
    status: "completed",
    failed: false,
    label: "support-meta",
  });
  expect(backgroundNoteHeader(closed)).toEqual({
    kind: "Subagent",
    status: "closed",
    failed: false,
    label: "support-meta",
  });
});

test("an agent team's notes load and land as task_result cards, not user bubbles", () => {
  const message = '[Message from explore]\n\nfound it\n\nReply with Agent(to: "explore", message: "...").';
  const bounced = "[Message to scout not delivered: no teammate is named scout. Your team: lead, explore]";
  const limit = "[Team message limit reached]\n\nYour teammates used all 100 team messages.";
  const loaded = chatReducer(initialChatState, {
    type: "loadHistory",
    messages: [message, bounced, limit].map((content, i) => ({ id: String(i), role: "user", content })),
  });
  const live = [message, bounced, limit].reduce(
    (s, content) => chatReducer(s, { type: "event", event: { kind: "BackgroundNote", content } }),
    initialChatState,
  );

  expect(loaded.items.map((i) => i.kind)).toEqual(["task_result", "task_result", "task_result"]);
  expect(live.items.map((i) => i.kind)).toEqual(["task_result", "task_result", "task_result"]);
  expect(backgroundNoteHeader(message)).toEqual({ kind: "Message", status: "from", failed: false, label: "explore" });
  expect(backgroundNoteHeader(bounced)).toEqual({
    kind: "Message to scout",
    status: "not delivered",
    failed: true,
    label: "no teammate is named scout. Your team: lead, explore",
  });
  expect(backgroundNoteHeader(limit)).toEqual({
    kind: "Team message limit",
    status: "reached",
    failed: true,
    label: "",
  });
});

test("background_tasks snapshot feeds delegations and clears on Done", () => {
  const jobs = [
    {
      id: "t1",
      kind: "a2a",
      label: "t1",
      description: "delay 15s",
      detail: "http://localhost:8081",
      status: "running",
    },
    { id: "s1", kind: "shell", label: "build", description: "", detail: "", status: "completed" },
  ];
  const s = run([ev({ kind: "BackgroundTasks", running: 1, jobs })]);
  expect(delegationsFrom(s.items, s.backgroundJobs)).toEqual([{ id: "job:t1", label: "delay 15s", kind: "a2a" }]);
  const done = chatReducer(s, ev({ kind: "Done", exit_code: 0, stderr: "" }));
  expect(done.backgroundJobs).toEqual([]);
});

test("the CLI's todos state carries the stamped list, also while a wait pauses the item in progress", () => {
  const todos = [
    { id: "1", content: "stabilise", status: "completed", elapsed_ms: 5000 },
    { id: "2", content: "grade", status: "in_progress", elapsed_ms: 90_000 },
    { content: "" },
  ];
  const s = run([ev({ kind: "Todos", todos })]);
  expect(s.todos).toEqual([
    { id: "1", content: "stabilise", status: "completed", elapsed_ms: 5000 },
    { id: "2", content: "grade", status: "in_progress", elapsed_ms: 90_000 },
  ]);
  expect(todoElapsedMs(s.todos![1], Date.now())).toBe(90_000);
});

test("a persisted background note reloads as a task_result, not a user bubble", () => {
  const s = run([
    { type: "loadHistory", messages: [{ id: "1", role: "user", content: "[A2A Task Completed: x]\n\nok" }] },
  ]);
  expect(s.items.map((i) => i.kind)).toEqual(["task_result"]);
});

test("agent_status tracks agents still starting and drops them once ready", () => {
  const s = run([
    ev({
      kind: "AgentStatus",
      name: "browser-agent",
      state: "PullingImage",
      message: "Pulling image",
      done: 3,
      total: 10,
    }),
    ev({ kind: "AgentStatus", name: "mock-agent", state: "Ready", message: "Ready", done: 0, total: 0 }),
  ]);
  expect(s.agentStartup).toEqual({ "browser-agent": { message: "Pulling image", done: 3, total: 10 } });
  const ready = chatReducer(
    s,
    ev({ kind: "AgentStatus", name: "browser-agent", state: "Ready", message: "Ready", done: 0, total: 0 }),
  );
  expect(ready.agentStartup).toEqual({});
});

test("an agent recording collects its area and input until it stops or the process exits", () => {
  const area = { x: 100, y: 100, width: 400, height: 300, frame_width: 1024, frame_height: 640 };
  const click = { kind: "click" as const, t: 0.5, button: "left", x: 640, y: 380 };
  let s = run([
    ev({ kind: "RecordingStarted", path: "/tmp/r.mp4", area }),
    ev({ kind: "RecordingInput", input: click }),
  ]);
  expect(s.recording).toEqual({ area, path: "/tmp/r.mp4", inputs: [click] });
  expect(chatReducer(s, ev({ kind: "RecordingStopped" })).recording).toBeUndefined();
  s = chatReducer(s, ev({ kind: "Done", exit_code: 0, stderr: "" }));
  expect(s.recording).toBeUndefined();
  expect(chatReducer(s, ev({ kind: "RecordingInput", input: click })).recording).toBeUndefined();
});

test("the transcript keeps following the bottom until the user scrolls up", () => {
  expect(followsBottom(true, false, false)).toBe(true);
  expect(followsBottom(true, true, false)).toBe(false);
  expect(followsBottom(false, false, false)).toBe(false);
  expect(followsBottom(false, false, true)).toBe(true);
  expect(followsBottom(false, true, true)).toBe(true);
});

test("auto mode approves tool calls but leaves sandbox access to the user", () => {
  expect(autoApproves("Write")).toBe(true);
  expect(autoApproves("Computer")).toBe(true);
  expect(autoApproves("SandboxAccess")).toBe(false);
});

test("delegationSessionId resolves a subagent row to its child session", () => {
  const parent = "11111111-1111-4111-8111-111111111111";
  const child = (n: string, title?: string) => ({ id: `child-${n}`, title, parent_session_id: parent });
  const row: Delegation = { id: "c1:0", label: "write docs", kind: "subagent" };
  expect(delegationSessionId(parent, row, [{ id: parent, parent_session_id: "" }, child("a")])).toBe("child-a");
  const two = [child("a", "fix tests"), child("b", "write docs"), { id: "elsewhere", title: "write docs" }];
  expect(delegationSessionId(parent, row, two)).toBe("child-b");
  expect(delegationSessionId(parent, { ...row, label: "other" }, two)).toBeNull();
  const cuts = [
    child("a", "Write a long poem (at least 12 stanzas / 48"),
    child("b", "Write a short poem (4-8 lines) about dawn breaking over"),
  ];
  const long = { ...row, label: "Write a long poem (at least 12 stanzas / 48 line…" };
  const short = { ...row, label: "Write a short poem (4-8 lines) about dawn breaki…" };
  expect(delegationSessionId(parent, long, cuts)).toBe("child-a");
  expect(delegationSessionId(parent, short, cuts)).toBe("child-b");
  expect(delegationSessionId(parent, { ...row, kind: "a2a" }, two)).toBeNull();
});

test("a user message from another client renders; the desktop's own echo is deduped", () => {
  const s = run([{ type: "userSend", text: "Hi" }, ev({ kind: "UserMessage", content: "Hi" })]);
  expect(s.items.map((i) => i.kind)).toEqual(["user"]);
  const t = chatReducer(s, ev({ kind: "UserMessage", content: "Not much" }));
  expect(t.items.map((i) => (i.kind === "user" ? i.text : i.kind))).toEqual(["Hi", "Not much"]);
});

test("a todo shows the time the CLI stamped on it, counting on while it is in progress", () => {
  const args = JSON.stringify({ todos: [{ id: "1", content: "cut", status: "in_progress", elapsed_ms: 999999 }] });
  const stamped = {
    todos: [
      { id: "0", content: "plan", status: "completed", elapsed_ms: 61000 },
      { id: "1", content: "cut", status: "in_progress", started_at: "2026-11-11T10:00:00Z", elapsed_ms: 2000 },
      { id: "2", content: "export", status: "pending" },
    ],
    total_tasks: 3,
  };
  const answered = (output: string | null) => ({ ...toolItem("TodoWrite", args, "done"), output }) as TranscriptItem;
  const [plan, cut, exported] = todosFrom([answered(JSON.stringify(stamped))]);
  const now = Date.parse("2026-11-11T10:00:05Z");
  expect(todoElapsedMs(plan, now)).toBe(61000);
  expect(todoElapsedMs(cut, now)).toBe(7000);
  expect(todoElapsedMs(exported, now)).toBeNull();
  expect(cut.id).toBe("1");

  expect(todosFrom([answered(null)])).toHaveLength(1);
  expect(todosFrom([answered("Todo list updated")])).toHaveLength(1);
});

test("the todo shown while the list is folded is the one in progress, else the next one", () => {
  const todo = (content: string, status: "pending" | "in_progress" | "completed") => ({ content, status });
  expect(currentTodo([todo("a", "completed"), todo("b", "pending"), todo("c", "in_progress")])?.content).toBe("c");
  expect(currentTodo([todo("a", "completed"), todo("b", "pending")])?.content).toBe("b");
  expect(currentTodo([todo("a", "completed")])).toBeNull();
});

test("a prompt is named by its text and how many times it was sent from there on", () => {
  const s = run([
    { type: "userSend", text: "again" },
    ev({ kind: "AssistantMessage", content: "first reply", reasoning_content: null, tool_calls: [] }),
    ev({ kind: "Done", exit_code: 0, stderr: "" }),
    { type: "userSend", text: "other" },
    ev({ kind: "Done", exit_code: 0, stderr: "" }),
    { type: "userSend", text: "again" },
  ]);
  const prompts = s.items.filter((item) => item.kind === "user");
  expect(promptRef(s.items, prompts[0].id)).toEqual({ text: "again", occurrence: 2 });
  expect(promptRef(s.items, prompts[1].id)).toEqual({ text: "other", occurrence: 1 });
  expect(promptRef(s.items, prompts[2].id)).toEqual({ text: "again", occurrence: 1 });
  const reply = s.items.find((item) => item.kind === "assistant");
  expect(promptRef(s.items, reply?.id ?? "")).toBeNull();
  expect(promptRef(s.items, "missing")).toBeNull();
});

test("rewind drops a prompt and everything after it", () => {
  const s = run([
    { type: "userSend", text: "first" },
    ev({ kind: "AssistantMessage", content: "first reply", reasoning_content: null, tool_calls: [] }),
    ev({ kind: "Done", exit_code: 0, stderr: "" }),
    { type: "userSend", text: "second" },
    ev({ kind: "AssistantMessage", content: "second reply", reasoning_content: null, tool_calls: [] }),
    ev({ kind: "Done", exit_code: 0, stderr: "" }),
  ]);
  const second = s.items.filter((item) => item.kind === "user")[1];
  const rewound = chatReducer(s, { type: "rewind", itemId: second.id });
  expect(rewound.items.map((item) => item.kind)).toEqual(["user", "assistant"]);
  expect(chatReducer(s, { type: "rewind", itemId: "missing" })).toBe(s);
});
