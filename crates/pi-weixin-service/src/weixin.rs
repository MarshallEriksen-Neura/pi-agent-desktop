#[path = "../../../src-tauri/src/weixin/attachment.rs"]
mod attachment;
#[path = "../../../src-tauri/src/weixin/fork.rs"]
mod fork;
#[path = "../../../src-tauri/src/weixin/ilink.rs"]
mod ilink;
#[path = "../../../src-tauri/src/weixin/interaction.rs"]
mod interaction;
#[path = "../../../src-tauri/src/weixin/router.rs"]
mod router;
#[path = "../../../src-tauri/src/weixin/runner.rs"]
mod runner;
#[path = "ssh_worker.rs"]
mod ssh_worker;
#[path = "../../../src-tauri/src/weixin/store.rs"]
// The shared store also exposes the desktop's SSH-detached lifecycle methods.
#[allow(dead_code)]
mod store;

use crate::emit;
use ilink::Account;
use runner::Target;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use ssh_worker::SshWorker;
use std::{
    fs,
    io::{self, BufRead, Read, Write},
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};
use store::{Binding, Result, Store};
use tokio::sync::mpsc;
use zeroize::Zeroizing;

const MAX_CONFIG_SIZE: u64 = 128 * 1024;
const MAX_WORKSPACES: usize = 32;

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Status {
    phase: &'static str,
    qr: Option<String>,
    target_ids: Vec<String>,
    active_id: Option<String>,
    busy: bool,
    awaiting_input: bool,
    #[serde(skip_serializing)]
    question: Option<interaction::QuestionView>,
    worker_health: Vec<WorkerHealth>,
    error: Option<&'static str>,
    last_received_at: Option<u64>,
    last_sent_at: Option<u64>,
    queued: usize,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkerHealth {
    id: String,
    label: String,
    kind: String,
    detail: String,
    online: Option<bool>,
}

impl From<&Target> for WorkerHealth {
    fn from(target: &Target) -> Self {
        Self {
            id: target.id.clone(),
            label: target.label.clone(),
            kind: target.kind.clone(),
            detail: target.health_detail(),
            online: target.availability(),
        }
    }
}

impl Status {
    fn idle() -> Self {
        Self {
            phase: "idle",
            ..Self::default()
        }
    }
}

#[derive(Clone)]
struct View(Arc<Mutex<Status>>);

impl View {
    fn new(phase: &'static str) -> Self {
        Self(Arc::new(Mutex::new(Status {
            phase,
            ..Status::idle()
        })))
    }
    fn update(&self, f: impl FnOnce(&mut Status)) {
        f(&mut self.0.lock().unwrap_or_else(|e| e.into_inner()));
    }
    fn snapshot(&self) -> Status {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Replies {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    menu: Option<router::MenuCopy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    interaction: Option<interaction::Copy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    attachment: Option<std::collections::BTreeMap<String, String>>,
    help: String,
    busy: String,
    ready: String,
    stopped: String,
    fresh: String,
    failed: String,
    invalid: String,
    local: String,
    too_long: String,
    started: String,
    queued: String,
    unknown: String,
    confirm: String,
    missing: String,
    empty: String,
    elapsed: String,
    more: String,
    done: String,
}

fn default_replies() -> Replies {
    Replies {
        help: "菜单 /menu\n任务状态 /status\n查看问题 /question\n停止 /stop\n查看待处理 /queue\n确认任务 /confirm 编号\n忽略任务 /discard 编号\n查看结果 /result 编号".into(),
        busy: "Pi 正在执行任务".into(),
        ready: "空闲".into(),
        stopped: "已请求停止".into(),
        fresh: "已开启新会话".into(),
        failed: "任务失败，请检查服务器上的 Pi 配置".into(),
        invalid: "无效指令，请发送「菜单」".into(),
        local: "服务器".into(),
        too_long: "消息过长，请分段发送".into(),
        started: "开始执行".into(),
        queued: "已加入队列".into(),
        unknown: "任务已中断，执行结果待核实".into(),
        confirm: "等待确认。发送 /confirm 编号 执行".into(),
        missing: "工作区不可用".into(),
        empty: "暂无任务".into(),
        elapsed: "已运行秒数".into(),
        more: "发送 /more 继续查看".into(),
        done: "已完成".into(),
        menu: None,
        interaction: None,
        attachment: None,
    }
}

#[derive(Clone)]
enum SessionRoot {
    Persistent(PathBuf),
}

impl SessionRoot {
    fn path(&self) -> &Path {
        match self {
            Self::Persistent(path) => path,
        }
    }

    fn is_remembered(&self) -> bool {
        // Server-side Pi is local to this worker.
        false
    }
}

#[derive(Clone, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum ExecutionBinding {
    Local {
        target_id: String,
    },
    Ssh {
        host: String,
        launcher_path: Option<String>,
        pi_executable: Option<String>,
    },
    Desktop {
        device_id: String,
        workspace_id: String,
    },
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DesktopWorkspace {
    device_id: String,
    workspace_id: String,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Workspace {
    path: String,
    #[serde(default)]
    label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ssh: Option<SshWorker>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    desktop: Option<DesktopWorkspace>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Config {
    workspaces: Vec<Workspace>,
    #[serde(default)]
    pi_executable: Option<String>,
    #[serde(default)]
    runtime_path: Vec<String>,
    #[serde(default = "default_replies")]
    replies: Replies,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ForkRequest {
    id: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct QuestionReply {
    task_id: i64,
    revision: String,
    text: String,
}

static CONFIG: OnceLock<Config> = OnceLock::new();

fn canonical(raw: &str) -> Result<PathBuf> {
    if raw.len() > 4096 || raw.chars().any(char::is_control) || !Path::new(raw).is_absolute() {
        return Err("workspace");
    }
    fs::canonicalize(raw).map_err(|_| "workspace")
}

fn as_string(path: &Path) -> Result<String> {
    path.to_str().map(str::to_owned).ok_or("workspace")
}

impl Config {
    fn validate(mut self, root: &Path) -> Result<Self> {
        if self.workspaces.is_empty() || self.workspaces.len() > MAX_WORKSPACES {
            return Err("workspace");
        }
        let mut unique = std::collections::BTreeSet::new();
        for workspace in &mut self.workspaces {
            let host = if let Some(desktop) = &workspace.desktop {
                let hex = |value: &str, size| {
                    value.len() == size
                        && value
                            .bytes()
                            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
                };
                if workspace.ssh.is_some()
                    || !hex(&desktop.device_id, 32)
                    || !hex(&desktop.workspace_id, 64)
                    || workspace.path != desktop.workspace_id
                    || workspace.label.trim().is_empty()
                {
                    return Err("workspace");
                }
                Some(format!("desktop:{}", desktop.device_id))
            } else if let Some(ssh) = &workspace.ssh {
                if !ssh.valid() || !ssh_worker::remote_path(&workspace.path) {
                    return Err("workspace");
                }
                Some(ssh.host.clone())
            } else {
                let path = canonical(&workspace.path)?;
                if !path.is_dir() || path.starts_with(root) {
                    return Err("workspace");
                }
                workspace.path = as_string(&path)?;
                None
            };
            if !unique.insert((host, workspace.path.clone())) {
                return Err("workspace");
            }
            if workspace.label.is_empty() {
                let dirname = Path::new(&workspace.path)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("/");
                workspace.label = match &workspace.ssh {
                    Some(ssh) => format!("{} · {dirname}", ssh.host),
                    None => dirname.to_owned(),
                };
            }
            if workspace.label.len() > 240 || workspace.label.chars().any(char::is_control) {
                return Err("workspace");
            }
        }
        if let Some(raw) = &self.pi_executable {
            let path = canonical(raw).map_err(|_| "piExecutable")?;
            if !path.is_file() || !executable(&path) {
                return Err("piExecutable");
            }
            self.pi_executable = Some(as_string(&path)?);
        }
        if self.runtime_path.len() > 16 {
            return Err("piExecutable");
        }
        for dir in &mut self.runtime_path {
            let path = canonical(dir).map_err(|_| "piExecutable")?;
            if !path.is_dir() {
                return Err("piExecutable");
            }
            *dir = as_string(&path)?;
        }
        Ok(self)
    }
    fn targets(&self, root: &Path) -> Vec<Target> {
        self.workspaces
            .iter()
            .map(|w| match (&w.ssh, &w.desktop) {
                (Some(ssh), _) => Target::ssh(w.label.clone(), w.path.clone(), ssh.clone()),
                (_, Some(desktop)) => Target::desktop(
                    w.label.clone(),
                    root,
                    &desktop.device_id,
                    &desktop.workspace_id,
                ),
                _ => Target::local(w.label.clone(), w.path.clone()),
            })
            .collect()
    }
}

fn executable(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        return fs::metadata(path).is_ok_and(|m| m.permissions().mode() & 0o111 != 0);
    }
    #[cfg(not(unix))]
    path.is_file()
}

fn check_workspace(path: &str) -> Result<()> {
    let admitted = CONFIG.get().is_some_and(|config| {
        config
            .workspaces
            .iter()
            .any(|w| w.ssh.is_none() && w.desktop.is_none() && w.path == path)
    });
    if !admitted || canonical(path)? != Path::new(path) || !Path::new(path).is_dir() {
        return Err("workspace");
    }
    Ok(())
}

fn pi_command(workspace: &str) -> std::result::Result<Command, String> {
    check_workspace(workspace).map_err(str::to_owned)?;
    let config = CONFIG.get().ok_or("workspace")?;
    let binary = config.pi_executable.as_deref().unwrap_or("pi");
    let mut command = Command::new(binary);
    let mut search_path: Vec<PathBuf> = config.runtime_path.iter().map(PathBuf::from).collect();
    if let Some(parent) = config
        .pi_executable
        .as_deref()
        .and_then(|p| Path::new(p).parent())
    {
        search_path.push(parent.to_owned());
    }
    if let Some(path) = std::env::var_os("PATH") {
        search_path.extend(std::env::split_paths(&path));
    }
    let path = std::env::join_paths(search_path).map_err(|_| "piExecutable")?;
    command.env("PATH", path);
    if let Some(agent) = project_agent_dir(Path::new(workspace)) {
        command.env("PI_CODING_AGENT_DIR", agent);
    }
    Ok(command)
}

fn project_agent_dir(workspace: &Path) -> Option<PathBuf> {
    let pi = workspace.join(".pi");
    let agent = pi.join("agent");
    // Match the SSH launcher's project-specific provider configuration.
    if !fs::symlink_metadata(&pi).ok()?.is_dir()
        || !fs::symlink_metadata(&agent).ok()?.is_dir()
        || !fs::symlink_metadata(agent.join("models.json"))
            .ok()?
            .is_file()
    {
        return None;
    }
    Some(agent)
}

mod vault {
    pub(super) fn new_key() -> Result<String, &'static str> {
        let mut bytes = [0u8; 16];
        rustls::crypto::ring::default_provider()
            .secure_random
            .fill(&mut bytes)
            .map_err(|_| "storage")?;
        Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
    }
}

fn private_dir(path: &Path) -> Result<PathBuf> {
    if !path.is_absolute() {
        return Err("stateDir");
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, MetadataExt};
        fs::DirBuilder::new()
            .mode(0o700)
            .recursive(true)
            .create(path)
            .map_err(|_| "storage")?;
        let metadata = fs::symlink_metadata(path).map_err(|_| "storage")?;
        // The service stores bot credentials in this directory.
        if !metadata.is_dir()
            || metadata.mode() & 0o077 != 0
            || metadata.uid() != unsafe { libc::geteuid() }
        {
            return Err("stateDirPermissions");
        }
        fs::canonicalize(path).map_err(|_| "storage")
    }
    #[cfg(not(unix))]
    Err("platform")
}

fn ensure_regular(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        _ => Err("storage"),
    }
}

fn state_file(root: &Path, name: &str) -> Result<PathBuf> {
    let path = root.join(name);
    ensure_regular(&path)?;
    Ok(path)
}

fn read_file(path: &Path, max_len: u64) -> Result<Vec<u8>> {
    ensure_regular(path)?;
    let mut input = fs::File::open(path).map_err(|error| {
        if error.kind() == io::ErrorKind::NotFound {
            "missing"
        } else {
            "storage"
        }
    })?;
    let mut bytes = Vec::new();
    (&mut input)
        .take(max_len + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "storage")?;
    if bytes.len() as u64 > max_len {
        return Err("storage");
    }
    Ok(bytes)
}

fn write_file(path: &Path, bytes: &[u8]) -> Result<()> {
    ensure_regular(path)?;
    let root = path.parent().ok_or("storage")?;
    let mut file = tempfile::NamedTempFile::new_in(root).map_err(|_| "storage")?;
    file.write_all(bytes).map_err(|_| "storage")?;
    file.as_file().sync_all().map_err(|_| "storage")?;
    file.persist(path).map_err(|_| "storage")?;
    #[cfg(unix)]
    fs::File::open(root)
        .and_then(|dir| dir.sync_all())
        .map_err(|_| "storage")?;
    Ok(())
}

fn token_path(root: &Path, key: &str) -> Result<PathBuf> {
    if key.len() != 32 || !key.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("storage");
    }
    state_file(root, &format!("credential-{key}"))
}

fn read_token(root: &Path, key: &str) -> Result<Zeroizing<String>> {
    let path = token_path(root, key)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let metadata = fs::symlink_metadata(&path).map_err(|error| {
            if error.kind() == io::ErrorKind::NotFound {
                "missing"
            } else {
                "storage"
            }
        })?;
        if !metadata.is_file()
            || metadata.mode() & 0o077 != 0
            || metadata.uid() != unsafe { libc::geteuid() }
        {
            return Err("stateDirPermissions");
        }
    }
    let bytes = Zeroizing::new(read_file(&path, 8192)?);
    let token = std::str::from_utf8(&bytes).map_err(|_| "storage")?;
    if token.is_empty() || token.chars().any(char::is_control) {
        return Err("storage");
    }
    Ok(Zeroizing::new(token.to_owned()))
}

fn config(store: &Store) -> Result<Option<Config>> {
    let value = store.get("service-config")?;
    if value.is_empty() {
        return Ok(None);
    }
    serde_json::from_str(&value)
        .map(Some)
        .map_err(|_| "storage")
}

fn save_config(store: &Store, config: &Config) -> Result<()> {
    let json = serde_json::to_string(config).map_err(|_| "storage")?;
    store.set("service-config", &json)
}

fn read_input<T: serde::de::DeserializeOwned>(limit: u64) -> Result<T> {
    let mut input = Vec::new();
    io::stdin()
        .take(limit + 1)
        .read_to_end(&mut input)
        .map_err(|_| "input")?;
    if input.len() as u64 > limit {
        return Err("input");
    }
    serde_json::from_slice(&input).map_err(|_| "input")
}

// The staged binary validates the old worker's status without opening its database.
// Keep the response independent of user-controlled labels and question text.
pub(super) fn upgrade_probe() -> Result<()> {
    let status: Value = read_input(128 * 1024)?;
    let (version, running) = idle_service(&status)?;
    println!("{version}:{running}:{}", crate::VERSION);
    Ok(())
}

fn idle_service(status: &Value) -> Result<(&str, bool)> {
    let version = status["version"].as_str().ok_or("protocol")?;
    let running = status["running"].as_bool().ok_or("protocol")?;
    if status["ok"] != true
        || status["busy"] != false
        || status["queued"].as_u64() != Some(0)
        || status["awaitingInput"] != false
        || !status["question"].is_null()
        || (running && !status["error"].is_null())
    {
        return Err("busy");
    }
    Ok((version, running))
}

fn snapshot(view: &View) -> Result<Value> {
    serde_json::to_value(view.snapshot()).map_err(|_| "storage")
}

async fn pair(root: &Path, store: &Store, config: &Config) -> Result<()> {
    let view = View::new("pairing");
    let (pins, rx) = mpsc::channel(2);
    let (eof, eof_rx) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        let mut input = io::stdin().lock();
        for _ in 0..16 {
            let mut pin = Zeroizing::new(String::new());
            match input.by_ref().take(64).read_line(&mut pin) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    let text = pin.trim_end_matches(['\n', '\r']);
                    let frame = if text.starts_with('{') {
                        serde_json::from_str::<Value>(text).ok()
                    } else {
                        None
                    };
                    let pin = frame
                        .as_ref()
                        .and_then(|value| value["pin"].as_str())
                        .unwrap_or(text);
                    if !(1..=12).contains(&pin.len()) || !pin.bytes().all(|b| b.is_ascii_digit()) {
                        break;
                    }
                    if pins.blocking_send(pin.to_owned()).is_err() {
                        break;
                    }
                }
            }
        }
        let _ = eof.send(());
    });
    let mut last = Value::Null;
    let login = tokio::time::timeout(Duration::from_secs(300), ilink::login(&view, rx));
    tokio::pin!(login);
    let mut eof_rx = eof_rx;
    let account = loop {
        tokio::select! {
            result = &mut login => break result.map_err(|_| "expired")??,
            _ = &mut eof_rx => return Err("cancelled"),
            _ = tokio::time::sleep(Duration::from_millis(150)) => {
                let current = snapshot(&view)?;
                if last != current {
                    emit(&current)?;
                    last = current;
                }
            }
        }
    };
    let existing = store.binding()?;
    if existing
        .as_ref()
        .is_some_and(|b| b.account.owner != account.info.owner)
    {
        return Err("auth");
    }
    let binding = Binding {
        account: account.info.clone(),
        key: vault::new_key()?,
        targets: config
            .targets(root)
            .iter()
            .map(|target| target.id.clone())
            .collect(),
        auto_connect: true,
        paused: false,
        replies: config.replies.clone(),
    };
    let token = token_path(root, &binding.key)?;
    write_file(&token, account.token.as_bytes())?;
    let bot_changed = existing
        .as_ref()
        .is_some_and(|b| b.account.bot != account.info.bot);
    if let Err(error) = store.link(&binding, bot_changed) {
        let _ = fs::remove_file(token);
        return Err(error);
    }
    if let Some(old) = existing {
        if let Ok(path) = token_path(root, &old.key) {
            let _ = fs::remove_file(path);
        }
    }
    emit(&json!({"ok":true,"phase":"linked"}))
}

