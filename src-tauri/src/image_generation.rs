//! Image generation. Credentials are resolved by Pi on the selected host.
//! Neither a caller-supplied endpoint nor raw upstream errors cross this boundary.
use super::{sidecar_command, SidecarChild, SidecarScript};
use crate::remote_profiles::{remote_image_command, ExecutionBinding};
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::State;

pub(crate) const SOURCE: &str = concat!(
    include_str!("image_protocols.mjs"),
    "\n",
    include_str!("image_runtime.mjs"),
    "\n",
    include_str!("image_sidecar.mjs")
);
const MAX_FRAME: usize = 34 * 1024 * 1024;
const MAX_CATALOG_REQUEST: usize = 24 * 1024;
const MAX_CATALOG_REPLY: usize = 2 * 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(300);
const MAX_JOBS: usize = 4;
type Reply = Result<Vec<u8>, String>;

struct Slot {
    cancel: Option<mpsc::Sender<Reply>>,
    child: Option<SidecarChild>,
}

impl Slot {
    fn cancel(&mut self) {
        if let Some(sender) = self.cancel.take() {
            if let Some(child) = &mut self.child {
                let _ = child.0.kill();
            }
            let _ = sender.send(Err("cancelled".into()));
        }
    }
}

#[derive(Default)]
struct Registry {
    active: HashMap<String, Slot>,
    // The abort IPC can overtake the large request it cancels.
    early: HashMap<String, Instant>,
    closed: bool,
}

#[derive(Clone, Default)]
pub struct ImageJobs(Arc<Mutex<Registry>>);

impl ImageJobs {
    fn start(&self, id: String) -> Result<Job, String> {
        if id.is_empty() || id.len() > 128 {
            return Err("invalidRequest".into());
        }
        let mut jobs = self.0.lock().map_err(|_| "unavailable")?;
        jobs.early.retain(|_, at| at.elapsed() < TIMEOUT);
        if jobs.closed || jobs.early.remove(&id).is_some() {
            return Err("cancelled".into());
        }
        if jobs.active.len() >= MAX_JOBS || jobs.active.contains_key(&id) {
            return Err("busy".into());
        }
        let (tx, rx) = mpsc::channel();
        jobs.active.insert(
            id.clone(),
            Slot {
                cancel: Some(tx),
                child: None,
            },
        );
        Ok(Job {
            jobs: self.clone(),
            id,
            rx,
            deadline: Instant::now() + TIMEOUT,
            max_reply: MAX_FRAME,
        })
    }

    fn cancel(&self, id: String) -> Result<(), String> {
        if id.is_empty() || id.len() > 128 {
            return Err("invalidRequest".into());
        }
        let mut jobs = self.0.lock().map_err(|_| "unavailable")?;
        if let Some(slot) = jobs.active.get_mut(&id) {
            slot.cancel();
        } else {
            jobs.early.retain(|_, at| at.elapsed() < TIMEOUT);
            if jobs.early.len() < 128 {
                jobs.early.insert(id, Instant::now());
            }
        }
        Ok(())
    }

    pub fn shutdown(&self) {
        if let Ok(mut jobs) = self.0.lock() {
            jobs.closed = true;
            for slot in jobs.active.values_mut() {
                slot.cancel();
            }
        }
    }
}

struct Job {
    jobs: ImageJobs,
    id: String,
    rx: mpsc::Receiver<Reply>,
    deadline: Instant,
    max_reply: usize,
}

impl Drop for Job {
    fn drop(&mut self) {
        // The child guard kills and reaps outside the shared lock, also on timeout.
        let slot = self
            .jobs
            .0
            .lock()
            .ok()
            .and_then(|mut jobs| jobs.active.remove(&self.id));
        drop(slot);
    }
}

#[derive(Clone, Copy)]
enum Transport {
    Local,
    Ssh,
}

