//! Desktop execution is opt-in and limited to selected local Weixin workspaces.
use super::{desktop_protocol as protocol, runner, vault, Channel, Store};
use crate::remote_profiles::{load_profile, run_bounded_command, ssh_options, RemotePiProfile};
use pi_backend_core::pi_process::{LaunchSpec, PiProcess, ProcessEvent, ProcessLimits};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{self, BufReader, Write},
    net::{Shutdown, TcpListener, TcpStream},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, RecvTimeoutError},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::State;

const STORE_KEY: &str = "desktop_worker";
const RETRY: Duration = Duration::from_secs(5);
const IO_TIMEOUT: Duration = Duration::from_secs(5);
const LEASE: Duration = Duration::from_secs(45 * 60);
const MAX_CONNECTIONS: usize = 4;
const DISCOVER: &str = r#"exec "$HOME/.local/bin/pi-weixin-service" --state-dir "$HOME/.local/share/pi-weixin-service" desktop-discover"#;
const REGISTER: &str = r#"exec "$HOME/.local/bin/pi-weixin-service" --state-dir "$HOME/.local/share/pi-weixin-service" desktop-register"#;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Configuration {
    profile_id: String,
    host: String,
    device_id: String,
    workspace_ids: Vec<String>,
}

impl Configuration {
    fn read(store: &Store) -> Result<Option<Self>, &'static str> {
        let raw = store.get(STORE_KEY)?;
        if raw.is_empty() {
            Ok(None)
        } else {
            serde_json::from_str(&raw).map(Some).map_err(|_| "storage")
        }
    }

    fn profile(&self, store: &Store) -> Option<RemotePiProfile> {
        let owner = super::server::owner(store).ok()??;
        if owner.id != self.profile_id {
            return None;
        }
        load_profile(&self.profile_id)
            .ok()
            .filter(|profile| profile.ssh_host == self.host)
    }

    fn workspaces(&self) -> Result<BTreeMap<String, runner::Target>, String> {
        Ok(runner::targets()?
            .into_iter()
            .filter(|target| target.kind == "local" && self.workspace_ids.contains(&target.id))
            .map(|target| (target.id.clone(), target))
            .collect::<BTreeMap<_, _>>())
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Status {
    phase: &'static str,
    profile_id: String,
    device_id: String,
    workspace_ids: Vec<String>,
}

#[derive(Default)]
pub(super) struct DesktopWorker {
    current: Mutex<Option<Worker>>,
}

struct Worker {
    stop: Arc<AtomicBool>,
    status: Arc<Mutex<Status>>,
    thread: Option<thread::JoinHandle<()>>,
}

impl Drop for Worker {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(thread) = self.thread.take() {
            // The worker checks stop every 100ms while online. The only slower
            // case is a bounded gateway discovery call in progress.
            let _ = thread.join();
        }
    }
}

impl DesktopWorker {
    pub(super) fn status(&self) -> Option<Status> {
        let current = self.current.lock().ok()?;
        let worker = current.as_ref()?;
        worker.status.lock().ok().map(|status| status.clone())
    }

    pub(super) fn stop(&self) {
        if let Ok(mut current) = self.current.lock() {
            current.take();
        }
    }

    pub(super) fn restore(&self, store: &Store, session_root: &Path) {
        if let Ok(Some(config)) = Configuration::read(store) {
            let _ = self.start(config, store.clone(), session_root);
        }
    }

    fn start(
        &self,
        config: Configuration,
        store: Store,
        session_root: &Path,
    ) -> Result<Status, &'static str> {
        let mut current = self.current.lock().map_err(|_| "storage")?;
        current.take();
        let status = Status {
            phase: if config.workspace_ids.is_empty() {
                "off"
            } else {
                "connecting"
            },
            profile_id: config.profile_id.clone(),
            device_id: config.device_id.clone(),
            workspace_ids: config.workspace_ids.clone(),
        };
        let status_view = Arc::new(Mutex::new(status.clone()));
        let stop = Arc::new(AtomicBool::new(false));
        let thread = if config.workspace_ids.is_empty() {
            None
        } else {
            let status = status_view.clone();
            let stop = stop.clone();
            let root = session_root.to_path_buf();
            Some(
                thread::Builder::new()
                    .name("weixin-desktop-gateway".into())
                    .spawn(move || reconnect(config, store, root, &stop, &status))
                    .map_err(|_| "busy")?,
            )
        };
        *current = Some(Worker {
            stop,
            status: status_view,
            thread,
        });
        Ok(status)
    }
}

