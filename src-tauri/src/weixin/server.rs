use super::{
    blocking, interaction::QuestionView, stop, Channel, HistoryRecord, Record, Replies, Store,
};
use crate::remote_profiles::{
    load_profile, run_bounded_command_with_input_progress, shell_quote, ssh_options,
    ExecutionBinding, RemotePiProfile,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use pi_backend_core::pi_process::{LaunchSpec, PiProcess, ProcessEvent, ProcessLimits};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::State;

mod upgrade;

const MANAGER: &str = include_str!("../../../remote-launcher/pi-weixin-manage.sh");
const MAX_BINARY: usize = 24 * 1024 * 1024;
const CONTROL_TIMEOUT: Duration = Duration::from_secs(60);
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(600);
const OWNER_KEY: &str = "server_receiver";
const RELEASE_ORIGIN: &str =
    "https://github.com/MarshallEriksen-Neura/pi-agent-desktop/releases/download";
const UPLOAD: &str = r#"set -eu
umask 077
bin="$HOME/.local/bin"
mkdir -p -- "$bin"
tmp=$(mktemp "$bin/.pi-weixin.XXXXXXXX")
trap 'rm -f -- "$tmp"' EXIT
base64 -d > "$tmp"
printf '%s  %s\n' "$1" "$tmp" | sha256sum -c --status
chmod 700 "$tmp"
"$tmp" version >/dev/null
mv -fT -- "$tmp" "$bin/pi-weixin-service"
printf '%s\n' '{"ok":true}'"#;

#[derive(Clone, Deserialize, Serialize)]
pub(super) struct Owner {
    pub(super) id: String,
    host: String,
}

pub(super) fn owner(store: &Store) -> Result<Option<Owner>, &'static str> {
    let value = store.get(OWNER_KEY)?;
    if value.is_empty() {
        return Ok(None);
    }
    serde_json::from_str(&value)
        .map(Some)
        .map_err(|_| "storage")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Input {
    profile_id: String,
    action: Action,
    workspaces: Option<Vec<String>>,
    ssh_workspaces: Option<Vec<SshWorkspace>>,
    desktop_workspaces: Option<Vec<DesktopWorkspace>>,
    pin: Option<String>,
    replies: Option<Replies>,
    question_reply: Option<QuestionReply>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SshWorkspace {
    host: String,
    path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    launcher_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pi_executable: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DesktopWorkspace {
    device_id: String,
    workspace_id: String,
    label: String,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkerHealth {
    id: String,
    label: String,
    kind: String,
    detail: String,
    online: Option<bool>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct QuestionReply {
    task_id: i64,
    revision: String,
    text: String,
}

#[derive(Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum Action {
    Status,
    Install,
    InstallProgress,
    Configure,
    Pair,
    Pin,
    CancelPair,
    Start,
    Stop,
    AnswerQuestion,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ServerStatus {
    available: bool,
    running: bool,
    awaiting_input: bool,
    question: Option<QuestionView>,
    installed: bool,
    enabled: bool,
    boot_enabled: bool,
    linger: bool,
    version: Option<String>,
    phase: Option<String>,
    qr: Option<String>,
    error: Option<String>,
    workspaces: Vec<String>,
    ssh_workspaces: Vec<SshWorkspace>,
    desktop_workspaces: Vec<DesktopWorkspace>,
    worker_health: Vec<WorkerHealth>,
    linked: bool,
    #[serde(skip)]
    idle: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    auto_update: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    install_progress: Option<InstallProgress>,
}

impl ServerStatus {
    fn from_manager(value: Value) -> Self {
        let service = &value["service"];
        let version = string(&service["version"]);
        let error = value["error"].as_str().map(|error| match error {
            "unsupportedPlatform" => "unsupported",
            "serviceNotInstalled" => "notInstalled",
            "serviceRunning" => "busy",
            "workerCommandFailed" => "workspace",
            _ => "serviceManager",
        });
        let phase = string(&service["phase"]);
        let running = value["running"] == true;
        let question = running
            .then(|| serde_json::from_value(service["question"].clone()).ok())
            .flatten();
        let workspaces = service["workspaces"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|item| item["ssh"].is_null() && item["desktop"].is_null())
            .filter_map(|item| {
                item.as_str()
                    .or_else(|| item["path"].as_str())
                    .map(str::to_owned)
            })
            .collect();
        let desktop_workspaces = service["workspaces"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|item| {
                let desktop = &item["desktop"];
                Some(DesktopWorkspace {
                    device_id: string(&desktop["deviceId"])?,
                    workspace_id: string(&desktop["workspaceId"])?,
                    label: string(&item["label"])?,
                })
            })
            .collect();
        let worker_health =
            serde_json::from_value(service["workerHealth"].clone()).unwrap_or_default();
        let ssh_workspaces = service["workspaces"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|item| {
                let ssh = &item["ssh"];
                Some(SshWorkspace {
                    host: string(&ssh["host"])?,
                    path: string(&item["path"])?,
                    label: string(&item["label"]),
                    launcher_path: string(&ssh["launcherPath"]),
                    pi_executable: string(&ssh["piExecutable"]),
                })
            })
            .collect();
        Self {
            available: value["available"] == true,
            running,
            awaiting_input: running && (service["awaitingInput"] == true || question.is_some()),
            question,
            installed: value["installed"] == true,
            enabled: value["enabled"] == true,
            boot_enabled: value["bootEnabled"] == true,
            linger: value["linger"] == true,
            idle: service["busy"] == false
                && service["queued"].as_u64() == Some(0)
                && service["awaitingInput"] == false
                && service["question"].is_null()
                && service["running"] == running,
            auto_update: None,
            version,
            linked: service["linked"] == true
                || service["remembered"] == true
                || matches!(
                    phase.as_deref(),
                    Some("linked" | "connected" | "restoring" | "retrying")
                ),
            phase,
            qr: None,
            error: error
                .map(str::to_owned)
                .or_else(|| string(&service["error"])),
            workspaces,
            ssh_workspaces,
            desktop_workspaces,
            worker_health,
            install_progress: None,
        }
    }
}

fn string(value: &Value) -> Option<String> {
    value.as_str().filter(|s| !s.is_empty()).map(str::to_owned)
}

#[derive(Clone)]
pub(crate) struct Manager {
    control: Arc<tokio::sync::Mutex<Option<Pairing>>>,
    package: tauri::PackageInfo,
    updates: Arc<Mutex<std::collections::HashMap<(String, String), &'static str>>>,
    installation: Arc<Mutex<Option<(String, InstallTracker)>>>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct InstallProgress {
    stage: &'static str,
    completed_bytes: Option<usize>,
    total_bytes: Option<usize>,
}

#[derive(Clone)]
struct InstallTracker(Arc<Mutex<InstallProgress>>);

impl InstallTracker {
    fn new() -> Self {
        Self(Arc::new(Mutex::new(InstallProgress {
            stage: "checking",
            completed_bytes: None,
            total_bytes: None,
        })))
    }

    fn set(&self, stage: &'static str, counts: Option<(usize, Option<usize>)>) {
        if let Ok(mut current) = self.0.lock() {
            *current = InstallProgress {
                stage,
                completed_bytes: counts.map(|(received, _)| received),
                total_bytes: counts.and_then(|(_, total)| total),
            };
        }
    }

    fn snapshot(&self) -> Option<InstallProgress> {
        self.0.lock().ok().map(|progress| progress.clone())
    }
}

struct InstallGuard<'a>(&'a Manager);

impl Drop for InstallGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut installation) = self.0.installation.lock() {
            *installation = None;
        }
    }
}

impl Manager {
    fn install_tracker(
        &self,
        profile_id: &str,
    ) -> Result<(InstallGuard<'_>, InstallTracker), String> {
        let mut installation = self.installation.lock().map_err(|_| "storage")?;
        if installation.is_some() {
            return Err("busy".into());
        }
        let tracker = InstallTracker::new();
        *installation = Some((profile_id.to_owned(), tracker.clone()));
        Ok((InstallGuard(self), tracker))
    }

    fn progress_status(&self, profile_id: &str) -> Result<ServerStatus, String> {
        let installation = self.installation.lock().map_err(|_| "storage")?;
        Ok(ServerStatus {
            install_progress: installation
                .as_ref()
                .filter(|(id, _)| id == profile_id)
                .and_then(|(_, tracker)| tracker.snapshot()),
            ..ServerStatus::default()
        })
    }
}

struct Pairing {
    profile: RemotePiProfile,
    process: PiProcess,
    updates: Arc<Mutex<ServerStatus>>,
}

fn spec(profile: &RemotePiProfile, script: &str, argument: &str) -> LaunchSpec {
    let mut ssh = LaunchSpec::new("ssh");
    for &option in ssh_options() {
        ssh = ssh.arg(option);
    }
    if script == UPLOAD {
        ssh = ssh.arg("-C");
    }
    ssh.arg(profile.ssh_host.clone())
        .arg("sh")
        .arg("-c")
        .arg(shell_quote(&script.replace("\r\n", "\n")))
        .arg("pi-weixin")
        .arg(shell_quote(argument))
}

async fn execute(
    profile: &RemotePiProfile,
    script: &str,
    action: &str,
    input: Option<String>,
) -> Result<Value, String> {
    execute_with_progress(profile, script, action, input, None).await
}

async fn execute_with_progress(
    profile: &RemotePiProfile,
    script: &str,
    action: &str,
    input: Option<String>,
    progress: Option<InstallTracker>,
) -> Result<Value, String> {
    let ssh = spec(profile, script, action);
    let uploading = script == UPLOAD || script == upgrade::UPGRADE;
    let timeout = if uploading {
        UPLOAD_TIMEOUT
    } else {
        CONTROL_TIMEOUT
    };
    let output_limit = if matches!(action, "history" | "history-page") {
        8 * 1024 * 1024
    } else {
        128 * 1024
    };
    blocking(move || {
        let on_written: Option<Box<dyn Fn(usize) + Send>> = progress.map(|tracker| {
            let total = input.as_ref().map_or(0, String::len);
            Box::new(move |written| {
                if written == total {
                    tracker.set("confirmingUpload", None);
                } else {
                    tracker.set("uploading", Some((written, Some(total))));
                }
            }) as Box<dyn Fn(usize) + Send>
        });
        let output = run_bounded_command_with_input_progress(
            &ssh,
            timeout,
            input.as_deref(),
            output_limit,
            on_written,
        )
        .map_err(|_| "unreachable")?;
        if output.timed_out {
            return Err(if uploading {
                "uploadTimeout"
            } else {
                "requestTimeout"
            });
        }
        if output.stdout.len() > output_limit {
            return Err("protocol");
        }
        let stdout = std::str::from_utf8(&output.stdout).map_err(|_| "protocol")?;
        let value: Option<Value> = stdout.lines().rev().find_map(|line| {
            serde_json::from_str::<Value>(line)
                .ok()
                .filter(Value::is_object)
        });
        if !output.status.success() {
            return value.filter(|reply| reply["ok"] == false).ok_or(
                if output.status.code() == Some(255) {
                    "unreachable"
                } else if uploading {
                    "uploadFailed"
                } else {
                    "protocol"
                },
            );
        }
        value.ok_or("protocol")
    })
    .await
}

async fn manager(
    profile: &RemotePiProfile,
    action: &str,
    input: Option<String>,
) -> Result<ServerStatus, String> {
    execute(profile, MANAGER, action, input)
        .await
        .map(ServerStatus::from_manager)
}

fn configure_payload(profile: &RemotePiProfile, input: &Input) -> Result<String, String> {
    let paths = input.workspaces.as_deref().unwrap_or_default();
    let ssh = input.ssh_workspaces.as_deref().unwrap_or_default();
    let desktop = input.desktop_workspaces.as_deref().unwrap_or_default();
    let valid_path = |path: &str| {
        path.starts_with('/') && path.len() <= 4096 && !path.chars().any(char::is_control)
    };
    let valid_id = |value: &str, size: usize| {
        value.len() == size
            && value
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    };
    if !(1..=32).contains(&(paths.len() + ssh.len() + desktop.len()))
        || paths.iter().any(|path| !valid_path(path))
        || ssh.iter().any(|entry| {
            entry.host.is_empty()
                || entry.host.len() > 253
                || !entry.host.as_bytes()[0].is_ascii_alphanumeric()
                || !entry
                    .host
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
                || !valid_path(&entry.path)
                || entry
                    .label
                    .as_deref()
                    .is_some_and(|label| label.len() > 240 || label.chars().any(char::is_control))
                || entry
                    .launcher_path
                    .as_deref()
                    .is_some_and(|path| !valid_path(path))
                || entry
                    .pi_executable
                    .as_deref()
                    .is_some_and(|path| path != "pi" && !valid_path(path))
        })
        || desktop.iter().any(|entry| {
            !valid_id(&entry.device_id, 32)
                || !valid_id(&entry.workspace_id, 64)
                || entry.label.trim().is_empty()
                || entry.label.len() > 240
                || entry.label.chars().any(char::is_control)
        })
    {
        return Err("workspace".into());
    }
    let mut workspaces: Vec<_> = paths.iter().map(|path| json!({ "path": path })).collect();
    workspaces.extend(ssh.iter().map(|entry| {
        let mut target = json!({ "path": entry.path, "ssh": { "host": entry.host } });
        if let Some(label) = &entry.label {
            target["label"] = json!(label);
        }
        if let Some(path) = &entry.launcher_path {
            target["ssh"]["launcherPath"] = json!(path);
        }
        if let Some(binary) = &entry.pi_executable {
            target["ssh"]["piExecutable"] = json!(binary);
        }
        target
    }));
    workspaces.extend(desktop.iter().map(|entry| {
        json!({
            "path": entry.workspace_id,
            "label": entry.label,
            "desktop": {
                "deviceId": entry.device_id,
                "workspaceId": entry.workspace_id,
            },
        })
    }));
    let mut payload = json!({"workspaces": workspaces});
    if let Some(replies) = &input.replies {
        payload["replies"] = json!(replies);
    }
    if let Some(pi) = profile
        .pi_executable
        .as_deref()
        .filter(|path| path.starts_with('/'))
    {
        payload["piExecutable"] = json!(pi);
        if let Some(parent) = Path::new(pi).parent().and_then(Path::to_str) {
            payload["runtimePath"] = json!([parent]);
        }
    }
    Ok(payload.to_string())
}

async fn download(
    url: String,
    limit: usize,
    progress: Option<&InstallTracker>,
) -> Result<Vec<u8>, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(90))
        .build()
        .map_err(|_| "artifact")?;
    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(|_| "artifact")?
        .error_for_status()
        .map_err(|_| "artifact")?;
    if response
        .content_length()
        .is_some_and(|bytes| bytes > limit as u64)
    {
        return Err("artifact".into());
    }
    let total = response
        .content_length()
        .and_then(|length| usize::try_from(length).ok());
    if let Some(tracker) = progress {
        tracker.set("downloading", Some((0, total)));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "artifact")? {
        if bytes.len() + chunk.len() > limit {
            return Err("artifact".into());
        }
        bytes.extend_from_slice(&chunk);
        if let Some(tracker) = progress {
            tracker.set("downloading", Some((bytes.len(), total)));
        }
    }
    Ok(bytes)
}