impl Job {
    fn run(&self, command: &mut Command, data: Vec<u8>, transport: Transport) -> Reply {
        let (sender, mut stdin, stdout) = {
            let mut jobs = self.jobs.0.lock().map_err(|_| "unavailable")?;
            let slot = jobs.active.get_mut(&self.id).ok_or("cancelled")?;
            let sender = slot.cancel.clone().ok_or("cancelled")?;
            if Instant::now() >= self.deadline {
                return Err("timeout".into());
            }
            let mut child = SidecarChild(command.spawn().map_err(|_| "unavailable")?);
            let stdin = child.0.stdin.take().ok_or("unavailable")?;
            let stdout = child.0.stdout.take().ok_or("unavailable")?;
            slot.child = Some(child);
            (sender, stdin, stdout)
        };
        // Even writing a reference image can block if Node fails during startup.
        let limit = self.max_reply;
        std::thread::Builder::new()
            .spawn(move || {
                let reply = stdin
                    .write_all(&data)
                    .map_err(|_| "unavailable".to_owned())
                    .and_then(|_| {
                        match transport {
                            Transport::Local => {
                                drop(stdin);
                                read_frame(stdout, limit)
                            }
                            // The remote launcher reads one LF-terminated request.
                            // EOF before its reply is a cancellation signal.
                            Transport::Ssh => {
                                let frame = read_ssh_frame(stdout, limit);
                                drop(stdin);
                                frame
                            }
                        }
                    });
                let _ = sender.send(reply);
            })
            .map_err(|_| "unavailable")?;
        let reply = self
            .rx
            .recv_timeout(self.deadline.saturating_duration_since(Instant::now()))
            .map_err(|_| "timeout")?;
        let jobs = self.jobs.0.lock().map_err(|_| "unavailable")?;
        if jobs
            .active
            .get(&self.id)
            .and_then(|slot| slot.cancel.as_ref())
            .is_none()
        {
            return Err("cancelled".into());
        }
        reply
    }
}

fn read_frame(stdout: impl Read, limit: usize) -> Reply {
    let mut frame = Vec::new();
    BufReader::new(stdout.take(limit as u64 + 1))
        .read_until(b'\n', &mut frame)
        .map_err(|_| "invalidResponse")?;
    if frame.len() > limit {
        return Err("tooLarge".into());
    }
    Ok(frame)
}

fn read_ssh_frame(stdout: impl Read, limit: usize) -> Reply {
    // Some login shells emit a banner before the launcher's response. Bound it
    // separately and never forward those bytes or SSH errors to the webview.
    const MAX_BANNER: usize = 64 * 1024;
    let mut reader = BufReader::new(stdout.take((limit + MAX_BANNER + 1) as u64));
    let mut frame = Vec::new();
    let mut skipped = 0;
    loop {
        frame.clear();
        let count = reader
            .read_until(b'\n', &mut frame)
            .map_err(|_| "remoteUnavailable")?;
        if count == 0 || frame.last() != Some(&b'\n') {
            return Err("remoteUnavailable".into());
        }
        if frame.starts_with(b"{") {
            return if count > limit {
                Err("tooLarge".into())
            } else {
                Ok(frame)
            };
        }
        skipped += count;
        if skipped > MAX_BANNER {
            return Err("remoteUnavailable".into());
        }
    }
}

