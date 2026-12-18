use crate::cli::daemon::{Binding, ExtensionStatus, lock};
use crate::cli::events::{AgentEvent, AgentParser, run_outcome};
use std::collections::HashMap;
use std::io::ErrorKind;
use std::net::TcpStream;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};
use tungstenite::{Message, WebSocket};

const HELLO_TIMEOUT: Duration = Duration::from_secs(5);
/// A worker launch starts the project's gateway and MCP servers before it
/// answers with the history, so the first snapshot takes its time.
const SNAPSHOT_TIMEOUT: Duration = Duration::from_secs(90);
const POLL: Duration = Duration::from_millis(50);
const PING_EVERY: Duration = Duration::from_secs(20);

/// What a thread's worker launches with. The daemon applies these once, when
/// the worker starts, so a thread reopened later keeps its first options. The
/// `agent` field names the Markdown agent the CLI runs the thread as (its
/// model, body and tools).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ThreadOptions {
    pub(crate) model: String,
    pub(crate) mode: String,
    pub(crate) system_prompt: Option<String>,
    pub(crate) custom_instructions: Option<String>,
    pub(crate) sandbox_directories: Vec<String>,
    pub(crate) max_turns: u32,
    pub(crate) agent: Option<String>,
}

pub(crate) type Sink = Arc<dyn Fn(AgentEvent) + Send + Sync>;
pub(crate) type StatusSink = Arc<dyn Fn(ExtensionStatus) + Send + Sync>;

/// Why a run ends when the daemon drops the connection under it.
const CONNECTION_LOST: &str = "the infer daemon closed the connection";

/// A connection following one thread. Each socket is owned by one thread
/// running `pump`, which polls it with a short read timeout and drains an
/// mpsc queue of outbound frames, so no lock spans socket I/O. The pump holds
/// it weakly: dropping the last `Arc<Thread>` ends the pump and closes the
/// socket, and a pump the daemon ends first marks the thread closed.
pub(crate) struct Thread {
    session_id: String,
    tx: mpsc::Sender<String>,
    closed: AtomicBool,
    history: Vec<serde_json::Value>,
    agent: Mutex<String>,
    model: Mutex<String>,
    mode: Mutex<String>,
    parser: Mutex<AgentParser>,
    open_interrupts: Mutex<Vec<String>>,
    answers: Mutex<Vec<serde_json::Value>>,
    run_open: AtomicBool,
    sink: Sink,
    status: StatusSink,
    pub(crate) on_done: Mutex<Option<Box<dyn Fn() + Send + Sync>>>,
}

impl Thread {
    /// Dials the binding, presents the hello, and follows the conversation
    /// `session_id` in `project_dir` (a missing one is created by the worker).
    /// Returns once the worker answered with the thread's history.
    pub(crate) fn open(
        binding: &Binding,
        session_id: &str,
        project_dir: &str,
        options: &ThreadOptions,
        sink: Sink,
        status: StatusSink,
    ) -> Result<Arc<Thread>, String> {
        let mut ws = dial(binding)?;
        ws.send(Message::text(open_frame(session_id, project_dir, options)))
            .map_err(|e| e.to_string())?;

        let deadline = Instant::now() + SNAPSHOT_TIMEOUT;
        let history = loop {
            let text = read_text(&mut ws, deadline)?;
            let frame: serde_json::Value = serde_json::from_str(&text).unwrap_or_default();
            match frame.get("type").and_then(|t| t.as_str()) {
                Some("MESSAGES_SNAPSHOT") => {
                    break frame
                        .get("messages")
                        .and_then(|m| m.as_array())
                        .cloned()
                        .unwrap_or_default();
                }
                Some("browser_extension_status") => status(extension_status(&frame)),
                Some("RUN_ERROR") => {
                    return Err(frame
                        .get("message")
                        .and_then(|m| m.as_str())
                        .unwrap_or("the daemon could not open the thread")
                        .to_string());
                }
                _ => {}
            }
        };

        let (thread, rx) = Thread::following(session_id, history, options, sink, status);
        let follower = Arc::downgrade(&thread);
        std::thread::spawn(move || {
            pump(ws, rx, |text| {
                if let Some(thread) = follower.upgrade() {
                    thread.handle(text);
                }
            });
            if let Some(thread) = follower.upgrade() {
                thread.connection_lost();
            }
        });
        Ok(thread)
    }

    /// A thread and the queue of frames it sends, before any socket drains it.
    fn following(
        session_id: &str,
        history: Vec<serde_json::Value>,
        options: &ThreadOptions,
        sink: Sink,
        status: StatusSink,
    ) -> (Arc<Thread>, mpsc::Receiver<String>) {
        let (tx, rx) = mpsc::channel();
        let thread = Arc::new(Thread {
            session_id: session_id.to_string(),
            tx,
            closed: AtomicBool::new(false),
            history,
            agent: Mutex::default(),
            model: Mutex::new(options.model.clone()),
            mode: Mutex::new(options.mode.clone()),
            parser: Mutex::new(AgentParser::new(Some(session_id.to_string()))),
            open_interrupts: Mutex::default(),
            answers: Mutex::default(),
            run_open: AtomicBool::new(false),
            sink,
            status,
            on_done: Mutex::new(None),
        });
        (thread, rx)
    }

    /// A thread with no daemon behind it, and the frames it would have sent.
    #[cfg(test)]
    pub(crate) fn detached(
        session_id: &str,
        history: Vec<serde_json::Value>,
    ) -> (Arc<Thread>, mpsc::Receiver<String>) {
        Thread::following(
            session_id,
            history,
            &ThreadOptions::default(),
            Arc::new(|_| {}),
            Arc::new(|_| {}),
        )
    }

    /// Tells the daemon to stop the thread's worker at once, as a deleted chat
    /// has no use for it. Nothing is awaited: the daemon answers nothing.
    pub(crate) fn stop(
        binding: &Binding,
        session_id: &str,
        project_dir: &str,
    ) -> Result<(), String> {
        let mut ws = dial(binding)?;
        let frame = serde_json::json!({
            "type": "stop_thread",
            "project_dir": project_dir,
            "id": session_id,
        });
        ws.send(Message::text(frame.to_string()))
            .map_err(|e| e.to_string())?;
        let _ = ws.close(None);
        Ok(())
    }