fn verify_download(bytes: &[u8], sha_file: &[u8], asset: &str) -> Result<String, String> {
    let text = std::str::from_utf8(sha_file).map_err(|_| "artifact")?;
    let mut fields = text.split_whitespace();
    let digest = fields.next().ok_or("artifact")?;
    if fields.next() != Some(asset)
        || fields.next().is_some()
        || digest.len() != 64
        || !digest.bytes().all(|byte| byte.is_ascii_hexdigit())
        || !digest.eq_ignore_ascii_case(&format!("{:x}", Sha256::digest(bytes)))
    {
        return Err("artifact".into());
    }
    Ok(digest.to_ascii_lowercase())
}

async fn service_artifact(
    profile: &RemotePiProfile,
    version: &str,
    progress: &InstallTracker,
) -> Result<(String, String), String> {
    let platform = execute(profile, MANAGER, "platform", None).await?;
    let arch = match (
        platform["platform"].as_str(),
        platform["architecture"].as_str(),
    ) {
        (Some("linux"), Some(arch @ ("x86_64" | "aarch64"))) => arch,
        _ => return Err("unsupported".into()),
    };
    let asset = format!("pi-weixin-service-linux-{arch}");
    let url = format!("{RELEASE_ORIGIN}/v{version}/{asset}");
    progress.set("downloadingChecksum", None);
    let sha = download(format!("{url}.sha256"), 512, None).await?;
    progress.set("downloading", Some((0, None)));
    let bytes = download(url, MAX_BINARY, Some(progress)).await?;
    progress.set("verifying", None);
    let digest = verify_download(&bytes, &sha, &asset)?;
    Ok((digest, STANDARD.encode(bytes)))
}