fn encode_request(request: Value) -> Reply {
    let fields = request.as_object().ok_or("invalidRequest")?;
    for (name, value) in fields {
        match name.as_str() {
            "provider" | "model" | "api" | "mainModel" | "aspectRatio" | "size" | "prompt" => {
                let limit = if name == "prompt" { 4 * 65536 } else { 4096 };
                if value.as_str().ok_or("invalidRequest")?.len() > limit {
                    return Err("tooLarge".into());
                }
            }
            "images" => {
                let images = value.as_array().ok_or("invalidRequest")?;
                if images.len() > 8 {
                    return Err("tooLarge".into());
                }
                let mut bytes = 0;
                for image in images {
                    let image = image.as_str().ok_or("invalidImage")?;
                    bytes += image.len();
                    if bytes > MAX_FRAME {
                        return Err("tooLarge".into());
                    }
                    crate::pi_settings::tool_image_bytes(image).map_err(|_| "invalidImage")?;
                }
            }
            _ => return Err("invalidRequest".into()),
        }
    }
    let mut data = serde_json::to_vec(&request).map_err(|_| "invalidRequest")?;
    data.push(b'\n');
    if data.len() > MAX_FRAME {
        return Err("tooLarge".into());
    }
    Ok(data)
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Response {
    Success { images: Vec<String> },
    Failure { error: String },
}

fn decode_response(frame: &[u8]) -> Result<Vec<String>, String> {
    match serde_json::from_slice(frame).map_err(|_| "invalidResponse")? {
        Response::Success { images } => {
            if images.is_empty() || images.len() > 8 {
                return Err("invalidResponse".into());
            }
            for image in &images {
                crate::pi_settings::tool_image_bytes(image).map_err(|_| "invalidImage")?;
            }
            Ok(images)
        }
        Response::Failure { error } => Err(helper_error(&error)),
    }
}

fn helper_error(error: &str) -> String {
    if let Some(status @ 400..=599) = error
        .strip_prefix("http:")
        .and_then(|s| s.parse::<u16>().ok())
    {
        return format!("http:{status}");
    }
    match error {
        "unsupportedOptions" | "noImages" | "invalidImage" | "invalidResponse"
        | "missingMainModel" | "unsupportedApi" | "network" | "tooLarge" | "missingModel"
        | "credentials" | "timeout" | "unsupportedInput" | "busy" | "unavailable"
        | "invalidRequest" | "cancelled" | "failed" | "remoteUnavailable" | "launcherUpgrade"
        | "invalidProtocol" | "conflict" | "inUse" | "noModels" => error.into(),
        _ => "invalidResponse".into(),
    }
}

#[tauri::command]
pub async fn pi_generate_image(
    state: State<'_, ImageJobs>,
    request_id: String,
    request: Value,
    binding: Option<ExecutionBinding>,
) -> Result<Vec<String>, String> {
    let job = state.start(request_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let needs_catalog = request
            .get("api")
            .and_then(Value::as_str)
            .is_some_and(|api| {
                !matches!(
                    api,
                    "openai-images"
                        | "openai-responses-image"
                        | "google-generative-ai-image"
                        | "xai-images"
                        | "openrouter-images"
                        | "openrouter-chat-images"
                        | "pi-image"
                )
            });
        let data = encode_request(request)?;
        decode_response(&run_helper(job, binding, data, needs_catalog)?)
    })
    .await
    .map_err(|_| "unavailable")?
}

fn run_helper(
    job: Job,
    binding: Option<ExecutionBinding>,
    data: Vec<u8>,
    needs_catalog: bool,
) -> Reply {
    match binding {
        Some(target @ ExecutionBinding::Ssh { .. }) => {
            let mut command = remote_image_command(&target, needs_catalog)?;
            return job
                .run(&mut command, data, Transport::Ssh)
                .map_err(|error| {
                    if error == "unavailable" {
                        "remoteUnavailable".to_owned()
                    } else {
                        error
                    }
                });
        }
        Some(ExecutionBinding::Local { target_id }) if target_id != "local" => {
            return Err("invalidRequest".into());
        }
        _ => {}
    }
    let script = SidecarScript::from_source(SOURCE).map_err(|_| "unavailable")?;
    let cwd = tempfile::tempdir().map_err(|_| "unavailable")?;
    let mut command = sidecar_command(&script, &[]).map_err(|_| "unavailable")?;
    command
        .current_dir(cwd.path())
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .stderr(Stdio::null());
    job.run(&mut command, data, Transport::Local)
}

fn catalog_text(value: &Value, max: usize) -> bool {
    value
        .as_str()
        .is_some_and(|s| !s.trim().is_empty() && s.len() <= max && !s.chars().any(char::is_control))
}