#[tauri::command]
pub(crate) async fn weixin_desktop_worker_configure(
    state: State<'_, Channel>,
    profile_id: String,
    workspace_ids: Vec<String>,
) -> Result<Status, String> {
    if workspace_ids.len() > 32
        || workspace_ids.iter().any(|id| !protocol::hex(id, 64))
        || workspace_ids.iter().collect::<BTreeSet<_>>().len() != workspace_ids.len()
    {
        return Err("target".into());
    }
    let channel = state.inner().clone();
    let _operation = channel.control.lock().await;
    super::blocking(move || {
        let store = channel.disk.get().ok_or("storage")?;
        let root = channel
            .session_root
            .get()
            .ok_or("storage")?
            .join("gateway-worker");
        let previous = Configuration::read(store)?;
        let profile = if workspace_ids.is_empty() {
            None
        } else {
            if super::server::owner(store)?.is_some_and(|owner| owner.id != profile_id) {
                return Err("target");
            }
            Some(load_profile(&profile_id).map_err(|_| "target")?)
        };
        let device_id = match previous.as_ref() {
            Some(previous) => previous.device_id.clone(),
            None => vault::new_key()?,
        };
        let config = Configuration {
            profile_id,
            host: profile.map_or_else(String::new, |profile| profile.ssh_host),
            device_id,
            workspace_ids,
        };
        if !config.workspace_ids.is_empty()
            && config.workspaces().map_err(|_| "target")?.len() != config.workspace_ids.len()
        {
            return Err("target");
        }
        store.set(
            STORE_KEY,
            &serde_json::to_string(&config).map_err(|_| "storage")?,
        )?;
        channel.desktop_worker.start(config, store.clone(), &root)
    })
    .await
}

fn ssh(profile: &RemotePiProfile, forward: Option<&str>, command: &str) -> LaunchSpec {
    let mut spec = LaunchSpec::new("ssh");
    for option in ssh_options() {
        // The common defaults are strict. This dedicated child is the sole
        // operation that installs the explicit reverse forwarding below.
        spec = spec.arg(
            if forward.is_some() && *option == "ClearAllForwardings=yes" {
                "ClearAllForwardings=no"
            } else {
                option
            },
        );
    }
    spec = spec
        .arg("-o")
        .arg("ControlMaster=no")
        .arg("-o")
        .arg("ControlPath=none");
    if let Some(forward) = forward {
        spec = spec
            .arg("-o")
            .arg("ExitOnForwardFailure=yes")
            .arg("-R")
            .arg(forward);
    }
    spec.arg("--").arg(&profile.ssh_host).arg(command)
}

fn reconnect(
    config: Configuration,
    store: Store,
    root: PathBuf,
    stop: &AtomicBool,
    status: &Mutex<Status>,
) {
    while !stop.load(Ordering::Acquire) {
        if let Some(profile) = config.profile(&store) {
            phase(status, "connecting");
            let _ = run_tunnel(&config, &store, &profile, &root, stop, status);
        }
        phase(status, "offline");
        let until = Instant::now() + RETRY;
        while !stop.load(Ordering::Acquire) && Instant::now() < until {
            thread::sleep(Duration::from_millis(100));
        }
    }
}

fn phase(status: &Mutex<Status>, phase: &'static str) {
    if let Ok(mut status) = status.lock() {
        status.phase = phase;
    }
}