async fn install(
    profile: &RemotePiProfile,
    input: &Input,
    progress: &InstallTracker,
) -> Result<ServerStatus, String> {
    let payload = configure_payload(profile, input)?;
    let state = manager(profile, "status", None).await?;
    if state.running || state.enabled || state.installed {
        return Err("busy".into());
    }
    if !state.available {
        return Err("serviceManager".into());
    }
    let (digest, encoded) = service_artifact(profile, env!("CARGO_PKG_VERSION"), progress).await?;
    progress.set("uploading", Some((0, Some(encoded.len()))));
    let result = execute_with_progress(
        profile,
        UPLOAD,
        &digest,
        Some(encoded),
        Some(progress.clone()),
    )
    .await?;
    if result["ok"] != true {
        return Err("artifact".into());
    }
    progress.set("settingUp", None);
    let state = manager(profile, "setup", None).await?;
    if state.error.is_some() {
        return Ok(state);
    }
    progress.set("configuring", None);
    manager(profile, "configure", Some(payload)).await
}

impl Channel {
    pub(super) async fn server_profile(&self) -> Result<Option<RemotePiProfile>, String> {
        let Some(store) = self.disk.get() else {
            return Ok(None);
        };
        let Some(owner) = owner(store)? else {
            return Ok(None);
        };
        blocking(move || {
            let profile = load_profile(&owner.id).map_err(|_| "target")?;
            if profile.ssh_host != owner.host {
                return Err("target");
            }
            Ok(Some(profile))
        })
        .await
    }