    /// The messages the worker restored for this thread when it was opened.
    pub(crate) fn history(&self) -> &[serde_json::Value] {
        &self.history
    }

    fn send(&self, frame: serde_json::Value) -> Result<(), String> {
        self.tx
            .send(frame.to_string())
            .map_err(|_| format!("the connection for chat {} is closed", self.session_id))
    }

    /// Switches the thread's main agent, model and mode for its next turns
    /// when they differ from what the worker runs with. A new thread names its
    /// agent once, since the daemon may keep a worker that switched before, and
    /// the worker takes the agent it already runs as without a change.
    pub(crate) fn select(&self, agent: &str, model: &str, mode: &str) -> Result<(), String> {
        if !agent.is_empty() && *lock(&self.agent) != agent {
            self.send(serde_json::json!({ "type": "select_agent", "agent": agent }))?;
            *lock(&self.agent) = agent.to_string();
        }
        if !model.is_empty() && *lock(&self.model) != model {
            self.send(serde_json::json!({ "type": "select_model", "model": model }))?;
            *lock(&self.model) = model.to_string();
        }
        if !mode.is_empty() && *lock(&self.mode) != mode {
            self.send(serde_json::json!({ "type": "set_mode", "mode": mode }))?;
            *lock(&self.mode) = mode.to_string();
        }
        Ok(())
    }

    /// Starts the thread's next run with one user message, or continues it
    /// after a stop when `content` is None. The run counts as open from here,
    /// so a daemon that refuses it before it starts still ends it.
    pub(crate) fn run(&self, content: Option<serde_json::Value>) -> Result<(), String> {
        self.run_open.store(true, Ordering::SeqCst);
        let messages = match content {
            Some(content) => vec![serde_json::json!({
                "id": uuid(),
                "role": "user",
                "content": content,
            })],
            None => Vec::new(),
        };
        self.send(serde_json::json!({
            "type": "run_agent_input",
            "input": { "threadId": self.session_id, "runId": uuid(), "messages": messages },
        }))
    }

    pub(crate) fn interrupt(&self) -> Result<(), String> {
        self.send(serde_json::json!({ "type": "interrupt" }))
    }

    /// Answers one interrupt of the suspended run. The resume goes out once
    /// every open interrupt has an answer, in one run_agent_input.
    pub(crate) fn resume(&self, entry: serde_json::Value) -> Result<(), String> {
        let id = entry
            .get("interruptId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let open = lock(&self.open_interrupts);
        if !open.contains(&id) {
            return Err(format!(
                "no open interrupt {id} on chat {}",
                self.session_id
            ));
        }
        let mut answers = lock(&self.answers);
        answers.retain(|a| a.get("interruptId").and_then(|v| v.as_str()) != Some(&id));
        answers.push(entry);
        let answered = open.iter().all(|o| {
            answers
                .iter()
                .any(|a| a.get("interruptId").and_then(|v| v.as_str()) == Some(o))
        });
        if !answered {
            return Ok(());
        }
        let resume: Vec<serde_json::Value> = answers.drain(..).collect();
        drop(answers);
        drop(open);
        lock(&self.open_interrupts).clear();
        self.send(serde_json::json!({
            "type": "run_agent_input",
            "input": { "threadId": self.session_id, "runId": uuid(), "messages": [], "resume": resume },
        }))
    }

    /// Folds one frame of the thread into agent events: the extension's state
    /// stays an app frame, everything uppercase goes through the parser, and
    /// a run's terminal event is followed by the Done the UI keys busy on.
    fn handle(&self, text: &str) {
        let frame: serde_json::Value = match serde_json::from_str(text) {
            Ok(v) => v,
            Err(_) => return,
        };
        let Some(kind) = frame.get("type").and_then(|t| t.as_str()) else {
            return;
        };
        if kind == "browser_extension_status" {
            (self.status)(extension_status(&frame));
            return;
        }
        if kind == "agent" {
            self.report_agent_switch(&frame);
            return;
        }
        if kind != kind.to_uppercase() {
            return;
        }
        if kind == "RUN_STARTED" {
            lock(&self.open_interrupts).clear();
            lock(&self.answers).clear();
            self.run_open.store(true, Ordering::SeqCst);
        }
        if let Some(event) = lock(&self.parser).parse_frame(text, &frame) {
            (self.sink)(event);
        }
        match kind {
            "RUN_FINISHED" => {
                self.run_open.store(false, Ordering::SeqCst);
                let outcome = run_outcome(&frame).unwrap_or("success");
                match outcome {
                    "interrupt" => {
                        let ids = frame
                            .get("outcome")
                            .and_then(|o| o.get("interrupts"))
                            .and_then(|i| i.as_array())
                            .map(|list| {
                                list.iter()
                                    .filter_map(|i| i.get("id").and_then(|v| v.as_str()))
                                    .map(str::to_owned)
                                    .collect()
                            })
                            .unwrap_or_default();
                        *lock(&self.open_interrupts) = ids;
                    }
                    "cancelled" => {
                        (self.sink)(AgentEvent::Cancelled);
                        self.done(0);
                    }
                    _ => self.done(0),
                }
            }
            "RUN_ERROR" if self.ends_a_run(&frame) => self.done(1),
            _ => {}
        }
    }

    /// Shows a select_agent the daemon or the worker refused as an error in
    /// the chat. The thread keeps its agent, so the next prompt names the
    /// wanted one again.
    fn report_agent_switch(&self, frame: &serde_json::Value) {
        let Some(error) = frame
            .get("error")
            .and_then(|e| e.as_str())
            .filter(|e| !e.is_empty())
        else {
            return;
        };
        lock(&self.agent).clear();
        (self.sink)(AgentEvent::AgentError {
            message: format!("Could not switch the agent: {error}"),
        });
    }

    /// A worker reports its own failure without a runId, so an error ends the
    /// run it names or the one that is requested or open - and nothing else.
    fn ends_a_run(&self, error: &serde_json::Value) -> bool {
        let was_open = self.run_open.swap(false, Ordering::SeqCst);
        was_open || error.get("runId").and_then(|r| r.as_str()).is_some()
    }

    /// Ends what the daemon's dropped connection left open: a run in flight
    /// fails, and the thread reads as closed so the next prompt dials again.
    fn connection_lost(&self) {
        self.closed.store(true, Ordering::SeqCst);
        if self.run_open.swap(false, Ordering::SeqCst) {
            (self.sink)(AgentEvent::AgentError {
                message: CONNECTION_LOST.to_string(),
            });
            self.done(1);
        }
    }

    fn done(&self, exit_code: i32) {
        if let Some(on_done) = lock(&self.on_done).as_ref() {
            on_done();
        }
        (self.sink)(AgentEvent::Done {
            exit_code,
            stderr: String::new(),
        });
    }
}

/// Connects to the binding and presents the hello, so the connection is ready
/// for its first thread frame. Frames have no size limit: the daemon sends an
/// artifact whole in one base64 frame, and its `max_artifact_mb` is the cap.
fn dial(binding: &Binding) -> Result<WebSocket<TcpStream>, String> {
    let stream = TcpStream::connect(("127.0.0.1", binding.port)).map_err(|e| {
        format!(
            "infer daemon is not listening on port {}: {e}",
            binding.port
        )
    })?;
    stream
        .set_read_timeout(Some(HELLO_TIMEOUT))
        .map_err(|e| e.to_string())?;
    let limits = tungstenite::protocol::WebSocketConfig::default()
        .max_message_size(None)
        .max_frame_size(None);
    let url = format!("ws://127.0.0.1:{}/ws", binding.port);
    let (mut ws, _) = tungstenite::client::client_with_config(url, stream, Some(limits))
        .map_err(|e| handshake_failure(binding.port, e))?;
    ws.send(Message::text(hello_frame(&binding.token)))
        .map_err(|e| e.to_string())?;
    let ack = read_text(&mut ws, Instant::now() + HELLO_TIMEOUT)?;
    check_ack(&ack)?;
    Ok(ws)
}

/// Why the WebSocket upgrade failed. A plain HTTP answer means some other
/// program listens on the binding's port, so the app never started a daemon.
fn handshake_failure<R: tungstenite::handshake::HandshakeRole>(
    port: u16,
    error: tungstenite::HandshakeError<R>,
) -> String {
    match error {
        tungstenite::HandshakeError::Failure(tungstenite::Error::Http(response)) => format!(
            "port {port} is held by another program, not the infer daemon (it answered HTTP {}). Quit that program, or set binding.port in ~/.infer/daemon.yaml to a free port",
            response.status()
        ),
        other => format!("infer daemon refused the connection: {other}"),
    }
}

/// The connection panel requests share: one dialed connection, kept for the
/// next request once a request got its answer, so a screen poll every two
/// seconds does not dial and hang up each time. Requests that overlap dial
/// their own, and the first to finish keeps its connection.
pub(crate) struct PanelConnection(Mutex<Option<(Binding, WebSocket<TcpStream>)>>);

pub(crate) static PANEL: PanelConnection = PanelConnection::new();

/// Why a request got no answer: the connection failed, which a kept one does
/// once the daemon restarted, or the daemon answered with a refusal or let
/// the time pass.
enum Unanswered {
    Lost(String),
    Final(String),
}

impl PanelConnection {
    pub(crate) const fn new() -> Self {
        Self(Mutex::new(None))
    }

