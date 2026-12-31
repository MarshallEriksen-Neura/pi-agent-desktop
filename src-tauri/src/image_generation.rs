//! Local-only image generation. Credentials are resolved inside the Pi helper.
//! Neither a caller-supplied endpoint nor raw upstream errors cross this boundary.
use super::{sidecar_command, SidecarChild, SidecarScript};
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Command, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::State;

const SOURCE: &str = concat!(
    include_str!("image_protocols.mjs"),
    "\n",
    include_str!("image_runtime.mjs"),
    "\n",
    include_str!("image_sidecar.mjs")
);
const MAX_FRAME: usize = 34 * 1024 * 1024;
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

impl Job {
    fn run(&self, command: &mut Command, data: Vec<u8>) -> Reply {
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
        std::thread::Builder::new()
            .spawn(move || {
                let reply = stdin
                    .write_all(&data)
                    .map_err(|_| "unavailable".to_owned())
                    .and_then(|_| {
                        drop(stdin);
                        read_frame(stdout)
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

fn read_frame(stdout: impl Read) -> Reply {
    let mut frame = Vec::new();
    BufReader::new(stdout.take(MAX_FRAME as u64 + 1))
        .read_until(b'\n', &mut frame)
        .map_err(|_| "invalidResponse")?;
    if frame.len() > MAX_FRAME {
        return Err("tooLarge".into());
    }
    Ok(frame)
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
        Response::Failure { error } => {
            if let Some(status @ 400..=599) = error
                .strip_prefix("http:")
                .and_then(|s| s.parse::<u16>().ok())
            {
                return Err(format!("http:{status}"));
            }
            match error.as_str() {
                "unsupportedOptions" | "noImages" | "invalidImage" | "invalidResponse"
                | "missingMainModel" | "unsupportedApi" | "network" | "tooLarge"
                | "missingModel" | "credentials" | "timeout" | "unsupportedInput" | "busy"
                | "unavailable" | "invalidRequest" | "cancelled" | "failed" => Err(error),
                _ => Err("invalidResponse".into()),
            }
        }
    }
}

#[tauri::command]
pub async fn pi_generate_image(
    state: State<'_, ImageJobs>,
    request_id: String,
    request: Value,
) -> Result<Vec<String>, String> {
    let job = state.start(request_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let data = encode_request(request)?;
        let script = SidecarScript::from_source(SOURCE).map_err(|_| "unavailable")?;
        let cwd = tempfile::tempdir().map_err(|_| "unavailable")?;
        let mut command = sidecar_command(&script, &[]).map_err(|_| "unavailable")?;
        command
            .current_dir(cwd.path())
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .stderr(Stdio::null());
        let frame = job.run(&mut command, data);
        drop(job);
        decode_response(&frame?)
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
        assert_eq!(read_frame(std::io::repeat(b'x')).unwrap_err(), "tooLarge");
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
        let frame = job.run(&mut command, data).unwrap();
        assert_eq!(decode_response(&frame).unwrap(), [PNG]);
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
                job.run(&mut command, vec![b'x'; 1024 * 1024]).unwrap_err(),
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
