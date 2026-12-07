use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};

/// The image every pod runs: llama.cpp's server, built for CUDA.
pub(crate) const LLAMA_SERVER_IMAGE: &str = "ghcr.io/ggml-org/llama.cpp:server-cuda";

/// The port llama.cpp listens on inside the pod.
pub(crate) const LLAMA_SERVER_PORT: u16 = 8080;

/// What every pod the desktop deploys is named. The CLI's `infer compute gpus
/// list` shows the pods whose name starts with `infer-`, so it lists these too.
pub(crate) const POD_NAME: &str = "infer-desktop";

/// How long a pod may take to serve its model before the idle watch gives up
/// on it, long enough to download a large GGUF on a slow host.
const STARTUP_LIMIT: Duration = Duration::from_secs(30 * 60);

const SECONDS_PER_MINUTE: u64 = 60;

/// A llama.cpp `-hf` model reference, `owner/repo` with an optional `:quant`,
/// such as `bartowski/phi-4-GGUF:Q4_K_M`. Checked once, so it can never read
/// as a flag on the pod's command line or carry anything but a name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub(crate) struct ModelRef(String);

impl ModelRef {
    pub(crate) fn parse(text: &str) -> Result<Self, String> {
        let text = text.trim();
        let (repo, quant) = match text.split_once(':') {
            Some((repo, quant)) => (repo, Some(quant)),
            None => (text, None),
        };
        let valid = repo
            .split_once('/')
            .is_some_and(|(owner, name)| is_name(owner) && is_name(name))
            && quant.is_none_or(is_quant);
        if !valid {
            return Err(format!(
                "{text:?} is not a Hugging Face GGUF - write it as owner/repo:quant"
            ));
        }
        Ok(Self(text.to_owned()))
    }

    pub(crate) fn as_str(&self) -> &str {
        &self.0
    }
}

fn is_name(part: &str) -> bool {
    !part.is_empty()
        && part
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

fn is_quant(part: &str) -> bool {
    !part.is_empty()
        && part
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.'))
}

impl TryFrom<String> for ModelRef {
    type Error = String;

    fn try_from(text: String) -> Result<Self, String> {
        Self::parse(&text)
    }
}

impl From<ModelRef> for String {
    fn from(model: ModelRef) -> Self {
        model.0
    }
}

/// A pod to deploy: the GPU type it rents, the model llama.cpp serves on it,
/// and the token llama.cpp requires on every call but its health check.
#[derive(Debug)]
pub(crate) struct PodSpec {
    pub(crate) gpu_type: String,
    pub(crate) model: ModelRef,
    token: String,
}

impl PodSpec {
    pub(crate) fn new(gpu_type: &str, model: ModelRef, token: String) -> Result<Self, String> {
        let gpu_type = gpu_type.trim();
        if gpu_type.is_empty() {
            return Err("Pick a GPU type for the pod".into());
        }
        Ok(Self {
            gpu_type: gpu_type.to_owned(),
            model,
            token,
        })
    }

    /// llama.cpp's arguments: the model pulled from Hugging Face and listed
    /// under its own reference, every layer on the GPU, the token, and the
    /// metrics the idle watch reads.
    pub(crate) fn server_args(&self) -> Vec<String> {
        let port = LLAMA_SERVER_PORT.to_string();
        [
            "-hf",
            self.model.as_str(),
            "--alias",
            self.model.as_str(),
            "--host",
            "0.0.0.0",
            "--port",
            port.as_str(),
            "-ngl",
            "99",
            "--jinja",
            "--metrics",
            "--api-key",
            self.token.as_str(),
        ]
        .map(str::to_owned)
        .to_vec()
    }

    /// The deployed pod, once the cloud has placed it.
    pub(crate) fn deployed(self, placed: Placement, created_at: u64) -> ActivePod {
        ActivePod {
            id: placed.id,
            gpu_type: self.gpu_type,
            model: self.model,
            endpoint: placed.endpoint,
            token: self.token,
            created_at,
            ready: false,
        }
    }
}

/// Where a cloud placed a new pod: its id and the HTTPS address its llama.cpp
/// answers on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Placement {
    pub(crate) id: String,
    pub(crate) endpoint: String,
}

