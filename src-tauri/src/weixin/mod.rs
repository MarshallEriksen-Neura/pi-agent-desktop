mod attachment;
mod desktop_protocol;
pub(crate) mod desktop_worker;
mod fork;
mod ilink;
mod interaction;
mod power;
mod router;
mod runner;
pub(crate) mod server;
mod store;
mod vault;

use ilink::Account;
use runner::Target;
use serde::{Deserialize, Serialize};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};
use store::{Binding, Record, Store};
use tauri::State;
use tokio::sync::{mpsc, oneshot};
use zeroize::Zeroizing;

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Status {
    power: power::Status,
    phase: &'static str,
    qr: Option<String>,
    target_ids: Vec<String>,
    active_id: Option<String>,
    busy: bool,
    awaiting_input: bool,
    question: Option<interaction::QuestionView>,
    error: Option<&'static str>,
    account: Option<String>,
    auto_connect: bool,
    remembered: bool,
    last_received_at: Option<u64>,
    last_sent_at: Option<u64>,
    queued: usize,
    server_profile_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    desktop_worker: Option<desktop_worker::Status>,
}
impl Status {
    fn idle() -> Self {
        Self {
            phase: "idle",
            ..Self::default()
        }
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

#[derive(Clone)]
struct View(Arc<Mutex<Status>>);
impl View {
    fn update(&self, f: impl FnOnce(&mut Status)) {
        f(&mut self.0.lock().unwrap_or_else(|e| e.into_inner()));
    }
    fn snapshot(&self) -> Status {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
}

struct Worker {
    stop: oneshot::Sender<()>,
    done: oneshot::Receiver<()>,
}

#[derive(Clone)]
pub(super) enum SessionRoot {
    Remembered(PathBuf),
    Temporary(Arc<tempfile::TempDir>),
}

impl SessionRoot {
    fn temporary() -> Result<Self, &'static str> {
        tempfile::tempdir()
            .map(|dir| Self::Temporary(Arc::new(dir)))
            .map_err(|_| "storage")
    }

    pub(super) fn path(&self) -> &Path {
        match self {
            Self::Remembered(path) => path,
            Self::Temporary(dir) => dir.path(),
        }
    }

    pub(super) fn is_remembered(&self) -> bool {
        matches!(self, Self::Remembered(_))
    }
}

struct Active {
    store: Store,
    binding: Binding,
    token: Arc<Zeroizing<String>>,
    session_root: SessionRoot,
}

struct Control {
    worker: Option<Worker>,
    pins: Option<mpsc::Sender<String>>,
}

#[derive(Clone)]
pub(crate) struct Channel {
    view: View,
    power: Arc<power::Power>,
    control: Arc<tokio::sync::Mutex<Control>>,
    disk: Arc<OnceLock<Store>>,
    instance: Arc<OnceLock<Mutex<rusqlite::Connection>>>,
    active: Arc<Mutex<Option<Active>>>,
    session_root: Arc<OnceLock<PathBuf>>,
    execution: Arc<Mutex<()>>,
    desktop_worker: Arc<desktop_worker::DesktopWorker>,
}

impl Default for Channel {
    fn default() -> Self {
        Self {
            view: View(Arc::new(Mutex::new(Status::idle()))),
            power: Arc::new(power::Power::default()),
            control: Arc::new(tokio::sync::Mutex::new(Control {
                worker: None,
                pins: None,
            })),
            disk: Arc::new(OnceLock::new()),
            instance: Arc::new(OnceLock::new()),
            active: Arc::new(Mutex::new(None)),
            session_root: Arc::new(OnceLock::new()),
            execution: Arc::new(Mutex::new(())),
            desktop_worker: Arc::default(),
        }
    }
}

async fn blocking<T: Send + 'static>(
    op: impl FnOnce() -> Result<T, &'static str> + Send + 'static,
) -> Result<T, String> {
    crate::fs_bridge::blocking(move || op().map_err(str::to_owned)).await
}

impl Channel {
    pub fn start(&self, root: PathBuf, remote: server::Manager) {
        let channel = self.clone();
        tauri::async_runtime::spawn(async move {
            let mut control = channel.control.lock().await;
            let root_for_io = root.clone();
            let disk = blocking(move || {
                std::fs::create_dir_all(&root_for_io).map_err(|_| "storage")?;
                let instance = Store::lock_instance(&root_for_io.join("instance.sqlite3"))
                    .map_err(|_| "busy")?;
                let store = Store::open(Some(&root_for_io.join("channel.sqlite3")))?;
                store.recover()?;
                Ok((store, instance))
            })
            .await;
            match disk {
                Ok((store, instance)) => {
                    if channel.power.restore(&root).is_err() {
                        eprintln!("[weixin] cannot restore local power preference");
                    }
                    let _ = channel.instance.set(Mutex::new(instance));
                    let _ = channel.disk.set(store.clone());
                    remote.check_receiver(channel.clone());
                    let _ = channel.session_root.set(root.join("sessions"));
                    channel
                        .desktop_worker
                        .restore(&store, &root.join("sessions/gateway-worker"));
                    match store.binding() {
                        Ok(Some(binding))
                            if binding.auto_connect
                                && !binding.paused
                                && server::owner(&store).is_ok_and(|owner| owner.is_none()) =>
                        {
                            channel.show_binding(&store, &binding, "restoring");
                            channel.launch(&mut control, Start::Restore(store, binding));
                        }
                        Ok(Some(binding)) => channel.show_binding(&store, &binding, "paused"),
                        Ok(None) => (),
                        Err(error) => channel.set_error(error),
                    }
                }
                Err(error) if error == "busy" => channel.set_error("busy"),
                Err(_) => channel.set_error("storage"),
            }
        });
    }