fn valid_revision(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        s.len() == 64
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

fn valid_protocol_id(value: &Value) -> bool {
    value
        .as_str()
        .and_then(|s| s.strip_prefix("custom-"))
        .is_some_and(|id| {
            !id.is_empty()
                && id.len() <= 48
                && !id.starts_with('-')
                && id
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
}

// The JS adapter owns the template language. At the IPC boundary only allow
// bounded JSON literals and reject credential/header containers in either direction.
fn template_value(value: &Value, depth: usize, remaining: &mut usize) -> bool {
    if depth > 10 || *remaining == 0 {
        return false;
    }
    *remaining -= 1;
    match value {
        Value::Object(fields) => fields.iter().all(|(key, item)| {
            let name = key.replace(['-', '_'], "").to_ascii_lowercase();
            key.len() <= 64
                && !matches!(
                    name.as_str(),
                    "proto"
                        | "prototype"
                        | "constructor"
                        | "key"
                        | "auth"
                        | "cookie"
                        | "bearer"
                        | "signature"
                )
                && ![
                    "header",
                    "headers",
                    "authorization",
                    "apikey",
                    "token",
                    "secret",
                    "password",
                    "accesskey",
                    "privatekey",
                    "credential",
                    "credentials",
                ]
                .iter()
                .any(|suffix| name.ends_with(*suffix))
                && template_value(item, depth + 1, remaining)
        }),
        Value::Array(items) => items
            .iter()
            .all(|item| template_value(item, depth + 1, remaining)),
        Value::String(text) => {
            text.len() <= 16384
                && !text.chars().any(char::is_control)
                && !text.contains("//")
                && !text.to_ascii_lowercase().contains("bearer ")
        }
        _ => true,
    }
}

fn valid_protocol(value: &Value, reply: bool) -> bool {
    let Some(fields) = value.as_object() else {
        return false;
    };
    let mut remaining = 512;
    fields.keys().all(|name| match name.as_str() {
        "id" | "label" | "path" | "editPath" | "resultPath" | "editResultPath" | "body"
        | "editBody" => true,
        "revision" => reply,
        _ => false,
    }) && valid_protocol_id(&value["id"])
        && (!reply || valid_revision(&value["revision"]))
        && catalog_text(&value["label"], 320)
        && catalog_text(&value["path"], 256)
        && catalog_text(&value["resultPath"], 256)
        && ["editPath", "editResultPath"]
            .iter()
            .all(|k| fields.get(*k).map_or(true, |v| catalog_text(v, 256)))
        && value["body"].is_object()
        && template_value(&value["body"], 0, &mut remaining)
        && fields.get("editBody").map_or(true, |body| {
            body.is_object() && template_value(body, 0, &mut remaining)
        })
}

fn encode_catalog_action(action: Value) -> Reply {
    let fields = action.as_object().ok_or("invalidRequest")?;
    let valid = match action["operation"].as_str() {
        Some("catalog") => fields.len() == 1,
        Some("discover") => fields.len() == 2 && catalog_text(&action["provider"], 512),
        Some("saveProtocol") => {
            fields.len() == 3
                && fields
                    .get("expectedRevision")
                    .is_some_and(|r| r.is_null() || valid_revision(r))
                && valid_protocol(&action["protocol"], false)
        }
        Some("removeProtocol") => {
            fields.len() == 3
                && valid_protocol_id(&action["id"])
                && valid_revision(&action["expectedRevision"])
        }
        _ => return Err("invalidRequest".into()),
    };
    if !valid {
        return Err("invalidProtocol".into());
    }
    let mut data = serde_json::to_vec(&action).map_err(|_| "invalidRequest")?;
    data.push(b'\n');
    if data.len() > MAX_CATALOG_REQUEST {
        return Err("tooLarge".into());
    }
    Ok(data)
}

fn valid_catalog_model(model: &Value) -> bool {
    let Some(fields) = model.as_object() else {
        return false;
    };
    fields.keys().all(|k| {
        matches!(
            k.as_str(),
            "provider" | "id" | "api" | "input" | "generate" | "edit" | "known"
        )
    }) && catalog_text(&model["provider"], 512)
        && catalog_text(&model["id"], 2048)
        && (model["api"] == "" || catalog_text(&model["api"], 512))
        && ["input", "generate", "edit"]
            .iter()
            .all(|k| model[*k].is_boolean())
        && fields.get("known").map_or(true, Value::is_boolean)
}

fn decode_catalog(frame: &[u8]) -> Result<Value, String> {
    if frame.len() > MAX_CATALOG_REPLY {
        return Err("tooLarge".into());
    }
    let mut reply: Value = serde_json::from_slice(frame).map_err(|_| "invalidResponse")?;
    if reply.as_object().map(|o| o.len()) != Some(1) {
        return Err("invalidResponse".into());
    }
    if let Some(error) = reply["error"].as_str() {
        return Err(helper_error(error));
    }
    let catalog = reply["catalog"].take();
    if catalog.as_object().map(|o| o.len()) != Some(3)
        || !catalog["models"]
            .as_array()
            .is_some_and(|models| models.iter().all(valid_catalog_model))
        || !catalog["protocols"]
            .as_array()
            .is_some_and(|protocols| protocols.iter().all(|p| valid_protocol(p, true)))
        || !catalog["issues"].as_array().is_some_and(|issues| {
            issues.iter().all(|code| {
                matches!(
                    code.as_str(),
                    Some(
                        "invalidProtocol"
                            | "conflict"
                            | "tooLarge"
                            | "unavailable"
                            | "noModels"
                            | "unsupportedApi"
                    )
                )
            })
        })
    {
        return Err("invalidResponse".into());
    }
    Ok(catalog)
}

#[tauri::command]
pub async fn pi_image_catalog(
    state: State<'_, ImageJobs>,
    binding: Option<ExecutionBinding>,
    action: Value,
) -> Result<Value, String> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let mut job = state.start(format!("catalog-{}", NEXT.fetch_add(1, Ordering::Relaxed)))?;
    job.max_reply = MAX_CATALOG_REPLY;
    job.deadline = Instant::now() + Duration::from_secs(60);
    tauri::async_runtime::spawn_blocking(move || {
        let data = encode_catalog_action(action)?;
        decode_catalog(&run_helper(job, binding, data, true)?)
    })
    .await
    .map_err(|_| "unavailable")?
}

#[tauri::command]
pub fn pi_cancel_image(state: State<'_, ImageJobs>, request_id: String) -> Result<(), String> {
    state.cancel(request_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const PNG: &str = "data:image/png;base64,iVBORw0KGgo=";

    #[test]
    fn only_inline_raster_and_known_errors_cross_the_boundary() {
        let request =
            json!({"provider":"fixture","model":"art","prompt":"test\ntext","images":[PNG]});
        let data = encode_request(request.clone()).unwrap();
        assert_eq!(data.iter().filter(|&&c| c == b'\n').count(), 1);
        assert_eq!(serde_json::from_slice::<Value>(&data).unwrap(), request);
        assert!(encode_request(json!({"baseUrl":"https://example.invalid"})).is_err());
        assert!(encode_request(json!({"apiKey":"secret"})).is_err());
        assert!(encode_request(json!({"images":["file:///local"]})).is_err());
        assert_eq!(
            decode_response(json!({"images":[PNG]}).to_string().as_bytes()).unwrap(),
            [PNG]
        );
        assert!(decode_response(br#"{"images":["https://example.invalid"]}"#).is_err());
        assert_eq!(
            decode_response(br#"{"error":"http:403"}"#).unwrap_err(),
            "http:403"
        );
        assert_eq!(
            decode_response(br#"{"error":"http:403 secret"}"#).unwrap_err(),
            "invalidResponse"
        );
        assert!(decode_response(br#"{"error":"noImages","images":[]}"#).is_err());
        assert_eq!(
            read_frame(std::io::repeat(b'x'), MAX_FRAME).unwrap_err(),
            "tooLarge"
        );
    }

    #[test]
    fn cancellation_and_capacity_are_scoped_to_request_ids() {
        let jobs = ImageJobs::default();
        jobs.cancel("early".into()).unwrap();
        assert!(matches!(jobs.start("early".into()), Err(code) if code == "cancelled"));
        let mut active: Vec<_> = (0..MAX_JOBS)
            .map(|id| jobs.start(id.to_string()).unwrap())
            .collect();
        assert!(matches!(jobs.start("full".into()), Err(code) if code == "busy"));
        active.pop();
        assert!(matches!(jobs.start("0".into()), Err(code) if code == "busy"));
        jobs.cancel("0".into()).unwrap();
        assert_eq!(active[0].rx.try_recv().unwrap().unwrap_err(), "cancelled");
        assert!(active[1].rx.try_recv().is_err());
        jobs.shutdown();
        assert_eq!(active[1].rx.try_recv().unwrap().unwrap_err(), "cancelled");
        assert!(jobs.start("new".into()).is_err());
    }

    fn isolated_node(dir: &std::path::Path) -> Command {
        let mut command = Command::new("node");
        super::super::configure_headless(&mut command);
        command
            .current_dir(dir)
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        command
    }

    #[test]
    fn image_catalog_rejects_unknown_operations_secrets_and_over_budget_replies() {
        let protocol = json!({"id":"custom-paint","label":"Paint","path":"images",
            "body":{"prompt":"$prompt"},"resultPath":"data.*.b64_json"});
        let mut action =
            json!({"operation":"saveProtocol","protocol":protocol,"expectedRevision":null});
        assert!(encode_catalog_action(action.clone()).is_ok());
        action["protocol"]["body"]["api_key"] = "bad".into();
        assert!(encode_catalog_action(action).is_err());
        assert!(
            encode_catalog_action(json!({"operation":"discover","provider":"fixture"})).is_ok()
        );
        assert!(encode_catalog_action(json!({"operation":"catalog","token":"bad"})).is_err());
        assert!(encode_catalog_action(
            json!({"operation":"removeProtocol","id":"custom-paint","expectedRevision":null})
        )
        .is_err());
        assert!(encode_catalog_action(json!({"operation":"run"})).is_err());
        let mut full =
            json!({"operation":"saveProtocol","protocol":protocol,"expectedRevision":null});
        full["protocol"]["body"]["items"] = json!(vec!["x".repeat(4096); 7]);
        assert_eq!(encode_catalog_action(full).unwrap_err(), "tooLarge");
        let mut result = json!({"catalog":{"models":[{"provider":"test","id":"art","api":"","input":false,
            "generate":false,"edit":false,"known":false}],"protocols":[protocol],"issues":["invalidProtocol"]}});
        result["catalog"]["protocols"][0]["revision"] = "a".repeat(64).into();
        let decode = |reply: &Value| decode_catalog(reply.to_string().as_bytes());
        assert_eq!(decode(&result).unwrap(), result["catalog"]);
        for path in [
            "/catalog",
            "/catalog/models/0",
            "/catalog/protocols/0",
            "/catalog/protocols/0/body",
        ] {
            let mut injected = result.clone();
            injected.pointer_mut(path).unwrap()["authorization"] = "bad".into();
            assert_eq!(decode(&injected).unwrap_err(), "invalidResponse");
        }
        assert_eq!(
            decode_catalog(br#"{"error":"http:403 sensitive"}"#).unwrap_err(),
            "invalidResponse"
        );
        assert_eq!(
            decode_catalog(br#"{"error":"conflict"}"#).unwrap_err(),
            "conflict"
        );
        assert_eq!(
            read_frame(std::io::repeat(b'x'), MAX_CATALOG_REPLY).unwrap_err(),
            "tooLarge"
        );
        assert_eq!(
            decode_catalog(&vec![b'x'; MAX_CATALOG_REPLY + 1]).unwrap_err(),
            "tooLarge"
        );
    }

    #[test]
    fn image_catalog_embedded_helper_reads_local_runtime_without_auth_or_network() {
        let root = tempfile::tempdir().unwrap();
        let fixture = root.path().join("fixture.mjs");
        std::fs::write(
            &fixture,
            r#"
            export const ModelRuntime = {create: async () => ({
                getModelsOfType: () => [{provider:"mock", id:"art", api:"openai-images",
                    input:["text","image"], apiKey:"hidden", headers:{Authorization:"hidden"}}],
                getAuth: () => { throw Error("must not resolve credentials"); }
            })};
        "#,
        )
        .unwrap();
        let script = SidecarScript::from_source(SOURCE).unwrap();
        let mut command = isolated_node(root.path());
        command
            .arg(script.0.path())
            .arg(fixture)
            .env("PI_CODING_AGENT_DIR", root.path());
        let mut job = ImageJobs::default().start("check-catalog".into()).unwrap();
        job.max_reply = MAX_CATALOG_REPLY;
        job.deadline = Instant::now() + Duration::from_secs(10);
        let request = encode_catalog_action(json!({"operation":"catalog"})).unwrap();
        let reply = job.run(&mut command, request, Transport::Local).unwrap();
        let catalog = decode_catalog(&reply).unwrap();
        assert_eq!(catalog["models"][0]["id"], "art");
        assert!(!catalog.to_string().contains("hidden"));
    }

    #[test]
    fn embedded_helper_reads_stdin_until_eof_and_returns_a_raster() {
        let root = tempfile::tempdir().unwrap();
        let fixture = root.path().join("fixture.mjs");
        std::fs::write(
            &fixture,
            r#"
            export const ModelRuntime = {create: async () => ({
                getModelOfType: () => ({api:"pi-image",input:["text","image"]}),
                generateImages: async (_,context) => ({output:context.input.slice(1)})
            })};
        "#,
        )
        .unwrap();
        let script = SidecarScript::from_source(SOURCE).unwrap();
        let mut command = isolated_node(root.path());
        command.arg(script.0.path()).arg(fixture);
        let mut job = ImageJobs::default().start("fixture".into()).unwrap();
        job.deadline = Instant::now() + Duration::from_secs(10);
        let data = encode_request(
            json!({"provider":"fixture","model":"art","prompt":"test","images":[PNG]}),
        )
        .unwrap();
        let frame = job.run(&mut command, data, Transport::Local).unwrap();
        assert_eq!(decode_response(&frame).unwrap(), [PNG]);
    }

    #[test]
    fn image_ssh_keeps_stdin_open_until_reply_and_skips_a_bounded_banner() {
        let root = tempfile::tempdir().unwrap();
        let mut command = isolated_node(root.path());
        command.args([
            "-e",
            r#"
            process.stdin.on("end", () => process.exit(1));
            let line = "";
            process.stdin.on("data", chunk => {
                line += chunk;
                if (line.endsWith("\n") && JSON.parse(line).prompt === "test") {
                    setTimeout(() => console.log('banner\n{"error":"launcherUpgrade"}'), 30);
                }
            });
        "#,
        ]);
        let mut job = ImageJobs::default().start("ssh".into()).unwrap();
        job.deadline = Instant::now() + Duration::from_secs(5);
        let data = encode_request(json!({"prompt":"test"})).unwrap();
        let frame = job.run(&mut command, data, Transport::Ssh).unwrap();
        assert_eq!(decode_response(&frame).unwrap_err(), "launcherUpgrade");
        assert_eq!(
            read_ssh_frame(&b"disconnect"[..], MAX_FRAME).unwrap_err(),
            "remoteUnavailable"
        );
        let banner = "x".repeat(64 * 1024) + "\n{}\n";
        assert_eq!(
            read_ssh_frame(banner.as_bytes(), MAX_FRAME).unwrap_err(),
            "remoteUnavailable"
        );
    }

    #[test]
    fn stalled_helper_can_be_cancelled_or_timed_out() {
        let root = tempfile::tempdir().unwrap();
        let jobs = ImageJobs::default();
        for cancel in [true, false] {
            let mut command = isolated_node(root.path());
            command.args(["-e", "setInterval(()=>{}, 1000)"]);
            let mut job = jobs.start("stalled".into()).unwrap();
            job.deadline = Instant::now() + Duration::from_millis(if cancel { 5000 } else { 250 });
            let stop = jobs.clone();
            let handle = cancel.then(|| {
                std::thread::spawn(move || {
                    let deadline = Instant::now() + Duration::from_secs(3);
                    while Instant::now() < deadline {
                        if stop
                            .0
                            .lock()
                            .unwrap()
                            .active
                            .get("stalled")
                            .is_some_and(|s| s.child.is_some())
                        {
                            stop.cancel("stalled".into()).unwrap();
                            return;
                        }
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    panic!("helper did not start");
                })
            });
            assert_eq!(
                job.run(&mut command, vec![b'x'; 1024 * 1024], Transport::Local)
                    .unwrap_err(),
                if cancel { "cancelled" } else { "timeout" }
            );
            if let Some(handle) = handle {
                handle.join().unwrap();
            }
            drop(job);
            assert!(jobs.0.lock().unwrap().active.is_empty());
        }
    }
}