fn run_tunnel(
    config: &Configuration,
    store: &Store,
    profile: &RemotePiProfile,
    root: &Path,
    stop: &AtomicBool,
    status: &Mutex<Status>,
) -> Result<(), &'static str> {
    let discover = run_bounded_command(&ssh(profile, None, DISCOVER), IO_TIMEOUT, None, 4096)
        .map_err(|_| "desktopOffline")?;
    if discover.timed_out || !discover.status.success() || stop.load(Ordering::Acquire) {
        return Err("desktopOffline");
    }
    let response: Value = serde_json::from_slice(&discover.stdout).map_err(|_| "desktopOffline")?;
    let directory = response["directory"]
        .as_str()
        .filter(|path| {
            path.starts_with('/')
                && path.len() <= 69
                && !path.contains(':')
                && !path.chars().any(char::is_control)
        })
        .ok_or("desktopOffline")?;
    let registration = protocol::Registration {
        device_id: config.device_id.clone(),
        generation: vault::new_key()?,
        key: vault::new_key()?,
    };
    if !registration.valid() {
        return Err("storage");
    }
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|_| "desktopOffline")?;
    listener
        .set_nonblocking(true)
        .map_err(|_| "desktopOffline")?;
    let port = listener.local_addr().map_err(|_| "desktopOffline")?.port();
    let forward = format!(
        "{directory}/{}:127.0.0.1:{port}",
        registration.socket_name()
    );
    let (sender, startup) = mpsc::sync_channel(1);
    let process = PiProcess::spawn(
        1,
        &ssh(profile, Some(&forward), REGISTER),
        ProcessLimits::default(),
        move |event| {
            if let ProcessEvent::Stdout(line) = event {
                if let Ok(value) = serde_json::from_str::<Value>(&line) {
                    let _ = sender.try_send(value["ok"] == true);
                }
            }
        },
    )
    .map_err(|_| "desktopOffline")?;
    process
        .send_json_line(&serde_json::to_string(&registration).map_err(|_| "storage")?)
        .map_err(|_| "desktopOffline")?;
    let deadline = Instant::now() + IO_TIMEOUT + IO_TIMEOUT;
    loop {
        if stop.load(Ordering::Acquire)
            || Instant::now() >= deadline
            || process
                .snapshot()
                .map_or(true, |snapshot| snapshot.is_terminal())
        {
            return Err("desktopOffline");
        }
        match startup.recv_timeout(Duration::from_millis(100)) {
            Ok(true) => break,
            Err(RecvTimeoutError::Timeout) => (),
            _ => return Err("desktopOffline"),
        }
    }
    phase(status, "online");
    let tunnel_stopped = Arc::new(AtomicBool::new(false));
    let mut connections: Vec<thread::JoinHandle<()>> = Vec::new();
    let mut verify_at = Instant::now();
    let workspaces = Arc::new(config.workspaces().map_err(|_| "target")?);
    while !stop.load(Ordering::Acquire)
        && process
            .snapshot()
            .is_ok_and(|snapshot| !snapshot.is_terminal())
    {
        if Instant::now() >= verify_at {
            if config.profile(store).is_none()
                || config
                    .workspaces()
                    .map_or(true, |current| current.keys().ne(workspaces.keys()))
            {
                break;
            }
            verify_at = Instant::now() + RETRY;
        }
        connections.retain(|thread| !thread.is_finished());
        match listener.accept() {
            Ok((stream, peer))
                if peer.ip().is_loopback() && connections.len() < MAX_CONNECTIONS =>
            {
                let token = registration.key.clone();
                let local = workspaces.clone();
                let stop = tunnel_stopped.clone();
                let root = root.to_owned();
                connections.push(thread::spawn(move || {
                    let _ = serve(stream, &token, &local, &root, &stop);
                }));
            }
            Ok(_) => (),
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(100))
            }
            Err(_) => break,
        }
    }
    tunnel_stopped.store(true, Ordering::Release);
    drop(process);
    for connection in connections {
        let _ = connection.join();
    }
    Ok(())
}