/// The pod the desktop deployed, which the gateway's llamacpp provider points
/// at: where llama.cpp answers, the token it requires, what it serves, when it
/// was deployed (unix seconds) and whether it has served yet.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct ActivePod {
    pub(crate) id: String,
    pub(crate) gpu_type: String,
    pub(crate) model: ModelRef,
    pub(crate) endpoint: String,
    pub(crate) token: String,
    pub(crate) created_at: u64,
    #[serde(default)]
    pub(crate) ready: bool,
}

impl ActivePod {
    /// The env that points the gateway's llamacpp provider at this pod.
    pub(crate) fn llamacpp_env(&self) -> Vec<(&'static str, String)> {
        vec![
            ("LLAMACPP_API_URL", format!("{}/v1", self.endpoint)),
            ("LLAMACPP_API_KEY", self.token.clone()),
        ]
    }

    /// Whether the pod has gone `STARTUP_LIMIT` without serving at `now`.
    fn startup_overdue(&self, now: u64) -> bool {
        !self.ready && now.saturating_sub(self.created_at) >= STARTUP_LIMIT.as_secs()
    }
}

/// The on-demand GPU settings and the pod the desktop deployed, kept in
/// ~/.infer/gpu.yaml. An idle timeout of 0 minutes never ends a pod.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct GpuSettings {
    #[serde(default = "default_idle_timeout")]
    pub(crate) idle_timeout_minutes: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) pod: Option<ActivePod>,
}

/// A pod idle this long has served nobody for a while, short enough that a
/// forgotten pod costs little.
const DEFAULT_IDLE_TIMEOUT_MINUTES: u32 = 5;

fn default_idle_timeout() -> u32 {
    DEFAULT_IDLE_TIMEOUT_MINUTES
}

impl Default for GpuSettings {
    fn default() -> Self {
        Self {
            idle_timeout_minutes: DEFAULT_IDLE_TIMEOUT_MINUTES,
            pod: None,
        }
    }
}

impl GpuSettings {
    fn idle_limit(&self) -> Option<Duration> {
        (self.idle_timeout_minutes > 0)
            .then(|| Duration::from_secs(u64::from(self.idle_timeout_minutes) * SECONDS_PER_MINUTE))
    }

    fn idle_past_limit(&self, clock: &IdleClock, now: Instant) -> bool {
        self.idle_limit()
            .is_some_and(|limit| clock.idle_for(now) >= limit)
    }
}

/// What llama.cpp on a pod has done, read from its Prometheus metrics: how
/// many decode steps it ran so far and whether a request is running now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ServerLoad {
    pub(crate) decodes: u64,
    pub(crate) busy: bool,
}

impl ServerLoad {
    pub(crate) fn from_metrics(text: &str) -> Option<Self> {
        let sample = |name: &str| {
            text.lines().find_map(|line| {
                line.strip_prefix(name)?
                    .strip_prefix(' ')?
                    .trim()
                    .parse::<f64>()
                    .ok()
            })
        };
        Some(Self {
            decodes: sample("llamacpp:n_decode_total")? as u64,
            busy: sample("llamacpp:requests_processing")? > 0.0,
        })
    }
}

/// When the pod `pod_id` last did any work, as far as the looks at its
/// metrics tell: it works while a request runs, and it worked between two
/// looks when its decode count moved.
#[derive(Debug)]
pub(crate) struct IdleClock {
    pod_id: String,
    decodes: Option<u64>,
    since: Instant,
}

impl IdleClock {
    fn new(pod_id: String, now: Instant) -> Self {
        Self {
            pod_id,
            decodes: None,
            since: now,
        }
    }

    fn observe(&mut self, load: ServerLoad, now: Instant) {
        let decoded = self.decodes.is_some_and(|before| before != load.decodes);
        if load.busy || decoded {
            self.since = now;
        }
        self.decodes = Some(load.decodes);
    }

    fn idle_for(&self, now: Instant) -> Duration {
        now.saturating_duration_since(self.since)
    }
}

/// What one look at the deployed pod found, and so what the record and the
/// windows need to learn.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Look {
    NoPod,
    Starting,
    Serving,
    BecameReady,
    Gone,
    Ended,
}

impl Look {
    /// Whether the pod's record changes, so the windows have to be told.
    pub(crate) fn changes_pod(self) -> bool {
        matches!(self, Self::BecameReady | Self::Gone | Self::Ended)
    }
}

