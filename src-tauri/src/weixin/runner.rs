//! Weixin sessions own their Pi processes independently of the desktop chat.
#[cfg(not(weixin_headless))]
pub(super) mod detached;
#[cfg(weixin_headless)]
#[path = "../../../crates/pi-weixin-service/src/detached.rs"]
pub(super) mod detached;
use super::{
    attachment,
    interaction::{Exchange, Request},
};
#[cfg(not(weixin_headless))]
use crate::projects::{self, RecentProject};
#[cfg(not(weixin_headless))]
use crate::remote_profiles::{self, ExecutionBinding, RemotePiProfile};
#[cfg(weixin_headless)]
use crate::weixin::ExecutionBinding;
use base64::{engine::general_purpose::STANDARD, Engine};
use pi_backend_core::pi_process::{LaunchSpec, PiProcess, ProcessEvent, ProcessLimits};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::io::Write;
use std::path::Path;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc::{self, Receiver, RecvTimeoutError},
    Arc,
};
use std::time::{Duration, Instant};

#[derive(Clone, serde::Serialize)]
pub(crate) struct Target {
    pub id: String,
    pub label: String,
    pub kind: String,
    pub detail: String,
    #[serde(skip)]
    binding: ExecutionBinding,
    #[serde(skip)]
    availability: Arc<std::sync::atomic::AtomicU8>,
    #[cfg(weixin_headless)]
    state_root: Option<std::path::PathBuf>,
}

impl Target {
    #[cfg(not(weixin_headless))]
    pub(super) fn execution_binding(&self) -> ExecutionBinding {
        self.binding.clone()
    }

    fn new(label: String, detail: String, binding: ExecutionBinding) -> Self {
        let kind = match &binding {
            ExecutionBinding::Local { .. } => "local",
            ExecutionBinding::Ssh { .. } => "ssh",
            #[cfg(weixin_headless)]
            ExecutionBinding::Desktop { .. } => "desktop",
        };
        // Pin the selection to the full workspace and host revision. The UI
        // only sends these opaque IDs back when connecting.
        let key = json!([binding, detail]).to_string();
        Self {
            id: format!("{:x}", Sha256::digest(key.as_bytes())),
            label: label.replace(char::is_control, " "),
            kind: kind.into(),
            detail,
            binding,
            availability: Arc::default(),
            #[cfg(weixin_headless)]
            state_root: None,
        }
    }

    #[cfg(weixin_headless)]
    pub(super) fn local(label: String, path: String) -> Self {
        Self::new(
            label,
            path,
            ExecutionBinding::Local {
                target_id: "local".into(),
            },
        )
    }

    #[cfg(weixin_headless)]
    pub(super) fn ssh(label: String, path: String, ssh: crate::weixin::SshWorker) -> Self {
        Self::new(
            label,
            path,
            ExecutionBinding::Ssh {
                host: ssh.host,
                launcher_path: ssh.launcher_path,
                pi_executable: ssh.pi_executable,
            },
        )
    }

    #[cfg(weixin_headless)]
    pub(super) fn desktop(label: String, state_root: &Path, device: &str, workspace: &str) -> Self {
        let mut target = Self::new(
            label,
            workspace.to_owned(),
            ExecutionBinding::Desktop {
                device_id: device.to_owned(),
                workspace_id: workspace.to_owned(),
            },
        );
        target.state_root = Some(state_root.to_owned());
        target
    }

    pub(super) fn availability(&self) -> Option<bool> {
        match self.availability.load(Ordering::Acquire) {
            1 => Some(true),
            2 => Some(false),
            _ => None,
        }
    }

    #[cfg(weixin_headless)]
    pub(super) fn health_detail(&self) -> String {
        match &self.binding {
            ExecutionBinding::Ssh { host, .. } => format!("{host}:{}", self.detail),
            ExecutionBinding::Desktop {
                device_id,
                workspace_id,
            } => format!("{device_id}:{workspace_id}"),
            ExecutionBinding::Local { .. } => self.detail.clone(),
        }
    }

    #[cfg(any(weixin_headless, test))]
    pub(super) fn set_availability(&self, online: bool) {
        self.availability
            .store(if online { 1 } else { 2 }, Ordering::Release);
    }

    #[cfg(weixin_headless)]
    pub(super) fn refresh_availability(&self) {
        let online = match &self.binding {
            ExecutionBinding::Ssh {
                host,
                launcher_path,
                pi_executable,
            } => {
                let worker = crate::weixin::SshWorker {
                    host: host.clone(),
                    launcher_path: launcher_path.clone(),
                    pi_executable: pi_executable.clone(),
                };
                worker.probe(&self.detail)
            }
            ExecutionBinding::Desktop {
                device_id,
                workspace_id,
            } => self
                .state_root
                .as_deref()
                .is_some_and(|root| crate::desktop_proxy::probe(root, device_id, workspace_id)),
            ExecutionBinding::Local { .. } => crate::weixin::check_workspace(&self.detail).is_ok(),
        };
        self.set_availability(online);
    }