    /// Sends `request` and feeds every answer to `on_frame` until it yields a
    /// value. A `RUN_ERROR` or `timeout` passing without that value is an
    /// error. A kept connection the daemon dropped is dialed again once.
    pub(crate) fn exchange<T>(
        &self,
        binding: &Binding,
        request: serde_json::Value,
        timeout: Duration,
        mut on_frame: impl FnMut(&serde_json::Value) -> Option<T>,
    ) -> Result<T, String> {
        if let Some(mut kept) = self.take(binding) {
            match ask_on(&mut kept, &request, timeout, &mut on_frame) {
                Ok(value) => {
                    self.keep(binding, kept);
                    return Ok(value);
                }
                Err(Unanswered::Final(message)) => return Err(message),
                Err(Unanswered::Lost(_)) => {}
            }
        }
        let mut ws = dial(binding)?;
        match ask_on(&mut ws, &request, timeout, &mut on_frame) {
            Ok(value) => {
                self.keep(binding, ws);
                Ok(value)
            }
            Err(Unanswered::Lost(message)) | Err(Unanswered::Final(message)) => {
                let _ = ws.close(None);
                Err(message)
            }
        }
    }

    fn take(&self, binding: &Binding) -> Option<WebSocket<TcpStream>> {
        let mut kept = lock(&self.0).take()?;
        if kept.0 == *binding {
            return Some(kept.1);
        }
        let _ = kept.1.close(None);
        None
    }

    fn keep(&self, binding: &Binding, mut ws: WebSocket<TcpStream>) {
        let mut slot = lock(&self.0);
        if slot.is_some() {
            let _ = ws.close(None);
            return;
        }
        *slot = Some((binding.clone(), ws));
    }
}

fn ask_on<T>(
    ws: &mut WebSocket<TcpStream>,
    request: &serde_json::Value,
    timeout: Duration,
    on_frame: &mut impl FnMut(&serde_json::Value) -> Option<T>,
) -> Result<T, Unanswered> {
    ws.send(Message::text(request.to_string()))
        .map_err(|e| Unanswered::Lost(e.to_string()))?;
    let deadline = Instant::now() + timeout;
    loop {
        let text = read_text(ws, deadline).map_err(|e| {
            if Instant::now() >= deadline {
                Unanswered::Final(e)
            } else {
                Unanswered::Lost(e)
            }
        })?;
        let frame: serde_json::Value = serde_json::from_str(&text).unwrap_or_default();
        if frame["type"] == "RUN_ERROR" {
            return Err(Unanswered::Final(
                frame["message"].as_str().unwrap_or("").to_string(),
            ));
        }
        if let Some(value) = on_frame(&frame) {
            return Ok(value);
        }
    }
}

/// A request whose answer opens a stream on the same connection: sends
/// `request`, waits for the frame of type `answer`, then hands every later frame
/// to `on_frame` until the returned sender drops. Frames queued on the sender
/// go out on the connection first, so a closing frame still reaches the daemon.
pub(crate) fn subscribe(
    binding: &Binding,
    request: serde_json::Value,
    answer: &str,
    timeout: Duration,
    on_frame: impl FnMut(&str) + Send + 'static,
) -> Result<(serde_json::Value, mpsc::Sender<String>), String> {
    let mut ws = dial(binding)?;
    ws.send(Message::text(request.to_string()))
        .map_err(|e| e.to_string())?;
    let deadline = Instant::now() + timeout;
    let first = loop {
        let frame: serde_json::Value =
            serde_json::from_str(&read_text(&mut ws, deadline)?).unwrap_or_default();
        if frame["type"] == "RUN_ERROR" {
            return Err(frame["message"].as_str().unwrap_or("").to_string());
        }
        if frame["type"] == answer {
            break frame;
        }
    };
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || pump(ws, rx, on_frame));
    Ok((first, tx))
}