/// What the idle watch asks of the cloud a pod runs on.
pub(crate) trait PodHost {
    fn server_load(&self, pod: &ActivePod) -> Option<ServerLoad>;
    fn is_gone(&self, id: &str) -> Result<bool, String>;
    fn terminate(&self, id: &str) -> Result<(), String>;
}

/// One look at the deployed pod: it serves, or it is still starting, or it
/// was terminated elsewhere. A pod idle past the timeout, never serving within
/// `STARTUP_LIMIT`, or ready but silent past the timeout (its llama.cpp died
/// while the pod runs on) is terminated here. None happens with no timeout.
pub(crate) fn look(
    settings: &GpuSettings,
    host: &dyn PodHost,
    clock: &mut Option<IdleClock>,
    now: Instant,
    now_unix: u64,
) -> Result<Look, String> {
    let Some(pod) = &settings.pod else {
        *clock = None;
        return Ok(Look::NoPod);
    };
    let ends_pods = settings.idle_limit().is_some();
    let Some(load) = host.server_load(pod) else {
        if host.is_gone(&pod.id)? {
            return Ok(Look::Gone);
        }
        let silent_too_long = if pod.ready {
            settings.idle_past_limit(pod_clock(clock, pod, now), now)
        } else {
            ends_pods && pod.startup_overdue(now_unix)
        };
        if silent_too_long {
            host.terminate(&pod.id)?;
            return Ok(Look::Ended);
        }
        return Ok(Look::Starting);
    };
    let clock = pod_clock(clock, pod, now);
    clock.observe(load, now);
    if !pod.ready {
        return Ok(Look::BecameReady);
    }
    if settings.idle_past_limit(clock, now) {
        host.terminate(&pod.id)?;
        return Ok(Look::Ended);
    }
    Ok(Look::Serving)
}