    #[cfg(test)]
    pub(super) fn fixture(id: &str) -> Self {
        let mut target = Self::new(
            id.into(),
            id.into(),
            ExecutionBinding::Local {
                target_id: "local".into(),
            },
        );
        target.id = id.into();
        target
    }

    fn launch_spec(
        &self,
        root: Option<&Path>,
        resume: Option<&str>,
        questionnaire: Option<&Path>,
    ) -> Result<LaunchSpec, String> {
        match &self.binding {
            ExecutionBinding::Local { .. } => {
                #[cfg(not(weixin_headless))]
                let mut cmd = crate::pi_command::command(None)?;
                #[cfg(weixin_headless)]
                let mut cmd = crate::weixin::pi_command(&self.detail)?;
                cmd.args(["--mode", "rpc"]).current_dir(&self.detail);
                if let Some(path) = questionnaire {
                    cmd.arg("--extension").arg(path);
                }
                if let Some(root) = root {
                    let dir = root.join(&self.id);
                    std::fs::create_dir_all(&dir).map_err(|_| "session")?;
                    cmd.arg("--session-dir").arg(&dir);
                    if let Some(resume) = resume {
                        let real_dir = dir.canonicalize().map_err(|_| "session")?;
                        let path = Path::new(resume).canonicalize().map_err(|_| "session")?;
                        if !path.starts_with(real_dir) || !path.is_file() {
                            return Err("session".into());
                        }
                        cmd.arg("--session").arg(path);
                    }
                } else {
                    cmd.arg("--no-session");
                }
                Ok(LaunchSpec::from_command(&cmd))
            }
            #[cfg(not(weixin_headless))]
            ExecutionBinding::Ssh { profile_id, .. } => {
                let profile = remote_profiles::load_profile(profile_id)?;
                // ssh_launch_spec checks the pinned revision and workspace.
                remote_profiles::ssh_weixin_launch_spec(&attached(profile), &self.binding, resume)
            }
            #[cfg(weixin_headless)]
            ExecutionBinding::Ssh {
                host,
                launcher_path,
                pi_executable,
            } => crate::weixin::SshWorker {
                host: host.clone(),
                launcher_path: launcher_path.clone(),
                pi_executable: pi_executable.clone(),
            }
            .launch(&self.detail, resume),
            #[cfg(weixin_headless)]
            ExecutionBinding::Desktop {
                device_id,
                workspace_id,
            } => crate::desktop_proxy::launch_spec(
                self.state_root.as_deref().ok_or("workspace")?,
                device_id,
                workspace_id,
                resume,
            ),
        }
    }
}

// The saved lifecycle controls desktop tasks. Weixin always uses a new
// attached channel so closing it also closes the remote Pi instance.
#[cfg(not(weixin_headless))]
fn attached(mut profile: RemotePiProfile) -> RemotePiProfile {
    profile.lifecycle = "attached".into();
    profile
}

#[cfg(not(weixin_headless))]
fn ssh_target(profile: &RemotePiProfile, cwd: &str) -> Option<Target> {
    let binding = ExecutionBinding::Ssh {
        profile_id: profile.id.clone(),
        profile_revision: profile.revision,
        host_alias: profile.ssh_host.clone(),
        remote_cwd: cwd.into(),
        launcher_protocol_version: profile.launcher_protocol_version,
        remote_task_id: None,
        remote_task_pending: false,
        expected_server_id: None,
    };
    remote_profiles::validate_binding(&attached(profile.clone()), &binding).ok()?;
    let name = cwd
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .unwrap_or_default();
    let label = if name.is_empty() {
        profile.name.clone()
    } else {
        format!("{} · {name}", profile.name)
    };
    Some(Target::new(label, cwd.into(), binding))
}

#[cfg(not(weixin_headless))]
fn catalog(recent: Vec<RecentProject>, profiles: &[RemotePiProfile]) -> Vec<Target> {
    let mut result = Vec::new();
    for project in recent {
        if project.target_id == projects::LOCAL_TARGET_ID {
            result.push(Target::new(
                project.name,
                project.path,
                ExecutionBinding::Local {
                    target_id: project.target_id,
                },
            ));
        } else if let Some(id) = project.target_id.strip_prefix("ssh:") {
            if let Some(target) = profiles
                .iter()
                .find(|p| p.id == id)
                .and_then(|p| ssh_target(p, &project.path))
            {
                result.push(target);
            }
        }
    }
    for profile in profiles {
        if result.iter().any(|t| matches!(&t.binding, ExecutionBinding::Ssh {profile_id, ..} if profile_id == &profile.id)) {
            continue;
        }
        if let Some(target) = profile
            .remote_cwd
            .as_deref()
            .and_then(|dir| ssh_target(profile, dir))
        {
            result.push(target);
        }
    }
    result
}

#[cfg(not(weixin_headless))]
pub(super) fn targets() -> Result<Vec<Target>, String> {
    Ok(catalog(
        projects::list_recent()?,
        &remote_profiles::remote_profiles_list()?,
    ))
}

const MODEL_RPC_TIMEOUT: Duration = Duration::from_secs(15);
const MODEL_STARTUP_TIMEOUT: Duration = Duration::from_secs(45);
const MODEL_RPC_PREFIX: &str = "weixin-model-";
pub(super) const MODEL_TIMEOUT_ERROR: &str = "model_timeout";