    fn snapshot(&self) -> Status {
        let mut status = self.view.snapshot();
        status.power = self.power.snapshot();
        status.desktop_worker = self.desktop_worker.status();
        status.server_profile_id = self
            .disk
            .get()
            .and_then(|store| server::owner(store).ok().flatten())
            .map(|owner| owner.id);
        status
    }

    pub fn shutdown(&self) {
        self.desktop_worker.stop();
        // Backend shutdown already runs on a worker thread.
        tauri::async_runtime::block_on(async {
            stop(&mut *self.control.lock().await).await;
        });
        self.active
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take();
    }

    fn set_error(&self, code: &'static str) {
        self.view.update(|s| {
            s.phase = match code {
                "auth" | "missing" => "reauth",
                "expired" => "expired",
                _ => "error",
            };
            s.error = match code {
                "expired" => None,
                "missing" => Some("auth"),
                "timeout" => Some("network"),
                _ => Some(code),
            };
            s.busy = false;
            s.awaiting_input = false;
            s.question = None;
            s.qr = None;
        });
    }

    fn show_binding(&self, store: &Store, binding: &Binding, phase: &'static str) {
        self.view.update(|s| {
            let active = store.get("active").unwrap_or_default();
            s.active_id = binding
                .targets
                .iter()
                .find(|id| **id == active)
                .cloned()
                .or_else(|| binding.targets.first().cloned());
            s.target_ids = binding.targets.clone();
            s.account = Some(mask(&binding.account.owner));
            s.remembered = !binding.key.is_empty();
            s.auto_connect = binding.auto_connect;
            s.phase = phase;
            s.qr = None;
            s.busy = false;
            s.awaiting_input = false;
            s.question = None;
            s.queued = 0;
            s.error = None;
            s.last_received_at = store.get("received").ok().and_then(|v| v.parse().ok());
            s.last_sent_at = store.get("sent").ok().and_then(|v| v.parse().ok());
        });
    }