fn serve(
    stream: TcpStream,
    key: &str,
    workspaces: &BTreeMap<String, runner::Target>,
    root: &Path,
    stop: &AtomicBool,
) -> io::Result<()> {
    stream.set_read_timeout(Some(IO_TIMEOUT))?;
    stream.set_write_timeout(Some(IO_TIMEOUT))?;
    let mut reader = BufReader::new(stream);
    let hello: protocol::Hello = protocol::read(&mut reader, protocol::HELLO_LIMIT)?;
    let Some(workspace) = workspaces.get(&hello.workspace_id).filter(|target| {
        protocol::same_key(key, &hello.key)
            && !stop.load(Ordering::Acquire)
            && Path::new(&target.detail).is_dir()
    }) else {
        return Err(io::ErrorKind::PermissionDenied.into());
    };
    if hello.probe {
        return protocol::write(reader.get_mut(), &json!({"ok":true}));
    }
    let directory = root.join(&workspace.id);
    fs::create_dir_all(&directory)?;
    let directory = directory.canonicalize()?;
    let resume = hello
        .resume
        .as_deref()
        .map(|handle| resolve_resume(&directory, handle))
        .transpose()?;
    let mut command = crate::pi_command::command(None).map_err(io::Error::other)?;
    command
        .args(["--mode", "rpc", "--session-dir"])
        .arg(&directory)
        .current_dir(&workspace.detail);
    if let Some(resume) = resume {
        command.arg("--session").arg(resume);
    }
    let mut questionnaire = tempfile::Builder::new()
        .prefix("pi-weixin-questionnaire-")
        .suffix(".js")
        .tempfile()?;
    questionnaire.write_all(include_bytes!("interaction/weixin-questionnaire.js"))?;
    command.arg("--extension").arg(questionnaire.path());
    let (events, receive) = mpsc::sync_channel(32);
    let session_dir = directory.clone();
    let overflow = Arc::new(AtomicBool::new(false));
    let dropped = overflow.clone();
    let process = PiProcess::spawn(
        1,
        &LaunchSpec::from_command(&command),
        ProcessLimits::default(),
        move |event| {
            if let ProcessEvent::Stdout(line) = event {
                if let Some(line) = safe_event(&line, &session_dir) {
                    if events.try_send(line).is_err() {
                        dropped.store(true, Ordering::Release);
                    }
                }
            }
        },
    )
    .map_err(io::Error::other)?;
    protocol::write(reader.get_mut(), &json!({"ok":true}))?;
    reader.get_ref().set_read_timeout(None)?;
    let mut output = reader.get_ref().try_clone()?;
    let input = Arc::new(AtomicBool::new(false));
    let input_closed = input.clone();
    let process = Arc::new(process);
    let weak_process = Arc::downgrade(&process);
    let read_thread = thread::spawn(move || {
        while let Ok(Some(line)) = protocol::line(&mut reader, protocol::LINE_LIMIT) {
            let Ok(command) = serde_json::from_slice::<Value>(&line) else {
                break;
            };
            if !allowed_command(&command) {
                break;
            }
            let Some(process) = weak_process.upgrade() else {
                break;
            };
            if process.send_json_line(&command.to_string()).is_err() {
                break;
            }
        }
        input_closed.store(true, Ordering::Release);
    });
    let until = Instant::now() + LEASE;
    while !input.load(Ordering::Acquire)
        && !stop.load(Ordering::Acquire)
        && !overflow.load(Ordering::Acquire)
        && Instant::now() < until
    {
        match receive.recv_timeout(Duration::from_millis(100)) {
            Ok(line) if protocol::write(&mut output, &line).is_err() => break,
            Ok(_) => (),
            Err(RecvTimeoutError::Disconnected) => break,
            Err(RecvTimeoutError::Timeout) => {
                if process
                    .snapshot()
                    .map_or(true, |snapshot| snapshot.is_terminal())
                {
                    break;
                }
            }
        }
    }
    let _ = output.shutdown(Shutdown::Both);
    drop(process);
    let _ = read_thread.join();
    Ok(())
}

