use crate::cli::binaries::{self, owned_bin};
use crate::download::{ProgressEvent, sha256_digest};
use crate::env::{infer_dir, mock_mode};
use std::io::{Read, Write};
use std::path::PathBuf;
use tauri::ipc::Channel;

// --- Speech-to-text (desktop-owned whisper.cpp) ---
// The desktop owns its own STT: it resolves a whisper.cpp binary (the CLI-managed
// copy, see binaries.rs, then the CLI's whisper-cli/whisper-cpp candidates on
// PATH) and downloads the GGML model from HuggingFace into ~/.infer/models/whisper.
// Audio is captured in the WebView and handed here as WAV bytes; whisper turns it
// into text. No ffmpeg, no CGO.

pub(crate) const WHISPER_MODEL_FILE: &str = "ggml-tiny.bin";
pub(crate) const WHISPER_MODEL_URL: &str =
    "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.bin";
pub(crate) const WHISPER_MODEL_SHA256: &str =
    "be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21";

pub(crate) fn whisper_model_path() -> PathBuf {
    infer_dir()
        .join("models")
        .join("whisper")
        .join(WHISPER_MODEL_FILE)
}

pub(crate) fn is_executable_file(p: &std::path::Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(p)
            .map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        p.is_file()
    }
}

/// First matching executable named `name` on PATH.
pub(crate) fn find_on_path(name: &str) -> Option<PathBuf> {
    for dir in std::env::split_paths(&crate::env::composed_path()) {
        let candidate = dir.join(name);
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
        #[cfg(windows)]
        {
            let exe = dir.join(format!("{}.exe", name));
            if is_executable_file(&exe) {
                return Some(exe);
            }
        }
    }
    None
}

/// Resolve the whisper binary: WHISPER_BIN override, then the CLI-managed copy in
/// ~/.infer/bin/tools, then whisper-cli/whisper-cpp on PATH. `None` drives the
/// greyed-out mic in the UI.
pub(crate) fn whisper_bin_path() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("WHISPER_BIN") {
        let pb = PathBuf::from(p);
        if pb.exists() {
            return Some(pb);
        }
    }
    if let Some(p) = owned_bin("whisper-cli") {
        return Some(p);
    }
    ["whisper-cli", "whisper-cpp"]
        .iter()
        .find_map(|name| find_on_path(name))
}

/// Stream `reader` into `tmp`, reporting (received, total) progress. Leaves `tmp`
/// on error for the caller to remove.
pub(crate) fn stream_to_file(
    mut reader: impl Read,
    tmp: &std::path::Path,
    total: u64,
    mut on_progress: impl FnMut(u64, u64),
) -> Result<(), String> {
    let mut file = std::fs::File::create(tmp).map_err(|e| e.to_string())?;
    let mut buf = [0u8; 8192];
    let mut received = 0u64;
    loop {
        let n = reader.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        received += n as u64;
        file.write_all(&buf[..n]).map_err(|e| e.to_string())?;
        on_progress(received, total);
    }
    Ok(())
}

/// Verify the downloaded `.partial` model against the pinned `WHISPER_MODEL_SHA256`
/// and remove it on mismatch, so a corrupted or swapped file never reaches whisper.cpp.
fn verify_model_digest(tmp: &std::path::Path) -> Result<(), String> {
    let digest = sha256_digest(tmp)?;
    if digest == WHISPER_MODEL_SHA256 {
        return Ok(());
    }
    let _ = std::fs::remove_file(tmp);
    Err(format!(
        "Whisper model checksum mismatch: expected {}, got {} - refusing to install it",
        WHISPER_MODEL_SHA256, digest
    ))
}

/// Ensure the GGML model exists, downloading it once (atomic temp -> rename).
/// The download is checked against the SHA-256 pinned in `WHISPER_MODEL_SHA256`;
/// when the model URL changes, refresh it with the `oid sha256:` of the HuggingFace
/// LFS pointer at https://huggingface.co/ggerganov/whisper.cpp/raw/main/ggml-tiny.bin.
pub(crate) fn ensure_whisper_model(on_progress: impl FnMut(u64, u64)) -> Result<PathBuf, String> {
    let dest = whisper_model_path();
    if dest.exists() {
        return Ok(dest);
    }
    let dir = dest.parent().ok_or("bad model path")?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let tmp = dir.join(format!("{}.partial", WHISPER_MODEL_FILE));
    let resp = ureq::get(WHISPER_MODEL_URL)
        .call()
        .map_err(|e| format!("Failed to download model: {}", e))?;
    let total: u64 = resp
        .headers()
        .get("Content-Length")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    let reader = resp.into_body().into_reader();
    if let Err(e) = stream_to_file(reader, &tmp, total, on_progress) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    verify_model_digest(&tmp)?;
    std::fs::rename(&tmp, &dest).map_err(|e| e.to_string())?;
    Ok(dest)
}