/// The idle clock of `pod`, started now when the last one timed another pod.
fn pod_clock<'a>(
    clock: &'a mut Option<IdleClock>,
    pod: &ActivePod,
    now: Instant,
) -> &'a mut IdleClock {
    if clock.as_ref().is_some_and(|clock| clock.pod_id != pod.id) {
        *clock = None;
    }
    clock.get_or_insert_with(|| IdleClock::new(pod.id.clone(), now))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    const MODEL: &str = "bartowski/phi-4-GGUF:Q4_K_M";

    fn pod(ready: bool) -> ActivePod {
        PodSpec::new(
            "NVIDIA GeForce RTX 4090",
            ModelRef::parse(MODEL).unwrap(),
            "t0k3n".into(),
        )
        .unwrap()
        .deployed(
            Placement {
                id: "abc123".into(),
                endpoint: "https://abc123-8080.proxy.runpod.net".into(),
            },
            1_000,
        )
        .with_ready(ready)
    }

    impl ActivePod {
        fn with_ready(mut self, ready: bool) -> Self {
            self.ready = ready;
            self
        }
    }

    fn settings(pod: Option<ActivePod>, idle_timeout_minutes: u32) -> GpuSettings {
        GpuSettings {
            idle_timeout_minutes,
            pod,
        }
    }

    /// A host whose pod answers with `load` (or not at all), is `gone` or
    /// not, and records whether it was terminated.
    struct Host {
        load: Cell<Option<ServerLoad>>,
        gone: bool,
        terminated: RefCell<Vec<String>>,
    }

    impl Host {
        fn serving(decodes: u64, busy: bool) -> Self {
            Self {
                load: Cell::new(Some(ServerLoad { decodes, busy })),
                gone: false,
                terminated: RefCell::default(),
            }
        }

        fn silent(gone: bool) -> Self {
            Self {
                load: Cell::new(None),
                gone,
                terminated: RefCell::default(),
            }
        }
    }

    impl PodHost for Host {
        fn server_load(&self, _pod: &ActivePod) -> Option<ServerLoad> {
            self.load.get()
        }

        fn is_gone(&self, _id: &str) -> Result<bool, String> {
            Ok(self.gone)
        }

        fn terminate(&self, id: &str) -> Result<(), String> {
            self.terminated.borrow_mut().push(id.to_owned());
            Ok(())
        }
    }

    #[test]
    fn a_model_is_an_owner_and_repo_with_an_optional_quant() {
        for good in [
            MODEL,
            "ggml-org/gemma-4-E4B-it-GGUF",
            " deepreinforce-ai/Ornith-1.0-9B-GGUF:Q4_K_M ",
        ] {
            assert_eq!(ModelRef::parse(good).unwrap().as_str(), good.trim());
        }
        for bad in [
            "",
            "phi-4",
            "owner/",
            "/repo",
            "owner/repo:",
            "owner/repo:Q4-K",
            "owner/repo/extra",
            "owner/repo --api-key x",
            "owner/re po",
        ] {
            assert!(ModelRef::parse(bad).is_err(), "{bad:?} was accepted");
        }
    }

    #[test]
    fn llama_cpp_serves_the_model_under_its_reference_behind_the_token() {
        let spec = PodSpec::new(
            " NVIDIA L40S ",
            ModelRef::parse(MODEL).unwrap(),
            "t0k3n".into(),
        )
        .unwrap();
        assert_eq!(spec.gpu_type, "NVIDIA L40S");
        let args = spec.server_args();
        let after = |flag: &str| {
            let at = args.iter().position(|arg| arg == flag).unwrap();
            args[at + 1].as_str()
        };
        assert_eq!(after("-hf"), MODEL);
        assert_eq!(after("--alias"), MODEL);
        assert_eq!(after("--port"), "8080");
        assert_eq!(after("--api-key"), "t0k3n");
        assert!(args.iter().any(|arg| arg == "--metrics"));
        assert!(PodSpec::new(" ", ModelRef::parse(MODEL).unwrap(), "t".into()).is_err());
    }

    #[test]
    fn the_gateway_reaches_the_pod_through_its_v1_path_with_its_token() {
        assert_eq!(
            pod(true).llamacpp_env(),
            vec![
                (
                    "LLAMACPP_API_URL",
                    "https://abc123-8080.proxy.runpod.net/v1".to_owned()
                ),
                ("LLAMACPP_API_KEY", "t0k3n".to_owned()),
            ]
        );
    }

    #[test]
    fn the_record_round_trips_and_a_missing_timeout_is_five_minutes() {
        let saved = settings(Some(pod(true)), 12);
        let text = serde_norway::to_string(&saved).unwrap();
        assert_eq!(serde_norway::from_str::<GpuSettings>(&text).unwrap(), saved);
        assert_eq!(
            serde_norway::from_str::<GpuSettings>("{}").unwrap(),
            GpuSettings::default()
        );
        let tampered = text.replace(MODEL, "owner/repo --rm");
        assert!(serde_norway::from_str::<GpuSettings>(&tampered).is_err());
    }

    #[test]
    fn metrics_give_the_decode_count_and_whether_a_request_runs() {
        let metrics = "# HELP llamacpp:n_decode_total Total number of llama_decode() calls\n\
                       # TYPE llamacpp:n_decode_total counter\n\
                       llamacpp:n_decode_total 1.23457e+06\n\
                       llamacpp:n_decode_total_extra 9\n\
                       llamacpp:requests_processing 1\n";
        assert_eq!(
            ServerLoad::from_metrics(metrics),
            Some(ServerLoad {
                decodes: 1_234_570,
                busy: true
            })
        );
        assert_eq!(ServerLoad::from_metrics("Loading model"), None);
    }

    #[test]
    fn no_pod_means_nothing_to_watch() {
        let mut clock = Some(IdleClock::new("old".into(), Instant::now()));
        let look = look(
            &settings(None, 5),
            &Host::silent(false),
            &mut clock,
            Instant::now(),
            0,
        );
        assert_eq!(look, Ok(Look::NoPod));
        assert!(clock.is_none());
    }

    #[test]
    fn a_pod_becomes_ready_once_llama_cpp_answers() {
        let host = Host::silent(false);
        let start = Instant::now();
        let mut clock = None;
        let starting = settings(Some(pod(false)), 5);
        assert_eq!(
            look(&starting, &host, &mut clock, start, 1_060),
            Ok(Look::Starting)
        );
        host.load.set(Some(ServerLoad {
            decodes: 0,
            busy: false,
        }));
        assert_eq!(
            look(&starting, &host, &mut clock, start, 1_070),
            Ok(Look::BecameReady)
        );
        assert!(Look::BecameReady.changes_pod());
        assert!(!Look::Serving.changes_pod());
    }

    #[test]
    fn a_pod_terminated_elsewhere_is_gone() {
        let look = look(
            &settings(Some(pod(true)), 5),
            &Host::silent(true),
            &mut None,
            Instant::now(),
            1_060,
        );
        assert_eq!(look, Ok(Look::Gone));
    }

    #[test]
    fn a_pod_that_never_serves_is_ended_after_the_startup_limit_unless_pods_never_end() {
        let host = Host::silent(false);
        let late = 1_000 + STARTUP_LIMIT.as_secs();
        let starting = Some(pod(false));
        assert_eq!(
            look(
                &settings(starting.clone(), 0),
                &host,
                &mut None,
                Instant::now(),
                late
            ),
            Ok(Look::Starting)
        );
        assert_eq!(
            look(
                &settings(starting, 5),
                &host,
                &mut None,
                Instant::now(),
                late
            ),
            Ok(Look::Ended)
        );
        assert_eq!(*host.terminated.borrow(), vec!["abc123".to_owned()]);
    }

    #[test]
    fn a_ready_pod_is_ended_once_idle_past_the_timeout() {
        let host = Host::serving(40, false);
        let ready = settings(Some(pod(true)), 5);
        let start = Instant::now();
        let minute = Duration::from_secs(60);
        let mut clock = None;
        let mut look_at = |after: Duration| look(&ready, &host, &mut clock, start + after, 0);

        assert_eq!(look_at(Duration::ZERO), Ok(Look::Serving));
        host.load.set(Some(ServerLoad {
            decodes: 90,
            busy: false,
        }));
        assert_eq!(look_at(3 * minute), Ok(Look::Serving));
        host.load.set(Some(ServerLoad {
            decodes: 90,
            busy: true,
        }));
        assert_eq!(look_at(7 * minute), Ok(Look::Serving));
        host.load.set(Some(ServerLoad {
            decodes: 90,
            busy: false,
        }));
        assert_eq!(look_at(11 * minute), Ok(Look::Serving));
        assert!(host.terminated.borrow().is_empty());
        assert_eq!(look_at(12 * minute), Ok(Look::Ended));
        assert_eq!(*host.terminated.borrow(), vec!["abc123".to_owned()]);
    }

    #[test]
    fn a_ready_pod_whose_llama_cpp_stops_answering_is_ended_after_the_timeout() {
        let host = Host::serving(40, false);
        let ready = settings(Some(pod(true)), 5);
        let start = Instant::now();
        let minute = Duration::from_secs(60);
        let mut clock = None;
        assert_eq!(look(&ready, &host, &mut clock, start, 0), Ok(Look::Serving));
        host.load.set(None);
        assert_eq!(
            look(&ready, &host, &mut clock, start + 4 * minute, 0),
            Ok(Look::Starting)
        );
        assert!(host.terminated.borrow().is_empty());
        assert_eq!(
            look(&ready, &host, &mut clock, start + 5 * minute, 0),
            Ok(Look::Ended)
        );
        assert_eq!(*host.terminated.borrow(), vec!["abc123".to_owned()]);
        assert_eq!(
            look(
                &settings(Some(pod(true)), 0),
                &host,
                &mut None,
                start + 5 * minute,
                0
            ),
            Ok(Look::Starting)
        );
    }

    #[test]
    fn a_pod_with_no_timeout_serves_however_long_it_idles() {
        let host = Host::serving(40, false);
        let ready = settings(Some(pod(true)), 0);
        let start = Instant::now();
        let mut clock = None;
        let day = Duration::from_secs(24 * 60 * 60);
        assert_eq!(look(&ready, &host, &mut clock, start, 0), Ok(Look::Serving));
        assert_eq!(
            look(&ready, &host, &mut clock, start + day, 0),
            Ok(Look::Serving)
        );
    }

    #[test]
    fn a_new_pod_starts_its_own_idle_clock() {
        let host = Host::serving(40, false);
        let start = Instant::now();
        let mut clock = Some(IdleClock::new("old-pod".into(), start));
        let later = start + Duration::from_secs(60 * 60);
        assert_eq!(
            look(&settings(Some(pod(true)), 5), &host, &mut clock, later, 0),
            Ok(Look::Serving)
        );
        assert_eq!(clock.unwrap().idle_for(later), Duration::ZERO);
    }
}