pub(crate) fn uuid() -> String {
    let mut b: [u8; 16] = rand::random();
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h = hex::encode(b);
    format!(
        "{}-{}-{}-{}-{}",
        &h[..8],
        &h[8..12],
        &h[12..16],
        &h[16..20],
        &h[20..]
    )
}

fn hello_frame(token: &str) -> String {
    serde_json::json!({
        "type": "browser_hello",
        "token": token,
        "client": "desktop",
        "extension_version": env!("CARGO_PKG_VERSION"),
    })
    .to_string()
}

/// The daemon accepts any hello with a valid token and closes the socket on
/// a bad one, so anything but the ack means the binding token is wrong.
fn check_ack(text: &str) -> Result<(), String> {
    let ack: serde_json::Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
    if ack.get("type").and_then(|t| t.as_str()) != Some("browser_hello_ack") {
        return Err("infer daemon rejected the hello (check the binding token)".into());
    }
    Ok(())
}

fn open_frame(session_id: &str, project_dir: &str, options: &ThreadOptions) -> String {
    let mut frame = serde_json::json!({
        "type": "resume_conversation",
        "project_dir": project_dir,
        "id": session_id,
        "max_turns": options.max_turns,
    });
    let set = |frame: &mut serde_json::Value, key: &str, value: Option<serde_json::Value>| {
        if let Some(value) = value {
            frame[key] = value;
        }
    };
    set(
        &mut frame,
        "model",
        (!options.model.is_empty()).then(|| options.model.clone().into()),
    );
    set(
        &mut frame,
        "mode",
        (!options.mode.is_empty()).then(|| options.mode.clone().into()),
    );
    set(
        &mut frame,
        "system_prompt",
        options.system_prompt.clone().map(Into::into),
    );
    set(
        &mut frame,
        "custom_instructions",
        options.custom_instructions.clone().map(Into::into),
    );
    if !options.sandbox_directories.is_empty() {
        frame["sandbox_directories"] = options.sandbox_directories.clone().into();
    }
    set(&mut frame, "agent", options.agent.clone().map(Into::into));
    frame.to_string()
}

fn extension_status(frame: &serde_json::Value) -> ExtensionStatus {
    ExtensionStatus {
        connected: frame
            .get("connected")
            .and_then(|c| c.as_bool())
            .unwrap_or(false),
        version: frame
            .get("extension_version")
            .and_then(|v| v.as_str())
            .map(str::to_owned),
    }
}

/// The daemon's next text frame, or an error once `deadline` passed. Its pings
/// answer nothing, so they never stretch the wait.
fn read_text(ws: &mut WebSocket<TcpStream>, deadline: Instant) -> Result<String, String> {
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err("infer daemon did not answer in time".to_string());
        }
        ws.get_ref()
            .set_read_timeout(Some(remaining))
            .map_err(|e| e.to_string())?;
        match ws
            .read()
            .map_err(|e| format!("infer daemon connection failed: {e}"))?
        {
            Message::Text(text) => return Ok(text.to_string()),
            Message::Close(_) => return Err("infer daemon closed the connection".into()),
            _ => {}
        }
    }
}

/// Own `ws` until it closes: deliver inbound text frames to `on_frame`, write
/// queued outbound frames, ping every PING_EVERY.
fn pump(mut ws: WebSocket<TcpStream>, rx: mpsc::Receiver<String>, mut on_frame: impl FnMut(&str)) {
    let _ = ws.get_ref().set_read_timeout(Some(POLL));
    let mut last_ping = Instant::now();
    loop {
        match ws.read() {
            Ok(Message::Text(text)) => on_frame(&text),
            Ok(Message::Close(_)) => return,
            Ok(_) => {}
            Err(tungstenite::Error::Io(e))
                if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
            Err(_) => return,
        }
        loop {
            match rx.try_recv() {
                Ok(frame) => {
                    if ws.send(Message::text(frame)).is_err() {
                        return;
                    }
                }
                Err(mpsc::TryRecvError::Empty) => break,
                Err(mpsc::TryRecvError::Disconnected) => return,
            }
        }
        if last_ping.elapsed() >= PING_EVERY {
            if ws.send(Message::Ping(Vec::new().into())).is_err() {
                return;
            }
            last_ping = Instant::now();
        }
    }
}

/// The app's open threads by chat id, and a lock per chat so only one caller
/// dials its thread at a time.
/// shortcut: a chat's lock stays until the app quits, a few bytes per chat
/// opened, drop it on close if chats ever number in the many thousands.
#[derive(Default)]
pub(crate) struct Threads {
    open: Mutex<HashMap<String, Arc<Thread>>>,
    opening: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

impl Threads {
    /// The thread following `session_id`, unless its connection is gone: that
    /// one is dropped, so the caller dials again.
    pub(crate) fn get(&self, session_id: &str) -> Option<Arc<Thread>> {
        let mut threads = lock(&self.open);
        if threads
            .get(session_id)
            .is_some_and(|t| t.closed.load(Ordering::SeqCst))
        {
            threads.remove(session_id);
        }
        threads.get(session_id).cloned()
    }

    pub(crate) fn insert(&self, session_id: &str, thread: Arc<Thread>) {
        lock(&self.open).insert(session_id.to_string(), thread);
    }

    /// The thread the app follows for a chat, else the one `open` dials.
    /// Callers for the same chat wait for one another, so a prompt sent while
    /// the chat is still opening joins that thread instead of dialing another.
    pub(crate) async fn get_or_open(
        &self,
        session_id: &str,
        open: impl FnOnce() -> Result<Arc<Thread>, String> + Send + 'static,
    ) -> Result<Arc<Thread>, String> {
        if let Some(thread) = self.get(session_id) {
            return Ok(thread);
        }
        let opening = Arc::clone(
            lock(&self.opening)
                .entry(session_id.to_owned())
                .or_default(),
        );
        let _only_this_caller_dials = opening.lock().await;
        if let Some(thread) = self.get(session_id) {
            return Ok(thread);
        }
        let thread = tokio::task::spawn_blocking(open)
            .await
            .map_err(|e| format!("thread open task failed: {e}"))??;
        self.insert(session_id, Arc::clone(&thread));
        Ok(thread)
    }