    pub(super) fn require_local_receiver(&self) -> Result<(), String> {
        if let Some(store) = self.disk.get() {
            if owner(store)?.is_some() {
                return Err("managedRemotely".into());
            }
        }
        Ok(())
    }

    async fn reserve_remote(&self, profile: &RemotePiProfile) -> Result<(), String> {
        let mut control = self.control.lock().await;
        let store = self.disk.get().ok_or("storage")?;
        if let Some(previous) = owner(store)? {
            if previous.id != profile.id || previous.host != profile.ssh_host {
                return Err("managedRemotely".into());
            }
        }
        let status = self.snapshot();
        if status.busy || status.queued > 0 || store.has_running_detached()? {
            return Err("busy".into());
        }
        let record = Owner {
            id: profile.id.clone(),
            host: profile.ssh_host.clone(),
        };
        store.set(
            OWNER_KEY,
            &serde_json::to_string(&record).map_err(|_| "storage")?,
        )?;
        stop(&mut control).await;
        self.view.update(|status| {
            status.phase = if status.account.is_some() {
                "paused"
            } else {
                "idle"
            };
            status.qr = None;
            status.busy = false;
            status.queued = 0;
        });
        if store.has_running_detached()? {
            store.set(OWNER_KEY, "")?;
            if let Some(active) = self.active.lock().map_err(|_| "storage")?.take() {
                self.launch(&mut control, super::Start::Active(active));
            }
            return Err("busy".into());
        }
        Ok(())
    }

