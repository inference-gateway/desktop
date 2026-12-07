use super::pod::{ActivePod, LLAMA_SERVER_PORT, Placement, PodHost, PodSpec, ServerLoad};
use super::runpod::RunPod;
use crate::cli::config::{RUNPOD_API_KEY, read_auth};
use crate::env::mock_mode;
use serde::Serialize;
use std::time::Duration;

/// How long a look at llama.cpp's metrics may take before the pod counts as
/// not serving.
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);

/// One pod of the account as the pod list shows it, its hourly rate in USD
/// when the cloud tells it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub(crate) struct CloudPod {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) status: String,
    pub(crate) gpu: String,
    pub(crate) cost_per_hour: Option<f64>,
}

/// What the desktop asks of an on-demand GPU provider. RunPod is the one
/// provider, and mock mode swaps in `MockCloud` in one place, `cloud`.
pub(crate) trait GpuCloud: PodHost {
    /// Rents a GPU running llama.cpp as `spec` says. Billing starts here.
    fn deploy(&self, spec: &PodSpec) -> Result<Placement, String>;
    /// Every pod of the account, whoever started it.
    fn list(&self) -> Result<Vec<CloudPod>, String>;
}

/// The cloud for the RunPod API key in auth.yaml, or its stand-in in mock
/// mode. Either needs the key, so mock mode walks the same steps.
pub(crate) fn cloud() -> Result<Box<dyn GpuCloud>, String> {
    let key = read_auth()
        .remove(RUNPOD_API_KEY)
        .unwrap_or_default()
        .trim()
        .to_owned();
    if key.is_empty() {
        return Err("Add your RunPod API key first".into());
    }
    if mock_mode() {
        return Ok(Box::new(MockCloud));
    }
    Ok(Box::new(RunPod::new(&key)))
}

/// What llama.cpp on the pod has done, `None` while it cannot answer - the
/// pod is starting, the model is loading, or the pod is gone.
pub(crate) fn llama_server_load(pod: &ActivePod) -> Option<ServerLoad> {
    let config = ureq::Agent::config_builder()
        .timeout_global(Some(PROBE_TIMEOUT))
        .build();
    let text = ureq::Agent::new_with_config(config)
        .get(format!("{}/metrics", pod.endpoint))
        .header("Authorization", format!("Bearer {}", pod.token))
        .call()
        .ok()?
        .body_mut()
        .read_to_string()
        .ok()?;
    ServerLoad::from_metrics(&text)
}

const MOCK_POD_ID: &str = "mock-pod";

/// A cloud that rents nothing: a pod serves as soon as it is deployed, does
/// no work, and stays until it is terminated. The account holds one other pod.
struct MockCloud;

impl PodHost for MockCloud {
    fn server_load(&self, _pod: &ActivePod) -> Option<ServerLoad> {
        Some(ServerLoad {
            decodes: 0,
            busy: false,
        })
    }

    fn is_gone(&self, _id: &str) -> Result<bool, String> {
        Ok(false)
    }

    fn terminate(&self, _id: &str) -> Result<(), String> {
        Ok(())
    }
}

impl GpuCloud for MockCloud {
    fn deploy(&self, _spec: &PodSpec) -> Result<Placement, String> {
        Ok(Placement {
            id: MOCK_POD_ID.into(),
            endpoint: format!("https://{MOCK_POD_ID}-{LLAMA_SERVER_PORT}.proxy.runpod.net"),
        })
    }

    fn list(&self) -> Result<Vec<CloudPod>, String> {
        Ok(vec![CloudPod {
            id: "mock-training-pod".into(),
            name: "mock-training-pod".into(),
            status: "RUNNING".into(),
            gpu: "NVIDIA RTX A6000".into(),
            cost_per_hour: Some(0.49),
        }])
    }
}