    pub(crate) fn remove(&self, session_id: &str) -> Option<Arc<Thread>> {
        lock(&self.open).remove(session_id)
    }

    /// Stops following a chat with nothing in flight, so the daemon may idle
    /// its worker out. A chat with open interrupts stays: a resume needs them.
    pub(crate) fn close_idle(&self, session_id: &str) {
        let mut threads = lock(&self.open);
        let idle = threads
            .get(session_id)
            .is_some_and(|t| lock(&t.open_interrupts).is_empty());
        if idle {
            threads.remove(session_id);
        }
    }

    pub(crate) fn close_all(&self) {
        lock(&self.open).clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    /// A daemon stand-in: accepts one client, answers the hello with `ack`,
    /// records every frame it receives, and plays `script` after the open.
    const AWAIT_A_CLIENT_FRAME: &str = "<await a client frame>";
    const HANG_UP: &str = "<hang up>";

    /// A daemon that acknowledges the hello, reads the open frame and plays
    /// `script`, pausing at each `AWAIT_A_CLIENT_FRAME` until the client sends.
    fn fake_daemon(ack: &str, script: Vec<&str>) -> (u16, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let received = Arc::new(Mutex::new(Vec::new()));
        let seen = Arc::clone(&received);
        let ack = ack.to_string();
        let script: Vec<String> = script.into_iter().map(str::to_owned).collect();
        std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut ws = tungstenite::accept(stream).unwrap();
            let hello = ws.read().unwrap();
            seen.lock().unwrap().push(hello.to_string());
            ws.send(Message::text(ack)).unwrap();
            let open = ws.read().unwrap();
            seen.lock().unwrap().push(open.to_string());
            for frame in script {
                if frame == AWAIT_A_CLIENT_FRAME {
                    let sent = ws.read().unwrap();
                    seen.lock().unwrap().push(sent.to_string());
                    continue;
                }
                if frame == HANG_UP {
                    let _ = ws.close(None);
                    seen.lock().unwrap().push("<closed>".to_string());
                    return;
                }
                ws.send(Message::text(frame)).unwrap();
            }
            while let Ok(msg) = ws.read() {
                match msg {
                    Message::Text(text) => seen.lock().unwrap().push(text.to_string()),
                    Message::Close(_) => break,
                    _ => {}
                }
            }
            seen.lock().unwrap().push("<closed>".to_string());
        });
        (port, received)
    }

    /// A daemon that acks the hello, takes the request and then only pings.
    fn pinging_daemon() -> u16 {
        const TEST_PING_EVERY: Duration = Duration::from_millis(50);
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut ws = tungstenite::accept(stream).unwrap();
            ws.read().unwrap();
            ws.send(Message::text(r#"{"type":"browser_hello_ack"}"#))
                .unwrap();
            ws.read().unwrap();
            while ws.send(Message::Ping(Vec::new().into())).is_ok() {
                std::thread::sleep(TEST_PING_EVERY);
            }
        });
        port
    }

    type Sinks = (
        Sink,
        Arc<Mutex<Vec<AgentEvent>>>,
        StatusSink,
        Arc<Mutex<Vec<ExtensionStatus>>>,
    );

    fn sinks() -> Sinks {
        let events = Arc::new(Mutex::new(Vec::new()));
        let statuses = Arc::new(Mutex::new(Vec::new()));
        let e = Arc::clone(&events);
        let s = Arc::clone(&statuses);
        (
            Arc::new(move |ev: AgentEvent| e.lock().unwrap().push(ev)),
            events,
            Arc::new(move |st: ExtensionStatus| s.lock().unwrap().push(st)),
            statuses,
        )
    }

    fn wait_for<T>(items: &Mutex<Vec<T>>, count: usize) {
        const TEST_WAIT_TIMEOUT: Duration = Duration::from_secs(5);
        const TEST_POLL: Duration = Duration::from_millis(10);
        let deadline = Instant::now() + TEST_WAIT_TIMEOUT;
        while items.lock().unwrap().len() < count {
            assert!(
                Instant::now() < deadline,
                "timed out waiting for {count} items"
            );
            std::thread::sleep(TEST_POLL);
        }
    }

    #[test]
    fn open_presents_the_hello_and_thread_options_and_reads_the_snapshot() {
        let (port, received) = fake_daemon(
            r#"{"type":"browser_hello_ack"}"#,
            vec![
                r#"{"type":"browser_extension_status","connected":true,"extension_version":"1.9.2","protocol_version":1}"#,
                r#"{"type":"MESSAGES_SNAPSHOT","messages":[{"id":"m1","role":"user","content":"hi"}]}"#,
            ],
        );
        let (sink, _, status, statuses) = sinks();
        let options = ThreadOptions {
            model: "openai/gpt-4o".into(),
            mode: "auto".into(),
            system_prompt: Some("be brief".into()),
            custom_instructions: None,
            sandbox_directories: vec![".".into(), "/tmp".into()],
            max_turns: 500,
            agent: Some("reviewer".into()),
        };
        let binding = Binding {
            port,
            token: "tok".into(),
        };
        let thread = Thread::open(&binding, "s1", "/proj", &options, sink, status).unwrap();
        assert_eq!(thread.history().len(), 1);
        assert_eq!(
            statuses.lock().unwrap()[0],
            ExtensionStatus {
                connected: true,
                version: Some("1.9.2".into())
            }
        );
        let frames = received.lock().unwrap();
        let hello: serde_json::Value = serde_json::from_str(&frames[0]).unwrap();
        assert_eq!(hello["client"], "desktop");
        assert_eq!(hello["token"], "tok");
        let open: serde_json::Value = serde_json::from_str(&frames[1]).unwrap();
        assert_eq!(open["type"], "resume_conversation");
        assert_eq!(open["project_dir"], "/proj");
        assert_eq!(open["id"], "s1");
        assert_eq!(open["model"], "openai/gpt-4o");
        assert_eq!(open["mode"], "auto");
        assert_eq!(open["system_prompt"], "be brief");
        assert!(open.get("custom_instructions").is_none());
        assert_eq!(
            open["sandbox_directories"],
            serde_json::json!([".", "/tmp"])
        );
        assert_eq!(open["max_turns"], 500);
        assert_eq!(open["agent"], "reviewer");
        assert!(open.get("mcp_servers").is_none());
        assert!(open.get("env").is_none());
    }

