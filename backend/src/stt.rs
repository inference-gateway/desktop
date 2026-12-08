use crate::cli::infer::gateway_url;
use crate::env::mock_mode;
use crate::error::blocking_string;
use std::time::Duration;
use ureq::http::StatusCode;
use ureq::unversioned::multipart::{Form, Part};

/// The gateway's built-in whisper.cpp model.
const TRANSCRIPTION_MODEL: &str = "local/whisper-tiny";
const TRANSCRIPTIONS_PATH: &str = "/v1/audio/transcriptions";
const MODEL_FIELD: &str = "model";
const FILE_FIELD: &str = "file";
const RECORDING_FILE_NAME: &str = "speech.wav";
const WAV_MEDIA_TYPE: &str = "audio/wav";
const MOCK_TRANSCRIPT: &str = "this is a mock transcription";

/// Covers the gateway's own two-minute transcription limit and the upload.
const TRANSCRIBE_TIMEOUT: Duration = Duration::from_secs(150);

/// The gateway's answer to a json transcription.
#[derive(serde::Deserialize)]
struct Transcription {
    text: String,
}

/// The text spoken in a WAV recording (16 kHz mono, produced by the WebView),
/// transcribed by the gateway. Mock mode hears the same sentence every time.
#[tauri::command]
pub(crate) async fn transcribe_audio(wav: Vec<u8>) -> Result<String, String> {
    if mock_mode() {
        return Ok(MOCK_TRANSCRIPT.into());
    }
    blocking_string(move || transcribe(&wav)).await
}

fn transcribe(wav: &[u8]) -> Result<String, String> {
    let url = format!(
        "{}{}",
        gateway_url().trim_end_matches('/'),
        TRANSCRIPTIONS_PATH
    );
    let recording = Part::bytes(wav)
        .file_name(RECORDING_FILE_NAME)
        .mime_str(WAV_MEDIA_TYPE)
        .map_err(|e| e.to_string())?;
    let form = Form::new()
        .text(MODEL_FIELD, TRANSCRIPTION_MODEL)
        .part(FILE_FIELD, recording);
    let mut resp = ureq::post(&url)
        .config()
        .timeout_global(Some(TRANSCRIBE_TIMEOUT))
        .http_status_as_error(false)
        .build()
        .send(form)
        .map_err(|e| format!("Gateway unreachable at {url}: {e}"))?;
    let body = resp
        .body_mut()
        .read_to_string()
        .map_err(|e| e.to_string())?;
    transcript_text(resp.status(), &body, &url)
}

/// The text of a transcription, or why the gateway at `url` refused it, in
/// words the composer can show.
fn transcript_text(status: StatusCode, body: &str, url: &str) -> Result<String, String> {
    match status {
        StatusCode::OK => serde_json::from_str::<Transcription>(body)
            .map(|t| t.text)
            .map_err(|e| format!("Unexpected transcription from the gateway: {e}")),
        StatusCode::NOT_FOUND => Err(format!(
            "The gateway at {url} does not transcribe - update it, or start it with TRANSCRIPTIONS_ENABLED=true"
        )),
        StatusCode::SERVICE_UNAVAILABLE => Err(format!(
            "The gateway is still preparing the voice model - try again shortly ({})",
            gateway_error(body)
        )),
        _ => Err(gateway_error(body)),
    }
}

/// The message of the gateway's `{"error": ...}` body, or the body itself.
fn gateway_error(body: &str) -> String {
    serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v["error"].as_str().map(str::to_owned))
        .unwrap_or_else(|| body.trim().to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    const URL: &str = "http://localhost:8080/v1/audio/transcriptions";

    #[test]
    fn a_transcription_yields_its_text() {
        assert_eq!(
            transcript_text(StatusCode::OK, r#"{"text":"Hello world."}"#, URL),
            Ok("Hello world.".to_owned())
        );
        assert_eq!(
            transcript_text(StatusCode::OK, r#"{"text":""}"#, URL),
            Ok(String::new()),
            "silence transcribes to nothing"
        );
    }

    #[test]
    fn a_refusal_says_what_to_do() {
        let missing = transcript_text(StatusCode::NOT_FOUND, "", URL).unwrap_err();
        assert!(missing.contains(URL) && missing.contains("TRANSCRIPTIONS_ENABLED=true"));

        let downloading = transcript_text(
            StatusCode::SERVICE_UNAVAILABLE,
            r#"{"error":"transcription assets are still downloading (42%)"}"#,
            URL,
        )
        .unwrap_err();
        assert!(downloading.contains("try again shortly") && downloading.contains("42%"));

        assert_eq!(
            transcript_text(
                StatusCode::BAD_REQUEST,
                r#"{"error":"the audio could not be decoded"}"#,
                URL
            ),
            Err("the audio could not be decoded".to_owned())
        );
    }
}