fn resolve_resume(directory: &Path, handle: &str) -> io::Result<PathBuf> {
    let name = handle
        .strip_prefix("desktop:")
        .filter(|name| {
            !name.is_empty()
                && name.len() <= 255
                && name.ends_with(".jsonl")
                && !name
                    .chars()
                    .any(|ch| ch.is_control() || matches!(ch, '/' | '\\' | ':'))
        })
        .ok_or(io::ErrorKind::InvalidInput)?;
    let path = directory.join(name).canonicalize()?;
    if path.parent() != Some(directory) || !path.is_file() {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(path)
}

fn allowed_command(command: &Value) -> bool {
    let Some(fields) = command.as_object() else {
        return false;
    };
    let keys = match command["type"].as_str() {
        Some("prompt")
            if command["id"]
                .as_str()
                .is_some_and(|id| id.starts_with(super::attachment::RPC_PREFIX))
                && command["message"].as_str().is_some_and(|text| {
                    text.starts_with("/pi-weixin-attachment-v1 ") && text.len() <= 264 * 1024
                }) =>
        {
            &["type", "id", "message"][..]
        }
        Some("prompt")
            if command["message"]
                .as_str()
                .is_some_and(|text| !text.is_empty() && text.len() <= 33 * 1024) =>
        {
            &["type", "message"][..]
        }
        Some("get_available_models" | "get_state" | "get_commands") => &["type", "id"][..],
        Some("set_model")
            if ["provider", "modelId"].into_iter().all(|field| {
                command[field]
                    .as_str()
                    .is_some_and(|text| !text.is_empty() && text.len() <= 512)
            }) =>
        {
            &["type", "id", "provider", "modelId"][..]
        }
        Some("abort") => &["type"][..],
        Some("extension_ui_response")
            if command["id"].as_str().is_some_and(|id| id.len() <= 256)
                && ["value", "confirmed", "cancelled"]
                    .iter()
                    .filter(|key| fields.contains_key(**key))
                    .count()
                    == 1
                && fields.get("value").map_or(true, |value| {
                    value.as_str().is_some_and(|text| text.len() <= 32 * 1024)
                })
                && fields.get("confirmed").map_or(true, Value::is_boolean)
                && fields.get("cancelled").map_or(true, Value::is_boolean) =>
        {
            &["type", "id", "value", "confirmed", "cancelled"][..]
        }
        _ => return false,
    };
    fields.keys().all(|name| keys.contains(&name.as_str()))
        && command["id"]
            .as_str()
            .map_or(true, |id| !id.is_empty() && id.len() <= 256)
}

// The gateway sees only the response fields it uses. In particular, Pi's model
// metadata may contain credentials and tool results may contain local file data.
fn safe_event(line: &str, directory: &Path) -> Option<Value> {
    let event: Value = serde_json::from_str(line).ok()?;
    let assistant = |message: &Value| {
        let content = message["content"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|item| item["type"] == "text" && item["text"].is_string())
            .map(|item| json!({"type":"text","text":item["text"]}))
            .collect::<Vec<_>>();
        json!({"role":"assistant", "stopReason":message["stopReason"], "content":content})
    };
    let model =
        |model: &Value| json!({"provider":model["provider"],"id":model["id"],"name":model["name"]});
    match event["type"].as_str()? {
        "response"
            if matches!(
                event["command"].as_str(),
                Some(
                    "prompt"
                        | "get_state"
                        | "get_available_models"
                        | "get_commands"
                        | "set_model"
                        | "abort"
                )
            ) =>
        {
            let data = match event["command"].as_str()? {
                "get_state" => {
                    let session = event["data"]["sessionFile"].as_str().and_then(|path| {
                        let path = Path::new(path).canonicalize().ok()?;
                        if path.parent() != Some(directory) {
                            return None;
                        }
                        Some(format!("desktop:{}", path.file_name()?.to_str()?))
                    });
                    json!({"sessionFile":session,"model":model(&event["data"]["model"])})
                }
                "get_commands" => {
                    json!({"commands":event["data"]["commands"].as_array().into_iter().flatten().filter(|command|
                        command["name"] == super::attachment::COMMAND && command["source"] == "extension")
                        .map(|command| json!({"name":command["name"],"source":"extension"})).collect::<Vec<_>>()})
                }
                "get_available_models" => {
                    json!({"models":event["data"]["models"].as_array().into_iter()
                    .flatten().map(model).collect::<Vec<_>>()})
                }
                _ => Value::Null,
            };
            Some(
                json!({"type":"response","command":event["command"],"id":event["id"],"success":event["success"],"data":data}),
            )
        }
        "message_end" if event["message"]["role"] == "assistant" => {
            Some(json!({"type":"message_end","message":assistant(&event["message"])}))
        }
        "agent_settled" => Some(json!({"type":"agent_settled"})),
        "agent_end" => {
            let messages = event["messages"]
                .as_array()
                .into_iter()
                .flatten()
                .rev()
                .find(|message| message["role"] == "assistant")
                .map(assistant)
                .into_iter()
                .collect::<Vec<_>>();
            Some(json!({"type":"agent_end","willRetry":event["willRetry"],"messages":messages}))
        }
        "extension_ui_request" => {
            if event["method"] == "notify"
                && event["message"].as_str().is_some_and(|text| {
                    text.starts_with(super::attachment::ACK_PREFIX) && text.len() <= 100
                })
            {
                return Some(
                    json!({"type":"extension_ui_request","method":"notify","message":event["message"]}),
                );
            }
            let mut filtered = serde_json::Map::new();
            let keys = [
                "type",
                "id",
                "method",
                "title",
                "message",
                "options",
                "placeholder",
                "prefill",
                "timeout",
                "sensitive",
                "secret",
            ];
            for key in keys {
                if let Some(value) = event.get(key) {
                    filtered.insert(key.to_owned(), value.clone());
                }
            }
            if matches!(
                event["method"].as_str(),
                Some("select" | "input" | "confirm" | "editor")
            ) && event["secret"] != true
                && event["sensitive"] != true
            {
                Some(Value::Object(filtered))
            } else if event["secret"] == true || event["sensitive"] == true {
                Some(
                    json!({"type":"extension_ui_request","id":event["id"],"method":event["method"],"sensitive":true}),
                )
            } else {
                None
            }
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_non_project_commands_and_strips_model_secrets() {
        assert!(!allowed_command(
            &json!({"type":"bash","command":"echo test"})
        ));
        assert!(!allowed_command(
            &json!({"type":"prompt","message":"Review this project","cwd":"/tmp"})
        ));
        assert!(allowed_command(
            &json!({"type":"prompt","message":"Review this project"})
        ));
        let line = json!({
            "type":"response","command":"get_available_models","id":"models","success":true,
            "data":{"models":[{"id":"m","name":"Model","provider":"p","token":"hidden"}]},
        })
        .to_string();
        let filtered = safe_event(&line, Path::new(".")).unwrap();
        assert_eq!(
            filtered["data"]["models"][0],
            json!({"id":"m","name":"Model","provider":"p"})
        );
    }
}