    #[test]
    fn closing_an_idle_thread_hangs_up_but_an_interrupted_one_stays() {
        let (port, received) = fake_daemon(
            r#"{"type":"browser_hello_ack"}"#,
            vec![r#"{"type":"MESSAGES_SNAPSHOT","messages":[]}"#],
        );
        let binding = Binding {
            port,
            token: "t".into(),
        };
        let (sink, _, status, _) = sinks();
        let thread = Thread::open(
            &binding,
            "s1",
            "/proj",
            &ThreadOptions::default(),
            sink,
            status,
        )
        .unwrap();
        let threads = Threads::default();
        threads.insert("s1", thread);

        threads
            .get("s1")
            .unwrap()
            .open_interrupts
            .lock()
            .unwrap()
            .push("call_1".into());
        threads.close_idle("s1");
        assert!(threads.get("s1").is_some());

        threads
            .get("s1")
            .unwrap()
            .open_interrupts
            .lock()
            .unwrap()
            .clear();
        threads.close_idle("s1");
        assert!(threads.get("s1").is_none());
        wait_for(&received, 3);
        assert_eq!(received.lock().unwrap().last().unwrap(), "<closed>");
    }

    #[test]
    fn a_chat_opened_twice_at_once_is_dialed_once() {
        let threads = Arc::new(Threads::default());
        let dials = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (dialing, dial_started) = mpsc::channel();
        let (answer, daemon_answers) = mpsc::channel::<()>();
        let slow_dial = {
            let dials = Arc::clone(&dials);
            move || {
                dials.fetch_add(1, Ordering::SeqCst);
                dialing.send(()).unwrap();
                daemon_answers.recv().unwrap();
                Ok(Thread::detached("chat", Vec::new()).0)
            }
        };
        let quick_dial = {
            let dials = Arc::clone(&dials);
            move || {
                dials.fetch_add(1, Ordering::SeqCst);
                Ok(Thread::detached("chat", Vec::new()).0)
            }
        };
        let runtime = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();

        let (opened, sent_to) = runtime.block_on(async {
            let open_chat = {
                let threads = Arc::clone(&threads);
                tokio::spawn(async move { threads.get_or_open("chat", slow_dial).await })
            };
            tokio::task::yield_now().await;
            dial_started.recv().unwrap();
            let send_prompt = {
                let threads = Arc::clone(&threads);
                tokio::spawn(async move { threads.get_or_open("chat", quick_dial).await })
            };
            tokio::task::yield_now().await;
            answer.send(()).unwrap();
            (
                open_chat.await.unwrap().unwrap(),
                send_prompt.await.unwrap().unwrap(),
            )
        });

        assert_eq!(dials.load(Ordering::SeqCst), 1);
        assert!(Arc::ptr_eq(&opened, &sent_to));
        assert!(Arc::ptr_eq(&threads.get("chat").unwrap(), &opened));
    }

    #[test]
    fn stop_presents_the_hello_and_names_the_thread() {
        let (port, received) = fake_daemon(r#"{"type":"browser_hello_ack"}"#, vec![]);
        let binding = Binding {
            port,
            token: "tok".into(),
        };
        Thread::stop(&binding, "s1", "/proj").unwrap();
        wait_for(&received, 3);
        let frames = received.lock().unwrap();
        let hello: serde_json::Value = serde_json::from_str(&frames[0]).unwrap();
        assert_eq!(hello["token"], "tok");
        let stop: serde_json::Value = serde_json::from_str(&frames[1]).unwrap();
        assert_eq!(
            stop,
            serde_json::json!({"type": "stop_thread", "project_dir": "/proj", "id": "s1"})
        );
        assert_eq!(frames[2], "<closed>");
    }

    #[test]
    fn a_plain_http_server_on_the_port_is_named_as_another_program() {
        use std::io::{Read, Write};
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _ = stream.read(&mut [0; 1024]);
            let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
        });
        let binding = Binding {
            port,
            token: "tok".into(),
        };
        let error = dial(&binding).err().unwrap();
        assert!(
            error.starts_with(&format!("port {port} is held by another program")),
            "{error}"
        );
        assert!(error.contains("HTTP 404"), "{error}");
    }

    #[test]
    fn exchange_sends_the_request_and_reads_until_the_answer() {
        let (port, received) = fake_daemon(
            r#"{"type":"browser_hello_ack"}"#,
            vec![
                r#"{"type":"teleport_progress","stage":"provisioning"}"#,
                r#"{"type":"teleport_progress","stage":"ready"}"#,
            ],
        );
        let binding = Binding {
            port,
            token: "tok".into(),
        };
        let panel = PanelConnection::new();
        let mut stages = Vec::new();
        let last = panel
            .exchange(
                &binding,
                serde_json::json!({"type": "teleport_session", "id": "s1"}),
                Duration::from_secs(5),
                |frame| {
                    let stage = frame["stage"].as_str()?.to_string();
                    stages.push(stage.clone());
                    (stage == "ready").then_some(stage)
                },
            )
            .unwrap();
        assert_eq!(last, "ready");
        assert_eq!(stages, ["provisioning", "ready"]);
        let request: serde_json::Value =
            serde_json::from_str(&received.lock().unwrap()[1]).unwrap();
        assert_eq!(request["type"], "teleport_session");

        let again = panel.exchange(
            &binding,
            serde_json::json!({"type": "read_frame", "id": "s1"}),
            Duration::from_millis(300),
            |_| Some(()),
        );
        assert!(
            again.is_err(),
            "the fake daemon serves one client and sends nothing more, so a reused connection only times out"
        );
        wait_for(&received, 3);
        let frames = received.lock().unwrap();
        assert!(
            frames[2].contains("read_frame"),
            "the second request rode the kept connection: {frames:?}"
        );
    }