    fn launch(&self, control: &mut Control, start: Start) {
        let (pins, rx) = mpsc::channel(1);
        let (stop, cancel) = oneshot::channel();
        let (finished, done) = oneshot::channel();
        control.pins = Some(pins);
        control.worker = Some(Worker { stop, done });
        let channel = self.clone();
        tauri::async_runtime::spawn(async move {
            tokio::select! {
                biased;
                _=cancel=>(),
                result=channel.run(start,rx)=>{
                    channel.set_error(result.err().unwrap_or("protocol"));
                }
            }
            let _ = finished.send(());
        });
    }

    async fn run(&self, start: Start, pins: mpsc::Receiver<String>) -> Result<(), &'static str> {
        let (account, store, binding, session_root) = match start {
            Start::Link {
                target_ids,
                replies,
                remember,
                existing,
            } => {
                let account =
                    tokio::time::timeout(Duration::from_secs(300), ilink::login(&self.view, pins))
                        .await
                        .map_err(|_| "expired")??;
                if existing
                    .as_ref()
                    .is_some_and(|b| b.account.owner != account.info.owner)
                {
                    return Err("auth");
                }
                let (store, session_root) = if remember {
                    (
                        self.disk.get().cloned().ok_or("storage")?,
                        self.remembered_session_root()?,
                    )
                } else {
                    (Store::open(None)?, SessionRoot::temporary()?)
                };
                let mut binding = Binding {
                    account: account.info.clone(),
                    key: String::new(),
                    targets: target_ids,
                    auto_connect: remember && existing.as_ref().map_or(true, |b| b.auto_connect),
                    paused: false,
                    replies,
                };
                if remember {
                    // No await between vault write and metadata commit. A cancelled QR
                    // worker cannot commit a binding after pause or unlink completes.
                    binding.key = vault::new_key()?;
                    vault::save(&binding.key, &account.token)?;
                    if let Err(error) = store.link(
                        &binding,
                        existing
                            .as_ref()
                            .is_some_and(|b| b.account.bot != binding.account.bot),
                    ) {
                        let _ = vault::remove(&binding.key);
                        return Err(error);
                    }
                    if let Some(old) = existing {
                        let _ = vault::remove(&old.key);
                    }
                }
                (account, store, binding, session_root)
            }
            Start::Restore(store, binding) => {
                let key = binding.key.clone();
                let token =
                    tokio::task::spawn_blocking(move || vault::load(&key).map(Zeroizing::new))
                        .await
                        .map_err(|_| "storage")??;
                (
                    Account::resume(binding.account.clone(), Arc::new(token))?,
                    store,
                    binding,
                    self.remembered_session_root()?,
                )
            }
            Start::Active(active) => (
                Account::resume(active.binding.account.clone(), active.token)?,
                active.store,
                active.binding,
                active.session_root,
            ),
        };
        store.recover()?;
        *self.active.lock().map_err(|_| "storage")? = Some(Active {
            store: store.clone(),
            binding: binding.clone(),
            token: account.token.clone(),
            session_root: session_root.clone(),
        });
        self.show_binding(&store, &binding, "restoring");
        tokio::select! {
            biased;
            result = router::listen(
                &self.view,
                &account,
                runner::targets().unwrap_or_default(),
                binding,
                store,
                Some(session_root),
                self.execution.clone(),
            ) => result,
            _ = self.power.monitor() => Ok(()),
        }
    }

    fn remembered_session_root(&self) -> Result<SessionRoot, &'static str> {
        self.session_root
            .get()
            .cloned()
            .map(SessionRoot::Remembered)
            .ok_or("storage")
    }

    fn active_store(&self) -> Option<Store> {
        self.active
            .lock()
            .ok()
            .and_then(|a| a.as_ref().map(|a| a.store.clone()))
            .or_else(|| self.disk.get().cloned())
    }
}

fn mask(owner: &str) -> String {
    let name = owner.split('@').next().unwrap_or("");
    let tail = name.chars().rev().take(4).collect::<Vec<_>>();
    format!("••••{}", tail.into_iter().rev().collect::<String>())
}