/// Strip whisper's bracketed non-speech markers ([BLANK_AUDIO], (music), ...)
/// and collapse whitespace. A no-speech clip therefore yields "".
pub(crate) fn clean_transcript(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut sq = 0i32;
    let mut rp = 0i32;
    for c in raw.chars() {
        match c {
            '[' => sq += 1,
            ']' if sq > 0 => sq -= 1,
            '(' => rp += 1,
            ')' if rp > 0 => rp -= 1,
            _ if sq == 0 && rp == 0 => out.push(c),
            _ => {}
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub(crate) fn next_tmp_id() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    COUNTER.fetch_add(1, Ordering::Relaxed)
}

pub(crate) fn run_whisper(
    bin: &std::path::Path,
    model: &std::path::Path,
    wav: &std::path::Path,
) -> Result<String, String> {
    let output = crate::env::command(bin)
        .arg("-m")
        .arg(model)
        .arg("-f")
        .arg(wav)
        .arg("-nt")
        .arg("-np")
        .output()
        .map_err(|e| format!("Failed to run whisper: {}", e))?;
    if !output.status.success() {
        return Err(format!(
            "whisper failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(clean_transcript(&String::from_utf8_lossy(&output.stdout)))
}

#[derive(Clone, serde::Serialize)]
pub(crate) struct SttStatus {
    binary: bool,
    model: bool,
    downloadable: bool,
    hint: String,
}

/// The speech-to-text engine behind the mic. The commands ask through this,
/// so mock mode swaps whisper for `MockStt` in one place, `stt`.
trait Stt {
    /// Whether voice input is usable and, if not, why - so the frontend can
    /// grey the mic and show the right tooltip.
    fn status(&self) -> SttStatus;
    /// Makes sure the binary and the model are present, reporting progress the
    /// way the CLI install does.
    fn prepare(&self, on_event: &Channel<ProgressEvent>) -> Result<(), String>;
    /// The text spoken in WAV bytes (16kHz mono, produced by the WebView).
    fn transcribe(&self, wav: &[u8]) -> Result<String, String>;
}

fn stt() -> Box<dyn Stt> {
    if mock_mode() {
        Box::new(MockStt)
    } else {
        Box::new(Whisper)
    }
}

/// Voice input that is always ready and hears the same sentence every time.
struct MockStt;

impl Stt for MockStt {
    fn status(&self) -> SttStatus {
        SttStatus {
            binary: true,
            model: true,
            downloadable: false,
            hint: String::new(),
        }
    }

    fn prepare(&self, on_event: &Channel<ProgressEvent>) -> Result<(), String> {
        let _ = on_event.send(ProgressEvent::Ready);
        Ok(())
    }

    fn transcribe(&self, _wav: &[u8]) -> Result<String, String> {
        Ok("this is a mock transcription".into())
    }
}

/// whisper.cpp with the GGML model in ~/.infer/models/whisper.
struct Whisper;

impl Stt for Whisper {
    fn status(&self) -> SttStatus {
        let binary = whisper_bin_path().is_some();
        let downloadable = !binary && binaries::has_prebuilt("whisper-cli");
        let hint = if !binary && !downloadable {
            "No prebuilt voice tools for this platform - install whisper-cli or whisper-cpp on PATH (or set WHISPER_BIN) to enable voice input".into()
        } else {
            String::new()
        };
        SttStatus {
            binary,
            model: whisper_model_path().exists(),
            downloadable,
            hint,
        }
    }

    fn prepare(&self, on_event: &Channel<ProgressEvent>) -> Result<(), String> {
        let _ = on_event.send(ProgressEvent::Checking);
        if whisper_bin_path().is_none() {
            binaries::ensure(&["whisper-cli"], on_event)?;
        }
        ensure_whisper_model(|received, total| {
            let _ = on_event.send(ProgressEvent::Downloading { received, total });
        })?;
        let _ = on_event.send(ProgressEvent::Ready);
        Ok(())
    }

    fn transcribe(&self, wav: &[u8]) -> Result<String, String> {
        let bin = whisper_bin_path().ok_or("whisper-cli not found")?;
        let model = ensure_whisper_model(|_, _| {})?;
        let tmp = std::env::temp_dir().join(format!(
            "infer-stt-{}-{}.wav",
            std::process::id(),
            next_tmp_id()
        ));
        std::fs::write(&tmp, wav).map_err(|e| e.to_string())?;
        let result = run_whisper(&bin, &model, &tmp);
        let _ = std::fs::remove_file(&tmp);
        result
    }
}

#[tauri::command]
pub(crate) async fn stt_status() -> Result<SttStatus, String> {
    tokio::task::spawn_blocking(|| stt().status())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn prepare_stt(on_event: Channel<ProgressEvent>) -> Result<(), String> {
    tokio::task::spawn_blocking(move || stt().prepare(&on_event))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn transcribe_audio(wav: Vec<u8>) -> Result<String, String> {
    tokio::task::spawn_blocking(move || stt().transcribe(&wav))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mock_voice_input_is_ready_and_hears_one_sentence() {
        let status = MockStt.status();
        assert!(status.binary && status.model && !status.downloadable);
        assert_eq!(status.hint, "");
        assert_eq!(
            MockStt.transcribe(&[]),
            Ok("this is a mock transcription".to_owned())
        );
    }

    #[test]
    fn test_clean_transcript_strips_markers() {
        assert_eq!(clean_transcript(" [BLANK_AUDIO] "), "");
        assert_eq!(clean_transcript("(music) hello  world\n"), "hello world");
        assert_eq!(
            clean_transcript("  Create a file  named test.txt  "),
            "Create a file named test.txt"
        );
        assert_eq!(clean_transcript("hi (typing) there [noise]"), "hi there");
    }

    #[test]
    fn corrupted_model_download_is_rejected_and_removed() {
        let tmp = std::env::temp_dir().join(format!(
            "infer-stt-test-{}-{}.partial",
            std::process::id(),
            next_tmp_id()
        ));
        std::fs::write(&tmp, b"a corrupted whisper model").unwrap();

        let result = verify_model_digest(&tmp);

        assert!(result.is_err(), "a wrong digest must be rejected");
        assert!(!tmp.exists(), "the rejected model file must be deleted");
    }
}