#[derive(Clone, Debug, Eq, PartialEq, serde::Deserialize, serde::Serialize)]
pub(super) struct ModelChoice {
    pub provider: String,
    pub id: String,
    pub name: String,
}

impl ModelChoice {
    fn from_pi(value: &Value) -> Option<Self> {
        let identifier = |value: &Value| {
            value
                .as_str()
                .filter(|s| {
                    !s.trim().is_empty() && s.len() <= 512 && !s.chars().any(char::is_control)
                })
                .map(str::to_owned)
        };
        let provider = identifier(&value["provider"])?;
        let id = identifier(&value["id"])?;
        let name = identifier(&value["name"]).unwrap_or_else(|| id.clone());
        Some(Self { provider, id, name })
    }

    fn command(&self, id: &str) -> Value {
        json!({"id": id, "type": "set_model", "provider": self.provider, "modelId": self.id})
    }
}

pub(super) fn available_models(
    target: &Target,
    cancel: &AtomicBool,
) -> Result<Vec<ModelChoice>, String> {
    let mut session = Session::start(target, None, None)?;
    let ModelResponse::Available(models) =
        session.request_model(json!({"type":"get_available_models"}), cancel)?
    else {
        return Err("model".into());
    };
    Ok(models)
}

pub(super) fn validate_model(
    target: &Target,
    model: &ModelChoice,
    cancel: &AtomicBool,
) -> Result<(), String> {
    Session::start(target, None, None)?.set_model(model, cancel)
}

pub(super) fn default_model(
    target: &Target,
    cancel: &AtomicBool,
) -> Result<Option<ModelChoice>, String> {
    let mut session = Session::start(target, None, None)?;
    let ModelResponse::Current(model) =
        session.request_model(json!({"type":"get_state"}), cancel)?
    else {
        return Err("model".into());
    };
    Ok(model)
}

enum ModelResponse {
    Available(Vec<ModelChoice>),
    Current(Option<ModelChoice>),
    Applied,
}

enum Reply {
    AttachmentCapability(bool),
    AttachmentAck(String),
    State(Option<String>),
    Model {
        id: String,
        command: String,
        result: Option<ModelResponse>,
    },
    Assistant(Option<String>),
    End(Option<String>),
    Settled,
    Interaction(Result<Request, ()>),
    Failed,
}