async fn run(root: &Path, store: &Store, config: Config, mut binding: Binding) -> Result<()> {
    let target_list = config.targets(root);
    binding.targets = target_list.iter().map(|target| target.id.clone()).collect();
    binding.replies = config.replies.clone();
    CONFIG.set(config).map_err(|_| "storage")?;
    let status_path = state_file(root, "runtime.json")?;
    let view = View::new("restoring");
    persist_status(&status_path, &view.snapshot())?;
    let outcome = run_polling(root, store, target_list, binding, &view, &status_path).await;
    let (phase, error) = match outcome {
        Ok(()) => ("stopped", None),
        Err(error @ ("auth" | "missing")) => ("reauth", Some(error)),
        Err(error) => ("error", Some(error)),
    };
    view.update(|status| {
        status.phase = phase;
        status.error = error;
        status.busy = false;
        status.awaiting_input = false;
        status.question = None;
        status.queued = 0;
    });
    persist_status(&status_path, &view.snapshot())?;
    outcome
}

fn persist_status(path: &Path, status: &Status) -> Result<()> {
    write_file(path, &serde_json::to_vec(status).map_err(|_| "storage")?)
}

async fn run_polling(
    root: &Path,
    store: &Store,
    target_list: Vec<Target>,
    binding: Binding,
    view: &View,
    status_path: &Path,
) -> Result<()> {
    let token = read_token(root, &binding.key)?;
    let account = Account::resume(binding.account.clone(), Arc::new(token))?;
    store.recover()?;
    let session_root = private_dir(&root.join("sessions"))?;
    let stop = shutdown();
    let health = refresh_workers(target_list.clone());
    let status_targets = target_list.clone();
    let listen = router::listen(
        view,
        &account,
        target_list,
        binding,
        store.clone(),
        Some(SessionRoot::Persistent(session_root)),
        Arc::new(Mutex::new(())),
    );
    let mut last = snapshot(view)?;
    {
        tokio::pin!(listen, stop, health);
        loop {
            tokio::select! {
                result = &mut listen => break result,
                result = &mut stop => break result,
                _ = &mut health => break Err("workspace"),
                _ = tokio::time::sleep(Duration::from_secs(1)) => {
                    view.update(|status| {
                        status.worker_health = status_targets.iter().map(WorkerHealth::from).collect();
                    });
                    let status = view.snapshot();
                    let current = serde_json::to_value(&status).map_err(|_| "storage")?;
                    if current != last {
                        persist_status(status_path, &status)?;
                        last = current;
                    }
                }
            }
        }
    }
}

