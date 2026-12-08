use super::cloud::{CloudPod, GpuCloud, llama_server_load};
use super::pod::{
    ActivePod, LLAMA_SERVER_IMAGE, LLAMA_SERVER_PORT, POD_NAME, Placement, PodHost, PodSpec,
    ServerLoad,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;

const API_BASE: &str = "https://api.runpod.io/v2";

/// How long one RunPod call may take before the desktop gives up on it.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// Container disk for the image and the downloaded GGUF, in GB.
const CONTAINER_DISK_GB: u32 = 50;

/// The oldest CUDA a host may run: llama.cpp's CUDA image needs at least it.
const MIN_CUDA_VERSION: &str = "12.8";

/// RunPod pod states after which a pod no longer runs.
const GONE_STATUSES: [&str; 4] = ["EXITED", "STOPPED", "TERMINATING", "TERMINATED"];

/// The most of RunPod's error text an error message keeps.
const MAX_ERROR_DETAIL_CHARS: usize = 300;

const NOT_FOUND: u16 = 404;

/// A pod as RunPod's v2 API spells it, the fields the desktop reads.
#[derive(Deserialize)]
struct Pod {
    #[serde(default)]
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    status: String,
    #[serde(default)]
    gpu: Option<Gpu>,
    #[serde(default)]
    cost: Option<f64>,
}

#[derive(Deserialize)]
struct Gpu {
    #[serde(default)]
    id: String,
}

#[derive(Deserialize)]
struct PodList {
    #[serde(default)]
    pods: Vec<Pod>,
}

impl From<Pod> for CloudPod {
    fn from(pod: Pod) -> Self {
        Self {
            id: pod.id,
            name: pod.name,
            status: pod.status,
            gpu: pod.gpu.map(|gpu| gpu.id).unwrap_or_default(),
            cost_per_hour: pod.cost,
        }
    }
}

/// A RunPod answer: its HTTP status and body.
struct Reply {
    status: u16,
    body: String,
}

impl Reply {
    fn succeeded(&self) -> bool {
        (200..300).contains(&self.status)
    }

    fn error(&self) -> String {
        runpod_error(self.status, &self.body)
    }

    fn json<T: serde::de::DeserializeOwned>(&self) -> Result<T, String> {
        serde_json::from_str(&self.body).map_err(|e| format!("unexpected RunPod answer: {e}"))
    }
}

/// RunPod's v2 REST API for the owner of an API key, every call bounded by
/// `REQUEST_TIMEOUT`. It translates RunPod's JSON into the GPU domain, so
/// RunPod's shapes never leave this file.
pub(crate) struct RunPod {
    http: ureq::Agent,
    authorization: String,
}

impl RunPod {
    pub(crate) fn new(api_key: &str) -> Self {
        let config = ureq::Agent::config_builder()
            .timeout_global(Some(REQUEST_TIMEOUT))
            .http_status_as_error(false)
            .build();
        Self {
            http: ureq::Agent::new_with_config(config),
            authorization: format!("Bearer {}", api_key.trim()),
        }
    }

    fn reply(
        answer: Result<ureq::http::Response<ureq::Body>, ureq::Error>,
    ) -> Result<Reply, String> {
        let mut response = answer.map_err(|e| format!("RunPod is unreachable: {e}"))?;
        let status = response.status().as_u16();
        let body = response
            .body_mut()
            .read_to_string()
            .map_err(|e| format!("RunPod {status}: unreadable answer: {e}"))?;
        Ok(Reply { status, body })
    }

    fn get(&self, path: &str) -> Result<Reply, String> {
        Self::reply(
            self.http
                .get(format!("{API_BASE}{path}"))
                .header("Authorization", &self.authorization)
                .call(),
        )
    }
}

impl PodHost for RunPod {
    fn server_load(&self, pod: &ActivePod) -> Option<ServerLoad> {
        llama_server_load(pod)
    }

    fn is_gone(&self, id: &str) -> Result<bool, String> {
        let reply = self.get(&format!("/pods/{id}"))?;
        if reply.status == NOT_FOUND {
            return Ok(true);
        }
        if !reply.succeeded() {
            return Err(reply.error());
        }
        let pod: Pod = reply.json()?;
        Ok(GONE_STATUSES.contains(&pod.status.as_str()))
    }

    fn terminate(&self, id: &str) -> Result<(), String> {
        let reply = Self::reply(
            self.http
                .delete(format!("{API_BASE}/pods/{id}"))
                .header("Authorization", &self.authorization)
                .call(),
        )?;
        if reply.succeeded() || reply.status == NOT_FOUND {
            return Ok(());
        }
        Err(reply.error())
    }
}

impl GpuCloud for RunPod {
    fn deploy(&self, spec: &PodSpec) -> Result<Placement, String> {
        let reply = Self::reply(
            self.http
                .post(format!("{API_BASE}/pods"))
                .header("Authorization", &self.authorization)
                .send_json(create_body(spec)),
        )?;
        if !reply.succeeded() {
            return Err(reply.error());
        }
        let id = created_pod_id(&reply.json()?)?;
        Ok(Placement {
            endpoint: proxy_url(&id),
            id,
        })
    }

    /// The first page of pods, newest first. shortcut: one page holds 1000
    /// pods, follow `pagination.nextCursor` once an account has more.
    fn list(&self) -> Result<Vec<CloudPod>, String> {
        let reply = self.get("/pods")?;
        if !reply.succeeded() {
            return Err(reply.error());
        }
        let list: PodList = reply.json()?;
        Ok(list.pods.into_iter().map(CloudPod::from).collect())
    }
}

/// The create body for one GPU on RunPod's secure cloud, running llama.cpp
/// with `spec`'s arguments and exposing its port through RunPod's proxy.
fn create_body(spec: &PodSpec) -> Value {
    json!({
        "name": POD_NAME,
        "image": LLAMA_SERVER_IMAGE,
        "cmd": spec.server_args(),
        "ports": [format!("{LLAMA_SERVER_PORT}/http")],
        "disk": CONTAINER_DISK_GB,
        "cloud": "SECURE",
        "gpu": {
            "id": spec.gpu_type,
            "count": 1,
            "minCudaVersion": MIN_CUDA_VERSION,
        },
    })
}

/// The new pod's id, from the pod RunPod answers with. The id ends up in a
/// URL path and a host name, so only letters, digits, `-` and `_` pass.
fn created_pod_id(created: &Value) -> Result<String, String> {
    let id = created["id"]
        .as_str()
        .or_else(|| created["pod"]["id"].as_str())
        .unwrap_or_default();
    let plain = !id.is_empty()
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'));
    if !plain {
        return Err(format!(
            "RunPod created a pod without a usable id: {created}"
        ));
    }
    Ok(id.to_owned())
}

/// The HTTPS address RunPod's proxy gives the pod's llama.cpp port.
fn proxy_url(id: &str) -> String {
    format!("https://{id}-{LLAMA_SERVER_PORT}.proxy.runpod.net")
}

/// RunPod's refusal as the person reads it: its status and the detail of its
/// problem body (or an older `error`/`message` field), else the body itself.
fn runpod_error(status: u16, body: &str) -> String {
    let problem: Option<Value> = serde_json::from_str(body).ok();
    let field = |key: &str| {
        problem
            .as_ref()
            .and_then(|problem| problem.get(key)?.as_str())
            .map(str::trim)
            .filter(|text| !text.is_empty())
    };
    let detail = ["detail", "error", "message", "title"]
        .into_iter()
        .find_map(field)
        .unwrap_or(body.trim());
    let violations: Vec<&str> = problem
        .as_ref()
        .and_then(|problem| problem["errors"].as_array())
        .map(|errors| errors.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let mut message = detail.to_owned();
    if !violations.is_empty() {
        message = format!("{message} ({})", violations.join(", "));
    }
    let message: String = message.chars().take(MAX_ERROR_DETAIL_CHARS).collect();
    if message.is_empty() {
        return format!("RunPod {status}");
    }
    format!("RunPod {status}: {message}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compute::rented_gpu::pod::ModelRef;

    #[test]
    fn a_pod_rents_one_secure_gpu_running_llama_cpp_on_its_proxied_port() {
        let spec = PodSpec::new(
            "NVIDIA GeForce RTX 4090",
            ModelRef::parse("bartowski/phi-4-GGUF:Q4_K_M").unwrap(),
            "t0k3n".into(),
        )
        .unwrap();
        let body = create_body(&spec);
        assert_eq!(body["name"], "infer-desktop");
        assert_eq!(body["image"], "ghcr.io/ggml-org/llama.cpp:server-cuda");
        assert_eq!(body["cmd"], json!(spec.server_args()));
        assert_eq!(body["ports"], json!(["8080/http"]));
        assert_eq!(body["disk"], 50);
        assert_eq!(body["cloud"], "SECURE");
        assert_eq!(
            body["gpu"],
            json!({ "id": "NVIDIA GeForce RTX 4090", "count": 1, "minCudaVersion": "12.8" })
        );
    }

    #[test]
    fn the_created_pod_id_names_its_proxy_and_nothing_else() {
        assert_eq!(
            created_pod_id(&json!({ "id": "x4k2pod9", "status": "PROVISIONING" })),
            Ok("x4k2pod9".into())
        );
        assert_eq!(
            created_pod_id(&json!({ "pod": { "id": "pod_abc123" } })),
            Ok("pod_abc123".into())
        );
        assert!(created_pod_id(&json!({})).is_err());
        assert!(created_pod_id(&json!({ "id": "evil.example.com/x" })).is_err());
        assert_eq!(
            proxy_url("x4k2pod9"),
            "https://x4k2pod9-8080.proxy.runpod.net"
        );
    }

    #[test]
    fn a_listed_pod_keeps_its_name_status_gpu_and_rate() {
        let list: PodList = serde_json::from_str(
            r#"{"pods":[{"id":"a1","name":"train","status":"RUNNING","gpu":{"id":"NVIDIA L40S","count":1},"cost":0.86},{"id":"b2","name":"cpu-box","status":"EXITED","gpu":null}],"pagination":{"hasNextPage":false}}"#,
        )
        .unwrap();
        let pods: Vec<CloudPod> = list.pods.into_iter().map(CloudPod::from).collect();
        assert_eq!(
            pods[0],
            CloudPod {
                id: "a1".into(),
                name: "train".into(),
                status: "RUNNING".into(),
                gpu: "NVIDIA L40S".into(),
                cost_per_hour: Some(0.86),
            }
        );
        assert_eq!(pods[1].gpu, "");
        assert_eq!(pods[1].cost_per_hour, None);
    }

    #[test]
    fn an_error_shows_runpods_status_and_its_reason() {
        assert_eq!(
            runpod_error(
                402,
                r#"{"title":"Payment Required","status":402,"detail":"insufficient balance"}"#
            ),
            "RunPod 402: insufficient balance"
        );
        assert_eq!(
            runpod_error(
                422,
                r#"{"title":"Unprocessable Entity","status":422,"detail":"invalid body","errors":["$.gpu.id: unknown GPU type"]}"#
            ),
            "RunPod 422: invalid body ($.gpu.id: unknown GPU type)"
        );
        assert_eq!(
            runpod_error(401, r#"{"error":"invalid api key"}"#),
            "RunPod 401: invalid api key"
        );
        assert_eq!(
            runpod_error(503, "upstream down\n"),
            "RunPod 503: upstream down"
        );
        assert_eq!(runpod_error(500, ""), "RunPod 500");
        assert_eq!(
            runpod_error(502, &"x".repeat(1_000)).len(),
            "RunPod 502: ".len() + MAX_ERROR_DETAIL_CHARS
        );
    }
}