enum Start {
    Link {
        target_ids: Vec<String>,
        replies: Replies,
        remember: bool,
        existing: Option<Binding>,
    },
    Restore(Store, Binding),
    Active(Active),
}

async fn stop(control: &mut Control) {
    control.pins = None;
    if let Some(worker) = control.worker.take() {
        let _ = worker.stop.send(());
        let _ = worker.done.await;
    }
}

async fn validate(target_ids: &[String]) -> Result<(), String> {
    if target_ids.is_empty() || target_ids.len() > 100 {
        return Err("target".into());
    }
    let mut catalog = weixin_targets().await?;
    for id in target_ids {
        let index = catalog
            .iter()
            .position(|target| &target.id == id)
            .ok_or("target")?;
        catalog.swap_remove(index);
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn weixin_targets() -> Result<Vec<Target>, String> {
    crate::fs_bridge::blocking(runner::targets)
        .await
        .map_err(|_| "target".into())
}
#[tauri::command]
pub(crate) fn weixin_status(state: State<'_, Channel>) -> Status {
    state.snapshot()
}

#[tauri::command]
pub(crate) async fn weixin_reply_to_question(
    state: State<'_, Channel>,
    task_id: i64,
    revision: String,
    text: String,
) -> Result<(), String> {
    let text = text.trim();
    if text.is_empty() || text.len() > 32 * 1024 || revision.is_empty() || revision.len() > 128 {
        return Err("invalid".into());
    }
    let status = state.view.snapshot();
    if !matches!(status.phase, "connected" | "retrying" | "restoring")
        || !status
            .question
            .is_some_and(|current| current.task_id == task_id && current.revision == revision)
    {
        return Err("interactionStale".into());
    }
    let store = state.active_store().ok_or("interactionStale")?;
    let text = text.to_owned();
    blocking(move || {
        store
            .queue_interaction_input(task_id, &revision, &text)?
            .then_some(())
            .ok_or("interactionStale")
    })
    .await
}

#[tauri::command]
pub(crate) async fn weixin_set_power_mode(
    state: State<'_, Channel>,
    mode: power::Mode,
) -> Result<power::Status, String> {
    let _control = state.control.lock().await;
    let directory = state
        .session_root
        .get()
        .and_then(|root| root.parent())
        .map(Path::to_path_buf)
        .ok_or("storage")?;
    blocking(move || power::Power::save(&directory, mode)).await?;
    state.power.set(mode);
    Ok(state.power.snapshot())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HistoryRecord {
    #[serde(flatten)]
    record: Record,
    can_fork: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    server_profile_id: Option<String>,
}

#[tauri::command]
pub(crate) async fn weixin_history(
    state: State<'_, Channel>,
    before_id: Option<i64>,
) -> Result<Vec<HistoryRecord>, String> {
    if let Some(profile) = state.server_profile().await? {
        return server::history(&profile, before_id).await;
    }
    let store = state.active_store();
    blocking(move || {
        let Some(store) = store else {
            return Ok(vec![]);
        };
        store
            .history_before(before_id)?
            .into_iter()
            .map(|record| {
                let can_fork = record.state == "done" && store.fork_source(record.id)?.is_some();
                Ok(HistoryRecord {
                    record,
                    can_fork,
                    server_profile_id: None,
                })
            })
            .collect()
    })
    .await
}

#[tauri::command]
pub(crate) async fn weixin_fork_session(
    state: State<'_, Channel>,
    id: i64,
    server_profile_id: Option<String>,
) -> Result<fork::DesktopFork, String> {
    if id <= 0 {
        return Err("forkUnavailable".into());
    }
    if let Some(id_on_server) = server_profile_id {
        let profile = state
            .server_profile()
            .await?
            .filter(|profile| profile.id == id_on_server)
            .ok_or("forkUnavailable")?;
        return server::fork(&profile, id).await;
    }
    let _control = state.control.lock().await;
    let store = state.active_store().ok_or("forkUnavailable")?;
    let root = state
        .active
        .lock()
        .map_err(|_| "storage")?
        .as_ref()
        .map(|active| active.session_root.clone())
        .or_else(|| state.remembered_session_root().ok())
        .ok_or("forkUnavailable")?;
    let execution = state.execution.clone();
    blocking(move || {
        let _lease = execution.try_lock().map_err(|_| "busy")?;
        let (record, path) = store.fork_source(id)?.ok_or("forkUnavailable")?;
        let target = runner::targets()
            .map_err(|_| "target")?
            .into_iter()
            .find(|target| target.id == record.target_id)
            .ok_or("target")?;
        fork::create(&target, root.path(), &path)
    })
    .await
}

#[tauri::command]
pub(crate) async fn weixin_connect(
    state: State<'_, Channel>,
    target_ids: Vec<String>,
    replies: Replies,
    remember: bool,
) -> Result<Status, String> {
    validate(&target_ids).await?;
    let mut control = state.control.lock().await;
    state.require_local_receiver()?;
    let existing = match state.disk.get() {
        Some(store) => store.binding()?,
        None => None,
    };
    let status = state.snapshot();
    if state.disk.get().is_none() && status.error == Some("busy") {
        return Err("busy".into());
    }
    if !matches!(status.phase, "idle" | "expired" | "error" | "reauth") {
        return Ok(status);
    }
    if existing.is_some() && !remember {
        return Err("storage".into());
    }
    if remember && state.disk.get().is_none() {
        return Err("storage".into());
    }
    stop(&mut control).await;
    state.view.update(|s| {
        s.phase = "starting";
        s.target_ids = target_ids.clone();
        s.active_id = target_ids.first().cloned();
        s.error = None;
    });
    state.launch(
        &mut control,
        Start::Link {
            target_ids,
            replies,
            remember,
            existing,
        },
    );
    Ok(state.snapshot())
}

#[tauri::command]
pub(crate) async fn weixin_pin(state: State<'_, Channel>, pin: String) -> Result<Status, String> {
    let control = state.control.lock().await;
    let mut status = state.view.0.lock().map_err(|_| "storage")?;
    if status.phase != "pin"
        || !(1..=12).contains(&pin.len())
        || !pin.bytes().all(|b| b.is_ascii_digit())
    {
        return Err("auth".into());
    }
    control
        .pins
        .as_ref()
        .ok_or("auth")?
        .try_send(pin)
        .map_err(|_| "auth")?;
    status.phase = "scanned";
    drop(status);
    Ok(state.snapshot())
}

#[tauri::command]
pub(crate) async fn weixin_pause(state: State<'_, Channel>) -> Result<Status, String> {
    let mut control = state.control.lock().await;
    stop(&mut control).await;
    let current = state
        .active
        .lock()
        .map_err(|_| "storage")?
        .as_ref()
        .map(|a| (a.store.clone(), a.binding.clone()));
    let saved = if let Some(pair) = current {
        Some(pair)
    } else if let Some(store) = state.disk.get() {
        store.binding()?.map(|binding| (store.clone(), binding))
    } else {
        None
    };
    if let Some((store, mut binding)) = saved {
        binding.paused = true;
        if !binding.key.is_empty() {
            store.save(&binding)?;
        }
        if let Some(active) = state.active.lock().map_err(|_| "storage")?.as_mut() {
            active.binding = binding.clone();
        }
        store.recover()?;
        state.show_binding(&store, &binding, "paused");
    } else {
        state.view.update(|s| *s = Status::idle());
    }
    Ok(state.snapshot())
}

#[tauri::command]
pub(crate) async fn weixin_resume(state: State<'_, Channel>) -> Result<Status, String> {
    let mut control = state.control.lock().await;
    state.require_local_receiver()?;
    if !matches!(state.view.snapshot().phase, "paused" | "error") {
        return Ok(state.snapshot());
    }
    stop(&mut control).await;
    let active = state.active.lock().map_err(|_| "storage")?.take();
    if let Some(mut active) = active {
        active.binding.paused = false;
        if !active.binding.key.is_empty() {
            active.store.save(&active.binding)?;
        }
        state.show_binding(&active.store, &active.binding, "restoring");
        state.launch(&mut control, Start::Active(active));
    } else {
        let store = state.disk.get().cloned().ok_or("storage")?;
        let mut binding = store.binding()?.ok_or("auth")?;
        binding.paused = false;
        store.save(&binding)?;
        state.show_binding(&store, &binding, "restoring");
        state.launch(&mut control, Start::Restore(store, binding));
    }
    Ok(state.snapshot())
}

#[tauri::command]
pub(crate) async fn weixin_configure(
    state: State<'_, Channel>,
    target_ids: Vec<String>,
    auto_connect: bool,
    replies: Replies,
) -> Result<Status, String> {
    validate(&target_ids).await?;
    let mut control = state.control.lock().await;
    state.require_local_receiver()?;
    let status = state.snapshot();
    if status.busy
        || status.queued > 0
        || !matches!(
            status.phase,
            "connected" | "retrying" | "paused" | "reauth" | "error"
        )
    {
        return Err("busy".into());
    }
    stop(&mut control).await;
    let active = state.active.lock().map_err(|_| "storage")?.take();
    let (store, mut binding, credentials) = if let Some(active) = active {
        (
            active.store,
            active.binding,
            Some((active.token, active.session_root)),
        )
    } else {
        let store = state.disk.get().cloned().ok_or("storage")?;
        let binding = store.binding()?.ok_or("auth")?;
        (store, binding, None)
    };
    binding.targets = target_ids;
    binding.auto_connect = auto_connect && !binding.key.is_empty();
    binding.replies = replies;
    if !binding.key.is_empty() {
        store.save(&binding)?;
    }
    let keep = matches!(status.phase, "paused" | "reauth" | "error");
    state.show_binding(
        &store,
        &binding,
        if keep { status.phase } else { "restoring" },
    );
    if let Some((token, session_root)) = credentials {
        let active = Active {
            store,
            binding,
            token,
            session_root,
        };
        if keep {
            *state.active.lock().map_err(|_| "storage")? = Some(active);
        } else {
            state.launch(&mut control, Start::Active(active));
        }
    } else if !keep {
        state.launch(&mut control, Start::Restore(store, binding));
    }
    Ok(state.snapshot())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn temporary_sessions_keep_the_directory_until_the_last_owner_leaves() {
        let root = SessionRoot::temporary().unwrap();
        let path = root.path().to_path_buf();
        let worker_root = root.clone();
        std::fs::write(path.join("session.jsonl"), "session").unwrap();

        assert!(!worker_root.is_remembered());
        drop(root);
        assert!(path.join("session.jsonl").is_file());
        drop(worker_root);
        assert!(!path.exists());
    }
}

#[tauri::command]
pub(crate) async fn weixin_disconnect(state: State<'_, Channel>) -> Result<Status, String> {
    let mut control = state.control.lock().await;
    state.require_local_receiver()?;
    if let Some(store) = state.active_store() {
        if store.has_running_detached()? {
            return Err("detachedBusy".into());
        }
    }
    stop(&mut control).await;
    if let Some(store) = state.active_store() {
        if store.has_running_detached()? {
            let active = state.active.lock().map_err(|_| "storage")?.take();
            if let Some(active) = active {
                state.show_binding(&active.store, &active.binding, "restoring");
                state.launch(&mut control, Start::Active(active));
            }
            return Err("detachedBusy".into());
        }
    }
    if let Some(store) = state.disk.get().cloned() {
        if let Some(binding) = store.binding()? {
            if blocking(move || vault::remove(&binding.key)).await.is_err() {
                state.set_error("storage");
                return Err("storage".into());
            }
        }
        store.clear()?;
    }
    state.active.lock().map_err(|_| "storage")?.take();
    state.view.update(|s| *s = Status::idle());
    Ok(state.snapshot())
}