    async fn release_remote(&self, profile: &RemotePiProfile) -> Result<(), String> {
        let _control = self.control.lock().await;
        let store = self.disk.get().ok_or("storage")?;
        if owner(store)?.is_some_and(|item| item.id == profile.id && item.host == profile.ssh_host)
        {
            if let Some(mut binding) = store.binding()? {
                binding.paused = true;
                store.save(&binding)?;
            }
            let mut active = self.active.lock().map_err(|_| "storage")?;
            if let Some(active) = active.as_mut() {
                active.binding.paused = true;
            }
            store.set(OWNER_KEY, "")?;
        }
        Ok(())
    }
}

pub(super) async fn history(
    profile: &RemotePiProfile,
    before_id: Option<i64>,
) -> Result<Vec<HistoryRecord>, String> {
    // The first page also works with a server that hasn't applied its update yet.
    let value = match before_id {
        Some(id) if id > 0 => {
            execute(
                profile,
                MANAGER,
                "history-page",
                Some(json!({"beforeId":id}).to_string()),
            )
            .await?
        }
        Some(_) => return Err("input".into()),
        None => execute(profile, MANAGER, "history", None).await?,
    };
    let rows = value["records"].as_array().ok_or("protocol")?;
    rows.iter()
        .take(100)
        .map(|entry| {
            let mut record: Record =
                serde_json::from_value(entry.clone()).map_err(|_| "protocol")?;
            record.kind = "ssh".into();
            Ok(HistoryRecord {
                record,
                can_fork: entry["canFork"] == true,
                server_profile_id: Some(profile.id.clone()),
            })
        })
        .collect()
}