async fn refresh_workers(targets: Vec<Target>) {
    loop {
        for chunk in targets.chunks(4) {
            let mut probes = tokio::task::JoinSet::new();
            for target in chunk {
                let target = target.clone();
                probes.spawn_blocking(move || target.refresh_availability());
            }
            while probes.join_next().await.is_some() {}
        }
        tokio::time::sleep(Duration::from_secs(45)).await;
    }
}

async fn shutdown() -> Result<()> {
    #[cfg(unix)]
    {
        let mut terminate =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                .map_err(|_| "signal")?;
        tokio::select! {
            result = tokio::signal::ctrl_c() => result.map_err(|_| "signal"),
            _ = terminate.recv() => Ok(()),
        }
    }
    #[cfg(not(unix))]
    tokio::signal::ctrl_c().await.map_err(|_| "signal")
}

fn status(root: &Path, lock: &Path, store: &Store) -> Result<()> {
    let available_lock = Store::lock_instance(lock).ok();
    let running = available_lock.is_none();
    let registered = store.binding()?.is_some();
    let runtime = read_file(&state_file(root, "runtime.json")?, 16384)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .filter(Value::is_object);
    let previous_phase = runtime.as_ref().and_then(|body| body["phase"].as_str());
    let phase = if !registered {
        "idle"
    } else if running {
        previous_phase.unwrap_or("restoring")
    } else if previous_phase == Some("reauth") {
        "reauth"
    } else {
        "stopped"
    };
    let mut status = json!({});
    if let Some(runtime) = &runtime {
        for key in [
            "targetIds",
            "activeId",
            "busy",
            "error",
            "lastReceivedAt",
            "lastSentAt",
            "queued",
        ] {
            if let Some(value) = runtime.get(key) {
                status[key] = value.clone();
            }
        }
    }
    status["ok"] = json!(true);
    status["protocol"] = json!(1);
    status["phase"] = json!(phase);
    status["qr"] = Value::Null;
    status["version"] = json!(crate::VERSION);
    status["running"] = json!(running);
    status["linked"] = json!(registered);
    status["workspaces"] = json!(config(store)?.map(|c| c.workspaces).unwrap_or_default());
    let question = if running && registered {
        store.question_view()?
    } else {
        None
    };
    status["awaitingInput"] = json!(question.is_some());
    status["question"] = json!(question);
    if !running {
        status["busy"] = json!(false);
        status["queued"] = json!(0);
        status["workerHealth"] = json!([]);
    }
    emit(&status)
}