// Only the final assistant text may leave this process. In particular, Pi
// includes tool output, reasoning and unredacted errors in the same stream.
fn assistant(message: &Value) -> Option<String> {
    if message["role"] != "assistant"
        || matches!(
            message["stopReason"].as_str(),
            Some("error" | "aborted" | "toolUse")
        )
    {
        return None;
    }
    let text = message["content"]
        .as_array()?
        .iter()
        .filter(|item| item["type"] == "text")
        .filter_map(|item| item["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n");
    (!text.trim().is_empty()).then_some(text)
}

fn parse_event(line: &str) -> Option<Reply> {
    let event: Value = serde_json::from_str(line).ok()?;
    match event["type"].as_str()? {
        "response"
            if event["id"] == "weixin-attachment-commands"
                && event["command"] == "get_commands" =>
        {
            Some(Reply::AttachmentCapability(
                event["success"] == true
                    && event["data"]["commands"]
                        .as_array()
                        .is_some_and(|commands| {
                            commands.iter().any(|command| {
                                command["name"] == attachment::COMMAND
                                    && command["source"] == "extension"
                            })
                        }),
            ))
        }
        "extension_ui_request"
            if event["method"] == "notify"
                && event["message"]
                    .as_str()
                    .is_some_and(|text| text.starts_with(attachment::ACK_PREFIX)) =>
        {
            let ack = event["message"]
                .as_str()?
                .strip_prefix(attachment::ACK_PREFIX)?;
            (ack.len() <= 40).then(|| Reply::AttachmentAck(ack.to_owned()))
        }
        "response"
            if event["id"]
                .as_str()
                .is_some_and(|id| id.starts_with(MODEL_RPC_PREFIX)) =>
        {
            let id = event["id"].as_str()?;
            if id.len() > 64 {
                return None;
            }
            let command = event["command"].as_str()?;
            if !matches!(command, "get_available_models" | "get_state" | "set_model") {
                return None;
            }
            let result = if event["success"] == true {
                match command {
                    "get_available_models" => {
                        let mut choices = BTreeMap::new();
                        for model in event["data"]["models"].as_array()? {
                            if let Some(model) = ModelChoice::from_pi(model) {
                                choices
                                    .entry((model.provider.clone(), model.id.clone()))
                                    .or_insert(model);
                            }
                        }
                        Some(ModelResponse::Available(choices.into_values().collect()))
                    }
                    "get_state" => Some(ModelResponse::Current(ModelChoice::from_pi(
                        &event["data"]["model"],
                    ))),
                    "set_model" => Some(ModelResponse::Applied),
                    _ => return None,
                }
            } else {
                None
            };
            Some(Reply::Model {
                id: id.to_owned(),
                command: command.to_owned(),
                result,
            })
        }
        "response" if event["id"] == "weixin-state" && event["command"] == "get_state" => {
            Some(Reply::State(
                event["data"]["sessionFile"]
                    .as_str()
                    .filter(|p| !p.is_empty() && p.len() <= 4096)
                    .map(str::to_owned),
            ))
        }
        "message_end" if event["message"]["role"] == "assistant" => {
            Some(Reply::Assistant(assistant(&event["message"])))
        }
        "agent_settled" => Some(Reply::Settled),
        "agent_end" if event["willRetry"] != true => {
            let last = event["messages"]
                .as_array()
                .and_then(|messages| messages.iter().rev().find(|msg| msg["role"] == "assistant"));
            match last {
                Some(msg) => {
                    Some(assistant(msg).map_or(Reply::Failed, |text| Reply::End(Some(text))))
                }
                None => Some(Reply::End(None)),
            }
        }
        "response" if event["command"] == "prompt" && event["success"] == false => {
            Some(Reply::Failed)
        }
        "extension_ui_request" => match Request::from_event(&event) {
            Ok(None) => None,
            Ok(Some(request)) => Some(Reply::Interaction(Ok(request))),
            Err(()) => Some(Reply::Interaction(Err(()))),
        },
        _ => None,
    }
}

// PiProcess owns and stops the entire process tree on drop.
pub(super) struct Session {
    process: PiProcess,
    _questionnaire: Option<tempfile::NamedTempFile>,
    events: Receiver<Reply>,
    overflow: Arc<AtomicBool>,
    #[cfg(not(weixin_headless))]
    binding: ExecutionBinding,
    #[cfg(weixin_headless)]
    workspace: Option<String>,
    model_request: u64,
    model_rpc_ready: bool,
    #[cfg(weixin_headless)]
    remote_target: Option<Target>,
}

impl Session {
    pub(super) fn is_running(&self) -> bool {
        self.process
            .snapshot()
            .is_ok_and(|state| !state.is_terminal())
    }

    pub fn start(
        target: &Target,
        root: Option<&Path>,
        resume: Option<&str>,
    ) -> Result<Self, String> {
        let questionnaire = if target.kind == "local" {
            let mut file = tempfile::Builder::new()
                .prefix("pi-weixin-questionnaire-")
                .suffix(".js")
                .tempfile()
                .map_err(|_| "session")?;
            file.write_all(include_bytes!("interaction/weixin-questionnaire.js"))
                .map_err(|_| "session")?;
            Some(file)
        } else {
            None
        };
        let spec =
            target.launch_spec(root, resume, questionnaire.as_ref().map(|file| file.path()))?;
        let mut session = Self::spawn(&spec, target.binding.clone()).map_err(|error| {
            if cfg!(weixin_headless) && target.kind != "local" {
                "target_offline".to_owned()
            } else {
                error
            }
        })?;
        session._questionnaire = questionnaire;
        #[cfg(weixin_headless)]
        {
            if target.kind == "local" {
                session.workspace = Some(target.detail.clone());
            } else {
                session.remote_target = Some(target.clone());
            }
        }
        Ok(session)
    }

    pub fn path(&mut self, cancel: &AtomicBool) -> Option<String> {
        self.process
            .send_json_line(r#"{"id":"weixin-state","type":"get_state"}"#)
            .ok()?;
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline && !cancel.load(Ordering::Acquire) {
            match self.events.recv_timeout(Duration::from_millis(100)) {
                Ok(Reply::State(path)) => return path,
                Ok(Reply::Failed) | Err(RecvTimeoutError::Disconnected) => return None,
                _ => (),
            }
        }
        None
    }

    pub fn set_model(&mut self, model: &ModelChoice, cancel: &AtomicBool) -> Result<(), String> {
        match self.request_model(model.command(""), cancel)? {
            ModelResponse::Applied => Ok(()),
            _ => Err("model".into()),
        }
    }

    fn model_response_timeout(&self) -> Duration {
        if self.model_rpc_ready {
            MODEL_RPC_TIMEOUT
        } else {
            MODEL_STARTUP_TIMEOUT
        }
    }

    fn request_model(
        &mut self,
        mut command: Value,
        cancel: &AtomicBool,
    ) -> Result<ModelResponse, String> {
        if cancel.load(Ordering::Acquire) {
            return Err("cancelled".into());
        }
        self.validate_target()?;
        self.model_request += 1;
        let id = format!("{MODEL_RPC_PREFIX}{}", self.model_request);
        command["id"] = json!(id);
        let expected_command = command["type"].as_str().ok_or("model")?;
        self.process
            .send_json_line(&command.to_string())
            .map_err(|_| "model")?;
        // The first response also has to wait for Pi's startup and extensions.
        let deadline = Instant::now() + self.model_response_timeout();
        while Instant::now() < deadline && !cancel.load(Ordering::Acquire) {
            if self.overflow.load(Ordering::Acquire) {
                return Err("model".into());
            }
            match self.events.recv_timeout(Duration::from_millis(100)) {
                Ok(Reply::Model {
                    id: received,
                    command,
                    result,
                }) if received == id && command == expected_command => {
                    self.model_rpc_ready = true;
                    return result.ok_or_else(|| "model".to_owned());
                }
                Ok(Reply::Failed) | Err(RecvTimeoutError::Disconnected) => {
                    return Err("model".into())
                }
                _ => (),
            }
        }
        if cancel.load(Ordering::Acquire) {
            Err("cancelled".into())
        } else {
            Err(MODEL_TIMEOUT_ERROR.into())
        }
    }

    fn spawn(spec: &LaunchSpec, _binding: ExecutionBinding) -> Result<Self, String> {
        let (sender, events) = mpsc::sync_channel(32);
        let overflow = Arc::new(AtomicBool::new(false));
        let dropped = overflow.clone();
        let process = PiProcess::spawn(1, spec, ProcessLimits::default(), move |event| {
            let reply = match event {
                ProcessEvent::Stdout(line) => parse_event(&line),
                ProcessEvent::Exit(_) => Some(Reply::Failed),
                _ => None,
            };
            if let Some(reply) = reply {
                if sender.try_send(reply).is_err() {
                    dropped.store(true, Ordering::Release);
                }
            }
        })
        .map_err(|_| "spawn")?;
        Ok(Self {
            process,
            _questionnaire: None,
            events,
            overflow,
            #[cfg(not(weixin_headless))]
            binding: _binding,
            #[cfg(weixin_headless)]
            workspace: None,
            model_request: 0,
            model_rpc_ready: false,
            #[cfg(weixin_headless)]
            remote_target: None,
        })
    }

    pub(super) fn ensure_ready(&mut self, _cancel: &AtomicBool) -> Result<(), String> {
        #[cfg(weixin_headless)]
        if let Some(target) = self.remote_target.clone() {
            // Establish RPC readiness before writing a prompt. Only this
            // read-only handshake may trigger task relocation.
            let ready = self
                .request_model(json!({"type":"get_state"}), _cancel)
                .is_ok();
            if _cancel.load(Ordering::Acquire) {
                return Err("cancelled".into());
            }
            target.set_availability(ready);
            if !ready {
                return Err("target_offline".into());
            }
        }
        Ok(())
    }

    fn validate_target(&self) -> Result<(), String> {
        #[cfg(weixin_headless)]
        if let Some(path) = &self.workspace {
            crate::weixin::check_workspace(path).map_err(str::to_owned)?;
        }
        #[cfg(not(weixin_headless))]
        if let ExecutionBinding::Ssh { profile_id, .. } = &self.binding {
            let profile = remote_profiles::load_profile(profile_id)?;
            remote_profiles::validate_binding(&attached(profile), &self.binding)?;
        }
        Ok(())
    }

    pub fn turn(
        &mut self,
        text: &str,
        cancel: &AtomicBool,
        exchange: &Exchange,
    ) -> Result<String, String> {
        self.turn_with_attachments(text, &[], cancel, exchange)
    }

    fn wait_for_attachment(
        &self,
        cancel: &AtomicBool,
        mut matches: impl FnMut(Reply) -> Option<bool>,
    ) -> Result<(), String> {
        let deadline = Instant::now() + MODEL_STARTUP_TIMEOUT;
        while Instant::now() < deadline {
            if cancel.load(Ordering::Acquire) {
                return Err("cancelled".into());
            }
            if self.overflow.load(Ordering::Acquire) {
                break;
            }
            match self.events.recv_timeout(Duration::from_millis(100)) {
                Ok(Reply::Failed) | Err(RecvTimeoutError::Disconnected) => break,
                Ok(event) => match matches(event) {
                    Some(true) => return Ok(()),
                    Some(false) => break,
                    None => (),
                },
                Err(RecvTimeoutError::Timeout) => (),
            }
        }
        Err("attachmentUnavailable".into())
    }

    fn prepare_attachments(
        &self,
        text: &str,
        files: &[attachment::Attachment],
        cancel: &AtomicBool,
    ) -> Result<String, String> {
        self.process
            .send_json_line(r#"{"type":"get_commands","id":"weixin-attachment-commands"}"#)
            .map_err(|_| "attachmentUnavailable")?;
        self.wait_for_attachment(cancel, |reply| match reply {
            Reply::AttachmentCapability(available) => Some(available),
            _ => None,
        })?;
        let encoded = attachment::encode(files)?;
        let token = super::vault::new_key()?;
        for (index, chunk) in encoded
            .as_bytes()
            .chunks(attachment::TRANSFER_CHUNK)
            .enumerate()
        {
            if cancel.load(Ordering::Acquire) {
                return Err("cancelled".into());
            }
            let ack = format!("{token}:{index}");
            let command = json!({
                "type":"prompt",
                "id":format!("{}{ack}", attachment::RPC_PREFIX),
                "message":format!("/{} {token} {index} {}", attachment::COMMAND, STANDARD.encode(chunk)),
            });
            self.process
                .send_json_line(&command.to_string())
                .map_err(|_| "attachmentUnavailable")?;
            self.wait_for_attachment(cancel, |reply| match reply {
                Reply::AttachmentAck(value) if value == ack => Some(true),
                _ => None,
            })?;
        }
        Ok(format!("{}:{token}\n{text}", attachment::COMMAND))
    }

    pub(super) fn turn_with_attachments(
        &mut self,
        text: &str,
        files: &[attachment::Attachment],
        cancel: &AtomicBool,
        exchange: &Exchange,
    ) -> Result<String, String> {
        self.validate_target()?;
        if cancel.load(Ordering::Acquire) {
            return Err("cancelled".into());
        }
        let prepared;
        let text = if files.is_empty() {
            text
        } else {
            prepared = self.prepare_attachments(text, files, cancel)?;
            &prepared
        };
        let attachment_failure = text
            .strip_prefix(&format!("{}:", attachment::COMMAND))
            .and_then(|text| text.split_once('\n'))
            .map(|(token, _)| format!("{token}:failed"));
        let prompt = json!({"type":"prompt","message":text});
        self.process
            .send_json_line(&prompt.to_string())
            .map_err(|_| "send")?;
        let deadline = Instant::now() + Duration::from_secs(30 * 60);
        let mut last = None;
        loop {
            if cancel.load(Ordering::Acquire) || Instant::now() >= deadline {
                let _ = self.process.send_json_line(r#"{"type":"abort"}"#);
                return Err("cancelled".into());
            }
            if self.overflow.load(Ordering::Acquire) {
                return Err("overflow".into());
            }
            match self.events.recv_timeout(Duration::from_millis(100)) {
                Ok(Reply::AttachmentAck(ack)) if attachment_failure.as_deref() == Some(&ack) => {
                    return Err("attachmentUnavailable".into());
                }
                Ok(
                    Reply::State(_)
                    | Reply::Model { .. }
                    | Reply::AttachmentCapability(_)
                    | Reply::AttachmentAck(_),
                ) => (),
                Ok(Reply::Assistant(text)) => last = text,
                Ok(Reply::Interaction(request)) => {
                    let request = request.map_err(|_| "interaction_unavailable")?;
                    let response = exchange.ask(request, cancel)?;
                    if cancel.load(Ordering::Acquire) {
                        return Err("cancelled".into());
                    }
                    self.process
                        .send_json_line(&response.to_string())
                        .map_err(|_| "interaction_unavailable")?;
                }
                Ok(Reply::End(text)) => return text.or(last).ok_or_else(|| "empty".into()),
                // A large tool result can put agent_end over PiProcess's line
                // limit. Use message_end in that case. Ignore delayed settled
                // events from previous turns before this turn has any text.
                Ok(Reply::Settled) => {
                    if let Some(answer) = last {
                        return Ok(answer);
                    }
                }
                Ok(Reply::Failed) | Err(RecvTimeoutError::Disconnected) => return Err("rpc".into()),
                Err(RecvTimeoutError::Timeout) => {}
            }
        }
    }
}

#[cfg(test)]
mod tests {

    #[test]
    fn attachments_are_staged_before_prompt_and_require_worker_capability() {
        let command = r#"
            const readline = require('node:readline');
            const send = value => console.log(JSON.stringify(value));
            let pending = [];
            readline.createInterface({input:process.stdin}).on('line', line => {
                const request = JSON.parse(line);
                if (request.type === 'get_commands') {
                    const commands = process.argv[1] === 'old' ? [] : [
                        {name:'pi-weixin-attachment-v1',source:'extension'}
                    ];
                    send({type:'response',command:'get_commands',id:request.id,success:true,data:{commands}});
                } else if (request.message.startsWith('/pi-weixin-attachment-v1 ')) {
                    const [, token, index, data] = request.message.split(' ');
                    pending.push(Buffer.from(data, 'base64'));
                    send({type:'extension_ui_request',method:'notify',message:'weixin-attachment-ack:'+token+':'+index});
                } else {
                    const files = JSON.parse(Buffer.concat(pending).toString());
                    const file = Buffer.from(files[0].data, 'base64');
                    const text = request.message.endsWith('\nReview') && file.length === 256 * 1024
                        && file[0] === 42 && file[file.length - 1] === 42 && pending.length > 1 ? 'read attachment' : 'failed';
                    send({type:'agent_end',messages:[{role:'assistant',content:[{type:'text',text}]}]});
                }
            });
        "#;
        let files = [attachment::Attachment {
            name: "report.txt".into(),
            mime: None,
            bytes: vec![42; 256 * 1024],
        }];
        let exchange = Exchange::new(tokio::sync::mpsc::channel(1).0);
        for variant in ["old", "new"] {
            let spec = LaunchSpec::new("node").arg("-e").arg(command).arg(variant);
            let mut session = Session::spawn(&spec, Target::fixture("test").binding).unwrap();
            let result =
                session.turn_with_attachments("Review", &files, &AtomicBool::new(false), &exchange);
            if variant == "old" {
                assert_eq!(result.unwrap_err(), "attachmentUnavailable");
            } else {
                assert_eq!(result.unwrap(), "read attachment");
            }
        }
    }

    use super::*;

    #[cfg(not(weixin_headless))]
    fn host() -> RemotePiProfile {
        RemotePiProfile {
            id: "host1".into(),
            revision: 4,
            name: "Build".into(),
            ssh_host: "my-private-host".into(),
            remote_cwd: None,
            pi_executable: None,
            launcher_path: "/home/u/.local/bin/pi-desktop-launcher".into(),
            launcher_protocol_version: 1,
            lifecycle: "detached".into(),
        }
    }

    #[cfg(not(weixin_headless))]
    fn project(id: &str) -> RecentProject {
        RecentProject {
            name: "test".into(),
            path: "/opt/test".into(),
            target_id: id.into(),
            last_opened_at: 1,
        }
    }

    #[test]
    #[cfg(not(weixin_headless))]
    fn workspace_is_pinned_to_its_host_and_revision_and_never_attaches() {
        let profile = host();
        let entries = catalog(
            vec![
                project("local"),
                project("ssh:host1"),
                project("ssh:removed"),
            ],
            std::slice::from_ref(&profile),
        );
        assert_eq!(entries.len(), 2);
        let ssh = &entries[1];
        assert_ne!(entries[0].id, ssh.id);
        assert_eq!(ssh.label, "Build · test");
        assert_eq!(ssh.kind, "ssh");
        assert!(!serde_json::to_string(ssh)
            .unwrap()
            .contains(&profile.ssh_host));
        let spec = remote_profiles::ssh_launch_spec(&attached(profile.clone()), &ssh.binding, None)
            .unwrap();
        assert!(spec
            .args
            .iter()
            .any(|arg| arg.to_string_lossy().contains("--run")));
        assert_eq!(profile.lifecycle, "detached");
        let mut changed = profile;
        changed.revision += 1;
        assert!(remote_profiles::validate_binding(&attached(changed), &ssh.binding).is_err());
    }

    #[test]
    #[cfg(not(weixin_headless))]
    fn saved_browse_location_is_only_a_fallback() {
        let mut profile = host();
        profile.remote_cwd = Some("/home/user".into());
        let profiles = [profile];
        let entries = catalog(vec![project("ssh:host1")], &profiles);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].detail, "/opt/test");
        assert_eq!(catalog(vec![], &profiles)[0].detail, "/home/user");
    }

    #[test]
    fn avoids_reasoning_tool_results_and_failed_attempts() {
        let event = json!({"type":"agent_end","messages":[
            {"role":"toolResult","content":[{"type":"text","text":"private"}]},
            {"role":"assistant","content":[{"type":"thinking","thinking":"private"},{"type":"text","text":"ok"}]}
        ]});
        assert!(
            matches!(parse_event(&event.to_string()),Some(Reply::End(Some(text))) if text=="ok")
        );
        assert!(parse_event(r#"{"type":"agent_end","willRetry":true}"#).is_none());
        assert!(matches!(
            parse_event(r#"{"type":"response","command":"prompt","success":false}"#),
            Some(Reply::Failed)
        ));
        assert!(matches!(
            parse_event(r#"{"type":"extension_ui_request","method":"confirm"}"#),
            Some(Reply::Interaction(Err(())))
        ));
    }

    #[test]
    fn model_rpc_checks_the_response_and_preserves_conversation() {
        let spec = LaunchSpec::new("node").arg("-e").arg(r#"
            let selected = {provider:'x',id:'first',name:'First'};
            let turns = 0;
            const send = value => console.log(JSON.stringify(value));
            require('node:readline').createInterface({input:process.stdin}).on('line', line => {
                const req = JSON.parse(line);
                const reply = (success, data) => send({type:'response',command:req.type,id:req.id,success,data});
                if (req.type === 'get_available_models') {
                    reply(true, {models:[
                        {provider:'y',id:'first',name:'Other provider',apiKey:'do not expose'},
                        {provider:'x',id:'first',name:'First'},
                        {provider:'x',id:'first',name:'Duplicate'},
                        {provider:'',id:'malformed'},
                    ]});
                } else if (req.type === 'get_state') {
                    reply(true, {model:selected});
                } else if (req.type === 'set_model') {
                    send({type:'response',command:req.type,id:'weixin-model-stale',success:true});
                    send({type:'response',command:'get_state',id:req.id,success:false});
                    if (req.provider !== 'y') return reply(false);
                    selected = {provider:req.provider,id:req.modelId,name:'Other provider'};
                    reply(true, selected);
                } else if (req.type === 'prompt') {
                    const message = {role:'assistant',content:[{type:'text',text:selected.provider + ++turns}]};
                    send({type:'agent_end',messages:[message]});
                }
            });
        "#);
        let mut session = Session::spawn(&spec, Target::fixture("test").binding).unwrap();
        let cancel = AtomicBool::new(false);
        assert_eq!(session.model_response_timeout(), MODEL_STARTUP_TIMEOUT);
        let ModelResponse::Available(models) = session
            .request_model(json!({"type":"get_available_models"}), &cancel)
            .unwrap()
        else {
            panic!("expected a model list");
        };
        assert_eq!(session.model_response_timeout(), MODEL_RPC_TIMEOUT);
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].name, "First");
        assert_eq!(models[1].provider, "y");
        assert_eq!(
            session
                .turn(
                    "first",
                    &cancel,
                    &Exchange::new(tokio::sync::mpsc::channel(1).0)
                )
                .unwrap(),
            "x1"
        );
        assert!(session.set_model(&models[0], &cancel).is_err());
        assert_eq!(
            session
                .turn(
                    "second",
                    &cancel,
                    &Exchange::new(tokio::sync::mpsc::channel(1).0)
                )
                .unwrap(),
            "x2"
        );
        session.set_model(&models[1], &cancel).unwrap();
        let ModelResponse::Current(Some(selected)) = session
            .request_model(json!({"type":"get_state"}), &cancel)
            .unwrap()
        else {
            panic!("expected the selected model");
        };
        assert_eq!(selected, models[1]);
        assert_eq!(
            session
                .turn(
                    "third",
                    &cancel,
                    &Exchange::new(tokio::sync::mpsc::channel(1).0)
                )
                .unwrap(),
            "y3"
        );
    }

    #[test]
    fn interaction_resumes_same_pi_turn_with_correlated_answers() {
        let spec = LaunchSpec::new("node").arg("-e").arg(r#"
            const send = event => console.log(JSON.stringify(event));
            require('node:readline').createInterface({input:process.stdin}).on('line', line => {
                const event = JSON.parse(line);
                if (event.type === 'prompt') {
                    send({type:'extension_ui_request',id:'source',method:'select',
                        title:'Source?',options:['1. Search — Public','2. API — Official']});
                } else if (event.type === 'extension_ui_response' && event.id === 'source' && event.value === '1. Search — Public') {
                    send({type:'extension_ui_request',id:'topics',method:'input',
                        title:'Topics?\n1. AI — Technology\n2. Business — Investment',
                        placeholder:'1,3; custom answer'});
                } else if (event.type === 'extension_ui_response' && event.id === 'topics' && event.value === '1,2') {
                    send({type:'agent_end',messages:[{role:'assistant',content:[{type:'text',text:'same task'}]}]});
                }
            });
        "#);
        let mut session = Session::spawn(&spec, Target::fixture("test").binding).unwrap();
        let cancel = AtomicBool::new(false);
        let (tx, mut rx) = tokio::sync::mpsc::channel(1);
        let exchange = Exchange::new(tx);
        let copy = super::super::interaction::Copy::for_locale(true);
        std::thread::scope(|scope| {
            let worker = scope.spawn(|| session.turn("digest", &cancel, &exchange));
            let replies = || {
                let deadline = Instant::now() + Duration::from_secs(5);
                for (id, answer) in [("source", "１"), ("topics", "１、２")] {
                    while exchange.question().is_none() {
                        assert!(Instant::now() < deadline, "Pi never asked {id}");
                        let _ = rx.try_recv();
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    let question = exchange.question().unwrap();
                    assert_eq!(question.id(), id);
                    assert!(question
                        .prompt(4, "Desktop", &copy)
                        .contains("#4 · Desktop"));
                    assert!(exchange.show(id));
                    assert!(!exchange.submit(4, answer, 1, &copy).1);
                    assert!(
                        exchange
                            .submit(4, answer, super::super::ilink::now_ms(), &copy)
                            .1
                    );
                }
            };
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(replies));
            if result.is_err() {
                cancel.store(true, Ordering::Release);
            }
            assert!(result.is_ok());
            assert_eq!(worker.join().unwrap().unwrap(), "same task");
        });
    }

    #[test]
    fn isolated_rpc_supports_multiple_turns_and_cancellation() {
        let spec = LaunchSpec::new("node").arg("-e").arg(r#"
            let n = 0;
            require('node:readline').createInterface({input:process.stdin}).on('line', line => {
                const command = JSON.parse(line);
                if(command.type !== 'prompt' || command.message === 'wait') return;
                const message = {role:'assistant',content:[{type:'text',text: ++n + command.message}]};
                console.log(JSON.stringify({type:'message_end',message}));
                if(n === 1) console.log(JSON.stringify({type:'agent_end'}));
                console.log(JSON.stringify({type:'agent_settled'}));
            });
        "#);
        let mut session = Session::spawn(&spec, Target::fixture("test").binding).unwrap();
        let cancel = AtomicBool::new(false);
        std::thread::scope(|scope| {
            let (end, stopped) = mpsc::channel::<()>();
            let flag = &cancel;
            scope.spawn(move || {
                if stopped.recv_timeout(Duration::from_secs(10)).is_err() {
                    flag.store(true, Ordering::Release);
                }
            });
            assert_eq!(
                session
                    .turn(
                        "foo",
                        &cancel,
                        &Exchange::new(tokio::sync::mpsc::channel(1).0)
                    )
                    .unwrap(),
                "1foo"
            );
            assert_eq!(
                session
                    .turn(
                        "bar",
                        &cancel,
                        &Exchange::new(tokio::sync::mpsc::channel(1).0)
                    )
                    .unwrap(),
                "2bar"
            );
            end.send(()).unwrap();
            scope.spawn(|| {
                std::thread::sleep(Duration::from_millis(150));
                cancel.store(true, Ordering::Release);
            });
            assert_eq!(
                session
                    .turn(
                        "wait",
                        &cancel,
                        &Exchange::new(tokio::sync::mpsc::channel(1).0)
                    )
                    .unwrap_err(),
                "cancelled"
            );
        });
    }
}