pub(super) async fn fork(
    profile: &RemotePiProfile,
    id: i64,
) -> Result<super::fork::DesktopFork, String> {
    let value = execute(
        profile,
        MANAGER,
        "fork",
        Some(json!({"id": id}).to_string()),
    )
    .await
    .map_err(|_| "forkNetwork")?;
    if value["ok"] != true {
        return Err(match value["error"].as_str() {
            Some("storage" | "forkStorage") => "forkStorage",
            Some("busy") => "busy",
            _ => "forkUnavailable",
        }
        .into());
    }
    let path = |name: &str| {
        value[name]
            .as_str()
            .filter(|path| {
                path.starts_with('/') && path.len() <= 4096 && !path.chars().any(char::is_control)
            })
            .map(str::to_owned)
            .ok_or("forkUnavailable")
    };
    let project_root = path("workspacePath")?;
    let session_path = path("sessionPath")?;
    if !session_path.ends_with(".jsonl") {
        return Err("forkUnavailable".into());
    }
    Ok(super::fork::DesktopFork {
        project_root: project_root.clone(),
        session_path,
        execution_binding: ExecutionBinding::Ssh {
            profile_id: profile.id.clone(),
            profile_revision: profile.revision,
            host_alias: profile.ssh_host.clone(),
            remote_cwd: project_root,
            launcher_protocol_version: profile.launcher_protocol_version,
            remote_task_id: None,
            remote_task_pending: false,
            expected_server_id: None,
        },
    })
}

fn launch_pair(profile: RemotePiProfile, mut status: ServerStatus) -> Result<Pairing, String> {
    status.phase = Some("starting".into());
    status.qr = None;
    let updates = Arc::new(Mutex::new(status));
    let sink = updates.clone();
    let process = PiProcess::spawn(
        1,
        &spec(&profile, MANAGER, "pair"),
        ProcessLimits::default(),
        move |event| {
            let Ok(mut status) = sink.lock() else {
                return;
            };
            match event {
                ProcessEvent::Stdout(line) => {
                    let Ok(value) = serde_json::from_str::<Value>(&line) else {
                        return;
                    };
                    match value["phase"].as_str() {
                        Some(
                            phase @ ("qr" | "scanned" | "pin" | "linked" | "error" | "expired"),
                        ) => {
                            status.phase = Some(phase.into());
                            status.qr = string(&value["qr"]).filter(|qr| qr.len() <= 4096);
                            if matches!(phase, "error" | "expired") {
                                status.error = Some("pair".into());
                            }
                        }
                        _ if value["error"].is_string() => {
                            status.phase = Some("error".into());
                            status.error = Some("pair".into());
                        }
                        _ => (),
                    }
                }
                ProcessEvent::Exit(exit) => {
                    if exit.code != Some(0) || status.phase.as_deref() != Some("linked") {
                        status.phase = Some("error".into());
                        status.error = Some("pair".into());
                    }
                }
                _ => (),
            }
        },
    )
    .map_err(|_| "unreachable")?;
    // Keep the same SSH channel alive through scan and PIN; the server owns its
    // credentials. Starting the service is an explicit follow-up action.
    Ok(Pairing {
        profile,
        process,
        updates,
    })
}