    #[test]
    fn exchange_dials_again_when_the_kept_connection_was_dropped() {
        let (port, _) = fake_daemon(
            r#"{"type":"browser_hello_ack"}"#,
            vec![r#"{"type":"frame"}"#, HANG_UP],
        );
        let binding = Binding {
            port,
            token: "tok".into(),
        };
        let panel = PanelConnection::new();
        let frame = |frame: &serde_json::Value| (frame["type"] == "frame").then_some(());
        panel
            .exchange(
                &binding,
                serde_json::json!({"type": "read_frame"}),
                Duration::from_secs(5),
                frame,
            )
            .unwrap();
        let err = panel
            .exchange(
                &binding,
                serde_json::json!({"type": "read_frame"}),
                Duration::from_secs(5),
                frame,
            )
            .unwrap_err();
        assert!(
            err.contains("not listening") || err.contains("refused"),
            "a fresh dial was attempted: {err}"
        );
    }

    #[test]
    fn exchange_gives_up_on_time_while_the_daemon_only_pings() {
        let binding = Binding {
            port: pinging_daemon(),
            token: "tok".into(),
        };
        let started = Instant::now();
        let answer = PanelConnection::new().exchange(
            &binding,
            serde_json::json!({"type": "read_frame", "id": "s1"}),
            Duration::from_millis(300),
            |frame| (frame["type"] == "frame").then_some(()),
        );
        assert!(answer.is_err());
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn a_refused_agent_switch_shows_as_an_error_and_is_named_again() {
        let events = Arc::new(Mutex::new(Vec::new()));
        let seen = Arc::clone(&events);
        let (thread, frames) = Thread::following(
            "chat",
            Vec::new(),
            &ThreadOptions::default(),
            Arc::new(move |ev: AgentEvent| seen.lock().unwrap().push(ev)),
            Arc::new(|_| {}),
        );
        thread.select("explore", "", "").unwrap();

        thread.handle(r#"{"type":"agent","agent":"explore","model":"openai/gpt-4o"}"#);
        thread.handle(r#"{"type":"agent","agent":"main","error":"unknown agent \"explore\""}"#);
        thread.select("explore", "", "").unwrap();

        let seen = events.lock().unwrap();
        assert!(
            matches!(&seen[..], [AgentEvent::AgentError { message }] if message == r#"Could not switch the agent: unknown agent "explore""#),
            "only the refusal shows, got {} events",
            seen.len()
        );
        let sent: Vec<String> = frames.try_iter().collect();
        assert_eq!(
            sent.len(),
            2,
            "the refused agent is named again on the next prompt"
        );
    }

    #[test]
    fn exchange_turns_a_run_error_into_an_error() {
        let (port, _) = fake_daemon(
            r#"{"type":"browser_hello_ack"}"#,
            vec![r#"{"type":"RUN_ERROR","message":"session s1 is not open"}"#],
        );
        let binding = Binding {
            port,
            token: "tok".into(),
        };
        let answer = PanelConnection::new().exchange(
            &binding,
            serde_json::json!({"type": "read_frame", "id": "s1"}),
            Duration::from_secs(5),
            |_| Some(()),
        );
        assert_eq!(answer.unwrap_err(), "session s1 is not open");
    }

    #[test]
    fn open_refuses_a_hello_the_daemon_did_not_acknowledge() {
        let (port, _) = fake_daemon(r#"{"type":"error"}"#, vec![]);
        let (sink, _, status, _) = sinks();
        let binding = Binding {
            port,
            token: "tok".into(),
        };
        let err = Thread::open(
            &binding,
            "s1",
            "/proj",
            &ThreadOptions::default(),
            sink,
            status,
        )
        .err()
        .expect("an unacknowledged hello is refused");
        assert!(err.contains("rejected the hello"), "{err}");
    }

    #[test]
    fn a_run_streams_events_and_an_interrupt_is_answered_by_one_resume() {
        let (port, received) = fake_daemon(
            r#"{"type":"browser_hello_ack"}"#,
            vec![
                r#"{"type":"MESSAGES_SNAPSHOT","messages":[]}"#,
                AWAIT_A_CLIENT_FRAME,
                r#"{"type":"RUN_STARTED","threadId":"s1","runId":"r1"}"#,
                r#"{"type":"TOOL_CALL_START","toolCallId":"c1","toolCallName":"Bash"}"#,
                r#"{"type":"TOOL_CALL_ARGS","toolCallId":"c1","delta":"{\"command\":\"ls\"}"}"#,
                r#"{"type":"TOOL_CALL_END","toolCallId":"c1"}"#,
                r#"{"type":"RUN_FINISHED","threadId":"s1","runId":"r1","outcome":{"type":"interrupt","interrupts":[{"id":"c1","reason":"tool_call","toolCallId":"c1"}]}}"#,
                r#"{"type":"RUN_STARTED","threadId":"s1","runId":"r2"}"#,
                r#"{"type":"RUN_FINISHED","threadId":"s1","runId":"r2","outcome":{"type":"cancelled"}}"#,
                r#"{"type":"RUN_ERROR","message":"no thread"}"#,
            ],
        );
        let (sink, events, status, _) = sinks();
        let binding = Binding {
            port,
            token: "tok".into(),
        };
        let thread = Thread::open(
            &binding,
            "s1",
            "/proj",
            &ThreadOptions::default(),
            sink,
            status,
        )
        .unwrap();
        thread.run(Some("hello".into())).unwrap();
        wait_for(&events, 7);
        let seen = events.lock().unwrap();
        assert!(
            matches!(&seen[1], AgentEvent::AssistantMessage { tool_calls, .. } if tool_calls[0].name == "Bash")
        );
        assert!(
            matches!(&seen[2], AgentEvent::ApprovalRequest { tool_call_id, tool_name, tool_args }
            if tool_call_id == "c1" && tool_name == "Bash" && tool_args == "{\"command\":\"ls\"}")
        );
        assert!(matches!(&seen[3], AgentEvent::RunStarted));
        assert!(matches!(&seen[4], AgentEvent::Cancelled));
        assert!(matches!(&seen[5], AgentEvent::Done { exit_code: 0, .. }));
        assert_eq!(seen.len(), 7, "a RUN_ERROR without a runId ends no run");
        assert!(matches!(&seen[6], AgentEvent::AgentError { message } if message == "no thread"));
        assert!(
            !seen
                .iter()
                .any(|e| matches!(e, AgentEvent::TokenUsage { .. })),
            "a cancelled terminal carries no usage and must not reset the session meters"
        );
        drop(seen);

        assert!(
            thread
                .resume(serde_json::json!({ "interruptId": "zzz", "status": "resolved" }))
                .is_err()
        );
        wait_for(&received, 3);
        let run: serde_json::Value = serde_json::from_str(&received.lock().unwrap()[2]).unwrap();
        assert_eq!(run["type"], "run_agent_input");
        assert_eq!(run["input"]["threadId"], "s1");
        assert_eq!(run["input"]["messages"][0]["content"], "hello");
    }

    #[test]
    fn a_daemon_that_hangs_up_mid_run_fails_the_run_and_the_thread_is_dialed_again() {
        let (port, _received) = fake_daemon(
            r#"{"type":"browser_hello_ack"}"#,
            vec![
                r#"{"type":"MESSAGES_SNAPSHOT","messages":[]}"#,
                AWAIT_A_CLIENT_FRAME,
                r#"{"type":"RUN_STARTED","threadId":"s1","runId":"r1"}"#,
                HANG_UP,
            ],
        );
        let (sink, events, status, _) = sinks();
        let binding = Binding {
            port,
            token: "tok".into(),
        };
        let thread = Thread::open(
            &binding,
            "s1",
            "/proj",
            &ThreadOptions::default(),
            sink,
            status,
        )
        .unwrap();
        let threads = Threads::default();
        threads.insert("s1", Arc::clone(&thread));
        thread.run(Some("hello".into())).unwrap();
        wait_for(&events, 3);
        let seen = events.lock().unwrap();
        assert!(matches!(&seen[0], AgentEvent::RunStarted));
        assert!(
            matches!(&seen[1], AgentEvent::AgentError { message } if message == CONNECTION_LOST)
        );
        assert!(matches!(&seen[2], AgentEvent::Done { exit_code: 1, .. }));
        drop(seen);
        assert!(
            threads.get("s1").is_none(),
            "a thread whose connection is gone is dropped, so the next prompt dials again"
        );
        assert!(thread.run(None).is_err());
    }

    #[test]
    fn a_worker_error_without_a_run_id_ends_the_open_run() {
        let (port, _) = fake_daemon(
            r#"{"type":"browser_hello_ack"}"#,
            vec![
                r#"{"type":"MESSAGES_SNAPSHOT","messages":[]}"#,
                r#"{"type":"RUN_STARTED","threadId":"s1","runId":"r1"}"#,
                r#"{"type":"RUN_ERROR","message":"max_turns_reached"}"#,
                r#"{"type":"RUN_ERROR","message":"no thread"}"#,
            ],
        );
        let (sink, events, status, _) = sinks();
        let binding = Binding {
            port,
            token: "tok".into(),
        };
        let _thread = Thread::open(
            &binding,
            "s1",
            "/proj",
            &ThreadOptions::default(),
            sink,
            status,
        )
        .unwrap();
        wait_for(&events, 4);
        let seen = events.lock().unwrap();
        assert_eq!(
            seen.len(),
            4,
            "the run's start, the error that ends it, its end and the later error"
        );
        let errors: Vec<&str> = seen
            .iter()
            .filter_map(|e| match e {
                AgentEvent::AgentError { message } => Some(message.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(errors, ["max_turns_reached", "no thread"]);
        let done = seen
            .iter()
            .filter(|e| matches!(e, AgentEvent::Done { exit_code: 1, .. }))
            .count();
        assert_eq!(done, 1, "only the error of the open run ends it");
    }

    #[test]
    fn a_rejected_run_ends_although_it_never_started() {
        let (port, _) = fake_daemon(
            r#"{"type":"browser_hello_ack"}"#,
            vec![
                r#"{"type":"MESSAGES_SNAPSHOT","messages":[]}"#,
                AWAIT_A_CLIENT_FRAME,
                r#"{"type":"RUN_ERROR","message":"open a thread with new_session or resume_conversation first"}"#,
                r#"{"type":"RUN_ERROR","message":"session s1 is not open in /proj"}"#,
            ],
        );
        let (sink, events, status, _) = sinks();
        let binding = Binding {
            port,
            token: "tok".into(),
        };
        let thread = Thread::open(
            &binding,
            "s1",
            "/proj",
            &ThreadOptions::default(),
            sink,
            status,
        )
        .unwrap();
        thread.run(Some("hello".into())).unwrap();
        wait_for(&events, 3);
        let seen = events.lock().unwrap();
        assert!(matches!(&seen[0], AgentEvent::AgentError { .. }));
        assert!(
            matches!(&seen[1], AgentEvent::Done { exit_code: 1, .. }),
            "the refusal of a requested run ends it"
        );
        assert!(matches!(&seen[2], AgentEvent::AgentError { .. }));
        assert_eq!(seen.len(), 3, "a later error ends no second run");
    }

    #[test]
    fn resume_covers_every_open_interrupt_before_it_goes_out() {
        let (port, received) = fake_daemon(
            r#"{"type":"browser_hello_ack"}"#,
            vec![
                r#"{"type":"MESSAGES_SNAPSHOT","messages":[]}"#,
                r#"{"type":"RUN_FINISHED","threadId":"s1","runId":"r1","outcome":{"type":"interrupt","interrupts":[{"id":"a","reason":"tool_call","toolCallId":"a"},{"id":"b","reason":"tool_call","toolCallId":"b"}]}}"#,
            ],
        );
        let (sink, events, status, _) = sinks();
        let binding = Binding {
            port,
            token: "tok".into(),
        };
        let thread = Thread::open(
            &binding,
            "s1",
            "/proj",
            &ThreadOptions::default(),
            sink,
            status,
        )
        .unwrap();
        wait_for(&events, 1);
        thread
            .resume(serde_json::json!({ "interruptId": "a", "status": "resolved" }))
            .unwrap();
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(
            received.lock().unwrap().len(),
            2,
            "one answer sends nothing yet"
        );
        thread
            .resume(serde_json::json!({ "interruptId": "b", "status": "cancelled", "payload": {"answers": []} }))
            .unwrap();
        wait_for(&received, 3);
        let frame: serde_json::Value = serde_json::from_str(&received.lock().unwrap()[2]).unwrap();
        assert_eq!(frame["input"]["resume"].as_array().unwrap().len(), 2);
        assert_eq!(
            frame["input"]["resume"][1]["payload"]["answers"],
            serde_json::json!([])
        );
        thread.interrupt().unwrap();
        wait_for(&received, 4);
        assert!(received.lock().unwrap()[3].contains("\"interrupt\""));
    }
}