// Only the independent desktop copy belongs in Pi's SSH session catalog.
// Keep the receiver's live files under its private state root.
fn desktop_fork_dir(home: &Path, workspace: &str) -> Result<PathBuf> {
    if !home.is_absolute() {
        return Err("forkStorage");
    }
    let encoded = workspace
        .strip_prefix('/')
        .ok_or("workspace")?
        .replace(['/', '\\', ':'], "-");
    let mut dir = home.to_path_buf();
    for component in [".pi", "agent", "sessions", &format!("--{encoded}--")] {
        dir.push(component);
        match fs::symlink_metadata(&dir) {
            Ok(meta) if meta.is_dir() => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                #[cfg(unix)]
                let created = {
                    use std::os::unix::fs::DirBuilderExt;
                    fs::DirBuilder::new().mode(0o700).create(&dir)
                };
                #[cfg(not(unix))]
                let created = fs::create_dir(&dir);
                created.map_err(|_| "forkStorage")?;
            }
            _ => return Err("forkStorage"),
        }
    }
    Ok(dir)
}

fn fork_session(root: &Path, store: &Store, id: i64) -> Result<Value> {
    if id <= 0 {
        return Err("forkUnavailable");
    }
    let (record, source) = store.fork_source(id)?.ok_or("forkUnavailable")?;
    let target = config(store)?
        .ok_or("workspace")?
        .targets(root)
        .into_iter()
        .find(|target| target.id == record.target_id)
        .ok_or("workspace")?;
    if target.kind != "local" {
        return Err("forkUnavailable");
    }
    let workspace = canonical(&target.detail)?;
    if workspace != Path::new(&target.detail) || !workspace.is_dir() {
        return Err("workspace");
    }
    let home = std::env::var_os("HOME").ok_or("forkStorage")?;
    let destination = desktop_fork_dir(Path::new(&home), &target.detail)?;
    let path = fork::local(
        &root.join("sessions").join(target.id),
        &workspace,
        Path::new(&source),
        &destination,
    )?;
    if !store
        .fork_source(id)?
        .is_some_and(|(_, current)| current == source)
    {
        let _ = fs::remove_file(&path);
        return Err("forkUnavailable");
    }
    Ok(json!({"ok":true, "sessionPath":path, "workspacePath":target.detail}))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HistoryPage {
    before_id: i64,
}

fn history(store: &Store, before_id: Option<i64>) -> Result<Value> {
    let mut records = Vec::new();
    // Leave room for the response envelope inside the desktop's 8 MiB SSH limit.
    let mut remaining = 8 * 1024 * 1024 - 128;
    for record in store.history_before(before_id)? {
        let can_fork = record.kind == "local" && store.fork_source(record.id)?.is_some();
        let mut row = serde_json::to_value(record).map_err(|_| "storage")?;
        row["canFork"] = json!(can_fork);
        let bytes = serde_json::to_vec(&row).map_err(|_| "storage")?.len() + 1;
        if bytes > remaining {
            if records.is_empty() {
                return Err("historyTooLarge");
            }
            break;
        }
        remaining -= bytes;
        records.push(row);
    }
    Ok(json!({"ok":true, "records":records}))
}

fn answer_question(lock: &Path, store: &Store, input: QuestionReply) -> Result<()> {
    if input.task_id <= 0
        || input.revision.is_empty()
        || input.revision.len() > 128
        || input.text.trim().is_empty()
        || input.text.len() > 32 * 1024
    {
        return Err("input");
    }
    if Store::lock_instance(lock).is_ok()
        || store.binding()?.is_none()
        || !store.queue_interaction_input(input.task_id, &input.revision, &input.text)?
    {
        return Err("interactionStale");
    }
    Ok(())
}

pub(super) async fn execute(path: &Path, verb: &str) -> Result<()> {
    let root = private_dir(path)?;
    let lock = state_file(&root, "instance.sqlite3")?;
    let database = state_file(&root, "channel.sqlite3")?;
    let _instance = if matches!(
        verb,
        "status" | "history" | "history-page" | "fork" | "answer-question"
    ) {
        None
    } else {
        Some(Store::lock_instance(&lock).map_err(|_| "busy")?)
    };
    let store = Store::open(Some(&database))?;
    match verb {
        "status" => status(&root, &lock, &store),
        "history" => emit(&history(&store, None)?),
        "history-page" => emit(&history(
            &store,
            Some(read_input::<HistoryPage>(1024)?.before_id),
        )?),
        "answer-question" => {
            answer_question(&lock, &store, read_input(256 * 1024)?)?;
            emit(&json!({"ok":true}))
        }
        "fork" => emit(&fork_session(
            &root,
            &store,
            read_input::<ForkRequest>(1024)?.id,
        )?),
        "configure" => {
            let requested = read_input::<Config>(MAX_CONFIG_SIZE)?;
            let config = requested.validate(&root)?;
            if let Some(mut binding) = store.binding()? {
                binding.targets = config
                    .targets(&root)
                    .into_iter()
                    .map(|target| target.id)
                    .collect();
                binding.replies = config.replies.clone();
                store.save(&binding)?;
            }
            save_config(&store, &config)?;
            emit(&json!({"ok":true, "workspaces":config.workspaces}))
        }
        "pair" => pair(&root, &store, &config(&store)?.ok_or("workspace")?).await,
        "run" => {
            run(
                &root,
                &store,
                config(&store)?.ok_or("workspace")?,
                store.binding()?.ok_or("unlinked")?,
            )
            .await
        }
        "unlink" => {
            let config = config(&store)?;
            let token = store
                .binding()?
                .map(|b| token_path(&root, &b.key))
                .transpose()?;
            store.clear()?;
            if let Some(path) = token {
                match fs::remove_file(path) {
                    Ok(()) => (),
                    Err(error) if error.kind() == io::ErrorKind::NotFound => (),
                    Err(_) => return Err("storage"),
                }
            }
            if let Some(config) = config {
                save_config(&store, &config)?;
            }
            let _ = fs::remove_file(root.join("runtime.json"));
            emit(&json!({"ok":true}))
        }
        _ => Err("invalidArguments"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_fork_matches_the_ssh_project_catalog() {
        let home = tempfile::tempdir().unwrap();
        let dir = desktop_fork_dir(home.path(), "/srv/team:one/project").unwrap();
        assert_eq!(
            dir,
            home.path()
                .join(".pi/agent/sessions/--srv-team-one-project--")
        );
        assert!(dir.is_dir());
        assert_eq!(
            desktop_fork_dir(home.path(), "/srv/team:one/project").unwrap(),
            dir
        );
        let blocked = tempfile::tempdir().unwrap();
        fs::write(blocked.path().join(".pi"), b"occupied").unwrap();
        assert_eq!(
            desktop_fork_dir(blocked.path(), "/srv/app"),
            Err("forkStorage")
        );
    }

    #[test]
    fn upgrade_probe_rejects_incomplete_and_busy_snapshots() {
        let state = json!({"ok":true, "version":"0.18.7","running":true,"busy":false,
            "queued":0,"awaitingInput":false,"question":null});
        assert_eq!(idle_service(&state), Ok(("0.18.7", true)));
        for (key, value) in [
            ("busy", json!(true)),
            ("queued", json!(1)),
            ("question", json!({})),
            ("awaitingInput", json!(null)),
            ("error", json!("connection")),
        ] {
            let mut changed = state.clone();
            changed[key] = value;
            assert_eq!(idle_service(&changed), Err("busy"));
        }
    }

    #[test]
    fn long_history_replies_continue_on_the_next_page_without_truncation() {
        let store = Store::open(None).unwrap();
        let target = Target::fixture("host");
        let answer = "x".repeat(1024 * 1024);
        for i in 1..=8 {
            let id = store
                .stage(
                    &format!("task-{i}"),
                    &target,
                    "question",
                    i,
                    "queued",
                    "reply",
                )
                .unwrap()
                .unwrap();
            store.transition(id, "queued", "running", "").unwrap();
            store.finish(id, &target.id, "done", &answer, None).unwrap();
        }
        let first = history(&store, None).unwrap();
        assert_eq!(first["records"].as_array().unwrap().len(), 7);
        assert_eq!(first["records"][6]["id"], 2);
        assert_eq!(first["records"][6]["conversationId"], 1);
        let next = history(&store, Some(2)).unwrap();
        assert_eq!(next["records"][0]["id"], 1);
        assert_eq!(
            next["records"][0]["answer"].as_str().unwrap().len(),
            answer.len()
        );
    }

    #[test]
    fn answer_question_requires_active_link_and_current_revision() {
        let root = tempfile::tempdir().unwrap();
        let lock = root.path().join("instance.sqlite3");
        let store = Store::open(Some(&root.path().join("channel.sqlite3"))).unwrap();
        let target = Target::fixture("host");
        let task = store
            .stage("message", &target, "Pick a topic", 1, "queued", "context")
            .unwrap()
            .unwrap();
        assert!(store.transition(task, "queued", "running", "").unwrap());
        assert!(store
            .transition(task, "running", "awaiting_input", "")
            .unwrap());
        let revision = "1".repeat(32);
        store
            .save_question(
                &interaction::QuestionView {
                    task_id: task,
                    revision: revision.clone(),
                    prompt: "Choose a topic".into(),
                    feedback: None,
                },
                "request",
                ilink::now_ms() + 30_000,
                "",
            )
            .unwrap();
        let reply = |revision: &str| QuestionReply {
            task_id: task,
            revision: revision.into(),
            text: "2".into(),
        };
        let running = Store::lock_instance(&lock).unwrap();
        assert_eq!(
            answer_question(&lock, &store, reply(&revision)),
            Err("interactionStale")
        );
        store
            .save(&Binding {
                account: ilink::AccountInfo {
                    base: String::new(),
                    owner: "owner".into(),
                    bot: "bot".into(),
                },
                key: "fixture".into(),
                targets: vec![target.id],
                auto_connect: false,
                paused: false,
                replies: default_replies(),
            })
            .unwrap();
        drop(running);
        assert_eq!(
            answer_question(&lock, &store, reply(&revision)),
            Err("interactionStale")
        );
        let _running = Store::lock_instance(&lock).unwrap();
        assert_eq!(
            answer_question(&lock, &store, reply(&"2".repeat(32))),
            Err("interactionStale")
        );
        assert_eq!(answer_question(&lock, &store, reply(&revision)), Ok(()));
        assert_eq!(
            answer_question(&lock, &store, reply(&revision)),
            Err("interactionStale")
        );
        assert_eq!(
            store
                .take_question_input(task, "request", &revision)
                .unwrap()
                .as_deref(),
            Some("2")
        );
    }
}