#[tauri::command]
pub(crate) async fn weixin_server_manage(
    local: State<'_, Channel>,
    remote: State<'_, Manager>,
    input: Input,
) -> Result<ServerStatus, String> {
    if input.action == Action::InstallProgress {
        return remote.progress_status(&input.profile_id);
    }
    let id = input.profile_id.clone();
    let profile = blocking(move || load_profile(&id).map_err(|_| "target")).await?;
    let mut pairing = remote.control.lock().await;
    if let Some(current) = pairing.as_ref() {
        let same = current.profile.id == profile.id && current.profile.ssh_host == profile.ssh_host;
        let status = current.updates.lock().map_err(|_| "storage")?.clone();
        let finished = matches!(
            status.phase.as_deref(),
            Some("linked" | "expired" | "error")
        );
        if !finished {
            match input.action {
                Action::Status if same => return Ok(status),
                Action::Pin if same && status.phase.as_deref() == Some("pin") => {
                    let pin = input
                        .pin
                        .as_deref()
                        .filter(|pin| {
                            (1..=12).contains(&pin.len())
                                && pin.bytes().all(|byte| byte.is_ascii_digit())
                        })
                        .ok_or("auth")?;
                    current
                        .process
                        .send_json_line(&json!({"pin": pin}).to_string())
                        .map_err(|_| "pair")?;
                    let mut updated = current.updates.lock().map_err(|_| "storage")?;
                    if updated.phase.as_deref() == Some("pin") {
                        updated.phase = Some("scanned".into());
                    }
                    return Ok(updated.clone());
                }
                Action::CancelPair if same => {
                    pairing.take();
                    let state = manager(&profile, "status", None).await?;
                    if state.available && !state.running && !state.enabled {
                        local.release_remote(&profile).await?;
                    }
                    return Ok(state);
                }
                Action::Status => return manager(&profile, "status", None).await,
                _ => return Err("busy".into()),
            }
        }
        if same && input.action == Action::Status && status.phase.as_deref() != Some("linked") {
            pairing.take();
            let service = manager(&profile, "status", None).await?;
            if service.available && service.error.is_none() && !service.running && !service.enabled
            {
                local.release_remote(&profile).await?;
            }
            return Ok(status);
        }
        pairing.take();
    }
    match input.action {
        Action::Status => {
            let mut status = manager(&profile, "status", None).await?;
            remote.schedule_update(&local, &profile, &mut status);
            Ok(status)
        }
        Action::CancelPair => manager(&profile, "status", None).await,
        Action::Install => {
            let (_guard, tracker) = remote.install_tracker(&profile.id)?;
            install(&profile, &input, &tracker).await
        }
        Action::InstallProgress => remote.progress_status(&input.profile_id),
        Action::Configure => {
            let payload = configure_payload(&profile, &input)?;
            manager(&profile, "configure", Some(payload)).await
        }
        Action::Pair => {
            let status = manager(&profile, "status", None).await?;
            if !status.available || !status.installed || status.running || status.enabled {
                return Err(if status.running || status.enabled {
                    "busy"
                } else {
                    "notInstalled"
                }
                .into());
            }
            local.reserve_remote(&profile).await?;
            *pairing = Some(launch_pair(profile, status)?);
            Ok(pairing
                .as_ref()
                .ok_or("pair")?
                .updates
                .lock()
                .map_err(|_| "storage")?
                .clone())
        }
        Action::Start => {
            let status = manager(&profile, "status", None).await?;
            if !status.available || !status.installed || !status.linked {
                return Err("auth".into());
            }
            local.reserve_remote(&profile).await?;
            let mut status = manager(&profile, "start", None).await?;
            remote.schedule_update(&local, &profile, &mut status);
            Ok(status)
        }
        Action::Stop => {
            let state = manager(&profile, "stop", None).await?;
            if state.available && state.error.is_none() && !state.running && !state.enabled {
                local.release_remote(&profile).await?;
            }
            Ok(state)
        }
        Action::AnswerQuestion => {
            let reply = input
                .question_reply
                .as_ref()
                .filter(|reply| {
                    reply.task_id > 0
                        && (1..=128).contains(&reply.revision.len())
                        && !reply.text.trim().is_empty()
                        && reply.text.len() <= 32 * 1024
                })
                .ok_or("input")?;
            let payload = serde_json::to_string(reply).map_err(|_| "input")?;
            let value = execute(&profile, MANAGER, "answer-question", Some(payload)).await?;
            if value["ok"] == false {
                return Err(match value["error"].as_str() {
                    Some(code @ ("interactionStale" | "input" | "storage")) => code,
                    _ => "protocol",
                }
                .into());
            }
            Ok(ServerStatus::from_manager(value))
        }
        Action::Pin => Err("auth".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn installation_progress_is_profile_scoped_and_released_after_completion() {
        let manager = Manager::new(tauri::PackageInfo {
            name: "test".into(),
            version: env!("CARGO_PKG_VERSION").parse().unwrap(),
            authors: "",
            description: "",
            crate_name: "test",
        });
        assert!(manager
            .progress_status("host")
            .unwrap()
            .install_progress
            .is_none());
        {
            let (_guard, tracker) = manager.install_tracker("host").unwrap();
            assert_eq!(
                manager
                    .progress_status("host")
                    .unwrap()
                    .install_progress
                    .unwrap()
                    .stage,
                "checking"
            );
            tracker.set("uploading", Some((512, Some(1024))));
            let value = manager
                .progress_status("host")
                .unwrap()
                .install_progress
                .unwrap();
            assert_eq!(value.stage, "uploading");
            assert_eq!(value.completed_bytes, Some(512));
            assert_eq!(value.total_bytes, Some(1024));
            assert!(manager
                .progress_status("other")
                .unwrap()
                .install_progress
                .is_none());
            assert!(manager.install_tracker("other").is_err());
        }
        assert!(manager
            .progress_status("host")
            .unwrap()
            .install_progress
            .is_none());
        assert!(manager.install_tracker("other").is_ok());
    }

    #[test]
    fn gateway_configuration_round_trips_ssh_and_desktop_workspaces() {
        let profile = RemotePiProfile {
            id: "gateway".into(),
            revision: 1,
            name: "Gateway".into(),
            ssh_host: "gateway".into(),
            remote_cwd: None,
            pi_executable: None,
            launcher_path: "/opt/pi-desktop-launcher".into(),
            launcher_protocol_version: 1,
            lifecycle: "attached".into(),
        };
        let device_id = "a".repeat(32);
        let workspace_id = "b".repeat(64);
        let mut input: Input = serde_json::from_value(json!({
            "profileId": "gateway",
            "action": "configure",
            "sshWorkspaces": [{ "host": "worker", "path": "/srv/project" }],
            "desktopWorkspaces": [
                { "deviceId": device_id, "workspaceId": workspace_id, "label": "Laptop" },
            ],
        }))
        .unwrap();
        let payload: Value =
            serde_json::from_str(&configure_payload(&profile, &input).unwrap()).unwrap();
        assert_eq!(
            payload["workspaces"][0],
            json!({
                "path": "/srv/project", "ssh": { "host": "worker" },
            })
        );
        assert_eq!(
            payload["workspaces"][1]["desktop"]["workspaceId"],
            workspace_id
        );
        let status = ServerStatus::from_manager(json!({
            "running": true,
            "service": {
                "workspaces": payload["workspaces"],
                "workerHealth": [
                    {"id":"ssh","kind":"ssh","label":"Worker","detail":"worker:/srv/project","online":true},
                    {"id":"desktop","kind":"desktop","label":"Laptop","detail":format!("{device_id}:{workspace_id}"),"online":false},
                ]
            }
        }));
        assert!(status.workspaces.is_empty());
        assert_eq!(status.ssh_workspaces[0].host, "worker");
        assert_eq!(status.desktop_workspaces[0].device_id, device_id);
        assert_eq!(status.worker_health[1].online, Some(false));

        input.ssh_workspaces.as_mut().unwrap()[0].host = "-unsafe".into();
        assert_eq!(configure_payload(&profile, &input), Err("workspace".into()));
    }

    #[test]
    fn pending_question_is_exposed_only_for_running_service() {
        let mut status = json!({
            "running": true,
            "service": {
                "awaitingInput": true,
                "question": {"taskId": 4, "revision": "test", "prompt": "Choose a topic"}
            }
        });
        let running = ServerStatus::from_manager(status.clone());
        assert!(running.awaiting_input);
        assert_eq!(running.question.unwrap().task_id, 4);
        status["running"] = json!(false);
        let stopped = ServerStatus::from_manager(status);
        assert!(!stopped.awaiting_input);
        assert!(stopped.question.is_none());
    }

    #[test]
    fn downloaded_artifact_must_match_both_name_and_digest() {
        let asset = "pi-weixin-service-linux-x86_64";
        let digest = format!("{:x}", Sha256::digest(b"service"));
        let sha = format!("{digest}  {asset}\n");
        assert_eq!(
            verify_download(b"service", sha.as_bytes(), asset),
            Ok(digest)
        );
        assert!(verify_download(b"changed", sha.as_bytes(), asset).is_err());
        assert!(verify_download(b"service", sha.as_bytes(), "different").is_err());
    }
}
