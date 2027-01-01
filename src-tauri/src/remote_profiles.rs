//! Non-secret SSH target profiles and the fixed remote launcher contract.

use crate::pi_bridge::PiProc;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use pi_backend_core::pi_process::LaunchSpec;
use pi_backend_core::process_command::configure_headless_if;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::{Command, ExitStatus, Stdio};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::State;

pub(crate) mod upload;

/// Save-time fallback, kept for profiles written before the in-app installer
/// existed. New profiles get the resolved path returned by the installer, which
/// defaults to a `$HOME` location that needs no sudo.
const DEFAULT_LAUNCHER_PATH: &str = "/usr/local/bin/pi-desktop-launcher";
/// Asks the remote installer to resolve `$HOME/.local/bin/pi-desktop-launcher`.
/// `$HOME` cannot be expanded locally, and the stored path must be absolute, so
/// the installer echoes the path it resolved and that is what gets saved.
const LAUNCHER_PATH_SENTINEL: &str = "-";
const LAUNCHER_PROTOCOL_VERSION: u32 = 1;
/// Embedded so the installed launcher cannot drift from this build.
const LAUNCHER_SOURCE: &str = include_str!("../../remote-launcher/pi-desktop-launcher");
const WEIXIN_QUESTIONNAIRE_SOURCE: &str =
    include_str!("weixin/interaction/weixin-questionnaire.js");
const SSH_CONNECT_TIMEOUT_OPTION: &str = "ConnectTimeout=15";
/// `ConnectTimeout` only covers dialing. Without a liveness probe on the
/// established channel, a network partition leaves the local `ssh` blocked on a
/// socket that will never answer: no exit, no error, no `pi://exit` event — the
/// UI stays "running" and Stop writes into a dead pipe. These two options make
/// OpenSSH tear the channel down after roughly
/// `ServerAliveInterval * ServerAliveCountMax` seconds of silence, which is what
/// turns an invisible hang into an exit the desktop can react to.
///
/// The probe is an SSH-protocol keepalive, so an idle-but-reachable host answers
/// it: only a genuinely unreachable peer or a dead sshd advances the counter.
const SSH_SERVER_ALIVE_INTERVAL_OPTION: &str = "ServerAliveInterval=15";
const SSH_SERVER_ALIVE_COUNT_OPTION: &str = "ServerAliveCountMax=3";
const PREFLIGHT_OUTPUT_MAX_BYTES: usize = 64 * 1024;
const MUTATION_BATCH_MAX_FILES: usize = 4096;
const MUTATION_BATCH_MAX_PATH_BYTES: usize = 16 * 1024;
const PREFLIGHT_TIMEOUT: Duration = Duration::from_secs(30);
/// How long an idle SSH control master lingers before reaping itself. Long enough to
/// cover a browse-and-open session, short enough that a crashed app leaves nothing
/// resident for more than ten minutes.
const CONTROL_PERSIST_SECONDS: u32 = 600;
const INSTALL_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_PROFILE_NAME_BYTES: usize = 256;
const MAX_HOST_ALIAS_BYTES: usize = 256;
const MAX_REMOTE_PATH_BYTES: usize = 4096;
const MAX_PROFILE_ID_BYTES: usize = 128;
const MAX_SAFE_JS_INTEGER: u64 = 9_007_199_254_740_991;
/// pi's channel and its lifetime are the same thing: it dies with the SSH session.
const LIFECYCLE_ATTACHED: &str = "attached";
/// pi outlives the channel, supervised by the launcher's detached-task modes.
/// See docs/remote-agent-v2-supervisor-protocol.md.
const LIFECYCLE_DETACHED: &str = "detached";
/// Minted by the desktop, never by the launcher, and matched verbatim there.
const MAX_REMOTE_TASK_ID_BYTES: usize = 64;
const MIN_REMOTE_TASK_ID_BYTES: usize = 8;
static PROFILE_STORE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemotePiProfile {
    pub id: String,
    pub revision: u64,
    pub name: String,
    pub ssh_host: String,
    /// Where a folder browser opens on this host, **not** where pi runs.
    ///
    /// The workspace moved to `ExecutionBinding` because it is a per-conversation
    /// choice, not host configuration — a profile describes a machine, and one machine
    /// holds many projects. This stays only so browsing has a useful starting point;
    /// `None` falls back to the remote `$HOME` from preflight. Profiles written before
    /// the split keep their value and it keeps meaning the same thing.
    #[serde(default)]
    pub remote_cwd: Option<String>,
    pub pi_executable: Option<String>,
    pub launcher_path: String,
    pub launcher_protocol_version: u32,
    pub lifecycle: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemotePiProfileInput {
    pub id: Option<String>,
    pub name: String,
    pub ssh_host: String,
    /// Optional browse starting point — see `RemotePiProfile::remote_cwd`.
    #[serde(default)]
    pub remote_cwd: Option<String>,
    pub pi_executable: Option<String>,
    pub launcher_path: Option<String>,
    pub launcher_protocol_version: Option<u32>,
    /// Omitted keeps an existing profile's lifecycle and defaults a new one to
    /// `attached`, so a caller that predates detached tasks cannot flip one.
    pub lifecycle: Option<String>,
}

/// `rename_all` renames the **variants** (`Local` → `local`); it does *not* touch the
/// fields inside them. Without `rename_all_fields` this type expected `profile_id` while
/// every caller sends `profileId`, so deserializing a remote binding failed with
/// `missing field profile_id` and serializing wrote snake_case that the frontend then
/// read back as `undefined`. Both directions were wrong, and no test caught it because
/// every Rust test constructs the variant in Rust rather than parsing what the app sends.
/// The wire shape is pinned by `the_wire_shape_is_what_the_frontend_actually_sends`.
fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ExecutionBinding {
    Local {
        target_id: String,
    },
    Ssh {
        profile_id: String,
        profile_revision: u64,
        host_alias: String,
        remote_cwd: String,
        launcher_protocol_version: u32,
        /// Which remote task this binding drives. Present exactly when the profile
        /// is `detached`.
        ///
        /// Deliberately orthogonal to `generation`: generation is a local
        /// per-spawn counter in `pi_bridge.rs`, and attaching to a task opens a new
        /// local ssh child — a new generation against the *same* remote task.
        /// Conflating the two makes replayed events get filtered out.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        remote_task_id: Option<String>,
        /// The id was persisted before remote start and may be started or reattached
        /// idempotently during crash recovery.
        #[serde(default, skip_serializing_if = "is_false")]
        remote_task_pending: bool,
        /// Identity of the SSH account that supplied the catalog entry.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected_server_id: Option<String>,
    },
}

/// One row of the setup checklist. `id` is a stable key the UI maps to a label
/// and a fix action; `detail` is already-human text (a version string, a path).
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteReadinessCheck {
    pub id: &'static str,
    /// `ok` | `failed` | `warning` | `skipped`
    pub status: &'static str,
    pub detail: Option<String>,
    pub error_code: Option<&'static str>,
    pub error: Option<String>,
}

impl RemoteReadinessCheck {
    fn ok(id: &'static str, detail: Option<String>) -> Self {
        Self {
            id,
            status: "ok",
            detail,
            error_code: None,
            error: None,
        }
    }

    fn failed(id: &'static str, error_code: &'static str, error: String) -> Self {
        Self {
            id,
            status: "failed",
            detail: None,
            error_code: Some(error_code),
            error: Some(error),
        }
    }

    fn warning(id: &'static str, error_code: &'static str, error: String) -> Self {
        Self {
            id,
            status: "warning",
            detail: None,
            error_code: Some(error_code),
            error: Some(error),
        }
    }

    /// Not reached — an earlier check failed and this one could not be observed.
    fn skipped(id: &'static str) -> Self {
        Self {
            id,
            status: "skipped",
            detail: None,
            error_code: None,
            error: None,
        }
    }
}

/// Ordered, per-prerequisite result of one preflight round trip. Replaces the
/// single opaque error string: every distinct failure mode the launcher and SSH
/// can report lands on its own row so the UI can point at the field to fix.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteReadinessReport {
    pub ok: bool,
    pub profile_id: Option<String>,
    pub host: String,
    pub remote_cwd: String,
    pub launcher_path: String,
    pub pi_version: Option<String>,
    /// The remote `$HOME`, so a folder browser has somewhere to open. The desktop
    /// cannot expand it locally and the launcher only accepts absolute paths, so
    /// without this the first browse would start at `/`.
    pub home: Option<String>,
    pub checks: Vec<RemoteReadinessCheck>,
}

pub const CHECK_SSH: &str = "ssh";
pub const CHECK_LAUNCHER: &str = "launcher";
pub const CHECK_NODE: &str = "node";
pub const CHECK_WORKSPACE: &str = "workspace";
pub const CHECK_PI: &str = "pi";
pub const CHECK_PI_AUTH: &str = "piAuth";

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LauncherInstallResult {
    pub launcher_path: String,
    pub host: String,
}

/// What one launcher reports it can do.
///
/// Exists because an unknown mode is indistinguishable from a broken launcher:
/// the V1 launcher answers any unrecognised mode with `invalid launcher mode` and
/// exit 64, so a newer desktop could not tell "this host needs a launcher
/// upgrade" from "this launcher is corrupt". Measured for real on an Ubuntu host
/// whose installed launcher predated provider-sync — see
/// `docs/remote-agent-v1-acceptance.md`.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LauncherCapabilities {
    pub host: String,
    pub launcher_path: String,
    /// Payload-protocol version for run/preflight. Capabilities are versioned
    /// independently, so this must not be used to infer any capability.
    pub launcher_protocol_version: u32,
    /// The host's launcher build. `0` means it does not report one, i.e. older
    /// than every build that does. The only field that can order two launchers.
    pub launcher_revision: u32,
    /// The host's task-state version, or `0` when unreported. Compare against
    /// this build's before replacing the file: a mismatch strands live tasks.
    pub status_version: u32,
    pub capabilities: Vec<String>,
    /// `true` when the launcher answered `--capabilities` at all. A launcher
    /// predating this mode reports `false` with an empty list and no error: it is
    /// a supported, degradable state, not a failure.
    pub supports_capability_query: bool,
    /// Set when the query failed for a reason the user must act on (unreachable
    /// host, missing launcher). Distinct from an old launcher.
    pub error_code: Option<String>,
    pub error: Option<String>,
}

/// Reply parsed from `--capabilities`. Bounded and non-exhaustive on purpose:
/// unknown fields from a newer launcher are ignored rather than rejected.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CapabilitiesReply {
    launcher_protocol_version: u32,
    /// This build's identity. Absent on any launcher predating it, and `0` is
    /// deliberately "older than anything we ship" rather than an error.
    #[serde(default)]
    launcher_revision: u32,
    /// The on-disk task-state version. `0` means the launcher does not report it,
    /// which must be read as "unknown", never as "compatible".
    #[serde(default)]
    status_version: u32,
    capabilities: Vec<String>,
}

/// This build's embedded launcher revision. Must equal `launcherRevision` in
/// `remote-launcher/pi-desktop-launcher`; a test pins the two together.
const LAUNCHER_REVISION: u32 = 46;
/// The task-state version this build's launcher reads and writes.
const LAUNCHER_STATUS_VERSION: u32 = 1;

/// A launcher too old to answer `--capabilities`.
const EXIT_INVALID_LAUNCHER_MODE: i32 = 64;
/// `sh` reports a missing command this way; the launcher itself is absent.
const EXIT_COMMAND_NOT_FOUND: i32 = 127;
const CAPABILITIES_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_CAPABILITY_ENTRIES: usize = 64;
const MAX_CAPABILITY_NAME_BYTES: usize = 64;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LauncherPayload<'a> {
    protocol_version: u32,
    /// Absent only for a preflight with no workspace chosen yet — the launcher then
    /// runs `pi --version` from `$HOME` and reports no workspace row.
    #[serde(skip_serializing_if = "Option::is_none")]
    cwd: Option<&'a str>,
    pi_executable: &'a str,
    resume_path: Option<&'a str>,
    /// Only present for `--start-detached`; the run payload has no task.
    #[serde(skip_serializing_if = "Option::is_none")]
    remote_task_id: Option<&'a str>,
    #[serde(skip_serializing_if = "is_false")]
    weixin_questionnaire: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    expected_server_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    expected_native_session_id: Option<&'a str>,
}

/// `--attach`'s payload is its own shape: it addresses a task rather than describing
/// how to launch one, so it carries no cwd, executable, or resume path.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AttachPayload<'a> {
    protocol_version: u32,
    remote_task_id: &'a str,
    after: Option<u64>,
    follow: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    expected_server_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    expected_native_session_id: Option<&'a str>,
}

/// One workspace request. `encoding` applies to `read` and `write`; `to` to `rename`;
/// `expected_hash` to `write` and `delete`.
///
/// `expected_hash` is `Option<Option<String>>` because the three states are distinct
/// and the launcher acts differently on each: absent means the caller has not decided
/// (refused), explicit `null` asserts the path is free, and a token is If-Match.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkspacePayload<'a> {
    protocol_version: u32,
    operation: &'a str,
    path: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    encoding: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    to: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    expected_hash: Option<Option<&'a str>>,
}

/// Whatever the launcher answered, passed through untyped.
///
/// Deliberately not a per-operation enum: the reply already carries `ok` and
/// `operation`, the frontend port is the thing that discriminates them, and adding a
/// second Rust-side schema would mean two places to update for every new field.
/// Bounded by `WORKSPACE_OUTPUT_MAX_BYTES` on the way in.
pub type RemoteWorkspaceReply = serde_json::Value;

/// Read-only browsing replies can be large — a 2 MiB file, or a 2000-entry listing —
/// so they get their own ceiling rather than the 64 KiB one preflight uses. The
/// launcher refuses to send more than 8 MiB; this leaves room for that plus framing.
const WORKSPACE_OUTPUT_MAX_BYTES: usize = 9 * 1024 * 1024;
const MANAGEMENT_REQUEST_MAX_BYTES: usize = 64 * 1024;
const MANAGEMENT_OUTPUT_MAX_BYTES: usize = 2 * 1024 * 1024;
const MANAGEMENT_INSPECT_TIMEOUT: Duration = Duration::from_secs(30);
const MANAGEMENT_BROWSE_TIMEOUT: Duration = Duration::from_secs(120);
const MANAGEMENT_MUTATION_TIMEOUT: Duration = Duration::from_secs(300);
const WORKSPACE_TIMEOUT: Duration = Duration::from_secs(30);
/// Longer than the rest: `--stop` waits up to 5s for the supervisor to confirm the
/// process actually died before escalating to SIGKILL, and that wait is on the far side.
const STOP_TIMEOUT: Duration = Duration::from_secs(45);
const WORKSPACE_OPERATIONS: [&str; 8] = [
    "list", "read", "stat", "write", "create", "mkdir", "delete", "rename",
];
/// The operations that mutate. Only these accept a body, and only `write` has one.
const WORKSPACE_WRITE_OPERATIONS: [&str; 5] = ["write", "create", "mkdir", "delete", "rename"];
const WORKSPACE_ENCODINGS: [&str; 2] = ["utf8", "base64"];
/// Matches the launcher: a token it minted, not a checksum the caller computed.
const WORKSPACE_HASH_PREFIX: &str = "sha256-";
const WORKSPACE_HASH_HEX_LEN: usize = 64;
/// The launcher caps a file at 2 MiB; base64 inflates that by 4/3 on the way up.
const WORKSPACE_BODY_MAX_BYTES: usize = 3 * 1024 * 1024;

fn profile_path() -> Result<PathBuf, String> {
    Ok(crate::pi_settings::home_dir()?
        .join(".pi")
        .join("agent")
        .join("remote-profiles.json"))
}

fn lock_profile_store() -> Result<MutexGuard<'static, ()>, String> {
    PROFILE_STORE_LOCK
        .lock()
        .map_err(|_| "remote profile store lock is poisoned".to_owned())
}

fn load_profiles() -> Result<Vec<RemotePiProfile>, String> {
    let path = profile_path()?;
    if !path.is_file() {
        return Ok(Vec::new());
    }
    let content =
        fs::read_to_string(&path).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
    let profiles: Vec<RemotePiProfile> =
        serde_json::from_str(&content).map_err(|e| format!("invalid remote profiles: {e}"))?;
    let mut ids = HashSet::with_capacity(profiles.len());
    for profile in &profiles {
        validate_profile(profile)?;
        if !ids.insert(profile.id.as_str()) {
            return Err(format!("duplicate remote profile id `{}`", profile.id));
        }
    }
    Ok(profiles)
}

fn save_profiles(profiles: &[RemotePiProfile]) -> Result<(), String> {
    let path = profile_path()?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let content = serde_json::to_string_pretty(profiles).map_err(|e| e.to_string())?;
    let temporary = path.with_extension("json.tmp");
    fs::write(&temporary, format!("{content}\n")).map_err(|e| e.to_string())?;
    #[cfg(windows)]
    {
        if path.is_file() {
            let backup = path.with_extension("json.bak");
            if backup.exists() {
                fs::remove_file(&backup).map_err(|e| e.to_string())?;
            }
            fs::rename(&path, &backup).map_err(|e| e.to_string())?;
            if let Err(error) = fs::rename(&temporary, &path) {
                let _ = fs::rename(&backup, &path);
                return Err(error.to_string());
            }
            let _ = fs::remove_file(backup);
            return Ok(());
        }
    }
    fs::rename(&temporary, &path).map_err(|e| e.to_string())
}

fn validate_profile_id(id: &str) -> Result<(), String> {
    if id.is_empty()
        || id.len() > MAX_PROFILE_ID_BYTES
        || !id
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_'))
    {
        return Err("remote profile id is invalid".into());
    }
    Ok(())
}

fn validate_host_alias(host: &str) -> Result<(), String> {
    if host.trim() != host
        || host.is_empty()
        || host.len() > MAX_HOST_ALIAS_BYTES
        || host.starts_with('-')
        || !host.chars().all(|character| {
            character.is_ascii_alphanumeric()
                || matches!(character, '-' | '_' | '.' | '@' | '+' | ':')
        })
    {
        return Err("SSH host alias is invalid".into());
    }
    Ok(())
}

fn validate_remote_path(path: &str, label: &str) -> Result<(), String> {
    if path.trim() != path
        || !path.starts_with('/')
        || path.len() > MAX_REMOTE_PATH_BYTES
        || path.chars().any(char::is_control)
    {
        return Err(format!("{label} must be an absolute POSIX path"));
    }
    Ok(())
}

fn launcher_or_default(launcher: Option<&str>) -> &str {
    match launcher {
        Some(value) if !value.trim().is_empty() => value,
        _ => DEFAULT_LAUNCHER_PATH,
    }
}

fn trimmed_option(value: Option<&str>) -> Option<&str> {
    value.filter(|item| !item.trim().is_empty())
}

fn validate_profile_fields(
    name: &str,
    host: &str,
    cwd: Option<&str>,
    pi_executable: Option<&str>,
    launcher: &str,
    protocol_version: u32,
) -> Result<(), String> {
    if name.trim().is_empty()
        || name.len() > MAX_PROFILE_NAME_BYTES
        || name.chars().any(char::is_control)
    {
        return Err("remote profile name must be between 1 and 256 bytes".into());
    }
    validate_host_alias(host)?;
    // A browse starting point is optional; only a present one has to be well formed.
    if let Some(cwd) = cwd {
        validate_remote_path(cwd, "remote browse directory")?;
    }
    validate_remote_path(launcher, "remote launcher")?;
    if let Some(executable) = pi_executable {
        if executable.trim().is_empty()
            || executable.trim() != executable
            || executable.len() > MAX_REMOTE_PATH_BYTES
            || executable.chars().any(char::is_control)
        {
            return Err("remote Pi executable is invalid".into());
        }
    }
    if protocol_version != LAUNCHER_PROTOCOL_VERSION {
        return Err(format!(
            "unsupported remote launcher protocol version {protocol_version}"
        ));
    }
    Ok(())
}

fn validate_lifecycle(lifecycle: &str) -> Result<(), String> {
    if lifecycle != LIFECYCLE_ATTACHED && lifecycle != LIFECYCLE_DETACHED {
        return Err(format!("unsupported remote lifecycle `{lifecycle}`"));
    }
    Ok(())
}

/// Mirrors the launcher's `^[a-z0-9][a-z0-9-]{7,63}$` exactly. Both ends validate
/// it: the desktop so a malformed id never reaches a host, the launcher so it never
/// trusts one it was handed.
fn validate_remote_task_id(task_id: &str) -> Result<(), String> {
    let first_is_alphanumeric = task_id
        .as_bytes()
        .first()
        .is_some_and(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit());
    if task_id.len() < MIN_REMOTE_TASK_ID_BYTES
        || task_id.len() > MAX_REMOTE_TASK_ID_BYTES
        || !first_is_alphanumeric
        || !task_id.chars().all(|character| {
            character.is_ascii_lowercase() || character.is_ascii_digit() || character == '-'
        })
    {
        return Err("remote task id is invalid".into());
    }
    Ok(())
}

fn validate_profile(profile: &RemotePiProfile) -> Result<(), String> {
    validate_profile_id(&profile.id)?;
    if profile.revision == 0 || profile.revision > MAX_SAFE_JS_INTEGER {
        return Err(format!(
            "remote profile `{}` has invalid metadata",
            profile.id
        ));
    }
    validate_lifecycle(&profile.lifecycle)?;
    validate_profile_fields(
        &profile.name,
        &profile.ssh_host,
        profile.remote_cwd.as_deref(),
        profile.pi_executable.as_deref(),
        &profile.launcher_path,
        profile.launcher_protocol_version,
    )
}

#[tauri::command]
pub fn remote_profiles_list() -> Result<Vec<RemotePiProfile>, String> {
    let _guard = lock_profile_store()?;
    load_profiles()
}

#[tauri::command]
pub fn remote_profile_save(profile: RemotePiProfileInput) -> Result<RemotePiProfile, String> {
    let _guard = lock_profile_store()?;
    let launcher = launcher_or_default(profile.launcher_path.as_deref());
    let protocol_version = profile
        .launcher_protocol_version
        .unwrap_or(LAUNCHER_PROTOCOL_VERSION);
    let pi_executable = trimmed_option(profile.pi_executable.as_deref());
    // A cleared form field means "unset", not "the empty path".
    let browse_directory = trimmed_option(profile.remote_cwd.as_deref());
    validate_profile_fields(
        &profile.name,
        &profile.ssh_host,
        browse_directory,
        pi_executable,
        launcher,
        protocol_version,
    )?;
    if let Some(id) = profile.id.as_deref() {
        validate_profile_id(id)?;
    }

    let mut profiles = load_profiles()?;
    let existing = match profile.id.as_deref() {
        Some(id) => Some(
            profiles
                .iter()
                .find(|item| item.id == id)
                .cloned()
                .ok_or_else(|| format!("remote profile `{id}` was not found"))?,
        ),
        None => None,
    };
    let id = match existing.as_ref() {
        Some(item) => item.id.clone(),
        None => next_profile_id(&profiles)?,
    };
    let revision = match existing.as_ref() {
        Some(item) if item.revision >= MAX_SAFE_JS_INTEGER => {
            return Err("remote profile revision overflow".into());
        }
        Some(item) => item.revision + 1,
        None => 1,
    };
    // An omitted lifecycle keeps whatever the profile already had, so a caller that
    // predates detached tasks round-trips a profile without silently downgrading it.
    let lifecycle = match trimmed_option(profile.lifecycle.as_deref()) {
        Some(value) => {
            validate_lifecycle(value)?;
            value.to_owned()
        }
        None => existing.as_ref().map_or_else(
            || LIFECYCLE_ATTACHED.to_owned(),
            |item| item.lifecycle.clone(),
        ),
    };
    let saved = RemotePiProfile {
        id,
        revision,
        name: profile.name.trim().to_owned(),
        ssh_host: profile.ssh_host,
        remote_cwd: browse_directory.map(str::to_owned),
        pi_executable: pi_executable.map(str::to_owned),
        launcher_path: launcher.to_owned(),
        launcher_protocol_version: protocol_version,
        lifecycle,
    };
    validate_profile(&saved)?;
    if let Some(index) = profiles.iter().position(|item| item.id == saved.id) {
        profiles[index] = saved.clone();
    } else {
        profiles.push(saved.clone());
    }
    save_profiles(&profiles)?;
    Ok(saved)
}
fn next_profile_id(profiles: &[RemotePiProfile]) -> Result<String, String> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let base = format!("remote-{now:x}");
    if profiles.iter().all(|profile| profile.id != base) {
        return Ok(base);
    }
    for suffix in 2..=u64::MAX {
        let candidate = format!("{base}-{suffix}");
        if profiles.iter().all(|profile| profile.id != candidate) {
            return Ok(candidate);
        }
    }
    Err("cannot allocate a unique remote profile id".into())
}

#[tauri::command]
pub fn remote_profile_delete(id: String) -> Result<(), String> {
    let _guard = lock_profile_store()?;
    validate_profile_id(&id)?;
    let mut profiles = load_profiles()?;
    let original_len = profiles.len();
    profiles.retain(|profile| profile.id != id);
    if profiles.len() == original_len {
        return Err(format!("remote profile `{id}` was not found"));
    }
    save_profiles(&profiles)
}

pub fn load_profile(id: &str) -> Result<RemotePiProfile, String> {
    validate_profile_id(id)?;
    let _guard = lock_profile_store()?;
    load_profiles()?
        .into_iter()
        .find(|profile| profile.id == id)
        .ok_or_else(|| format!("remote profile `{id}` was not found"))
}

pub fn validate_binding(
    profile: &RemotePiProfile,
    binding: &ExecutionBinding,
) -> Result<(), String> {
    validate_profile(profile)?;
    let ExecutionBinding::Ssh {
        profile_id,
        profile_revision,
        host_alias,
        remote_cwd,
        launcher_protocol_version,
        remote_task_id,
        remote_task_pending,
        expected_server_id,
    } = binding
    else {
        return Ok(());
    };
    if profile_id != &profile.id {
        return Err("remote execution binding references a different profile".into());
    }
    if *profile_revision != profile.revision {
        return Err(format!(
            "remote profile `{profile_id}` changed from revision {profile_revision} to {}",
            profile.revision
        ));
    }
    if host_alias != &profile.ssh_host
        || *launcher_protocol_version != profile.launcher_protocol_version
    {
        return Err("remote execution binding does not match the stored profile".into());
    }
    // `remote_cwd` is deliberately NOT compared against the profile.
    //
    // It used to be, back when a profile owned exactly one workspace. The workspace is
    // now a per-conversation choice — one machine holds many projects — so a binding
    // pointing somewhere the profile does not mention is normal, not drift. The
    // revision check above still guards what it was always meant to guard: host
    // configuration. A directory never was host configuration.
    //
    // It still has to be a well-formed absolute path, because it becomes pi's cwd.
    validate_remote_path(remote_cwd, "remote workspace")?;
    validate_expected_server_id(expected_server_id.as_deref())?;
    // A detached profile always addresses a supervised task. An attached profile may
    // only reattach an existing task when the server identity is pinned and the
    // write-ahead marker is complete. It may never mint a task through this binding.
    match (profile.lifecycle.as_str(), remote_task_id.as_deref()) {
        (LIFECYCLE_DETACHED, Some(task_id)) => validate_remote_task_id(task_id),
        (LIFECYCLE_DETACHED, None) => {
            Err("a detached remote binding must carry a remote task id".into())
        }
        (LIFECYCLE_ATTACHED, Some(task_id))
            if expected_server_id
                .as_deref()
                .is_some_and(valid_task_controller_id)
                && !*remote_task_pending =>
        {
            validate_remote_task_id(task_id)
        }
        (_, Some(_)) => Err("an attached remote binding requires a guarded existing task".into()),
        (_, None) => Ok(()),
    }
}

pub fn ssh_launch_spec(
    profile: &RemotePiProfile,
    binding: &ExecutionBinding,
    resume_path: Option<&str>,
) -> Result<LaunchSpec, String> {
    ssh_launch_spec_for_native_session(profile, binding, resume_path, None)
}

pub(crate) fn ssh_launch_spec_for_native_session(
    profile: &RemotePiProfile,
    binding: &ExecutionBinding,
    resume_path: Option<&str>,
    expected_native_session_id: Option<&str>,
) -> Result<LaunchSpec, String> {
    ssh_launch_spec_with_questionnaire(
        profile,
        binding,
        resume_path,
        false,
        expected_native_session_id,
    )
}

pub(crate) fn ssh_weixin_launch_spec(
    profile: &RemotePiProfile,
    binding: &ExecutionBinding,
    resume_path: Option<&str>,
) -> Result<LaunchSpec, String> {
    ssh_launch_spec_with_questionnaire(profile, binding, resume_path, true, None)
}

fn ssh_launch_spec_with_questionnaire(
    profile: &RemotePiProfile,
    binding: &ExecutionBinding,
    resume_path: Option<&str>,
    weixin_questionnaire: bool,
    expected_native_session_id: Option<&str>,
) -> Result<LaunchSpec, String> {
    let ExecutionBinding::Ssh {
        remote_cwd,
        launcher_protocol_version,
        expected_server_id,
        ..
    } = binding
    else {
        return Err("SSH launch requested for a local execution binding".into());
    };
    validate_binding(profile, binding)?;
    // Fail closed rather than silently doing the attached thing: `--run` holds the
    // channel open for pi's stdio, which is the one shape a detached task must not
    // have. Attaching to a detached task is V2.2 and gets its own path.
    if profile.lifecycle == LIFECYCLE_DETACHED
        || matches!(
            binding,
            ExecutionBinding::Ssh {
                remote_task_id: Some(_),
                ..
            }
        )
    {
        return Err("a remote task binding cannot be launched with --run".into());
    }
    let encoded = encode_launcher_payload(LauncherPayload {
        protocol_version: *launcher_protocol_version,
        cwd: Some(remote_cwd),
        pi_executable: profile.pi_executable.as_deref().unwrap_or("pi"),
        resume_path,
        remote_task_id: None,
        weixin_questionnaire,
        expected_server_id: expected_server_id.as_deref(),
        expected_native_session_id,
    })?;
    Ok(ssh_spec_for(
        &profile.ssh_host,
        &profile.launcher_path,
        if expected_native_session_id.is_some() {
            "--run-native-session"
        } else if expected_server_id.is_some() {
            "--run-session"
        } else {
            "--run"
        },
        &encoded,
        ConnectionReuse::Dedicated,
    ))
}

/// Start OpenSSH inside a local PTY and ask the host for an interactive login shell.
/// Unlike the Pi launcher specs, this must allocate a TTY and carries no JSONL data.
pub fn ssh_terminal_spec(
    profile: &RemotePiProfile,
    binding: &ExecutionBinding,
) -> Result<LaunchSpec, String> {
    let ExecutionBinding::Ssh { remote_cwd, .. } = binding else {
        return Err("remote terminal requested for a local execution binding".into());
    };
    validate_binding(profile, binding)?;

    let remote_command = format!(
        "cd {} && if [ -n \"$SHELL\" ] && [ -x \"$SHELL\" ]; then exec \"$SHELL\" -l; else exec /bin/sh -l; fi",
        shell_quote(remote_cwd),
    );
    let mut spec = LaunchSpec::new("ssh");
    let options = ssh_options();
    let mut option_index = 0;
    while option_index < options.len() {
        let argument = options[option_index];
        if argument == "-T" {
            option_index += 1;
            continue;
        }
        if argument == "-o" && options.get(option_index + 1) == Some(&"RequestTTY=no") {
            option_index += 2;
            continue;
        }
        spec = spec.arg(argument);
        option_index += 1;
    }
    Ok(spec
        .arg("-tt")
        .arg("-o")
        .arg("RequestTTY=force")
        .arg(profile.ssh_host.clone())
        .arg(remote_command))
}

/// `--start-detached`: same payload as `--run` plus the task id. The reply is one
/// JSON line and the channel closes immediately — the task outlives it.
///
/// Not called yet. V2.1 owns the protocol and its argv policy; the desktop call
/// sites arrive with V2.2 attach, which is the first thing that has a task to
/// attach to. Kept here, with tests, so the argv can be locked down before a
/// consumer depends on it.
#[allow(dead_code)]
pub fn ssh_start_detached_spec(
    profile: &RemotePiProfile,
    binding: &ExecutionBinding,
    resume_path: Option<&str>,
) -> Result<LaunchSpec, String> {
    ssh_start_detached_spec_with_questionnaire(profile, binding, resume_path, false, None)
}

fn ssh_start_detached_spec_with_questionnaire(
    profile: &RemotePiProfile,
    binding: &ExecutionBinding,
    resume_path: Option<&str>,
    weixin_questionnaire: bool,
    expected_native_session_id: Option<&str>,
) -> Result<LaunchSpec, String> {
    let ExecutionBinding::Ssh {
        remote_cwd,
        launcher_protocol_version,
        remote_task_id,
        expected_server_id,
        ..
    } = binding
    else {
        return Err("detached launch requested for a local execution binding".into());
    };
    validate_binding(profile, binding)?;
    if profile.lifecycle != LIFECYCLE_DETACHED {
        return Err("an attached remote profile cannot be started detached".into());
    }
    let task_id = remote_task_id
        .as_deref()
        .ok_or("a detached remote binding must carry a remote task id")?;
    let encoded = encode_launcher_payload(LauncherPayload {
        protocol_version: *launcher_protocol_version,
        cwd: Some(remote_cwd),
        pi_executable: profile.pi_executable.as_deref().unwrap_or("pi"),
        resume_path,
        remote_task_id: Some(task_id),
        weixin_questionnaire,
        expected_server_id: expected_server_id.as_deref(),
        expected_native_session_id,
    })?;
    Ok(ssh_spec_for(
        &profile.ssh_host,
        &profile.launcher_path,
        if expected_native_session_id.is_some() {
            "--start-detached-native-session"
        } else if expected_server_id.is_some() {
            "--start-detached-session"
        } else {
            "--start-detached"
        },
        &encoded,
        ConnectionReuse::Dedicated,
    ))
}

/// `--status`, `--stop` and `--send` take a bare task id, not a base64 payload: an
/// id is already constrained to `[a-z0-9-]`, so encoding it would only hide a
/// malformed one. `--reap` takes nothing.
///
/// Not called yet — see `ssh_start_detached_spec`.
#[allow(dead_code)]
pub fn ssh_task_spec(
    profile: &RemotePiProfile,
    mode: RemoteTaskMode,
    task_id: Option<&str>,
) -> Result<LaunchSpec, String> {
    ssh_task_spec_on_server(profile, mode, task_id, None)
}

fn ssh_task_spec_on_server(
    profile: &RemotePiProfile,
    mode: RemoteTaskMode,
    task_id: Option<&str>,
    expected_server_id: Option<&str>,
) -> Result<LaunchSpec, String> {
    ssh_task_spec_with_controller(profile, mode, task_id, expected_server_id, None)
}

fn ssh_task_spec_with_controller(
    profile: &RemotePiProfile,
    mode: RemoteTaskMode,
    task_id: Option<&str>,
    expected_server_id: Option<&str>,
    controller_id: Option<&str>,
) -> Result<LaunchSpec, String> {
    validate_profile(profile)?;
    validate_expected_server_id(expected_server_id)?;
    if controller_id.is_some_and(|id| {
        !valid_task_controller_id(id)
            || !expected_server_id.is_some_and(valid_task_controller_id)
            || !matches!(mode, RemoteTaskMode::Send | RemoteTaskMode::Stop)
    }) {
        return Err("remoteTaskControlInvalidRequest".into());
    }
    if task_id.is_none() && expected_server_id.is_some() {
        return Err("guarded remote task operation requires a task id".into());
    }
    let mut spec = LaunchSpec::new("ssh");
    for &argument in ssh_options() {
        spec = spec.arg(argument);
    }
    for option in ssh_reuse_options().into_iter().flatten() {
        spec = spec.arg(option);
    }
    spec = spec
        .arg(profile.ssh_host.clone())
        .arg(shell_quote(&profile.launcher_path))
        .arg(mode.as_argument());
    match (mode, task_id) {
        (RemoteTaskMode::Reap, Some(_)) => Err("--reap takes no task id".into()),
        (RemoteTaskMode::Stop | RemoteTaskMode::Send, None) => {
            Err(format!("{} requires a task id", mode.as_argument()))
        }
        (_, Some(task_id)) => {
            validate_remote_task_id(task_id)?;
            let mut spec = spec.arg(shell_quote(task_id));
            if let Some(server_id) = expected_server_id {
                spec = spec.arg(shell_quote(server_id));
            }
            if let Some(controller_id) = controller_id {
                spec = spec.arg(shell_quote(controller_id));
            }
            Ok(spec)
        }
        (_, None) => Ok(spec),
    }
}

/// The launcher modes that address an existing task. `--start-detached` is not one
/// of them: it carries a payload, not an id.
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RemoteTaskMode {
    Status,
    Stop,
    Send,
    Reap,
}

impl RemoteTaskMode {
    fn as_argument(self) -> &'static str {
        match self {
            Self::Status => "--status",
            Self::Stop => "--stop",
            Self::Send => "--send",
            Self::Reap => "--reap",
        }
    }
}

/// `--attach`: the long-lived read-only channel over a detached task's journal.
///
/// Shaped like `--run` on purpose — one ssh child whose stdout is a stream of lines —
/// so it drops into the existing `pi://line` plumbing. The difference is that each
/// line is an attach frame wrapping a journal record, and the desktop unwraps it and
/// tracks `sequence` as its cursor. See docs/remote-agent-v2-session-recovery.md.
///
/// `after` is the highest sequence the caller has already applied; `None` starts from
/// the oldest record still retained. Not called yet — see `ssh_start_detached_spec`.
#[allow(dead_code)]
pub fn ssh_attach_spec(
    profile: &RemotePiProfile,
    binding: &ExecutionBinding,
    after: Option<u64>,
    follow: bool,
) -> Result<LaunchSpec, String> {
    ssh_attach_spec_for_native_session(profile, binding, after, follow, None)
}

pub(crate) fn ssh_attach_spec_for_native_session(
    profile: &RemotePiProfile,
    binding: &ExecutionBinding,
    after: Option<u64>,
    follow: bool,
    expected_native_session_id: Option<&str>,
) -> Result<LaunchSpec, String> {
    let ExecutionBinding::Ssh {
        remote_task_id,
        expected_server_id,
        ..
    } = binding
    else {
        return Err("attach requested for a local execution binding".into());
    };
    validate_binding(profile, binding)?;
    let task_id = remote_task_id
        .as_deref()
        .ok_or("a remote attach requires an existing task id")?;
    if after.is_some_and(|cursor| cursor > MAX_SAFE_JS_INTEGER) {
        return Err("remote attach cursor is out of range".into());
    }
    let expected_server_id = expected_server_id.as_deref();
    validate_native_session_pin(expected_server_id, expected_native_session_id)?;
    let payload = AttachPayload {
        protocol_version: LAUNCHER_PROTOCOL_VERSION,
        remote_task_id: task_id,
        after,
        follow,
        expected_server_id,
        expected_native_session_id,
    };
    let encoded = STANDARD
        .encode(serde_json::to_vec(&payload).map_err(|e| format!("encode attach payload: {e}"))?);
    Ok(ssh_spec_for(
        &profile.ssh_host,
        &profile.launcher_path,
        if expected_native_session_id.is_some() {
            "--attach-native-session"
        } else if expected_server_id.is_some() {
            "--attach-session"
        } else {
            "--attach"
        },
        &encoded,
        ConnectionReuse::Dedicated,
    ))
}

/// `remote_cwd` is `None` only for a preflight with no workspace chosen yet — every
/// run payload has one, because pi has to start somewhere.
fn encode_launcher_payload(mut payload: LauncherPayload<'_>) -> Result<String, String> {
    payload.resume_path = payload.resume_path.filter(|path| !path.is_empty());
    if let Some(path) = payload.resume_path {
        if path.trim() != path
            || !path.starts_with('/')
            || path.len() > MAX_REMOTE_PATH_BYTES
            || path.chars().any(char::is_control)
        {
            return Err("remote session path is invalid".into());
        }
    }
    if let Some(task_id) = payload.remote_task_id {
        validate_remote_task_id(task_id)?;
    }
    validate_expected_server_id(payload.expected_server_id)?;
    validate_native_session_pin(
        payload.expected_server_id,
        payload.expected_native_session_id,
    )?;
    if payload.expected_native_session_id.is_some() && payload.resume_path.is_none() {
        return Err("remoteNativeSessionPathRequired".into());
    }
    Ok(STANDARD
        .encode(serde_json::to_vec(&payload).map_err(|e| format!("encode launcher payload: {e}"))?))
}

fn ssh_spec_for(
    host: &str,
    launcher_path: &str,
    mode: &'static str,
    payload_base64: &str,
    reuse: ConnectionReuse,
) -> LaunchSpec {
    let mut spec = LaunchSpec::new("ssh");
    for &argument in ssh_options() {
        spec = spec.arg(argument);
    }
    if reuse == ConnectionReuse::Shared {
        for option in ssh_reuse_options().into_iter().flatten() {
            spec = spec.arg(option);
        }
    }
    spec.arg(host.to_owned())
        .arg(shell_quote(launcher_path))
        .arg(shell_quote(mode))
        .arg(shell_quote(payload_base64))
}

// This operation never resumes or writes a Pi session. Only the workspace,
// server identity and stored Pi executable belong on the SSH command line.
fn ssh_image_spec(
    profile: &RemotePiProfile,
    binding: &ExecutionBinding,
) -> Result<LaunchSpec, String> {
    let ExecutionBinding::Ssh {
        remote_cwd,
        expected_server_id,
        ..
    } = binding
    else {
        return Err("remoteUnavailable".into());
    };
    validate_binding(profile, binding)?;
    let payload = encode_launcher_payload(LauncherPayload {
        protocol_version: profile.launcher_protocol_version,
        cwd: Some(remote_cwd),
        pi_executable: profile.pi_executable.as_deref().unwrap_or("pi"),
        resume_path: None,
        remote_task_id: None,
        weixin_questionnaire: false,
        expected_server_id: expected_server_id.as_deref(),
        expected_native_session_id: None,
    })?;
    Ok(ssh_spec_for(
        &profile.ssh_host,
        &profile.launcher_path,
        "--generate-image",
        &payload,
        ConnectionReuse::Dedicated,
    ))
}

fn require_image_capability(
    probe: &LauncherCapabilities,
    needs_catalog: bool,
) -> Result<(), &'static str> {
    if probe.error_code.is_some() || probe.error.is_some() {
        return Err("remoteUnavailable");
    }
    let supports = |name: &str| probe.capabilities.iter().any(|s| s == name);
    if probe.launcher_protocol_version != LAUNCHER_PROTOCOL_VERSION
        || !supports("pi-image-generation-v1")
        || (needs_catalog && !supports("pi-image-catalog-v1"))
    {
        return Err("launcherUpgrade");
    }
    Ok(())
}

pub(crate) fn remote_image_command(
    binding: &ExecutionBinding,
    needs_catalog: bool,
) -> Result<Command, String> {
    let ExecutionBinding::Ssh { profile_id, .. } = binding else {
        return Err("remoteUnavailable".into());
    };
    let profile = load_profile(profile_id).map_err(|_| "remoteUnavailable")?;
    validate_binding(&profile, binding).map_err(|_| "remoteUnavailable")?;
    let probe = probe_launcher_capabilities(&profile.ssh_host, &profile.launcher_path)
        .map_err(|_| "remoteUnavailable")?;
    require_image_capability(&probe, needs_catalog)?;
    // A profile can be edited or deleted during the SSH handshake.
    let current = load_profile(profile_id).map_err(|_| "remoteUnavailable")?;
    let spec = ssh_image_spec(&current, binding).map_err(|_| "remoteUnavailable")?;
    let mut command = Command::new(&spec.program);
    command
        .args(&spec.args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    configure_headless_if(&mut command, spec.create_no_window);
    Ok(command)
}

pub(crate) fn ssh_provider_sync_spec(profile: &RemotePiProfile) -> LaunchSpec {
    let mut spec = LaunchSpec::new("ssh");
    for &argument in ssh_options() {
        spec = spec.arg(argument);
    }
    for option in ssh_reuse_options().into_iter().flatten() {
        spec = spec.arg(option);
    }
    spec.arg(profile.ssh_host.clone())
        .arg(shell_quote(&profile.launcher_path))
        .arg("--provider-sync")
}

fn ssh_management_spec(profile: &RemotePiProfile) -> LaunchSpec {
    let mut spec = LaunchSpec::new("ssh");
    for &argument in ssh_options() {
        spec = spec.arg(argument);
    }
    for option in ssh_reuse_options().into_iter().flatten() {
        spec = spec.arg(option);
    }
    spec.arg(profile.ssh_host.clone())
        .arg(shell_quote(&profile.launcher_path))
        .arg("--manage")
}

fn ssh_capabilities_spec(host: &str, launcher_path: &str) -> LaunchSpec {
    let mut spec = LaunchSpec::new("ssh");
    for &argument in ssh_options() {
        spec = spec.arg(argument);
    }
    for option in ssh_reuse_options().into_iter().flatten() {
        spec = spec.arg(option);
    }
    spec.arg(host.to_owned())
        .arg(shell_quote(launcher_path))
        .arg("--capabilities")
}

/// Asks a host's launcher what it supports.
///
/// Fails soft by design. An old launcher (exit 64) and a launcher that answers
/// with something unparseable both come back as `supports_capability_query:
/// false` with no `error_code`, because the caller's correct response is the same
/// in both cases: fall back to V1 behaviour. Only conditions the user must fix —
/// an unreachable host, a missing launcher — set `error_code`.
pub fn probe_launcher_capabilities(
    host: &str,
    launcher_path: &str,
) -> Result<LauncherCapabilities, String> {
    validate_host_alias(host)?;
    validate_remote_path(launcher_path, "remote launcher")?;
    // The plugins and skills pages open with a capability probe immediately followed by
    // an `--manage inspect`. Standing the master up here turns those two handshakes into
    // one, and leaves it warm for whatever the user installs or removes next.
    ensure_control_master(host);
    let spec = ssh_capabilities_spec(host, launcher_path);
    let unsupported = |error_code: Option<&str>, error: Option<String>| LauncherCapabilities {
        host: host.to_owned(),
        launcher_path: launcher_path.to_owned(),
        launcher_protocol_version: 0,
        launcher_revision: 0,
        status_version: 0,
        capabilities: Vec::new(),
        supports_capability_query: false,
        error_code: error_code.map(str::to_owned),
        error,
    };

    let output = match run_bounded_command(
        &spec,
        CAPABILITIES_TIMEOUT,
        None,
        PREFLIGHT_OUTPUT_MAX_BYTES,
    ) {
        Ok(output) => output,
        // A local failure to even launch ssh is worth surfacing verbatim.
        Err(error) => return Ok(unsupported(Some("sshUnavailable"), Some(error))),
    };
    if output.timed_out {
        return Ok(unsupported(
            Some("timeout"),
            Some(format!(
                "querying launcher capabilities timed out after {}s",
                CAPABILITIES_TIMEOUT.as_secs()
            )),
        ));
    }
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    match output.status.code() {
        Some(0) => {}
        // The launcher predates this mode. Not an error: the caller degrades.
        Some(EXIT_INVALID_LAUNCHER_MODE) => return Ok(unsupported(None, None)),
        Some(EXIT_COMMAND_NOT_FOUND) => {
            let (_, error_code, message) =
                classify_transport_failure(Some(EXIT_COMMAND_NOT_FOUND), &stderr, launcher_path);
            return Ok(unsupported(Some(error_code), Some(message)));
        }
        code => {
            let (_, error_code, message) = classify_transport_failure(code, &stderr, launcher_path);
            return Ok(unsupported(Some(error_code), Some(message)));
        }
    }

    // Last nonempty line: a login shell may print a banner ahead of the answer.
    let stdout = String::from_utf8_lossy(&output.stdout);
    let Some(line) = stdout
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .next_back()
    else {
        return Ok(unsupported(None, None));
    };
    let Ok(reply) = serde_json::from_str::<CapabilitiesReply>(line) else {
        // Answered, but not in a shape this build understands. Degrade rather
        // than fail: a future launcher must never be able to break an old
        // desktop by adding to its own reply.
        return Ok(unsupported(None, None));
    };
    let mut capabilities: Vec<String> = reply
        .capabilities
        .into_iter()
        .filter(|name| {
            !name.is_empty()
                && name.len() <= MAX_CAPABILITY_NAME_BYTES
                && !name.chars().any(char::is_control)
        })
        .take(MAX_CAPABILITY_ENTRIES)
        .collect();
    capabilities.sort();
    capabilities.dedup();
    Ok(LauncherCapabilities {
        host: host.to_owned(),
        launcher_path: launcher_path.to_owned(),
        launcher_protocol_version: reply.launcher_protocol_version,
        launcher_revision: reply.launcher_revision,
        status_version: reply.status_version,
        capabilities,
        supports_capability_query: true,
        error_code: None,
        error: None,
    })
}

fn validate_workspace_hash(hash: &str) -> Result<(), String> {
    let hex = hash
        .strip_prefix(WORKSPACE_HASH_PREFIX)
        .ok_or("remote workspace hash is invalid")?;
    if hex.len() != WORKSPACE_HASH_HEX_LEN
        || !hex
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err("remote workspace hash is invalid".into());
    }
    Ok(())
}

fn ssh_workspace_spec(
    profile: &RemotePiProfile,
    operation: &str,
    path: &str,
    encoding: Option<&str>,
    to: Option<&str>,
    expected_hash: Option<Option<&str>>,
) -> Result<LaunchSpec, String> {
    validate_profile(profile)?;
    if !WORKSPACE_OPERATIONS.contains(&operation) {
        return Err(format!(
            "unsupported remote workspace operation `{operation}`"
        ));
    }
    if let Some(encoding) = encoding {
        if !WORKSPACE_ENCODINGS.contains(&encoding) {
            return Err(format!(
                "unsupported remote workspace encoding `{encoding}`"
            ));
        }
    }
    // Validated here as well as in the launcher: the desktop must not put a
    // malformed path on the wire, and the launcher must not trust one it is handed.
    validate_remote_path(path, "remote workspace path")?;
    match (operation, to) {
        ("rename", Some(destination)) => validate_remote_path(destination, "remote rename target")?,
        ("rename", None) => return Err("rename requires a destination path".into()),
        (_, Some(_)) => return Err(format!("`{operation}` takes no destination path")),
        (_, None) => {}
    }
    if let Some(Some(hash)) = expected_hash {
        validate_workspace_hash(hash)?;
    }
    let payload = WorkspacePayload {
        protocol_version: LAUNCHER_PROTOCOL_VERSION,
        operation,
        path,
        encoding,
        to,
        expected_hash,
    };
    let encoded = STANDARD.encode(
        serde_json::to_vec(&payload).map_err(|e| format!("encode workspace payload: {e}"))?,
    );
    Ok(ssh_spec_for(
        &profile.ssh_host,
        &profile.launcher_path,
        "--workspace",
        &encoded,
        ConnectionReuse::Shared,
    ))
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemoteRepositoryMutationFile {
    path: String,
    original_path: Option<String>,
}

fn ssh_repository_spec(
    profile: &RemotePiProfile,
    workspace_root: &str,
    operation: &str,
    repo_root: Option<&str>,
    path: Option<&str>,
    diff_kind: Option<&str>,
    generation: Option<&str>,
    original_path: Option<&str>,
    files: Option<&[RemoteRepositoryMutationFile]>,
    message: Option<&str>,
    remote: Option<&str>,
    expected_head_oid: Option<&str>,
    expected_upstream_oid: Option<&str>,
    expected_upstream_remote: Option<&str>,
    expected_upstream_branch: Option<&str>,
    branch_name: Option<&str>,
    expected_local_branch: Option<&str>,
    expected_merge_base_oid: Option<&str>,
    strategy: Option<&str>,
) -> Result<LaunchSpec, String> {
    validate_profile(profile)?;
    validate_remote_path(workspace_root, "remote workspace root")?;
    if !matches!(
        operation,
        "status"
            | "diff"
            | "stage"
            | "unstage"
            | "stageBatch"
            | "unstageBatch"
            | "commit"
            | "stagedDiff"
            | "fetch"
            | "push"
            | "createBranch"
            | "switchBranch"
            | "integrateFastForward"
            | "integrateMerge"
            | "integrateRebase"
    ) {
        return Err(format!(
            "unsupported remote repository operation `{operation}`"
        ));
    }
    let relative_path = |value: &str| {
        !value.is_empty()
            && !value.starts_with('/')
            && value.len() <= 4096
            && !value.chars().any(|ch| ch == '\0' || ch.is_control())
            && !value.split('/').any(|part| part == "..")
    };
    if files.is_some() && !matches!(operation, "stageBatch" | "unstageBatch") {
        return Err("reviewed batch files are only valid for batch stage or unstage".into());
    }
    let integration = matches!(
        operation,
        "integrateFastForward" | "integrateMerge" | "integrateRebase"
    );
    if operation != "push"
        && !integration
        && (expected_upstream_remote.is_some() || expected_upstream_branch.is_some())
    {
        return Err(
            "reviewed upstream destination is not valid for this repository operation".into(),
        );
    }
    if !integration
        && (expected_local_branch.is_some()
            || expected_merge_base_oid.is_some()
            || strategy.is_some())
    {
        return Err("reviewed integration fields are only valid for reviewed integration".into());
    }
    match operation {
        "status" => {
            if repo_root.is_some()
                || path.is_some()
                || diff_kind.is_some()
                || generation.is_some()
                || original_path.is_some()
                || message.is_some()
                || remote.is_some()
                || expected_head_oid.is_some()
                || expected_upstream_oid.is_some()
                || branch_name.is_some()
            {
                return Err("repository status takes no additional arguments".into());
            }
        }
        "diff" => {
            let root = repo_root.ok_or("repository diff requires a repository root")?;
            validate_remote_path(root, "remote repository root")?;
            if !relative_path(path.ok_or("repository diff requires a path")?) {
                return Err(
                    "repository path must be relative and remain inside the repository".into(),
                );
            }
            if !matches!(diff_kind, Some("staged") | Some("unstaged")) {
                return Err("repository diff kind must be staged or unstaged".into());
            }
            if generation.is_some()
                || original_path.is_some()
                || message.is_some()
                || remote.is_some()
                || expected_head_oid.is_some()
                || expected_upstream_oid.is_some()
                || branch_name.is_some()
            {
                return Err("repository diff received mutation arguments".into());
            }
        }
        "stage" | "unstage" => {
            let root = repo_root.ok_or("repository mutation requires a repository root")?;
            validate_remote_path(root, "remote repository root")?;
            if generation.filter(|value| !value.is_empty()).is_none() {
                return Err("repository mutation requires a generation".into());
            }
            if !relative_path(path.ok_or("repository mutation requires a path")?)
                || original_path.is_some_and(|value| !relative_path(value))
            {
                return Err(
                    "repository path must be relative and remain inside the repository".into(),
                );
            }
            if diff_kind.is_some()
                || message.is_some()
                || remote.is_some()
                || expected_head_oid.is_some()
                || expected_upstream_oid.is_some()
                || branch_name.is_some()
            {
                return Err("stage or unstage received invalid arguments".into());
            }
        }
        "stageBatch" | "unstageBatch" => {
            let root = repo_root.ok_or("repository batch mutation requires a repository root")?;
            validate_remote_path(root, "remote repository root")?;
            if generation.filter(|value| !value.is_empty()).is_none() {
                return Err("repository batch mutation requires a generation".into());
            }
            let files = files.ok_or("repository batch mutation requires reviewed files")?;
            let mut seen = HashSet::with_capacity(files.len());
            let mut total_path_bytes = 0usize;
            if files.is_empty() || files.len() > MUTATION_BATCH_MAX_FILES {
                return Err(format!(
                    "repository batch mutation must contain 1 to {MUTATION_BATCH_MAX_FILES} reviewed files"
                ));
            }
            for file in files {
                total_path_bytes = total_path_bytes
                    .saturating_add(file.path.len())
                    .saturating_add(file.original_path.as_ref().map_or(0, String::len));
                if !relative_path(&file.path)
                    || file
                        .original_path
                        .as_deref()
                        .is_some_and(|value| !relative_path(value))
                    || total_path_bytes > MUTATION_BATCH_MAX_PATH_BYTES
                    || !seen.insert(file.path.as_str())
                {
                    return Err("repository batch mutation files are invalid".into());
                }
            }
            if path.is_some()
                || original_path.is_some()
                || diff_kind.is_some()
                || message.is_some()
                || remote.is_some()
                || expected_head_oid.is_some()
                || expected_upstream_oid.is_some()
                || branch_name.is_some()
            {
                return Err("batch stage or unstage received invalid arguments".into());
            }
        }
        "commit" => {
            let root = repo_root.ok_or("repository commit requires a repository root")?;
            validate_remote_path(root, "remote repository root")?;
            if generation.filter(|value| !value.is_empty()).is_none() {
                return Err("repository commit requires a generation".into());
            }
            let message = message.ok_or("repository commit requires a message")?;
            if message.trim().is_empty() || message.len() > 4096 || message.contains('\0') {
                return Err("repository commit message is invalid".into());
            }
            if path.is_some()
                || original_path.is_some()
                || diff_kind.is_some()
                || remote.is_some()
                || expected_head_oid.is_some()
                || expected_upstream_oid.is_some()
                || branch_name.is_some()
            {
                return Err("repository commit received invalid arguments".into());
            }
        }
        "stagedDiff" => {
            let root = repo_root.ok_or("staged diff requires a repository root")?;
            validate_remote_path(root, "remote repository root")?;
            if generation.filter(|value| !value.is_empty()).is_none()
                || path.is_some()
                || diff_kind.is_some()
                || original_path.is_some()
                || message.is_some()
                || remote.is_some()
                || expected_head_oid.is_some()
                || expected_upstream_oid.is_some()
                || branch_name.is_some()
            {
                return Err("staged diff received invalid arguments".into());
            }
        }
        "fetch" => {
            let root = repo_root.ok_or("fetch requires a repository root")?;
            validate_remote_path(root, "remote repository root")?;
            let remote = remote.ok_or("fetch requires a remote")?;
            if generation.filter(|value| !value.is_empty()).is_none()
                || remote.is_empty()
                || remote.len() > 255
                || remote.starts_with('-')
                || remote.chars().any(|ch| ch == '\0' || ch.is_control())
                || path.is_some()
                || diff_kind.is_some()
                || original_path.is_some()
                || message.is_some()
                || expected_head_oid.is_some()
                || expected_upstream_oid.is_some()
                || branch_name.is_some()
            {
                return Err("repository fetch received invalid arguments".into());
            }
        }
        "push" => {
            let root = repo_root.ok_or("push requires a repository root")?;
            validate_remote_path(root, "remote repository root")?;
            let valid_oid = |value: &str| {
                matches!(value.len(), 40 | 64) && value.bytes().all(|byte| byte.is_ascii_hexdigit())
            };
            let valid_destination = |value: &str| {
                !value.is_empty()
                    && value.len() <= 255
                    && value.trim() == value
                    && !value.starts_with('-')
                    && !value.chars().any(|ch| ch == '\0' || ch.is_control())
            };
            if generation.filter(|value| !value.is_empty()).is_none()
                || !expected_head_oid.is_some_and(valid_oid)
                || expected_upstream_oid.is_some_and(|value| !valid_oid(value))
                || !expected_upstream_remote.is_some_and(valid_destination)
                || !expected_upstream_branch.is_some_and(valid_destination)
                || path.is_some()
                || diff_kind.is_some()
                || original_path.is_some()
                || message.is_some()
                || remote.is_some()
                || branch_name.is_some()
            {
                return Err("repository push received invalid arguments".into());
            }
        }
        "createBranch" | "switchBranch" => {
            let root = repo_root.ok_or("branch operation requires a repository root")?;
            validate_remote_path(root, "remote repository root")?;
            let name = branch_name.ok_or("branch operation requires a local branch name")?;
            let valid_oid = |value: &str| {
                matches!(value.len(), 40 | 64) && value.bytes().all(|byte| byte.is_ascii_hexdigit())
            };
            if generation.filter(|value| !value.is_empty()).is_none()
                || name.is_empty()
                || name.len() > 255
                || name.trim() != name
                || name.starts_with('-')
                || name.chars().any(|ch| ch == '\0' || ch.is_control())
                || path.is_some()
                || diff_kind.is_some()
                || original_path.is_some()
                || message.is_some()
                || remote.is_some()
                || (operation == "createBranch" && !expected_head_oid.is_some_and(valid_oid))
                || (operation == "switchBranch" && expected_head_oid.is_some())
                || expected_upstream_oid.is_some()
            {
                return Err("repository branch operation received invalid arguments".into());
            }
        }
        "integrateFastForward" => {
            let root = repo_root.ok_or("fast-forward integration requires a repository root")?;
            validate_remote_path(root, "remote repository root")?;
            let valid_oid = |value: &str| {
                matches!(value.len(), 40 | 64) && value.bytes().all(|byte| byte.is_ascii_hexdigit())
            };
            let valid_name = |value: &str| {
                !value.is_empty()
                    && value.len() <= 255
                    && value.trim() == value
                    && !value.starts_with('-')
                    && !value.chars().any(|ch| ch == '\0' || ch.is_control())
            };
            if generation.filter(|value| !value.is_empty()).is_none()
                || !expected_local_branch.is_some_and(valid_name)
                || !expected_head_oid.is_some_and(valid_oid)
                || !expected_upstream_oid.is_some_and(valid_oid)
                || !expected_upstream_remote.is_some_and(valid_name)
                || !expected_upstream_branch.is_some_and(valid_name)
                || !expected_merge_base_oid.is_some_and(valid_oid)
                || strategy != Some("fastForwardOnly")
                || path.is_some()
                || diff_kind.is_some()
                || original_path.is_some()
                || message.is_some()
                || remote.is_some()
                || branch_name.is_some()
            {
                return Err(
                    "repository fast-forward integration received invalid arguments".into(),
                );
            }
        }
        "integrateMerge" | "integrateRebase" => {
            let root = repo_root.ok_or("Phase 4B integration requires a repository root")?;
            validate_remote_path(root, "remote repository root")?;
            let valid_oid = |value: &str| {
                matches!(value.len(), 40 | 64) && value.bytes().all(|byte| byte.is_ascii_hexdigit())
            };
            let valid_name = |value: &str| {
                !value.is_empty()
                    && value.len() <= 255
                    && value.trim() == value
                    && !value.starts_with('-')
                    && !value.chars().any(|ch| ch == '\0' || ch.is_control())
            };
            let valid_message = if operation == "integrateMerge" {
                message.is_some_and(|value| {
                    !value.trim().is_empty()
                        && value.trim() == value
                        && value.len() <= 4096
                        && !value.contains('\0')
                })
            } else {
                message.is_none()
            };
            if generation.filter(|value| !value.is_empty()).is_none()
                || !expected_local_branch.is_some_and(valid_name)
                || !expected_head_oid.is_some_and(valid_oid)
                || !expected_upstream_oid.is_some_and(valid_oid)
                || !expected_upstream_remote.is_some_and(valid_name)
                || !expected_upstream_branch.is_some_and(valid_name)
                || !expected_merge_base_oid.is_some_and(valid_oid)
                || (operation == "integrateMerge" && strategy != Some("mergeCommit"))
                || (operation == "integrateRebase" && strategy != Some("rebaseLinear"))
                || !valid_message
                || path.is_some()
                || diff_kind.is_some()
                || original_path.is_some()
                || remote.is_some()
                || branch_name.is_some()
            {
                return Err("repository Phase 4B integration received invalid arguments".into());
            }
        }
        _ => unreachable!(),
    }
    let payload = serde_json::json!({
        "protocolVersion": LAUNCHER_PROTOCOL_VERSION,
        "operation": operation,
        "workspaceRoot": workspace_root,
        "repoRoot": repo_root,
        "path": path,
        "diffKind": diff_kind,
        "generation": generation,
        "originalPath": original_path,
        "files": files,
        "message": message,
        "remote": remote,
        "expectedHeadOid": expected_head_oid,
        "expectedUpstreamOid": expected_upstream_oid,
        "expectedUpstreamRemote": expected_upstream_remote,
        "expectedUpstreamBranch": expected_upstream_branch,
        "branchName": branch_name,
        "expectedLocalBranch": expected_local_branch,
        "expectedMergeBaseOid": expected_merge_base_oid,
        "strategy": strategy,
    });
    let encoded = STANDARD.encode(
        serde_json::to_vec(&payload)
            .map_err(|error| format!("encode repository payload: {error}"))?,
    );
    Ok(ssh_spec_for(
        &profile.ssh_host,
        &profile.launcher_path,
        "--repository",
        &encoded,
        ConnectionReuse::Shared,
    ))
}
fn parse_remote_repository_reply(
    operation: &str,
    stdout: &[u8],
) -> Result<serde_json::Value, String> {
    let strict_reply = matches!(
        operation,
        "integrateFastForward"
            | "integrateMerge"
            | "integrateRebase"
            | "stageBatch"
            | "unstageBatch"
            | "fetch"
            | "push"
            | "createBranch"
            | "switchBranch"
    );
    if !strict_reply {
        let stdout = String::from_utf8_lossy(stdout);
        let line = stdout
            .lines()
            .rev()
            .find(|line| !line.trim().is_empty())
            .ok_or("remote repository request returned no reply")?;
        return serde_json::from_str(line.trim())
            .map_err(|error| format!("invalid repository reply: {error}"));
    }

    let stdout = std::str::from_utf8(stdout)
        .map_err(|_| "invalid repository integration reply: stdout was not UTF-8")?;
    let lines = stdout
        .lines()
        .filter(|line| !line.trim().is_empty())
        .collect::<Vec<_>>();
    if lines.len() != 1 {
        return Err(
            "invalid repository integration reply: expected exactly one JSON document".into(),
        );
    }
    let reply: serde_json::Value = serde_json::from_str(lines[0].trim())
        .map_err(|error| format!("invalid repository integration reply: {error}"))?;
    let object = reply
        .as_object()
        .ok_or("invalid repository integration reply: expected an object")?;
    let ok = object
        .get("ok")
        .and_then(serde_json::Value::as_bool)
        .ok_or("invalid repository integration reply: `ok` must be boolean")?;
    if !ok {
        let allowed = ["ok", "reason", "detail", "applied"];
        if object.keys().any(|key| !allowed.contains(&key.as_str())) {
            return Err("invalid repository integration reply: unsupported failure field".into());
        }
        let reason = object
            .get("reason")
            .and_then(serde_json::Value::as_str)
            .ok_or("invalid repository integration reply: failure reason is required")?;
        let known_reason = matches!(
            reason,
            "remoteUnsupported"
                | "piBusy"
                | "invalidRequest"
                | "repositoryChanged"
                | "staleGeneration"
                | "conflictsPresent"
                | "operationInProgress"
                | "unsafeRepositoryConfiguration"
                | "indexLocked"
                | "nothingStaged"
                | "emptyMessage"
                | "detachedHead"
                | "noUpstream"
                | "remoteUnavailable"
                | "remoteAuthenticationUnavailable"
                | "nothingToPush"
                | "nonFastForward"
                | "branchExists"
                | "branchNotFound"
                | "checkoutConflict"
                | "dirtyWorktree"
                | "nothingToIntegrate"
                | "unsupportedHistory"
                | "identityUnavailable"
                | "integrationConflict"
                | "stagedDiffTooLarge"
                | "gitUnavailable"
                | "refreshFailed"
        );
        if !known_reason
            || !object
                .get("applied")
                .is_some_and(serde_json::Value::is_boolean)
            || object.get("detail").is_some_and(|value| !value.is_string())
        {
            return Err("invalid repository integration reply: malformed failure".into());
        }
        if matches!(
            operation,
            "fetch" | "push" | "createBranch" | "switchBranch"
        ) {
            let applied = object
                .get("applied")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false);
            if applied != (reason == "refreshFailed") {
                return Err("invalid repository Phase 3 reply: incoherent applied state".into());
            }
        }
        return Ok(reply);
    }
    if matches!(
        operation,
        "fetch" | "push" | "createBranch" | "switchBranch"
    ) {
        let allowed = [
            "ok",
            "repoRoot",
            "porcelain",
            "generation",
            "repositoryOperation",
            "upstreamRemote",
            "upstreamBranch",
            "upstreamOid",
            "mergeBaseOid",
            "remotes",
            "branches",
            "applied",
        ];
        let nullable_string = |key: &str| {
            object
                .get(key)
                .is_some_and(|value| value.is_null() || value.is_string())
        };
        if object.len() != allowed.len()
            || object.keys().any(|key| !allowed.contains(&key.as_str()))
            || !["repoRoot", "porcelain", "generation"]
                .iter()
                .all(|key| object.get(*key).is_some_and(serde_json::Value::is_string))
            || !object
                .get("repositoryOperation")
                .is_some_and(serde_json::Value::is_null)
            || ![
                "upstreamRemote",
                "upstreamBranch",
                "upstreamOid",
                "mergeBaseOid",
            ]
            .iter()
            .all(|key| nullable_string(key))
            || object.get("applied").and_then(serde_json::Value::as_bool) != Some(true)
            || !object.get("remotes").is_some_and(|value| {
                value
                    .as_array()
                    .is_some_and(|items| items.iter().all(serde_json::Value::is_string))
            })
            || !object.get("branches").is_some_and(|value| {
                value.as_array().is_some_and(|items| {
                    items.iter().all(|item| {
                        item.as_object().is_some_and(|branch| {
                            branch.len() == 2
                                && branch.get("name").is_some_and(serde_json::Value::is_string)
                                && branch.get("oid").is_some_and(serde_json::Value::is_string)
                        })
                    })
                })
            })
        {
            return Err("invalid repository Phase 3 reply: malformed success snapshot".into());
        }
        return Ok(reply);
    }

    if matches!(operation, "stageBatch" | "unstageBatch") {
        let allowed = [
            "ok",
            "repoRoot",
            "porcelain",
            "generation",
            "repositoryOperation",
            "commitOid",
            "upstreamRemote",
            "upstreamBranch",
            "upstreamOid",
            "mergeBaseOid",
            "remotes",
            "branches",
            "applied",
        ];
        let nullable_string = |key: &str| {
            object
                .get(key)
                .is_some_and(|value| value.is_null() || value.is_string())
        };
        if object.len() != allowed.len()
            || object.keys().any(|key| !allowed.contains(&key.as_str()))
            || !["repoRoot", "porcelain", "generation"]
                .iter()
                .all(|key| object.get(*key).is_some_and(serde_json::Value::is_string))
            || !object
                .get("repositoryOperation")
                .is_some_and(serde_json::Value::is_null)
            || !object
                .get("commitOid")
                .is_some_and(serde_json::Value::is_null)
            || ![
                "upstreamRemote",
                "upstreamBranch",
                "upstreamOid",
                "mergeBaseOid",
            ]
            .iter()
            .all(|key| nullable_string(key))
            || object.get("applied").and_then(serde_json::Value::as_bool) != Some(true)
            || !object.get("remotes").is_some_and(|value| {
                value
                    .as_array()
                    .is_some_and(|items| items.iter().all(serde_json::Value::is_string))
            })
            || !object.get("branches").is_some_and(|value| {
                value.as_array().is_some_and(|items| {
                    items.iter().all(|item| {
                        item.as_object().is_some_and(|branch| {
                            branch.len() == 2
                                && branch.get("name").is_some_and(serde_json::Value::is_string)
                                && branch.get("oid").is_some_and(serde_json::Value::is_string)
                        })
                    })
                })
            })
        {
            return Err(
                "invalid repository batch mutation reply: malformed success snapshot".into(),
            );
        }
        return Ok(reply);
    }

    let allowed = [
        "ok",
        "repoRoot",
        "porcelain",
        "generation",
        "repositoryOperation",
        "upstreamRemote",
        "upstreamBranch",
        "upstreamOid",
        "mergeBaseOid",
        "remotes",
        "branches",
        "applied",
    ];
    if object.len() != allowed.len()
        || object.keys().any(|key| !allowed.contains(&key.as_str()))
        || ![
            "repoRoot",
            "porcelain",
            "generation",
            "upstreamRemote",
            "upstreamBranch",
            "upstreamOid",
            "mergeBaseOid",
        ]
        .iter()
        .all(|key| {
            object
                .get(*key)
                .and_then(serde_json::Value::as_str)
                .is_some()
        })
        || !object
            .get("repositoryOperation")
            .is_some_and(serde_json::Value::is_null)
        || object.get("applied").and_then(serde_json::Value::as_bool) != Some(true)
        || !object.get("remotes").is_some_and(|value| {
            value
                .as_array()
                .is_some_and(|items| items.iter().all(serde_json::Value::is_string))
        })
        || !object.get("branches").is_some_and(|value| {
            value.as_array().is_some_and(|items| {
                items.iter().all(|item| {
                    item.as_object().is_some_and(|branch| {
                        branch.len() == 2
                            && branch.get("name").is_some_and(serde_json::Value::is_string)
                            && branch.get("oid").is_some_and(serde_json::Value::is_string)
                    })
                })
            })
        })
    {
        return Err("invalid repository integration reply: malformed success snapshot".into());
    }
    Ok(reply)
}

/// What `--status` reports about one task, as the desktop sees it.
///
/// These are **process** states, observed from the same host as pi. The four *connection*
/// states the UI shows — `running` / `lost` / `exited` / `orphaned` — are derived on the
/// desktop side, because `lost` and `orphaned` describe the channel, which a launcher
/// standing next to pi cannot see.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteTaskReport {
    pub remote_task_id: String,
    pub state: String,
    /// `true` when the death was never witnessed — the supervisor was gone when asked.
    pub stale: bool,
    pub exists: bool,
    pub pid: Option<i64>,
    pub pi_alive: bool,
    pub exit_code: Option<i64>,
    pub stop_requested_at: Option<i64>,
    pub stop_confirmed_at: Option<i64>,
    pub base_sequence: Option<u64>,
    pub next_sequence: Option<u64>,
}

/// Ask the host what a task is doing.
///
/// The desktop cannot infer this: a partitioned pi stays alive for up to ~2h after the
/// local transport gives up at 24.2s, so guessing is wrong for exactly as long as it
/// matters. This is the only way to tell `lost` from `exited`.
#[tauri::command]
pub async fn remote_task_status(
    profile_id: String,
    remote_task_id: String,
    expected_server_id: Option<String>,
    profile_revision: Option<u64>,
) -> Result<RemoteTaskReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let profile = load_profile(&profile_id)?;
        validate_task_profile_revision(&profile, profile_revision)?;
        validate_remote_task_id(&remote_task_id)?;
        let spec = ssh_task_spec_on_server(
            &profile,
            RemoteTaskMode::Status,
            Some(&remote_task_id),
            expected_server_id.as_deref(),
        )?;
        let reply = one_line_reply(&spec, WORKSPACE_TIMEOUT, &profile.launcher_path)?;
        if reply.get("ok").and_then(serde_json::Value::as_bool) != Some(true) {
            // A spent id is a normal answer, not a failure — the conversation simply has
            // no live task any more.
            if reply.get("errorCode").and_then(serde_json::Value::as_str) == Some("taskNotFound") {
                return Ok(RemoteTaskReport {
                    remote_task_id,
                    state: "exited".into(),
                    stale: false,
                    exists: false,
                    pid: None,
                    pi_alive: false,
                    exit_code: None,
                    stop_requested_at: None,
                    stop_confirmed_at: None,
                    base_sequence: None,
                    next_sequence: None,
                });
            }
            return Err(format!(
                "remote task status failed: {}",
                reply
                    .get("errorCode")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("unreadable reply")
            ));
        }
        Ok(task_report(&remote_task_id, &reply))
    })
    .await
    .map_err(|error| format!("remote task status failed: {error}"))?
}

const TASK_CONTROL_TIMEOUT: Duration = Duration::from_secs(15);
const TASK_CONTROL_REPLY_MAX_BYTES: usize = 1024;
const TASK_CONTROL_TTL_MS: u64 = 45_000;

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RemoteTaskControlOperation {
    Inspect,
    Acquire,
    Renew,
    Takeover,
    Release,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RemoteTaskControlRequest<'a> {
    protocol_version: u32,
    expected_server_id: &'a str,
    remote_task_id: &'a str,
    controller_id: &'a str,
    operation: RemoteTaskControlOperation,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemoteTaskControlReport {
    ok: bool,
    owned: bool,
    occupied: bool,
    expires_at: Option<u64>,
    remaining_ms: u64,
}

fn valid_task_controller_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    bytes.len() == 36
        && bytes[14] == b'4'
        && matches!(bytes[19], b'8' | b'9' | b'a' | b'b')
        && bytes.iter().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => *byte == b'-',
            _ => matches!(byte, b'0'..=b'9' | b'a'..=b'f'),
        })
}

fn task_control_spec(
    profile: &RemotePiProfile,
    request: &RemoteTaskControlRequest<'_>,
) -> Result<LaunchSpec, String> {
    validate_profile(profile)?;
    if validate_remote_task_id(request.remote_task_id).is_err()
        || !valid_task_controller_id(request.controller_id)
        || !valid_task_controller_id(request.expected_server_id)
    {
        return Err("remoteTaskControlInvalidRequest".into());
    }
    let bytes = serde_json::to_vec(request).map_err(|_| "remoteTaskControlInvalidRequest")?;
    Ok(ssh_spec_for(
        &profile.ssh_host,
        &profile.launcher_path,
        "--control",
        &STANDARD.encode(bytes),
        ConnectionReuse::Shared,
    ))
}

fn parse_task_control_reply(stdout: &[u8]) -> Result<RemoteTaskControlReport, String> {
    const INVALID: &str = "remoteTaskControlInvalidReply";

    let line = std::str::from_utf8(stdout)
        .map_err(|_| INVALID)?
        .lines()
        .rev()
        .find(|line| !line.trim().is_empty())
        .filter(|line| line.len() <= TASK_CONTROL_REPLY_MAX_BYTES)
        .ok_or(INVALID)?;
    let reply: serde_json::Value = serde_json::from_str(line).map_err(|_| INVALID)?;
    if reply["ok"] == false {
        let code = reply["errorCode"].as_str().filter(|code| {
            !code.is_empty()
                && code.len() <= 64
                && code.bytes().all(|byte| byte.is_ascii_alphanumeric())
        });
        return Err(code.unwrap_or(INVALID).to_owned());
    }

    let report = RemoteTaskControlReport::deserialize(&reply).map_err(|_| INVALID)?;
    if !report.ok
        || (report.owned && !report.occupied)
        || (report.occupied != report.expires_at.is_some())
        || (report.occupied != (report.remaining_ms > 0))
        || report.remaining_ms > TASK_CONTROL_TTL_MS
        || report
            .expires_at
            .is_some_and(|time| time == 0 || time > MAX_SAFE_JS_INTEGER)
    {
        return Err(INVALID.into());
    }
    Ok(report)
}

/// Read or change the controller of a detached task on the server that owns it.
#[tauri::command]
pub async fn remote_task_control(
    profile_id: String,
    profile_revision: u64,
    remote_task_id: String,
    expected_server_id: String,
    controller_id: String,
    operation: RemoteTaskControlOperation,
) -> Result<RemoteTaskControlReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let profile = load_profile(&profile_id).map_err(|_| "remoteTaskControlTargetChanged")?;
        validate_task_profile_revision(&profile, Some(profile_revision))
            .map_err(|_| "remoteTaskControlTargetChanged")?;
        let spec = task_control_spec(
            &profile,
            &RemoteTaskControlRequest {
                protocol_version: LAUNCHER_PROTOCOL_VERSION,
                expected_server_id: &expected_server_id,
                remote_task_id: &remote_task_id,
                controller_id: &controller_id,
                operation,
            },
        )?;
        ensure_control_master(&profile.ssh_host);
        let output = run_bounded_command(
            &spec,
            TASK_CONTROL_TIMEOUT,
            None,
            PREFLIGHT_OUTPUT_MAX_BYTES,
        )
        .map_err(|_| "remoteTaskControlTransport")?;
        if output.timed_out {
            return Err("remoteTaskControlTransport".into());
        }
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let (_, code, _) =
                classify_transport_failure(output.status.code(), &stderr, &profile.launcher_path);
            return Err(if code == "launcher_mode_unsupported" {
                "remoteTaskControlUnsupported"
            } else {
                "remoteTaskControlTransport"
            }
            .into());
        }
        parse_task_control_reply(&output.stdout)
    })
    .await
    .map_err(|_| "remoteTaskControlTransport".to_owned())?
}

/// Stop the remote task itself — not the channel to it.
///
/// Deliberately separate from `pi_stop`, which on a detached target only closes the local
/// attach. Those are two different intents: "I am done looking at this" versus "stop
/// working". Conflating them would make every window close kill remote work, which is the
/// exact opposite of why detached mode exists.
#[tauri::command]
pub async fn remote_task_stop(
    profile_id: String,
    remote_task_id: String,
    expected_server_id: Option<String>,
    profile_revision: Option<u64>,
    controller_id: Option<String>,
) -> Result<RemoteTaskReport, String> {
    if controller_id.is_some() && profile_revision.is_none() {
        return Err("remoteTaskControlInvalidRequest".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let profile = load_profile(&profile_id)?;
        validate_task_profile_revision(&profile, profile_revision)?;
        stop_task_on_server(
            &profile,
            &remote_task_id,
            expected_server_id.as_deref(),
            controller_id.as_deref(),
        )
    })
    .await
    .map_err(|error| format!("remote task stop failed: {error}"))?
}

pub(crate) fn stop_task_on_profile(
    profile: &RemotePiProfile,
    remote_task_id: &str,
) -> Result<RemoteTaskReport, String> {
    stop_task_on_server(profile, remote_task_id, None, None)
}

fn stop_task_on_server(
    profile: &RemotePiProfile,
    remote_task_id: &str,
    expected_server_id: Option<&str>,
    controller_id: Option<&str>,
) -> Result<RemoteTaskReport, String> {
    validate_remote_task_id(remote_task_id)?;
    if profile.lifecycle == LIFECYCLE_ATTACHED
        && expected_server_id.is_some()
        && controller_id.is_none()
    {
        return Err("taskControlRequired".into());
    }
    let spec = ssh_task_spec_with_controller(
        profile,
        RemoteTaskMode::Stop,
        Some(remote_task_id),
        expected_server_id,
        controller_id,
    )?;
    let reply = one_line_reply(&spec, STOP_TIMEOUT, &profile.launcher_path)?;
    if reply.get("ok").and_then(serde_json::Value::as_bool) == Some(true) {
        return Ok(task_report(remote_task_id, &reply));
    }
    let code = reply
        .get("errorCode")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("remoteStopFailed");
    if code != "taskNotFound" {
        return Err(code.to_owned());
    }
    Ok(RemoteTaskReport {
        remote_task_id: remote_task_id.to_owned(),
        state: "exited".into(),
        stale: false,
        exists: false,
        pid: None,
        pi_alive: false,
        exit_code: None,
        stop_requested_at: None,
        stop_confirmed_at: None,
        base_sequence: None,
        next_sequence: None,
    })
}

/// Opportunistic housekeeping: reap orphans and expired task directories.
///
/// Called alongside other work rather than on a timer, because acceptance showed orphans
/// only happen on a real network partition — a rare, cold path. A resident reaper would be
/// machinery for an event that almost never fires.
#[tauri::command]
pub async fn remote_task_reap(profile_id: String) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let profile = load_profile(&profile_id)?;
        let spec = ssh_task_spec(&profile, RemoteTaskMode::Reap, None)?;
        one_line_reply(&spec, WORKSPACE_TIMEOUT, &profile.launcher_path)
    })
    .await
    .map_err(|error| format!("remote task reap failed: {error}"))?
}

fn task_report(remote_task_id: &str, reply: &serde_json::Value) -> RemoteTaskReport {
    let task = reply.get("task").unwrap_or(&serde_json::Value::Null);
    let number = |key: &str| task.get(key).and_then(serde_json::Value::as_i64);
    let sequence = |key: &str| {
        task.get("journal")
            .and_then(|journal| journal.get(key))
            .and_then(serde_json::Value::as_u64)
    };
    RemoteTaskReport {
        remote_task_id: remote_task_id.to_owned(),
        state: task
            .get("state")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("exited")
            .to_owned(),
        stale: task
            .get("stale")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false),
        exists: true,
        pid: number("pid"),
        pi_alive: task
            .get("piAlive")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false),
        exit_code: number("exitCode"),
        stop_requested_at: number("stopRequestedAt"),
        stop_confirmed_at: number("stopConfirmedAt"),
        base_sequence: sequence("baseSequence"),
        next_sequence: sequence("nextSequence"),
    }
}

/// One line into a detached task's stdin, through `--send`.
///
/// `idempotency_key` is opt-in and the reason `--send` is more than a pipe: a disconnect
/// at the measured 24.2s detection window tells the desktop nothing about whether the
/// write landed, so retrying blind duplicates a turn and not retrying loses one. With a
/// key, the launcher recognises the replay and does not forward it twice.
///
/// A duplicate is **success**, not an error: the caller's intent — "this message reached
/// pi exactly once" — is satisfied either way.
pub fn send_to_remote_task(
    profile_id: &str,
    profile_revision: u64,
    remote_task_id: &str,
    expected_server_id: Option<&str>,
    controller_id: Option<&str>,
    line: &str,
    idempotency_key: Option<&str>,
) -> Result<bool, String> {
    let profile = load_profile(profile_id)?;
    validate_task_profile_revision(&profile, Some(profile_revision))?;
    send_to_task_on_server(
        &profile,
        remote_task_id,
        expected_server_id,
        controller_id,
        line,
        idempotency_key,
    )
}

pub(crate) fn send_to_task_on_profile(
    profile: &RemotePiProfile,
    remote_task_id: &str,
    line: &str,
    idempotency_key: Option<&str>,
) -> Result<bool, String> {
    send_to_task_on_server(profile, remote_task_id, None, None, line, idempotency_key)
}

fn validate_task_send_transport(
    profile: &RemotePiProfile,
    expected_server_id: Option<&str>,
    controller_id: Option<&str>,
    line: &str,
) -> Result<(), String> {
    if profile.lifecycle == LIFECYCLE_DETACHED {
        return Ok(());
    }
    if profile.lifecycle != LIFECYCLE_ATTACHED
        || !expected_server_id.is_some_and(valid_task_controller_id)
    {
        return Err("remote send requires a detached profile or guarded existing task".into());
    }
    if controller_id.is_some() {
        return Ok(());
    }
    // A guarded viewer can read Pi state even before taking control. Keep this
    // allowlist aligned with the launcher's, which checks the forwarded bytes.
    if !line.contains(['\r', '\n'])
        && serde_json::from_str::<serde_json::Value>(line).is_ok_and(|command| {
            matches!(
                command["type"].as_str(),
                Some(
                    "get_state"
                        | "get_messages"
                        | "get_last_assistant_text"
                        | "get_available_models"
                        | "get_available_thinking_levels"
                        | "get_session_stats"
                        | "get_fork_messages"
                        | "get_entries"
                        | "get_tree"
                        | "get_commands"
                )
            )
        })
    {
        return Ok(());
    }
    Err("taskControlRequired".into())
}

fn send_to_task_on_server(
    profile: &RemotePiProfile,
    remote_task_id: &str,
    expected_server_id: Option<&str>,
    controller_id: Option<&str>,
    line: &str,
    idempotency_key: Option<&str>,
) -> Result<bool, String> {
    validate_task_send_transport(profile, expected_server_id, controller_id, line)?;
    validate_remote_task_id(remote_task_id)?;
    let spec = ssh_task_spec_with_controller(
        profile,
        RemoteTaskMode::Send,
        Some(remote_task_id),
        expected_server_id,
        controller_id,
    )?;
    // pi reads newline-delimited JSON, and the launcher forwards stdin verbatim, so the
    // terminator has to be here rather than assumed downstream.
    let body = match idempotency_key {
        Some(key) => {
            if key.is_empty()
                || key.len() > 128
                || !key
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
            {
                return Err("remote send idempotency key is invalid".into());
            }
            serde_json::to_string(&serde_json::json!({
                "idempotencyKey": key,
                "payload": format!("{line}\n"),
            }))
            .map_err(|error| format!("encode send envelope: {error}"))?
        }
        None => format!("{line}\n"),
    };
    let output = run_bounded_command(
        &spec,
        WORKSPACE_TIMEOUT,
        Some(&body),
        PREFLIGHT_OUTPUT_MAX_BYTES,
    )?;
    if output.timed_out {
        return Err("remote send timed out".into());
    }
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    if output.status.code() != Some(0) {
        let (_, error_code, message) =
            classify_transport_failure(output.status.code(), &stderr, &profile.launcher_path);
        return Err(format!("{error_code}: {message}"));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let line = stdout
        .lines()
        .rev()
        .find(|line| !line.trim().is_empty())
        .ok_or("remote send returned no reply")?;
    let reply: serde_json::Value = serde_json::from_str(line.trim())
        .map_err(|error| format!("invalid send reply: {error}"))?;
    if reply.get("ok").and_then(serde_json::Value::as_bool) == Some(true) {
        return Ok(reply
            .get("duplicate")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false));
    }
    let code = reply
        .get("errorCode")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("remoteSendFailed");
    Err(code.to_owned())
}

/// The launcher's `--status` reply for one task, reduced to what the desktop acts on.
pub(crate) struct RemoteTaskStatus {
    pub(crate) state: String,
    pub(crate) pi_alive: bool,
    pid: Option<i64>,
    supervisor_pid: Option<i64>,
    started_at: Option<i64>,
    base_sequence: Option<u64>,
    next_sequence: Option<u64>,
}

/// `--status <id>`. `Ok(None)` means the task genuinely does not exist — distinct from
/// an error, because a spent id and an unreachable host need different handling.
pub(crate) fn read_remote_task(
    profile: &RemotePiProfile,
    task_id: &str,
) -> Result<Option<RemoteTaskStatus>, String> {
    read_remote_task_on_server(profile, task_id, None)
}

fn read_remote_task_on_server(
    profile: &RemotePiProfile,
    task_id: &str,
    expected_server_id: Option<&str>,
) -> Result<Option<RemoteTaskStatus>, String> {
    let spec = ssh_task_spec_on_server(
        profile,
        RemoteTaskMode::Status,
        Some(task_id),
        expected_server_id,
    )?;
    let reply = one_line_reply(&spec, WORKSPACE_TIMEOUT, &profile.launcher_path)?;
    if reply.get("ok").and_then(serde_json::Value::as_bool) != Some(true) {
        return match reply.get("errorCode").and_then(serde_json::Value::as_str) {
            Some("taskNotFound") => Ok(None),
            Some(code) => Err(format!("remote task status failed: {code}")),
            None => Err("remote task status returned an unreadable reply".into()),
        };
    }
    let task = reply
        .get("task")
        .ok_or("remote task status reply had no task")?;
    let number = |key: &str| task.get(key).and_then(serde_json::Value::as_i64);
    let sequence = |key: &str| {
        task.get("journal")
            .and_then(|journal| journal.get(key))
            .and_then(serde_json::Value::as_u64)
    };
    Ok(Some(RemoteTaskStatus {
        pi_alive: task
            .get("piAlive")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false),
        state: task
            .get("state")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("exited")
            .to_owned(),
        pid: number("pid"),
        supervisor_pid: number("supervisorPid"),
        started_at: number("startedAt"),
        base_sequence: sequence("baseSequence"),
        next_sequence: sequence("nextSequence"),
    }))
}

/// Runs one launcher mode and parses its single JSON reply line.
///
/// Every task mode answers with exactly one line and exit 0 even on failure, so a
/// nonzero status is the transport or a launcher too old to know the mode.
fn one_line_reply(
    spec: &LaunchSpec,
    timeout: Duration,
    launcher_path: &str,
) -> Result<serde_json::Value, String> {
    let output = run_bounded_command(spec, timeout, None, PREFLIGHT_OUTPUT_MAX_BYTES)?;
    if output.timed_out {
        return Err(format!(
            "remote task command timed out after {}s",
            timeout.as_secs()
        ));
    }
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    if output.status.code() != Some(0) {
        let (_, error_code, message) =
            classify_transport_failure(output.status.code(), &stderr, launcher_path);
        return Err(format!("{error_code}: {message}"));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    // Last nonempty line: a login shell may print a banner ahead of the answer.
    let line = stdout
        .lines()
        .rev()
        .find(|line| !line.trim().is_empty())
        .ok_or("remote task command returned no reply")?;
    serde_json::from_str(line.trim()).map_err(|error| format!("invalid task reply: {error}"))
}

const REMOTE_SESSIONS_REPLY_MAX_BYTES: usize = 8 * 1024 * 1024;
const REMOTE_SESSIONS_WIRE_MAX_BYTES: usize = REMOTE_SESSIONS_REPLY_MAX_BYTES + 64 * 1024;
const REMOTE_SESSIONS_TRANSCRIPT_MAX_BYTES: usize = 2 * 1024 * 1024;

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum RemoteSessionOperation {
    Projects,
    List,
    Read,
    Activate,
    Rename,
    Trash,
    Restore,
    Sync,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RemoteKnownSession {
    id: String,
    version: String,
}

fn valid_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemoteSessionsRequest {
    #[serde(default = "remote_sessions_protocol_version")]
    protocol_version: u32,
    operation: RemoteSessionOperation,
    #[serde(skip_serializing_if = "Option::is_none")]
    cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    expected_server_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    known: Option<Vec<RemoteKnownSession>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    expected_metadata_version: Option<String>,
}

fn remote_sessions_protocol_version() -> u32 {
    LAUNCHER_PROTOCOL_VERSION
}

fn valid_history_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn validate_expected_server_id(expected: Option<&str>) -> Result<(), String> {
    if expected.is_some_and(|id| !valid_history_id(id)) {
        return Err("remoteSessionsInvalidRequest".into());
    }
    Ok(())
}

pub(crate) fn validate_native_session_pin(
    expected_server_id: Option<&str>,
    expected_native_session_id: Option<&str>,
) -> Result<(), String> {
    if expected_native_session_id.is_some_and(|id| {
        !valid_history_id(id) || !expected_server_id.is_some_and(valid_task_controller_id)
    }) {
        return Err("remoteNativeSessionPinInvalid".into());
    }
    Ok(())
}

impl RemoteSessionsRequest {
    fn validate(&self) -> Result<(), String> {
        use RemoteSessionOperation::*;
        let paths_valid = match (
            self.operation,
            self.cwd.as_deref(),
            self.session_id.as_deref(),
        ) {
            (Projects, None, None) => true,
            (List | Sync, Some(cwd), None) => validate_remote_path(cwd, "remote workspace").is_ok(),
            (Read | Activate | Rename | Trash | Restore, Some(cwd), Some(id)) => {
                validate_remote_path(cwd, "remote workspace").is_ok() && valid_history_id(id)
            }
            _ => false,
        };
        let name_valid = match (self.operation, self.name.as_deref()) {
            (Rename, Some(name)) => {
                !name.trim().is_empty() && name.len() <= 256 && !name.chars().any(char::is_control)
            }
            (Rename, None) | (_, Some(_)) => false,
            (_, None) => true,
        };
        let server_id_valid = match self.expected_server_id.as_deref() {
            Some(id) => valid_history_id(id),
            None => matches!(self.operation, Projects | List),
        };
        let known_valid = match self.operation {
            Sync => self.known.as_ref().is_some_and(|known| {
                let mut ids = HashSet::with_capacity(known.len().min(200));
                known.len() <= 200
                    && known.iter().all(|item| {
                        valid_history_id(&item.id)
                            && valid_digest(&item.version)
                            && ids.insert(item.id.as_str())
                    })
            }),
            _ => self.known.is_none(),
        };
        let metadata_valid = match self.operation {
            Rename | Trash | Restore => self
                .expected_metadata_version
                .as_deref()
                .is_some_and(valid_digest),
            _ => self.expected_metadata_version.is_none(),
        };
        if self.protocol_version != LAUNCHER_PROTOCOL_VERSION
            || !paths_valid
            || !name_valid
            || !server_id_valid
            || !known_valid
            || !metadata_valid
        {
            return Err("remoteSessionsInvalidRequest".into());
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteSessionSummary {
    id: String,
    task_id: Option<String>,
    name: String,
    preview: String,
    created_at: u64,
    updated_at: u64,
    #[serde(default)]
    deleted_at: Option<u64>,
    #[serde(default)]
    version: Option<String>,
    #[serde(default)]
    metadata_version: Option<String>,
    busy: Option<bool>,
    trashed: Option<bool>,
}

impl RemoteSessionSummary {
    fn is_versioned(&self) -> bool {
        self.is_valid() && self.version.is_some() && self.metadata_version.is_some()
    }

    fn is_valid(&self) -> bool {
        valid_history_id(&self.id)
            && self.name.len() <= 4096
            && self.preview.len() <= 16 * 1024
            && self.created_at <= MAX_SAFE_JS_INTEGER
            && self.updated_at <= MAX_SAFE_JS_INTEGER
            && self
                .deleted_at
                .map_or(true, |time| time <= MAX_SAFE_JS_INTEGER)
            && self.version.as_deref().map_or(true, valid_digest)
            && self.metadata_version.as_deref().map_or(true, valid_digest)
            && !(self.busy == Some(true) && self.task_id.is_none())
            && !(self.trashed == Some(true) && self.task_id.is_some())
            && self
                .task_id
                .as_deref()
                .map_or(true, |id| validate_remote_task_id(id).is_ok())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteProjectSummary {
    cwd: String,
    updated_at: u64,
    busy_task_count: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteSessionsSuccess<'a> {
    server_id: &'a str,
    cwd: Option<&'a str>,
    projects: Option<Vec<RemoteProjectSummary>>,
    sessions: Option<Vec<RemoteSessionSummary>>,
    session: Option<RemoteSessionSummary>,
    resume_path: Option<&'a str>,
    transcript: Option<&'a str>,
    changes: Option<Vec<RemoteSessionSummary>>,
    removed_ids: Option<Vec<String>>,
}

fn valid_session_delta(request: &RemoteSessionsRequest, data: &RemoteSessionsSuccess<'_>) -> bool {
    let (Some(known), Some(changes), Some(removed)) =
        (&request.known, &data.changes, &data.removed_ids)
    else {
        return false;
    };
    if changes.len() > 200 || removed.len() > known.len() {
        return false;
    }
    let mut remaining = known
        .iter()
        .map(|item| (item.id.as_str(), item.version.as_str()))
        .collect::<std::collections::HashMap<_, _>>();
    if !removed
        .iter()
        .all(|id| remaining.remove(id.as_str()).is_some())
    {
        return false;
    }
    let mut changed = HashSet::new();
    for row in changes {
        if !row.is_versioned()
            || !changed.insert(row.id.as_str())
            || removed.contains(&row.id)
            || remaining.get(row.id.as_str()).copied() == row.version.as_deref()
        {
            return false;
        }
        remaining.remove(row.id.as_str());
    }
    remaining.len() + changed.len() <= 200
}

fn parse_remote_sessions_reply(
    stdout: &[u8],
    request: &RemoteSessionsRequest,
) -> Result<serde_json::Value, String> {
    use RemoteSessionOperation::*;
    const INVALID: &str = "remoteSessionsInvalidReply";

    if stdout.len() > REMOTE_SESSIONS_WIRE_MAX_BYTES {
        return Err(INVALID.into());
    }
    let stdout = std::str::from_utf8(stdout).map_err(|_| INVALID)?;
    let line = stdout
        .lines()
        .rev()
        .find(|line| !line.trim().is_empty())
        .ok_or(INVALID)?;
    if line.len() > REMOTE_SESSIONS_REPLY_MAX_BYTES {
        return Err(INVALID.into());
    }
    let reply: serde_json::Value = serde_json::from_str(line).map_err(|_| INVALID)?;
    match reply["ok"].as_bool() {
        Some(false) => {
            let code = reply["errorCode"].as_str().filter(|code| {
                !code.is_empty()
                    && code.len() <= 64
                    && code.bytes().all(|byte| byte.is_ascii_alphanumeric())
            });
            return Err(match code {
                Some("serverIdentityChanged") => "remoteSessionsTargetChanged",
                Some(code) => code,
                None => INVALID,
            }
            .to_owned());
        }
        Some(true) => {}
        None => return Err(INVALID.into()),
    }

    let data = RemoteSessionsSuccess::deserialize(&reply).map_err(|_| INVALID)?;
    if request
        .expected_server_id
        .as_deref()
        .is_some_and(|expected| expected != data.server_id)
    {
        return Err("remoteSessionsTargetChanged".into());
    }
    let returned_session = data.session.as_ref().is_some_and(|session| {
        session.is_valid() && request.session_id.as_deref() == Some(session.id.as_str())
    });
    let fields_valid = match request.operation {
        Projects => data.projects.as_ref().is_some_and(|projects| {
            projects.len() <= 100
                && projects.iter().all(|project| {
                    project.updated_at <= MAX_SAFE_JS_INTEGER
                        && project
                            .busy_task_count
                            .map_or(true, |count| (1..=1024).contains(&count))
                        && validate_remote_path(&project.cwd, "remote workspace").is_ok()
                })
        }),
        List => data.sessions.as_ref().is_some_and(|sessions| {
            sessions.len() <= 200 && sessions.iter().all(RemoteSessionSummary::is_valid)
        }),
        Sync => {
            reply.as_object().is_some_and(|fields| fields.len() == 5)
                && valid_session_delta(request, &data)
        }
        Read => {
            returned_session
                && data
                    .transcript
                    .is_some_and(|text| text.len() <= REMOTE_SESSIONS_TRANSCRIPT_MAX_BYTES)
        }
        Activate => {
            returned_session
                && match data.resume_path {
                    Some(path) => {
                        path.ends_with(".jsonl")
                            && validate_remote_path(path, "session transcript").is_ok()
                    }
                    None => data
                        .session
                        .is_some_and(|session| session.task_id.is_some()),
                }
        }
        Rename | Trash | Restore => {
            returned_session
                && data.session.as_ref().is_some_and(|session| {
                    session.is_versioned()
                        && session.metadata_version != request.expected_metadata_version
                })
        }
    };
    if !valid_history_id(data.server_id)
        || (!matches!(request.operation, Projects)
            && !data
                .cwd
                .is_some_and(|cwd| validate_remote_path(cwd, "remote workspace").is_ok()))
        || !fields_valid
    {
        return Err(INVALID.into());
    }
    Ok(reply)
}

fn remote_sessions_transport_error(code: Option<i32>, stderr: &str, launcher_path: &str) -> String {
    let (_, reason, _) = classify_transport_failure(code, stderr, launcher_path);
    if reason == "launcher_mode_unsupported" {
        "remoteSessionsUnsupported".into()
    } else {
        "remoteSessionsTransport".into()
    }
}

/// Read or update the session catalog on the machine addressed by a saved SSH profile.
#[tauri::command]
pub async fn remote_sessions(
    profile_id: String,
    profile_revision: u64,
    request: RemoteSessionsRequest,
) -> Result<serde_json::Value, String> {
    request.validate()?;
    tauri::async_runtime::spawn_blocking(move || {
        let profile = load_profile(&profile_id).map_err(|_| "remoteSessionsTargetChanged")?;
        if profile_revision != profile.revision {
            return Err("remoteSessionsTargetChanged".into());
        }
        let bytes = serde_json::to_vec(&request).map_err(|_| "remoteSessionsInvalidRequest")?;
        let spec = ssh_spec_for(
            &profile.ssh_host,
            &profile.launcher_path,
            if matches!(request.operation, RemoteSessionOperation::Sync) {
                "--sessions-sync"
            } else {
                "--sessions"
            },
            &STANDARD.encode(bytes),
            ConnectionReuse::Shared,
        );
        ensure_control_master(&profile.ssh_host);
        let output = run_bounded_command(
            &spec,
            WORKSPACE_TIMEOUT,
            None,
            REMOTE_SESSIONS_WIRE_MAX_BYTES,
        )
        .map_err(|_| "remoteSessionsTransport")?;
        if output.timed_out {
            return Err("remoteSessionsTransport".into());
        }
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(remote_sessions_transport_error(
                output.status.code(),
                &stderr,
                &profile.launcher_path,
            ));
        }
        parse_remote_sessions_reply(&output.stdout, &request)
    })
    .await
    .map_err(|_| "remoteSessionsTransport".to_owned())?
}

/// Copy a completed Weixin transcript on the bound SSH host.
pub(crate) fn fork_weixin_session(
    binding: &ExecutionBinding,
    path: &str,
) -> Result<String, &'static str> {
    let ExecutionBinding::Ssh {
        profile_id,
        remote_cwd,
        ..
    } = binding
    else {
        return Err("forkUnavailable");
    };
    let profile = load_profile(profile_id).map_err(|_| "target")?;
    let mut validation_profile = profile.clone();
    validation_profile.lifecycle = LIFECYCLE_ATTACHED.to_owned();
    validate_binding(&validation_profile, binding).map_err(|_| "target")?;
    validate_remote_path(path, "session transcript").map_err(|_| "forkUnavailable")?;
    let capabilities = probe_launcher_capabilities(&profile.ssh_host, &profile.launcher_path)
        .map_err(|_| "forkNetwork")?;
    if capabilities.error_code.is_some() {
        return Err("forkNetwork");
    }
    if !capabilities
        .capabilities
        .iter()
        .any(|cap| cap == "pi-session-fork-v1")
    {
        return Err("forkUpgrade");
    }
    let payload = serde_json::json!({
        "protocolVersion": LAUNCHER_PROTOCOL_VERSION,
        "cwd": remote_cwd,
        "resumePath": path,
    });
    let encoded = STANDARD.encode(serde_json::to_vec(&payload).map_err(|_| "forkUnavailable")?);
    let spec = ssh_spec_for(
        &profile.ssh_host,
        &profile.launcher_path,
        "--fork-session",
        &encoded,
        ConnectionReuse::Dedicated,
    );
    let response = one_line_reply(&spec, WORKSPACE_TIMEOUT, &profile.launcher_path)
        .map_err(|_| "forkNetwork")?;
    if response["ok"] != true {
        return Err(match response["errorCode"].as_str() {
            Some("sessionForkFailed") => "forkStorage",
            _ => "forkUnavailable",
        });
    }
    let session_path = response["sessionPath"].as_str().ok_or("forkUnavailable")?;
    validate_remote_path(session_path, "forked session transcript")
        .map_err(|_| "forkUnavailable")?;
    if session_path == path || !session_path.ends_with(".jsonl") {
        return Err("forkUnavailable");
    }
    Ok(session_path.to_owned())
}

/// What a detached task looks like to the desktop after `remote_task_ensure`.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteTaskHandle {
    pub remote_task_id: String,
    /// `starting` | `running` | `stopping` | `exited`, from the launcher.
    pub state: String,
    pub pid: Option<i64>,
    pub supervisor_pid: Option<i64>,
    pub started_at: Option<i64>,
    pub previous_task_id: Option<String>,
    /// `true` when this call started the task rather than finding it.
    pub started: bool,
    /// Oldest sequence still in the journal, so a stale cursor is detectable up front.
    pub base_sequence: Option<u64>,
    pub next_sequence: Option<u64>,
}

/// Idempotently start or reattach the caller's write-ahead detached task id.
///
/// The frontend must persist `remote_task_id` before calling this command. The Rust
/// layer never mints a replacement, which closes the start-before-SQLite crash window.
#[tauri::command]
pub async fn remote_task_ensure(
    profile_id: String,
    remote_task_id: String,
    previous_task_id: Option<String>,
    remote_cwd: String,
    resume_path: Option<String>,
    profile_revision: Option<u64>,
    expected_server_id: Option<String>,
    expected_native_session_id: Option<String>,
) -> Result<RemoteTaskHandle, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let profile = load_profile(&profile_id)?;
        validate_task_profile_revision(&profile, profile_revision)?;
        ensure_task_with_questionnaire(
            &profile,
            &remote_task_id,
            previous_task_id.as_deref(),
            &remote_cwd,
            resume_path.as_deref(),
            false,
            RemoteSessionStartupPin {
                server_id: expected_server_id.as_deref(),
                native_session_id: expected_native_session_id.as_deref(),
            },
        )
    })
    .await
    .map_err(|error| format!("remote task setup failed: {error}"))?
}

#[derive(Default)]
struct RemoteSessionStartupPin<'a> {
    server_id: Option<&'a str>,
    native_session_id: Option<&'a str>,
}

fn validate_task_profile_revision(
    profile: &RemotePiProfile,
    profile_revision: Option<u64>,
) -> Result<(), String> {
    if profile_revision.is_some_and(|revision| revision != profile.revision) {
        return Err("remote profile revision changed".into());
    }
    Ok(())
}

pub(crate) fn ensure_weixin_task_on_profile(
    profile: &RemotePiProfile,
    remote_task_id: &str,
    remote_cwd: &str,
    resume_path: Option<&str>,
) -> Result<RemoteTaskHandle, String> {
    ensure_task_with_questionnaire(
        profile,
        remote_task_id,
        None,
        remote_cwd,
        resume_path,
        true,
        RemoteSessionStartupPin::default(),
    )
}

fn ensure_task_with_questionnaire(
    profile: &RemotePiProfile,
    remote_task_id: &str,
    previous_task_id: Option<&str>,
    remote_cwd: &str,
    resume_path: Option<&str>,
    weixin_questionnaire: bool,
    pin: RemoteSessionStartupPin<'_>,
) -> Result<RemoteTaskHandle, String> {
    validate_native_session_pin(pin.server_id, pin.native_session_id)?;
    let expected_server_id = pin.server_id;
    if profile.lifecycle != LIFECYCLE_DETACHED {
        return Err("remote task setup requires a detached remote profile".into());
    }
    validate_remote_path(remote_cwd, "remote workspace")?;
    let task_id = remote_task_id.trim();
    validate_remote_task_id(task_id)?;
    if let Some(previous) = previous_task_id {
        validate_remote_task_id(previous)?;
        if previous == task_id {
            return Err("previous remote task id must differ from the write-ahead id".into());
        }
    }

    let existing_handle = |task: RemoteTaskStatus| RemoteTaskHandle {
        remote_task_id: task_id.to_owned(),
        state: task.state,
        pid: task.pid,
        supervisor_pid: task.supervisor_pid,
        started_at: task.started_at,
        previous_task_id: previous_task_id.map(str::to_owned),
        started: false,
        base_sequence: task.base_sequence,
        next_sequence: task.next_sequence,
    };
    if let Some(task) = read_remote_task_on_server(profile, task_id, expected_server_id)? {
        if pin.native_session_id.is_none() || task.state == "exited" {
            return Ok(existing_handle(task));
        }
        // A pinned retry must also confirm that the existing task still runs
        // the requested native session. The launcher's start mode can check
        // this idempotently against the same write-ahead task id.
    }

    let binding = ExecutionBinding::Ssh {
        profile_id: profile.id.clone(),
        profile_revision: profile.revision,
        host_alias: profile.ssh_host.clone(),
        remote_cwd: remote_cwd.to_owned(),
        launcher_protocol_version: profile.launcher_protocol_version,
        remote_task_id: Some(task_id.to_owned()),
        remote_task_pending: true,
        expected_server_id: expected_server_id.map(str::to_owned),
    };
    let spec = ssh_start_detached_spec_with_questionnaire(
        profile,
        &binding,
        resume_path,
        weixin_questionnaire,
        pin.native_session_id,
    )?;
    let reply = one_line_reply(&spec, WORKSPACE_TIMEOUT, &profile.launcher_path)?;
    if reply.get("ok").and_then(serde_json::Value::as_bool) != Some(true) {
        let code = reply
            .get("errorCode")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("taskStartFailed");
        // A concurrent retry may win after the status probe. Recover by reading the
        // exact same id; never mint or redirect to another process here.
        if code == "taskAlreadyRunning" && pin.native_session_id.is_none() {
            if let Some(task) = read_remote_task_on_server(profile, task_id, expected_server_id)? {
                return Ok(existing_handle(task));
            }
        }
        let detail = reply
            .get("detail")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("");
        return Err(format!(
            "{code}{}{detail}",
            if detail.is_empty() { "" } else { ": " }
        ));
    }
    if pin.native_session_id.is_some()
        && reply
            .get("remoteTaskId")
            .and_then(serde_json::Value::as_str)
            != Some(task_id)
    {
        return Err("remoteTaskStartInvalidReply".into());
    }
    let started = reply
        .get("alreadyExisted")
        .and_then(serde_json::Value::as_bool)
        != Some(true);
    let number = |key: &str| reply.get(key).and_then(serde_json::Value::as_i64);
    Ok(RemoteTaskHandle {
        remote_task_id: task_id.to_owned(),
        state: reply
            .get("state")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("running")
            .to_owned(),
        pid: number("pid"),
        supervisor_pid: number("supervisorPid"),
        started_at: number("startedAt"),
        previous_task_id: previous_task_id.map(str::to_owned),
        started,
        base_sequence: started.then_some(1),
        next_sequence: started.then_some(1),
    })
}

/// One workspace request against a stored profile.
///
/// Gate reads on `hasLauncherCapability(probe, "workspace-v1")` and writes on
/// `"workspace-writes-v1"`: a launcher that predates a mode answers `invalid launcher
/// mode` with exit 64, and the desktop should offer a reinstall rather than surface a
/// transport error.
///
/// `expected_hash` is `Option<Option<String>>` on purpose — see `WorkspacePayload`.
/// Serde maps a missing field to `None` and an explicit `null` to `Some(None)`, which
/// is exactly the distinction a hash-checked write depends on.
#[tauri::command]
pub async fn remote_workspace_request(
    id: String,
    operation: String,
    path: String,
    encoding: Option<String>,
    to: Option<String>,
    expected_hash: Option<Option<String>>,
    body: Option<String>,
) -> Result<RemoteWorkspaceReply, String> {
    // Off the UI thread, like every other launcher call here. A *sync* `#[tauri::command]`
    // runs on the main thread, and `run_bounded_command` blocks for a whole SSH round
    // trip — so one directory listing froze the entire window, and a `WORKSPACE_TIMEOUT`
    // stall froze it for thirty seconds. This is the hottest of the launcher calls: the
    // folder picker, the file tree and the branch label all reach a host through it.
    tauri::async_runtime::spawn_blocking(move || {
        let profile = load_profile(&id)?;
        // A body belongs to `write` and to nothing else. Accepting one elsewhere would
        // leave a caller believing content was stored when the launcher ignored it.
        match (operation.as_str(), body.as_deref()) {
            ("write", None) => return Err("a remote write requires a body".into()),
            ("write", Some(content)) if content.len() > WORKSPACE_BODY_MAX_BYTES => {
                return Err("remote write body exceeded its size limit".into());
            }
            ("write", Some(_)) => {}
            (other, Some(_)) => return Err(format!("`{other}` takes no body")),
            (_, None) => {}
        }
        if !WORKSPACE_WRITE_OPERATIONS.contains(&operation.as_str()) && expected_hash.is_some() {
            return Err(format!("`{operation}` takes no expected hash"));
        }
        let spec = ssh_workspace_spec(
            &profile,
            &operation,
            &path,
            encoding.as_deref(),
            to.as_deref(),
            expected_hash.as_ref().map(|hash| hash.as_deref()),
        )?;
        // After validation, so a rejected request never dials anywhere. Cheap once the
        // master is up — a local `-O check` — and this is the path that benefits most:
        // a folder picker, a file tree and a branch label all arrive here in a burst.
        ensure_control_master(&profile.ssh_host);
        let output = run_bounded_command(
            &spec,
            WORKSPACE_TIMEOUT,
            body.as_deref(),
            WORKSPACE_OUTPUT_MAX_BYTES,
        )?;
        if output.timed_out {
            return Err(format!(
                "remote workspace request timed out after {}s",
                WORKSPACE_TIMEOUT.as_secs()
            ));
        }
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        // The launcher answers every workspace outcome with exit 0 and one JSON line, so
        // a nonzero status is the transport or a launcher too old to know the mode.
        if output.status.code() != Some(0) {
            let (_, error_code, message) =
                classify_transport_failure(output.status.code(), &stderr, &profile.launcher_path);
            return Err(format!("{error_code}: {message}"));
        }
        if output.stdout.len() > WORKSPACE_OUTPUT_MAX_BYTES {
            return Err("remote workspace reply exceeded its size limit".into());
        }
        // Last nonempty line: a login shell may print a banner ahead of the answer.
        let stdout = String::from_utf8_lossy(&output.stdout);
        let line = stdout
            .lines()
            .rev()
            .find(|line| !line.trim().is_empty())
            .ok_or("remote workspace request returned no reply")?;
        serde_json::from_str(line.trim())
            .map_err(|error| format!("invalid workspace reply: {error}"))
    })
    .await
    .map_err(|error| format!("remote workspace task failed: {error}"))?
}

/// One bounded Git repository request against an SSH workspace.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn remote_repository_request(
    state: State<'_, PiProc>,
    id: String,
    profile_revision: u64,
    workspace_root: String,
    operation: String,
    repo_root: Option<String>,
    path: Option<String>,
    diff_kind: Option<String>,
    generation: Option<String>,
    original_path: Option<String>,
    files: Option<Vec<RemoteRepositoryMutationFile>>,
    message: Option<String>,
    remote: Option<String>,
    expected_head_oid: Option<String>,
    expected_upstream_oid: Option<String>,
    expected_upstream_remote: Option<String>,
    expected_upstream_branch: Option<String>,
    branch_name: Option<String>,
    expected_local_branch: Option<String>,
    expected_merge_base_oid: Option<String>,
    strategy: Option<String>,
) -> Result<serde_json::Value, String> {
    let _write_guard = if matches!(
        operation.as_str(),
        "stage"
            | "unstage"
            | "stageBatch"
            | "unstageBatch"
            | "commit"
            | "fetch"
            | "push"
            | "createBranch"
            | "switchBranch"
            | "integrateFastForward"
            | "integrateMerge"
            | "integrateRebase"
    ) {
        let target_id = format!("ssh:{id}");
        match state.begin_repository_write(&target_id, &workspace_root) {
            Ok(guard) => Some(guard),
            Err(detail) => {
                return Ok(serde_json::json!({
                    "ok": false,
                    "reason": "piBusy",
                    "detail": detail,
                    "applied": false,
                }))
            }
        }
    } else {
        None
    };
    tauri::async_runtime::spawn_blocking(move || {
        let batch_mutation = matches!(operation.as_str(), "stageBatch" | "unstageBatch");
        let preflight_failure = |reason: &str, detail: String| {
            Ok(serde_json::json!({
                "ok": false,
                "reason": reason,
                "detail": detail,
                "applied": false,
            }))
        };
        let profile = match load_profile(&id) {
            Ok(profile) => profile,
            Err(error) if batch_mutation => {
                return preflight_failure("remoteUnavailable", error);
            }
            Err(error) => return Err(error),
        };
        if profile.revision != profile_revision {
            if batch_mutation {
                return preflight_failure(
                    "repositoryChanged",
                    "Remote profile changed; refresh the target and try again.".into(),
                );
            }
            return Err("remote profile changed; refresh the target and try again".into());
        }
        let spec = match ssh_repository_spec(
            &profile,
            &workspace_root,
            &operation,
            repo_root.as_deref(),
            path.as_deref(),
            diff_kind.as_deref(),
            generation.as_deref(),
            original_path.as_deref(),
            files.as_deref(),
            message.as_deref(),
            remote.as_deref(),
            expected_head_oid.as_deref(),
            expected_upstream_oid.as_deref(),
            expected_upstream_remote.as_deref(),
            expected_upstream_branch.as_deref(),
            branch_name.as_deref(),
            expected_local_branch.as_deref(),
            expected_merge_base_oid.as_deref(),
            strategy.as_deref(),
        ) {
            Ok(spec) => spec,
            Err(error) if batch_mutation => {
                return preflight_failure("invalidRequest", error);
            }
            Err(error) => return Err(error),
        };
        ensure_control_master(&profile.ssh_host);
        let output =
            run_bounded_command(&spec, WORKSPACE_TIMEOUT, None, WORKSPACE_OUTPUT_MAX_BYTES)?;
        if output.timed_out {
            return Err(format!(
                "remote repository request timed out after {}s",
                WORKSPACE_TIMEOUT.as_secs()
            ));
        }
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        if output.status.code() != Some(0) {
            let (_, error_code, message) =
                classify_transport_failure(output.status.code(), &stderr, &profile.launcher_path);
            return Err(format!("{error_code}: {message}"));
        }
        parse_remote_repository_reply(&operation, &output.stdout)
    })
    .await
    .map_err(|error| format!("remote repository task failed: {error}"))?
}

fn run_remote_management(
    profile: &RemotePiProfile,
    remote_cwd: Option<&str>,
    request: serde_json::Value,
    timeout: Duration,
) -> Result<serde_json::Value, String> {
    let envelope = serde_json::json!({
        "protocolVersion": LAUNCHER_PROTOCOL_VERSION,
        "remoteCwd": remote_cwd,
        "piExecutable": profile.pi_executable.clone().unwrap_or_else(|| "pi".into()),
        "request": request,
    });
    let body = serde_json::to_string(&envelope)
        .map_err(|error| format!("cannot encode remote management request: {error}"))?;
    let request_limit =
        if request.get("operation").and_then(serde_json::Value::as_str) == Some("writeMcpConfig") {
            2 * 1024 * 1024
        } else {
            MANAGEMENT_REQUEST_MAX_BYTES
        };
    if body.len() > request_limit {
        return Err("remote management request exceeded its size limit".into());
    }
    let spec = ssh_management_spec(profile);
    ensure_control_master(&profile.ssh_host);
    let output = run_bounded_command(&spec, timeout, Some(&body), MANAGEMENT_OUTPUT_MAX_BYTES)?;
    if output.timed_out {
        return Err(format!(
            "remote management request timed out after {}s",
            timeout.as_secs()
        ));
    }
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    if output.status.code() != Some(0) {
        let (_, error_code, message) =
            classify_transport_failure(output.status.code(), &stderr, &profile.launcher_path);
        return Err(format!("{error_code}: {message}"));
    }
    if output.stdout.len() > MANAGEMENT_OUTPUT_MAX_BYTES {
        return Err("remote management reply exceeded its size limit".into());
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let line = stdout
        .lines()
        .rev()
        .find(|line| !line.trim().is_empty())
        .ok_or("remote management request returned no reply")?;
    serde_json::from_str(line.trim())
        .map_err(|error| format!("invalid remote management reply: {error}"))
}

/// Executes one fixed Pi CLI operation for a validated execution target.
pub fn remote_pi_cli_request(
    binding: &ExecutionBinding,
    operation: &str,
) -> Result<serde_json::Value, String> {
    let ExecutionBinding::Ssh { profile_id, .. } = binding else {
        return Err("remote Pi CLI request requires an SSH execution binding".into());
    };
    let profile = load_profile(profile_id)?;
    validate_binding(&profile, binding)?;
    let required_capability = match operation {
        "inspectPiCli" => "pi-cli-read-v1",
        "updatePiCli" => "pi-cli-update-v1",
        _ => return Err("unsupported remote Pi CLI operation".into()),
    };
    let capabilities = probe_launcher_capabilities(&profile.ssh_host, &profile.launcher_path)?;
    if let Some(error) = capabilities.error {
        return Err(error);
    }
    if !capabilities
        .capabilities
        .iter()
        .any(|item| item == required_capability)
    {
        return Err(format!(
            "launcher-upgrade-required: remote launcher does not support {required_capability}"
        ));
    }
    let timeout = if operation == "inspectPiCli" {
        MANAGEMENT_INSPECT_TIMEOUT
    } else {
        MANAGEMENT_MUTATION_TIMEOUT
    };
    run_remote_management(
        &profile,
        None,
        serde_json::json!({ "operation": operation }),
        timeout,
    )
}

// On Windows each --capabilities call opens another SSH connection. Share only
// launcher metadata, never model snapshots, state tokens or management replies.
// The launcher still validates expectedServerId and the write token per request.
const MODEL_PROBE_TTL: Duration = Duration::from_secs(60);
const MAX_MODEL_PROBES: usize = 32;
static MODEL_PROBES: ModelProbeCache = ModelProbeCache(Mutex::new(Vec::new()));

struct ModelProbeCache(Mutex<Vec<Arc<ModelProbe>>>);

struct ModelProbe {
    id: String,
    revision: u64,
    host: String,
    path: String,
    result: OnceLock<(Instant, Result<LauncherCapabilities, String>)>,
}

impl ModelProbeCache {
    fn invalidate(&self, host: &str) {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|p| p.host != host);
    }

    fn get(
        &self,
        profile: &RemotePiProfile,
        probe: impl FnOnce() -> Result<LauncherCapabilities, String>,
    ) -> Result<LauncherCapabilities, String> {
        let entry = {
            let mut entries = self.0.lock().unwrap_or_else(|e| e.into_inner());
            entries.retain(|p| {
                !p.result
                    .get()
                    .is_some_and(|(at, _)| at.elapsed() >= MODEL_PROBE_TTL)
            });
            if let Some(entry) = entries.iter().find(|p| {
                p.id == profile.id
                    && p.revision == profile.revision
                    && p.host == profile.ssh_host
                    && p.path == profile.launcher_path
            }) {
                Arc::clone(entry)
            } else {
                if entries.len() == MAX_MODEL_PROBES {
                    entries.remove(0);
                }
                let entry = Arc::new(ModelProbe {
                    id: profile.id.clone(),
                    revision: profile.revision,
                    host: profile.ssh_host.clone(),
                    path: profile.launcher_path.clone(),
                    result: OnceLock::new(),
                });
                entries.push(Arc::clone(&entry));
                entry
            }
        };
        // Wait only for this target. Invalidation removes the entry even while
        // SSH is in flight, so a late completion cannot repopulate the cache.
        let (_, result) = entry.result.get_or_init(|| {
            let result = probe();
            (Instant::now(), result)
        });
        if !matches!(result, Ok(p) if p.supports_capability_query
            && p.error.is_none() && p.error_code.is_none()
            && p.launcher_protocol_version == LAUNCHER_PROTOCOL_VERSION)
        {
            self.0
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .retain(|p| !Arc::ptr_eq(p, &entry));
        }
        result.clone()
    }
}

/// Executes one bounded, semantic package/skill management request on the target host.
/// SSH details and launcher arguments remain backend-owned; the JSON request is validated
/// again by the launcher and cannot contain a command, argv, environment, HOME, or path.
#[tauri::command]
pub async fn remote_pi_management_request(
    id: String,
    profile_revision: u64,
    remote_cwd: String,
    request: serde_json::Value,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let profile = load_profile(&id)?;
        if profile.revision != profile_revision {
            return Err("remote profile changed; refresh the target and try again".into());
        }
        validate_remote_path(&remote_cwd, "remote project directory")?;
        let object = request
            .as_object()
            .ok_or("remote management request must be an object")?;
        let operation = object
            .get("operation")
            .and_then(serde_json::Value::as_str)
            .ok_or("remote management request has no operation")?;
        let timeout = match operation {
            "inspect"
            | "readSkillSource"
            | "inspectModels"
            | "fetchProviderModels"
            | "inspectMcp"
            | "readMcpConfig"
            | "discoverMcpSources" => MANAGEMENT_INSPECT_TIMEOUT,
            "browseSkillSource" => MANAGEMENT_BROWSE_TIMEOUT,
            "mutatePackage" | "mutateSkill" | "mutateModels" | "setEnabledModels"
            | "writeMcpConfig" => MANAGEMENT_MUTATION_TIMEOUT,
            _ => {
                return Err(format!(
                    "unsupported remote management operation `{operation}`"
                ))
            }
        };
        let required_capability = match operation {
            "inspectMcp" => Some("pi-mcp-inspect-v1"),
            "readMcpConfig" | "discoverMcpSources" => Some("pi-mcp-config-read-v1"),
            "writeMcpConfig" => Some("pi-mcp-config-write-v1"),
            "inspectModels" | "fetchProviderModels" => Some("pi-models-read-v1"),
            "mutateModels"
                if request
                    .get("changes")
                    .and_then(serde_json::Value::as_array)
                    .is_some_and(|changes| {
                        changes.iter().any(|change| {
                            change.get("kind").and_then(serde_json::Value::as_str)
                                == Some("provider.apiKey")
                        })
                    }) =>
            {
                Some("pi-models-credentials-v1")
            }
            "mutateModels" | "setEnabledModels" => Some("pi-models-mutate-v1"),
            _ => None,
        };
        let model_request = matches!(
            operation,
            "inspectModels" | "fetchProviderModels" | "mutateModels" | "setEnabledModels"
        );
        if let Some(required) = required_capability {
            let query = || probe_launcher_capabilities(&profile.ssh_host, &profile.launcher_path);
            let probe = if model_request {
                MODEL_PROBES.get(&profile, query)?
            } else {
                query()?
            };
            if let Some(error) = probe.error {
                return Err(error);
            }
            if (object.contains_key("automaticThinking") || object.contains_key("expectedServerId"))
                && !probe.capabilities.iter().any(|c| c == "pi-models-auto-thinking-v1")
            {
                return Err("launcher-upgrade-required: pi-models-auto-thinking-v1".into());
            }
            if operation == "mutateModels"
                && request["changes"].as_array().is_some_and(|changes| {
                    changes.iter().any(|change| change.get("modelType").is_some())
                })
                && !probe.capabilities.iter().any(|c| c == "pi-models-identity-v1")
            {
                return Err("launcher-upgrade-required: pi-models-identity-v1".into());
            }
            let edits_thinking = operation == "mutateModels"
                && request["changes"].as_array().is_some_and(|changes| {
                    changes
                        .iter()
                        .any(|change| change["fields"].get("compat").is_some())
                });
            if edits_thinking && !probe.capabilities.iter().any(|c| c == "pi-models-thinking-v1") {
                return Err("launcher-upgrade-required: pi-models-thinking-v1".into());
            }
            let edits_chat_input = operation == "mutateModels"
                && request["changes"].as_array().is_some_and(|changes| {
                    changes.iter().any(|change| {
                        change["kind"] == "model.capabilities"
                            && change["fields"].get("input").is_some()
                    })
                });
            if edits_chat_input && !probe.capabilities.iter().any(|c| c == "pi-models-vision-v1") {
                return Err("launcher-upgrade-required: pi-models-vision-v1".into());
            }
            let edits_chat_limits = operation == "mutateModels"
                && request["changes"].as_array().is_some_and(|changes| {
                    changes.iter().any(|change| {
                        change["kind"] == "model.capabilities"
                            && ["contextWindow", "maxTokens"]
                                .iter()
                                .any(|key| change["fields"].get(*key).is_some())
                    })
                });
            if edits_chat_limits && !probe.capabilities.iter().any(|c| c == "pi-models-limits-v1") {
                return Err("launcher-upgrade-required: pi-models-limits-v1".into());
            }
            let typed_models = operation == "mutateModels"
                && request["changes"].as_array().is_some_and(|changes| {
                    changes.iter().any(|change| {
                        change["kind"] == "model.override"
                            || ["type", "api", "output", "samplingParamsByThinkingLevel"]
                                .iter()
                                .any(|key| change["fields"].get(*key).is_some())
                    })
                });
            if typed_models && !probe.capabilities.iter().any(|c| c == "pi-models-types-v1") {
                return Err("launcher-upgrade-required: pi-models-types-v1".into());
            }
            if !probe
                .capabilities
                .iter()
                .any(|capability| capability == required)
            {
                return Err(format!(
                    "launcher-upgrade-required: remote launcher does not support {required}"
                ));
            }
        }
        let reply = run_remote_management(&profile, Some(&remote_cwd), request, timeout);
        if model_request && !matches!(&reply, Ok(value) if value["ok"] == true) {
            // Recheck on the next operation. Never retry a possibly committed write.
            MODEL_PROBES.invalidate(&profile.ssh_host);
        }
        reply
    })
    .await
    .map_err(|error| format!("remote management task failed: {error}"))?
}

/// Capability probe for a stored profile.
///
/// Async for the reason every launcher call here is: the probe is one SSH round trip,
/// and a sync command would spend it on the main thread with the window stopped.
#[tauri::command]
pub async fn remote_profile_capabilities(id: String) -> Result<LauncherCapabilities, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let profile = load_profile(&id)?;
        probe_launcher_capabilities(&profile.ssh_host, &profile.launcher_path)
    })
    .await
    .map_err(|error| format!("remote capability probe failed: {error}"))?
}

pub(crate) fn ssh_options() -> &'static [&'static str] {
    &[
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        "KbdInteractiveAuthentication=no",
        "-o",
        "PasswordAuthentication=no",
        "-o",
        "NumberOfPasswordPrompts=0",
        "-o",
        "ForwardAgent=no",
        "-o",
        "ForwardX11=no",
        "-o",
        "ClearAllForwardings=yes",
        "-o",
        "PermitLocalCommand=no",
        "-o",
        "RemoteCommand=none",
        "-o",
        "EscapeChar=none",
        "-o",
        SSH_CONNECT_TIMEOUT_OPTION,
        "-o",
        SSH_SERVER_ALIVE_INTERVAL_OPTION,
        "-o",
        SSH_SERVER_ALIVE_COUNT_OPTION,
        "-o",
        "RequestTTY=no",
    ]
}

/// Whether a spec may ride the shared control master, or has to dial its own
/// connection. Declared per spec builder rather than inferred from the launcher mode:
/// the wrong answer for `--run` is a pi process whose stdio shares fate with a folder
/// listing, and that is not a mistake a reader should have to reconstruct.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
enum ConnectionReuse {
    /// Short, bounded launcher calls: `--workspace`, `--preflight`, `--capabilities`,
    /// `--manage`, `--provider-sync`, and the task modes.
    Shared,
    /// Long-lived channels (`--run`, `--attach`), the PTY terminal, the installer, and
    /// `--start-detached`.
    Dedicated,
}

/// Unix socket paths cap at 104 bytes on macOS and 108 on Linux. Conservative, because
/// the failure mode is `unix_listener: path too long` on every call.
const MAX_CONTROL_PATH_BYTES: usize = 100;

/// The control socket every `Shared` call attaches to, or `None` when this platform or
/// this machine cannot offer one — in which case every call simply dials directly, as
/// it does today.
///
/// `None` on Windows: Win32-OpenSSH has no connection multiplexing, so the options
/// would buy nothing and only add surface for its config parser to reject.
///
/// Lives under `~/.ssh` rather than the app data directory because macOS's
/// `~/Library/Application Support/<bundle>/` plus a 40-character hash lands close to the
/// socket limit above. `~/.ssh` already exists wherever ssh keys do, is already `0700`,
/// and is where OpenSSH's own documentation puts control sockets.
fn ssh_control_path() -> Option<&'static str> {
    static CONTROL_PATH: OnceLock<Option<String>> = OnceLock::new();
    CONTROL_PATH
        .get_or_init(|| {
            if cfg!(windows) {
                return None;
            }
            let directory = crate::pi_settings::home_dir()
                .ok()?
                .join(".ssh")
                .join("pi-desktop");
            // ssh does not create the parent of a ControlPath; an absent directory is a
            // failure on every call, so this is the one part that must not be lazy.
            fs::create_dir_all(&directory).ok()?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&directory, fs::Permissions::from_mode(0o700));
            }
            // `%C` is OpenSSH's hash of local host, remote host, port and remote user:
            // stable per connection tuple, which is exactly the sharing granularity,
            // and it puts no hostname or username in a filename.
            let path = directory.join("%C").to_str()?.to_owned();
            (path.len() <= MAX_CONTROL_PATH_BYTES).then_some(path)
        })
        .as_deref()
}

/// The two options a `Shared` spec appends. `ControlMaster=no` is load-bearing: a client
/// that promoted itself to master would reintroduce the very hang this design avoids.
fn ssh_reuse_options() -> Option<[String; 4]> {
    let control_path = ssh_control_path()?;
    Some([
        "-o".to_owned(),
        "ControlMaster=no".to_owned(),
        "-o".to_owned(),
        format!("ControlPath={control_path}"),
    ])
}

/// Make sure a shared master is listening for `host`. Best effort throughout: reuse is
/// an optimization, and every failure here just means the next call dials directly.
///
/// The master is a process of our own with all three stdio handles null, and *that* is
/// the whole reason it exists instead of `ControlMaster=auto` on whichever call happens
/// to be first. Under `ControlPersist` the backgrounded master inherits its parent's
/// stdout and stderr, while `run_bounded_command` finishes by joining reader threads that
/// wait for those pipes to reach EOF — so an `auto` master would make every bounded call
/// block for the full persist window instead of returning when its command did.
fn ensure_control_master(host: &str) {
    let Some(control_path) = ssh_control_path() else {
        return;
    };
    // `-O check` speaks to the socket, not the network: it costs a local process and no
    // handshake, which is what makes calling this before each shared request affordable.
    if ssh_control_request(host, control_path, "check") {
        return;
    }
    // Serialized, then re-checked. Two requests can arrive here together — the picker
    // can have a typed listing in flight when a click issues another — and a second
    // `-M` against a bound socket does not fail cleanly: ssh warns, *disables*
    // multiplexing for itself, and `-N -f` then leaves that connection backgrounded and
    // idle with no `ControlPersist` to reap it. The loser of this lock finds the socket
    // on its re-check and rides it instead.
    static SPAWNING: Mutex<()> = Mutex::new(());
    let _guard = match SPAWNING.lock() {
        Ok(guard) => guard,
        // A poisoned lock only means some other thread panicked mid-spawn. The socket
        // check below is still the authority, so there is nothing to recover.
        Err(poisoned) => poisoned.into_inner(),
    };
    if ssh_control_request(host, control_path, "check") {
        return;
    }
    let mut command = Command::new("ssh");
    for &argument in ssh_options() {
        command.arg(argument);
    }
    command
        .arg("-M")
        .arg("-N")
        .arg("-f")
        .arg("-o")
        .arg(format!("ControlPath={control_path}"))
        // The master reaps itself after this long with no sessions, so a crashed app
        // cannot leave a resident ssh behind and there is no teardown hook to forget.
        .arg("-o")
        .arg(format!("ControlPersist={CONTROL_PERSIST_SECONDS}"))
        .arg(host)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // `-f` forks after authentication, so this waits for one handshake and no longer —
    // the same handshake the request behind it would otherwise have paid itself.
    // `ConnectTimeout` bounds an unreachable host.
    let _ = command.status();
}

/// One `ssh -O <request>` control-socket command. True only when it succeeded.
fn ssh_control_request(host: &str, control_path: &str, request: &str) -> bool {
    Command::new("ssh")
        .arg("-O")
        .arg(request)
        .arg("-o")
        .arg(format!("ControlPath={control_path}"))
        .arg(host)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

/// Quote one remote-shell argument. The local process still uses argv; this is
/// needed because OpenSSH joins command arguments before sending them remotely.
pub(crate) fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

/// Checks a stored profile. Used by the execution-target picker before it
/// switches a conversation over.
#[tauri::command]
pub async fn remote_profile_preflight(id: String) -> Result<RemoteReadinessReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        validate_profile_id(&id)?;
        let profile = load_profile(&id)?;
        Ok(check_readiness(
            Some(profile.id.clone()),
            &profile.ssh_host,
            // Checked only when the profile carries a browse starting point. A profile
            // without one is still fully checkable — host readiness is what this answers,
            // and the workspace is validated when one is actually picked.
            profile.remote_cwd.as_deref(),
            &profile.launcher_path,
            profile.pi_executable.as_deref().unwrap_or("pi"),
            profile.launcher_protocol_version,
        ))
    })
    .await
    .map_err(|error| format!("remote preflight task failed: {error}"))?
}

/// Checks an unsaved form draft, so the setup form can validate before it
/// persists anything. Field-shape errors come back as `Err`; anything the remote
/// host reports lands in the checklist instead.
#[tauri::command]
pub async fn remote_profile_check_draft(
    profile: RemotePiProfileInput,
) -> Result<RemoteReadinessReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let launcher = launcher_or_default(profile.launcher_path.as_deref());
        let protocol_version = profile
            .launcher_protocol_version
            .unwrap_or(LAUNCHER_PROTOCOL_VERSION);
        let pi_executable = trimmed_option(profile.pi_executable.as_deref());
        let browse_directory = trimmed_option(profile.remote_cwd.as_deref());
        validate_host_alias(&profile.ssh_host)?;
        if let Some(directory) = browse_directory {
            validate_remote_path(directory, "remote browse directory")?;
        }
        validate_remote_path(launcher, "remote launcher")?;
        if protocol_version != LAUNCHER_PROTOCOL_VERSION {
            return Err(format!(
                "unsupported remote launcher protocol version {protocol_version}"
            ));
        }
        if let Some(id) = profile.id.as_deref() {
            validate_profile_id(id)?;
        }
        Ok(check_readiness(
            profile.id.clone(),
            &profile.ssh_host,
            browse_directory,
            launcher,
            pi_executable.unwrap_or("pi"),
            protocol_version,
        ))
    })
    .await
    .map_err(|error| format!("remote draft check task failed: {error}"))?
}

/// Order the UI renders, and the order failures cascade in: a failed row leaves
/// everything below it unobserved rather than falsely green.
const CHECK_ORDER: [&str; 6] = [
    CHECK_SSH,
    CHECK_LAUNCHER,
    CHECK_NODE,
    CHECK_WORKSPACE,
    CHECK_PI,
    CHECK_PI_AUTH,
];

/// Host readiness, and — only when a workspace is already known — that workspace too.
///
/// `remote_cwd` is optional because a workspace is chosen per conversation rather than
/// stored on a profile, so a host has to be checkable before any directory has been
/// picked. With no cwd the launcher runs `pi --version` from `$HOME` and the workspace
/// row comes back `skipped`; the directory a user actually picks is validated at
/// open time through `remote_workspace_request`'s `stat`.
fn check_readiness(
    profile_id: Option<String>,
    host: &str,
    remote_cwd: Option<&str>,
    launcher_path: &str,
    pi_executable: &str,
    protocol_version: u32,
) -> RemoteReadinessReport {
    let mut report = RemoteReadinessReport {
        ok: false,
        profile_id,
        host: host.to_owned(),
        remote_cwd: remote_cwd.unwrap_or_default().to_owned(),
        launcher_path: launcher_path.to_owned(),
        pi_version: None,
        home: None,
        checks: Vec::new(),
    };

    let encoded = match encode_launcher_payload(LauncherPayload {
        protocol_version,
        cwd: remote_cwd,
        pi_executable,
        resume_path: None,
        remote_task_id: None,
        weixin_questionnaire: false,
        expected_server_id: None,
        expected_native_session_id: None,
    }) {
        Ok(value) => value,
        Err(error) => {
            report.checks.push(RemoteReadinessCheck::failed(
                CHECK_SSH,
                "invalid_payload",
                error,
            ));
            return finish_report(report);
        }
    };
    // The target switch's first hop, and the natural moment to stand the shared master
    // up: everything the user does next on this host rides on it.
    ensure_control_master(host);
    let spec = ssh_spec_for(
        host,
        launcher_path,
        "--preflight",
        &encoded,
        ConnectionReuse::Shared,
    );
    // Preflight owns stdout and expects exactly one small JSON document. Pi runs
    // use PiProcess instead, where stdout remains the Pi JSONL stream.
    let output =
        match run_bounded_command(&spec, PREFLIGHT_TIMEOUT, None, PREFLIGHT_OUTPUT_MAX_BYTES) {
            Ok(output) => output,
            Err(error) => {
                report.checks.push(RemoteReadinessCheck::failed(
                    CHECK_SSH,
                    "ssh_spawn_failed",
                    error,
                ));
                return finish_report(report);
            }
        };

    if output.timed_out {
        report.checks.push(RemoteReadinessCheck::failed(
            CHECK_SSH,
            "ssh_timeout",
            format!("SSH did not answer within {}s", PREFLIGHT_TIMEOUT.as_secs()),
        ));
        return finish_report(report);
    }

    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    if !output.status.success() {
        let (check, code, message) =
            classify_transport_failure(output.status.code(), &stderr, launcher_path);
        if check != CHECK_SSH {
            report
                .checks
                .push(RemoteReadinessCheck::ok(CHECK_SSH, Some(host.to_owned())));
        }
        report
            .checks
            .push(RemoteReadinessCheck::failed(check, code, message));
        return finish_report(report);
    }

    // SSH connected, the launcher ran, and node executed it far enough to speak.
    report
        .checks
        .push(RemoteReadinessCheck::ok(CHECK_SSH, Some(host.to_owned())));
    report.checks.push(RemoteReadinessCheck::ok(
        CHECK_LAUNCHER,
        Some(launcher_path.to_owned()),
    ));

    if output.stdout.len() > PREFLIGHT_OUTPUT_MAX_BYTES {
        report.checks.push(RemoteReadinessCheck::failed(
            CHECK_NODE,
            "invalid_response",
            "remote preflight response exceeded 64 KiB".into(),
        ));
        return finish_report(report);
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let Ok(value) = serde_json::from_str::<serde_json::Value>(stdout.trim()) else {
        report.checks.push(RemoteReadinessCheck::failed(
            CHECK_NODE,
            "invalid_response",
            if stderr.is_empty() {
                "remote preflight returned non-JSON output".into()
            } else {
                stderr
            },
        ));
        return finish_report(report);
    };

    let field = |key: &str| {
        value
            .get(key)
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned)
    };
    // Show the interpreter path next to the version: when the launcher had to
    // recover node from a login shell (nvm and friends), that is the only visible
    // sign of it, and it explains why the same host fails a bare `ssh host node`.
    report.checks.push(RemoteReadinessCheck::ok(
        CHECK_NODE,
        match (field("nodeVersion"), field("nodePath")) {
            (Some(version), Some(path)) => Some(format!("{version} · {path}")),
            (Some(version), None) => Some(version),
            (None, path) => path,
        },
    ));

    if value
        .get("ok")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false)
    {
        // Only reported when a workspace was actually part of the request. With none,
        // the row stays `skipped` — claiming a directory is fine when none was checked
        // is exactly the kind of false green this split exists to remove.
        match remote_cwd {
            Some(cwd) => report.checks.push(RemoteReadinessCheck::ok(
                CHECK_WORKSPACE,
                Some(cwd.to_owned()),
            )),
            None => report
                .checks
                .push(RemoteReadinessCheck::skipped(CHECK_WORKSPACE)),
        }
        report.home = field("home");
        report.pi_version = field("piVersion");
        report.checks.push(RemoteReadinessCheck::ok(
            CHECK_PI,
            report.pi_version.clone(),
        ));
        match value
            .get("piAuthConfigured")
            .and_then(serde_json::Value::as_bool)
        {
            Some(true) => report
                .checks
                .push(RemoteReadinessCheck::ok(CHECK_PI_AUTH, None)),
            Some(false) => report.checks.push(RemoteReadinessCheck::warning(
                CHECK_PI_AUTH,
                "pi_auth_missing",
                "no credentials found in the remote pi config".into(),
            )),
            // Launcher predates the check — say nothing rather than guess.
            None => report
                .checks
                .push(RemoteReadinessCheck::skipped(CHECK_PI_AUTH)),
        }
        return finish_report(report);
    }

    let (check, code) = classify_launcher_failure(field("errorCode").as_deref());
    report.checks.push(RemoteReadinessCheck::failed(
        check,
        code,
        field("error").unwrap_or_else(|| "remote preflight failed".into()),
    ));
    finish_report(report)
}

/// Fills unreached rows and derives `ok`. Pi credential discovery is weak
/// evidence, and omitting the optional browse start directory is intentional.
/// Other skipped rows still mean a prerequisite was not observed and must block.
fn finish_report(mut report: RemoteReadinessReport) -> RemoteReadinessReport {
    for id in CHECK_ORDER {
        if !report.checks.iter().any(|check| check.id == id) {
            report.checks.push(RemoteReadinessCheck::skipped(id));
        }
    }
    report.checks.sort_by_key(|check| {
        CHECK_ORDER
            .iter()
            .position(|id| *id == check.id)
            .unwrap_or(usize::MAX)
    });
    report.ok = report.checks.iter().all(|check| match check.id {
        CHECK_PI_AUTH => check.status != "failed",
        // `remote_cwd == ""` is the report contract for an omitted optional
        // browse directory. Only that intentional skip is non-blocking.
        CHECK_WORKSPACE if report.remote_cwd.is_empty() => {
            check.status == "ok" || check.status == "skipped"
        }
        _ => check.status == "ok",
    });
    report
}

/// Splits a nonzero `ssh` exit into "SSH could not connect" versus "SSH
/// connected but the remote side could not start", which are fixed in different
/// places. OpenSSH reports 255 for its own failures and otherwise forwards the
/// remote exit code, so stderr is the only reliable discriminator.
fn classify_transport_failure(
    code: Option<i32>,
    stderr: &str,
    launcher_path: &str,
) -> (&'static str, &'static str, String) {
    let lower = stderr.to_ascii_lowercase();
    let described = || {
        if stderr.is_empty() {
            match code {
                Some(value) => format!("ssh exited with {value}"),
                None => "ssh was terminated by a signal".to_owned(),
            }
        } else {
            stderr.to_owned()
        }
    };

    // A launcher installed before a mode existed rejects it in the shell preamble
    // with exactly `invalid launcher mode` and exit 64. Every profile enrolled
    // before V2 is in that state for `--workspace`, `--attach` and the task modes,
    // so this is the first branch a real user hits after an app update. Without it
    // the failure falls through to `ssh_failed` and sends the user off to debug a
    // connection that is working perfectly — the actual fix is one reinstall.
    //
    // Both halves of the guard matter: exit 64 alone is also how the current
    // launcher reports malformed arguments, which is a bug on this side rather
    // than an out-of-date host.
    if code == Some(EXIT_INVALID_LAUNCHER_MODE) && lower.contains("invalid launcher mode") {
        return (CHECK_LAUNCHER, "launcher_mode_unsupported", described());
    }
    if lower.contains("permission denied (publickey")
        || lower.contains("no supported authentication methods")
        || lower.contains("too many authentication failures")
        || lower.contains("authentications that can continue")
    {
        return (CHECK_SSH, "ssh_auth_failed", described());
    }
    if lower.contains("host key verification failed")
        || lower.contains("remote host identification has changed")
    {
        return (CHECK_SSH, "ssh_host_key", described());
    }
    if lower.contains("could not resolve hostname")
        || lower.contains("name or service not known")
        || lower.contains("nodename nor servname")
    {
        return (CHECK_SSH, "ssh_host_unknown", described());
    }
    if lower.contains("connection refused")
        || lower.contains("connection timed out")
        || lower.contains("network is unreachable")
        || lower.contains("no route to host")
        || lower.contains("operation timed out")
    {
        return (CHECK_SSH, "ssh_unreachable", described());
    }
    if lower.contains("node: not found")
        || lower.contains("node: command not found")
        || (lower.contains("node") && lower.contains("not found"))
    {
        return (CHECK_NODE, "node_missing", described());
    }
    // The remote shell reports the launcher path it could not run.
    if lower.contains(&launcher_path.to_ascii_lowercase()) || code == Some(127) {
        let code = if lower.contains("permission denied") {
            "launcher_not_executable"
        } else {
            "launcher_missing"
        };
        return (CHECK_LAUNCHER, code, described());
    }
    (CHECK_SSH, "ssh_failed", described())
}

pub(crate) fn ssh_transport_error_code(
    exit_code: Option<i32>,
    stderr: &str,
    launcher_path: &str,
) -> &'static str {
    classify_transport_failure(exit_code, stderr, launcher_path).1
}

/// Maps a launcher-reported `errorCode` onto the row that owns it.
fn classify_launcher_failure(error_code: Option<&str>) -> (&'static str, &'static str) {
    match error_code {
        Some("workspace_missing") => (CHECK_WORKSPACE, "workspace_missing"),
        Some("workspace_unavailable") => (CHECK_WORKSPACE, "workspace_unavailable"),
        Some("pi_not_found") => (CHECK_PI, "pi_not_found"),
        Some("pi_timeout") => (CHECK_PI, "pi_timeout"),
        Some("pi_unavailable") => (CHECK_PI, "pi_unavailable"),
        // The launcher validates the workspace before it touches pi, so an
        // unrecognized code got past that and is a pi-side problem.
        _ => (CHECK_PI, "preflight_failed"),
    }
}

/// What an auto-upgrade decided, and why.
///
/// Every variant is a *reported* outcome rather than an error, because none of them
/// is a fault the user has to act on immediately: an old launcher still runs V1, and
/// a host that cannot be reached will be retried. Only `Failed` names something broken.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum UpgradeDecision {
    /// Revisions match. Nothing to do — the overwhelmingly common case.
    AlreadyCurrent,
    /// The host is behind and nothing is at risk. Replace the file.
    Upgrade,
    /// Behind, but replacing the file would strand a live task whose `status.json`
    /// this build's launcher would refuse to read. The task outlives the upgrade
    /// either way, so waiting costs nothing and upgrading costs the task.
    BlockedByLiveTasks,
    /// The host's launcher is *newer* than ours. Never overwrite: this is an older
    /// desktop meeting a host some newer desktop already upgraded, and a downgrade
    /// would take working features away from that other desktop.
    RemoteIsNewer,
}

/// Decides an upgrade from facts alone, so the policy is testable without a host.
///
/// An unreported `remote_revision` is `0`, which means "older than every build that
/// reports one" — *not* "unknown, leave alone". Skipping those would make this feature
/// a no-op on exactly the hosts it exists for: every profile enrolled before revisions
/// existed reports 0, and those are the ones running dead modes. The file at the
/// profile's `launcherPath` got there because this app put it there, so replacing it is
/// replacing our own artifact.
///
/// `supports_tasks` is what keeps that from stranding anything. A launcher without
/// `detached-tasks-v1` cannot have tasks *by construction* — the feature did not exist —
/// so it needs no count and must not be blocked by the fact that it cannot answer
/// `--status`. Only a host that does support tasks has to be counted, and there an
/// unestablished count blocks, because one status file this host cannot parse aborts the
/// entire listing: "cannot count" is evidence of the problem the gate exists for, never
/// evidence of an idle host.
pub(crate) fn decide_upgrade(
    supports_capability_query: bool,
    remote_revision: u32,
    remote_status_version: u32,
    supports_tasks: bool,
    live_tasks: Option<u32>,
) -> UpgradeDecision {
    if remote_revision > LAUNCHER_REVISION {
        return UpgradeDecision::RemoteIsNewer;
    }
    // Equality only counts when the host actually answered. A launcher too old for the
    // query reports 0 for everything, and must never be read as current just because
    // this build's revision happens to be 0 too.
    if supports_capability_query && remote_revision == LAUNCHER_REVISION {
        return UpgradeDecision::AlreadyCurrent;
    }
    // Behind. Safe outright when this build reads the state the host already wrote.
    if remote_status_version == LAUNCHER_STATUS_VERSION {
        return UpgradeDecision::Upgrade;
    }
    // The state format would change. Nothing can be stranded on a launcher that has no
    // task support at all, so that upgrades freely.
    if !supports_tasks {
        return UpgradeDecision::Upgrade;
    }
    match live_tasks {
        Some(0) => UpgradeDecision::Upgrade,
        _ => UpgradeDecision::BlockedByLiveTasks,
    }
}

/// Reported back so the UI can say what happened without re-deriving it.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LauncherUpgradeResult {
    pub host: String,
    pub launcher_path: String,
    /// `already_current` / `upgraded` / `blocked_by_live_tasks` / `remote_is_newer`
    /// / `unreachable`.
    pub outcome: String,
    /// What the host reported before anything was replaced. `0` when unknown.
    pub previous_revision: u32,
    /// This build's revision, so a caller can show `4 → 7` without a second source.
    pub current_revision: u32,
    /// Only set when the outcome is `blocked_by_live_tasks`, and `None` when the
    /// count itself could not be established.
    pub live_tasks: Option<u32>,
    /// Set when the probe could not run at all. The outcome is then `unreachable`.
    pub error: Option<String>,
}

/// Counts tasks that have not exited, using the launcher **already installed** on the
/// host — which is the only build that can read its own state format.
///
/// `None` means the count could not be established: either the transport failed or the
/// launcher answered `ok:false`, which is what a status file it cannot parse produces.
/// The caller must treat that as blocking, never as zero.
fn count_live_tasks(profile: &RemotePiProfile) -> Option<u32> {
    let spec = ssh_task_spec(profile, RemoteTaskMode::Status, None).ok()?;
    let reply = one_line_reply(&spec, WORKSPACE_TIMEOUT, &profile.launcher_path).ok()?;
    if reply.get("ok").and_then(serde_json::Value::as_bool) != Some(true) {
        return None;
    }
    let tasks = reply.get("tasks").and_then(serde_json::Value::as_array)?;
    Some(
        tasks
            .iter()
            .filter(|task| task.get("state").and_then(serde_json::Value::as_str) != Some("exited"))
            .count() as u32,
    )
}

/// Brings one host's launcher up to this build, when that is safe.
///
/// Idempotent and cheap to call: the common answer is `already_current` after a single
/// bounded `--capabilities` round trip. It exists because a launcher mode that a host
/// predates is *dead* on that host until someone reinstalls, and until now nothing
/// detected that — the capability handshake had no callers at all, so every new mode
/// failed at the point of use instead of at the point of connection.
#[tauri::command]
pub async fn remote_launcher_autoupgrade(id: String) -> Result<LauncherUpgradeResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let profile = load_profile(&id)?;
        let probe = probe_launcher_capabilities(&profile.ssh_host, &profile.launcher_path)?;
        let report = |outcome: &str, live_tasks: Option<u32>, error: Option<String>| {
            Ok(LauncherUpgradeResult {
                host: profile.ssh_host.clone(),
                launcher_path: profile.launcher_path.clone(),
                outcome: outcome.to_owned(),
                previous_revision: probe.launcher_revision,
                current_revision: LAUNCHER_REVISION,
                live_tasks,
                error,
            })
        };

        // A probe that failed for a reason the user must fix is not an upgrade
        // question. Reported rather than raised: the caller is on a path that has its
        // own work to do, and a dead host will fail that work with a better message.
        if let Some(error) = probe.error.clone() {
            return report("unreachable", None, Some(error));
        }

        let supports_tasks = probe
            .capabilities
            .iter()
            .any(|name| name == "detached-tasks-v1");
        let decide = |live_tasks| {
            decide_upgrade(
                probe.supports_capability_query,
                probe.launcher_revision,
                probe.status_version,
                supports_tasks,
                live_tasks,
            )
        };

        // Asked twice rather than pre-computing "is it behind": that ordering rule lives
        // in `decide_upgrade` and must not be restated here, where the copy would drift.
        // The first call assumes the worst about tasks, so it only lands on
        // `BlockedByLiveTasks` when the count is the one thing still in question — which
        // is also the only case worth a second round trip. Every other host, including
        // the common already-current one, stays a single probe.
        let mut live_tasks = None;
        let mut decision = decide(None);
        if decision == UpgradeDecision::BlockedByLiveTasks {
            live_tasks = count_live_tasks(&profile);
            decision = decide(live_tasks);
        }

        match decision {
            UpgradeDecision::AlreadyCurrent => report("already_current", None, None),
            UpgradeDecision::RemoteIsNewer => report("remote_is_newer", None, None),
            UpgradeDecision::BlockedByLiveTasks => {
                report("blocked_by_live_tasks", live_tasks, None)
            }
            UpgradeDecision::Upgrade => {
                // Same installer the button uses, so there is exactly one way the
                // launcher ever reaches a host: temp file, chmod, then `mv -f`, which
                // leaves a running supervisor on its own inode.
                match install_launcher_to(&profile.ssh_host, Some(&profile.launcher_path)) {
                    Ok(_) => report("upgraded", None, None),
                    Err(error) => report("unreachable", None, Some(error)),
                }
            }
        }
    })
    .await
    .map_err(|error| format!("remote launcher upgrade task failed: {error}"))?
}

/// Copies the embedded launcher to the remote host over the same SSH policy the
/// runtime uses, then reports the absolute path it landed on. Passing
/// `launcher_path: None` (or the `-` sentinel) resolves
/// `$HOME/.local/bin/pi-desktop-launcher`, which needs no sudo.
#[tauri::command]
pub async fn remote_profile_install_launcher(
    host: String,
    launcher_path: Option<String>,
) -> Result<LauncherInstallResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        install_launcher_to(&host, launcher_path.as_deref())
    })
    .await
    .map_err(|error| format!("remote launcher install task failed: {error}"))?
}

/// Bundle the same transports used by local direct generation and the local Pi extension.
fn bundled_launcher() -> String {
    let image_extension = concat!(
        include_str!("image_protocols.mjs"),
        "\n",
        include_str!("image_runtime.mjs"),
        "\n",
        include_str!("image_extension.mjs")
    );
    LAUNCHER_SOURCE
        .replacen(
            "__PI_DESKTOP_QUESTIONNAIRE_SOURCE__",
            &STANDARD.encode(WEIXIN_QUESTIONNAIRE_SOURCE),
            1,
        )
        .replacen(
            "__PI_DESKTOP_IMAGE_HELPER_SOURCE__",
            &STANDARD.encode(crate::provider_auth::images::SOURCE),
            1,
        )
        .replacen(
            "__PI_DESKTOP_IMAGE_EXTENSION_SOURCE__",
            &STANDARD.encode(image_extension),
            1,
        )
}

/// The install itself, shared by the button and the auto-upgrade.
///
/// Extracted rather than duplicated so there is exactly one way the launcher reaches a
/// host: two code paths writing to the same remote file would eventually disagree about
/// permissions or the atomic-replace discipline, and the failure would only show up as a
/// half-written launcher on somebody's server.
fn install_launcher_to(
    host: &str,
    launcher_path: Option<&str>,
) -> Result<LauncherInstallResult, String> {
    let host = host.to_owned();
    let launcher_path = launcher_path.map(str::to_owned);
    validate_host_alias(&host)?;
    let requested = match trimmed_option(launcher_path.as_deref()) {
        Some(path) => {
            validate_remote_path(path, "remote launcher")?;
            path.to_owned()
        }
        None => LAUNCHER_PATH_SENTINEL.to_owned(),
    };

    let mut spec = LaunchSpec::new("ssh");
    for &argument in ssh_options() {
        spec = spec.arg(argument);
    }
    // The installer travels as the `sh -c` script argument, not on stdin: `sh -s`
    // would consume stdin itself and leave the launcher body with nowhere to go.
    // With `-c`, `$0` is the label and `$1` is the requested path, and stdin stays
    // free for the `cat` that writes the launcher.
    let spec = spec
        .arg(host.clone())
        .arg("sh")
        .arg("-c")
        .arg(shell_quote(LAUNCHER_INSTALLER))
        .arg("pi-desktop-launcher-install")
        .arg(shell_quote(&requested));

    let source = bundled_launcher();
    let output = run_bounded_command(
        &spec,
        INSTALL_TIMEOUT,
        Some(&source),
        PREFLIGHT_OUTPUT_MAX_BYTES,
    );
    // Even a lost acknowledgement can follow a successful replacement.
    MODEL_PROBES.invalidate(&host);
    let output = output?;
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    if output.timed_out {
        return Err(format!(
            "installing the remote launcher timed out after {}s",
            INSTALL_TIMEOUT.as_secs()
        ));
    }
    if !output.status.success() {
        let (_, _, message) = classify_transport_failure(output.status.code(), &stderr, &requested);
        return Err(message);
    }
    // The installer's last stdout line is the absolute path it wrote.
    let resolved = String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .next_back()
        .unwrap_or_default()
        .to_owned();
    validate_remote_path(&resolved, "remote launcher").map_err(|_| {
        if stderr.is_empty() {
            "the remote installer did not report a launcher path".to_owned()
        } else {
            stderr
        }
    })?;
    Ok(LauncherInstallResult {
        launcher_path: resolved,
        host,
    })
}

/// Runs on the remote host as a `sh -c` script with the launcher body on stdin
/// and the requested path (or `-`) as `$1`. Writes to a temporary file and
/// renames, so a launcher that is currently running is replaced rather than
/// truncated. Contains no single quotes: it is passed through `shell_quote`.
const LAUNCHER_INSTALLER: &str = r#"set -eu
target=${1:-}
if [ "$target" = "-" ] || [ -z "$target" ]; then
  target="${HOME:?HOME is not set on the remote host}/.local/bin/pi-desktop-launcher"
fi
case "$target" in
  /*) ;;
  *) printf "%s\n" "launcher path must be absolute" >&2; exit 64 ;;
esac
mkdir -p "$(dirname "$target")"
temporary="$target.tmp.$$"
cat > "$temporary"
chmod 0755 "$temporary"
mv -f "$temporary" "$target"
printf "%s\n" "$target"
"#;

/// Reads `Host` entries from the local `~/.ssh/config` so the form can offer a
/// list instead of a free-text field. Patterns and unusable aliases are skipped;
/// `Include` is not followed.
#[tauri::command]
pub fn ssh_config_hosts() -> Result<Vec<String>, String> {
    let path = crate::pi_settings::home_dir()?.join(".ssh").join("config");
    if !path.is_file() {
        return Ok(Vec::new());
    }
    let content =
        fs::read_to_string(&path).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
    let mut hosts = Vec::new();
    for line in content.lines() {
        let line = line.trim();
        let Some(rest) = line
            .strip_prefix("Host")
            .or_else(|| line.strip_prefix("host"))
        else {
            continue;
        };
        // Only `Host` itself — never `HostName`, `HostKeyAlias`, …
        if !rest.starts_with(|character: char| character.is_whitespace() || character == '=') {
            continue;
        }
        for alias in rest.trim_start_matches('=').split_whitespace() {
            if alias.contains('*') || alias.contains('?') || alias.starts_with('!') {
                continue;
            }
            if validate_host_alias(alias).is_ok() && !hosts.iter().any(|item| item == alias) {
                hosts.push(alias.to_owned());
            }
        }
    }
    Ok(hosts)
}

pub(crate) struct BoundedCommandOutput {
    pub(crate) status: ExitStatus,
    pub(crate) stdout: Vec<u8>,
    stderr: Vec<u8>,
    pub(crate) timed_out: bool,
}

/// Runs one short-lived `ssh` command with bounded output and a hard deadline.
/// Write stdin concurrently so a stalled SSH peer cannot bypass the deadline.
pub(crate) fn run_bounded_command(
    spec: &LaunchSpec,
    timeout: Duration,
    stdin_body: Option<&str>,
    max_output_bytes: usize,
) -> Result<BoundedCommandOutput, String> {
    run_bounded_command_with_input_progress(spec, timeout, stdin_body, max_output_bytes, None)
}

pub(crate) fn run_bounded_command_with_input_progress(
    spec: &LaunchSpec,
    timeout: Duration,
    stdin_body: Option<&str>,
    max_output_bytes: usize,
    on_written: Option<Box<dyn Fn(usize) + Send>>,
) -> Result<BoundedCommandOutput, String> {
    let writer = stdin_body.map(|body| {
        let bytes = body.as_bytes().to_vec();
        Box::new(move |mut stdin: std::process::ChildStdin| {
            if let Some(on_written) = on_written {
                let mut written = 0;
                for chunk in bytes.chunks(64 * 1024) {
                    stdin.write_all(chunk)?;
                    written += chunk.len();
                    on_written(written);
                }
                Ok(())
            } else {
                stdin.write_all(&bytes)
            }
        }) as StdinWriter
    });
    let (output, input) = run_with_writer(spec, timeout, writer, max_output_bytes, None)?;
    if output.status.success() && !output.timed_out {
        input.map_err(|error| format!("cannot write to ssh stdin: {error}"))?;
    }
    Ok(output)
}

type StdinWriter = Box<dyn FnOnce(std::process::ChildStdin) -> std::io::Result<()> + Send>;

// Keep the writer result separate. A receiver can refuse a file before consuming
// stdin, in which case its structured error is more useful than a broken pipe.
fn run_with_writer(
    spec: &LaunchSpec,
    timeout: Duration,
    writer: Option<StdinWriter>,
    max_output_bytes: usize,
    cancelled: Option<&std::sync::atomic::AtomicBool>,
) -> Result<(BoundedCommandOutput, std::io::Result<()>), String> {
    let mut command = Command::new(&spec.program);
    command
        .args(&spec.args)
        .stdin(if writer.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // Without this, each short-lived SSH call flashes a console window over the GUI.
    configure_headless_if(&mut command, spec.create_no_window);

    let mut child = command
        .spawn()
        .map_err(|error| format!("ssh failed to start: {error}"))?;
    let stdin_writer = if let Some(write) = writer {
        let stdin = child.stdin.take().ok_or("ssh stdin was unavailable")?;
        Some(thread::spawn(move || write(stdin)))
    } else {
        None
    };
    let stdout = child.stdout.take().ok_or("ssh stdout was unavailable")?;
    let stderr = child.stderr.take().ok_or("ssh stderr was unavailable")?;
    let stdout_reader = thread::spawn(move || {
        let mut bytes = Vec::new();
        stdout
            .take((max_output_bytes + 1) as u64)
            .read_to_end(&mut bytes)
            .map(|_| bytes)
    });
    let stderr_reader = thread::spawn(move || {
        let mut bytes = Vec::new();
        stderr
            .take((max_output_bytes + 1) as u64)
            .read_to_end(&mut bytes)
            .map(|_| bytes)
    });

    let deadline = Instant::now() + timeout;
    let (status, timed_out) = loop {
        if let Some(status) = child
            .try_wait()
            .map_err(|error| format!("cannot poll ssh: {error}"))?
        {
            break (status, false);
        }
        if Instant::now() >= deadline
            || cancelled.is_some_and(|flag| flag.load(std::sync::atomic::Ordering::Relaxed))
        {
            let _ = child.kill();
            let status = child
                .wait()
                .map_err(|error| format!("cannot reap timed-out ssh: {error}"))?;
            break (status, true);
        }
        thread::sleep(Duration::from_millis(25));
    };

    let input = if let Some(writer) = stdin_writer {
        writer
            .join()
            .map_err(|_| "ssh stdin writer panicked".to_owned())?
    } else {
        Ok(())
    };
    let stdout = stdout_reader
        .join()
        .map_err(|_| "ssh stdout reader panicked".to_owned())?
        .map_err(|error| format!("cannot read ssh stdout: {error}"))?;
    let stderr = stderr_reader
        .join()
        .map_err(|_| "ssh stderr reader panicked".to_owned())?
        .map_err(|error| format!("cannot read ssh stderr: {error}"))?;
    Ok((
        BoundedCommandOutput {
            status,
            stdout,
            stderr,
            timed_out,
        },
        input,
    ))
}

#[cfg(test)]
mod tests {
    use super::{
        classify_launcher_failure, classify_transport_failure, decide_upgrade, finish_report,
        parse_remote_repository_reply, shell_quote, ssh_capabilities_spec, ssh_launch_spec,
        ssh_provider_sync_spec, ssh_repository_spec, ssh_reuse_options, ssh_start_detached_spec,
        ssh_task_spec, ssh_terminal_spec, validate_binding, validate_profile_fields,
        validate_profile_id, validate_remote_task_id, CapabilitiesReply, ConnectionReuse,
        ExecutionBinding, RemotePiProfile, RemoteReadinessCheck, RemoteReadinessReport,
        RemoteRepositoryMutationFile, RemoteTaskMode, UpgradeDecision, CHECK_LAUNCHER, CHECK_NODE,
        CHECK_PI, CHECK_PI_AUTH, CHECK_SSH, CHECK_WORKSPACE, LAUNCHER_INSTALLER, LAUNCHER_REVISION,
        LAUNCHER_SOURCE, LAUNCHER_STATUS_VERSION,
    };
    use super::{ssh_attach_spec, ssh_management_spec, ssh_workspace_spec, LaunchSpec, STANDARD};
    use base64::Engine as _;

    #[test]
    fn remote_sessions_request_is_scoped_and_versioned() {
        let parse = |value| {
            serde_json::from_value::<super::RemoteSessionsRequest>(value)
                .ok()
                .filter(|request| request.validate().is_ok())
        };
        let request = parse(serde_json::json!({
            "operation": "rename",
            "cwd": "/srv/work space",
            "sessionId": "session_0123456789",
            "name": "远程会话",
            "expectedMetadataVersion": "a".repeat(64),
            "expectedServerId": "remote-id"
        }))
        .unwrap();
        assert_eq!(serde_json::to_value(request).unwrap()["protocolVersion"], 1);
        for invalid in [
            serde_json::json!({"operation": "projects", "cwd": "/outside"}),
            serde_json::json!({"operation": "list", "cwd": "relative"}),
            serde_json::json!({"operation": "activate", "cwd": "/project", "sessionId": "../other"}),
            serde_json::json!({"operation": "restore", "cwd": "/project"}),
            serde_json::json!({"operation": "read", "cwd": "/project", "sessionId": "a"}),
            serde_json::json!({"operation": "list", "cwd": "/project", "expectedServerId": "../other"}),
            serde_json::json!({"operation": "rename", "cwd": "/project", "sessionId": "a", "name": " "}),
            serde_json::json!({"operation": "list", "cwd": "/project", "resumePath": "/path"}),
            serde_json::json!({"protocolVersion": 2, "operation": "projects"}),
        ] {
            assert!(parse(invalid).is_none());
        }
    }

    #[test]
    fn remote_sessions_sync_rejects_invalid_requests_and_inconsistent_deltas() {
        let version = "a".repeat(64);
        let known = serde_json::json!({"id": "session-a", "version": version});
        let mut request = serde_json::json!({
            "operation": "sync", "cwd": "/project", "expectedServerId": "remote-id",
            "known": [known],
        });
        let parse = |value: &serde_json::Value| {
            serde_json::from_value::<super::RemoteSessionsRequest>(value.clone())
                .unwrap()
                .validate()
        };
        assert!(parse(&request).is_ok());
        for invalid in [
            serde_json::json!([known, known]),
            serde_json::json!([{"id": "session-a", "version": "A".repeat(64)}]),
            serde_json::json!([]),
        ] {
            request["known"] = invalid;
            assert_eq!(
                parse(&request).is_ok(),
                request["known"].as_array().unwrap().is_empty()
            );
        }
        request["known"] = serde_json::json!([known]);
        let request = serde_json::from_value(request).unwrap();
        let row = serde_json::json!({
            "id": "session-b", "name": "title", "preview": "", "createdAt": 1, "updatedAt": 2,
            "version": "b".repeat(64), "metadataVersion": "c".repeat(64),
        });
        let reply = serde_json::json!({
            "ok": true, "serverId": "remote-id", "cwd": "/project",
            "changes": [row], "removedIds": ["session-a"],
        });
        let parse = |value: &serde_json::Value| {
            super::parse_remote_sessions_reply(value.to_string().as_bytes(), &request)
        };
        assert_eq!(parse(&reply).unwrap(), reply);
        let mut invalid = reply.clone();
        for removed in [
            serde_json::json!(["unknown"]),
            serde_json::json!(["session-a", "session-a"]),
        ] {
            invalid["removedIds"] = removed;
            assert_eq!(parse(&invalid).unwrap_err(), "remoteSessionsInvalidReply");
        }
        invalid = reply.clone();
        invalid["changes"][0]["id"] = "session-a".into();
        assert_eq!(parse(&invalid).unwrap_err(), "remoteSessionsInvalidReply");
        invalid["removedIds"] = serde_json::json!([]);
        invalid["changes"][0]["version"] = version.into();
        assert_eq!(parse(&invalid).unwrap_err(), "remoteSessionsInvalidReply");
        invalid = reply.clone();
        invalid["changes"][0]["metadataVersion"] = serde_json::Value::Null;
        assert_eq!(parse(&invalid).unwrap_err(), "remoteSessionsInvalidReply");
        invalid = reply.clone();
        invalid["changes"] = serde_json::json!([row, row]);
        assert_eq!(parse(&invalid).unwrap_err(), "remoteSessionsInvalidReply");
        assert_eq!(
            parse(&serde_json::json!({"ok": false, "errorCode": "sessionMetadataConflict"}))
                .unwrap_err(),
            "sessionMetadataConflict"
        );
    }

    #[test]
    fn remote_sessions_mutations_require_fresh_metadata_versions() {
        for operation in ["rename", "trash", "restore"] {
            let mut request = serde_json::json!({
                "operation": operation, "cwd": "/project", "sessionId": "session-a",
                "expectedServerId": "remote-id",
            });
            if operation == "rename" {
                request["name"] = "new title".into();
            }
            let parse_request = |value: &serde_json::Value| {
                serde_json::from_value::<super::RemoteSessionsRequest>(value.clone()).unwrap()
            };
            assert!(parse_request(&request).validate().is_err());
            request["expectedMetadataVersion"] = "a".repeat(64).into();
            let request = parse_request(&request);
            assert!(request.validate().is_ok());
            let mut reply = serde_json::json!({
                "ok": true, "serverId": "remote-id", "cwd": "/project",
                "session": {
                    "id": "session-a", "name": "new title", "preview": "",
                    "createdAt": 1, "updatedAt": 2, "version": "b".repeat(64),
                    "metadataVersion": "a".repeat(64),
                }
            });
            let parse = |value: &serde_json::Value| {
                super::parse_remote_sessions_reply(value.to_string().as_bytes(), &request)
            };
            assert_eq!(parse(&reply).unwrap_err(), "remoteSessionsInvalidReply");
            reply["session"]["metadataVersion"] = "c".repeat(64).into();
            assert_eq!(parse(&reply).unwrap(), reply);
        }
    }

    #[test]
    fn remote_sessions_sync_legacy_launcher_is_unsupported() {
        assert_eq!(
            super::remote_sessions_transport_error(
                Some(64),
                "invalid launcher mode\n",
                "/launcher"
            ),
            "remoteSessionsUnsupported"
        );
        assert_eq!(
            super::remote_sessions_transport_error(
                Some(64),
                "missing launcher payload",
                "/launcher"
            ),
            "remoteSessionsTransport"
        );
    }

    #[test]
    fn remote_sessions_project_reply_accepts_only_bounded_positive_busy_task_counts() {
        let request = serde_json::from_value(serde_json::json!({"operation": "projects"})).unwrap();
        let mut reply = serde_json::json!({
            "ok": true,
            "serverId": "remote-id",
            "projects": [{"cwd": "/workspace", "updatedAt": 20}]
        });
        let parse = |reply: &serde_json::Value| {
            super::parse_remote_sessions_reply(reply.to_string().as_bytes(), &request)
        };
        assert_eq!(parse(&reply).unwrap(), reply);
        for count in [1, 1024] {
            reply["projects"][0]["busyTaskCount"] = count.into();
            assert_eq!(parse(&reply).unwrap(), reply);
        }
        for count in [0, 1025, -1] {
            reply["projects"][0]["busyTaskCount"] = count.into();
            assert_eq!(parse(&reply).unwrap_err(), "remoteSessionsInvalidReply");
        }
    }

    #[test]
    fn remote_sessions_reply_checks_session_identity_and_resume_path() {
        let request: super::RemoteSessionsRequest = serde_json::from_value(serde_json::json!({
            "operation": "activate", "cwd": "/workspace", "sessionId": "native-1",
            "expectedServerId": "remote-id"
        }))
        .unwrap();
        let mut reply = serde_json::json!({
            "ok": true,
            "serverId": "remote-id",
            "cwd": "/workspace",
            "resumePath": "/home/pi/native-1.jsonl",
            "session": {
                "id": "native-1", "name": "test", "preview": "",
                "createdAt": 10, "updatedAt": 20, "taskId": "t-123456", "busy": true
            }
        });
        let parse = |reply: &serde_json::Value| {
            super::parse_remote_sessions_reply(
                format!("SSH login banner\n{reply}\n").as_bytes(),
                &request,
            )
        };
        assert_eq!(parse(&reply).unwrap(), reply);

        reply["serverId"] = "other-id".into();
        assert_eq!(parse(&reply).unwrap_err(), "remoteSessionsTargetChanged");
        reply["serverId"] = "remote-id".into();
        reply["session"]["id"] = "native-2".into();
        assert_eq!(parse(&reply).unwrap_err(), "remoteSessionsInvalidReply");
        reply["session"]["id"] = "native-1".into();
        reply["resumePath"] = "relative.jsonl".into();
        assert_eq!(parse(&reply).unwrap_err(), "remoteSessionsInvalidReply");
        reply.as_object_mut().unwrap().remove("resumePath");
        assert_eq!(parse(&reply).unwrap(), reply);
        reply["session"]["taskId"] = serde_json::Value::Null;
        assert_eq!(parse(&reply).unwrap_err(), "remoteSessionsInvalidReply");
        assert_eq!(
            parse(&serde_json::json!({"ok": false, "errorCode": "sessionConflict"})).unwrap_err(),
            "sessionConflict"
        );
    }

    fn profile() -> RemotePiProfile {
        RemotePiProfile {
            id: "p1".into(),
            revision: 2,
            name: "Server".into(),
            ssh_host: "prod".into(),
            remote_cwd: Some("/srv/project with spaces".into()),
            pi_executable: None,
            launcher_path: "/opt/pi launcher".into(),
            launcher_protocol_version: 1,
            lifecycle: "attached".into(),
        }
    }

    fn model_probe_result() -> super::LauncherCapabilities {
        super::LauncherCapabilities {
            host: profile().ssh_host,
            launcher_path: profile().launcher_path,
            launcher_protocol_version: super::LAUNCHER_PROTOCOL_VERSION,
            launcher_revision: LAUNCHER_REVISION,
            status_version: LAUNCHER_STATUS_VERSION,
            capabilities: vec!["pi-models-read-v1".into()],
            supports_capability_query: true,
            error_code: None,
            error: None,
        }
    }

    #[test]
    fn model_probe_shares_inflight_and_warm_reads_without_crossing_targets() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let cache = super::ModelProbeCache(Default::default());
        let calls = AtomicUsize::new(0);
        let read = |target: &RemotePiProfile| {
            cache
                .get(target, || {
                    calls.fetch_add(1, Ordering::SeqCst);
                    Ok(model_probe_result())
                })
                .unwrap()
        };
        let start = std::sync::Barrier::new(8);
        std::thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| {
                    start.wait();
                    assert_eq!(read(&profile()).capabilities, ["pi-models-read-v1"]);
                });
            }
        });
        read(&profile());
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        read(&RemotePiProfile {
            revision: 3,
            ..profile()
        });
        read(&RemotePiProfile {
            id: "p2".into(),
            ..profile()
        });
        read(&RemotePiProfile {
            ssh_host: "other".into(),
            ..profile()
        });
        read(&RemotePiProfile {
            launcher_path: "/new".into(),
            ..profile()
        });
        assert_eq!(calls.load(Ordering::SeqCst), 5);
        cache.invalidate("prod");
        read(&profile());
        read(&RemotePiProfile {
            ssh_host: "other".into(),
            ..profile()
        });
        assert_eq!(calls.load(Ordering::SeqCst), 6);
        for revision in 4..4 + super::MAX_MODEL_PROBES as u64 {
            read(&RemotePiProfile { revision, ..profile() });
        }
        assert_eq!(cache.0.lock().unwrap().len(), super::MAX_MODEL_PROBES);
    }

    #[test]
    fn model_probe_discards_failures_expired_and_invalidated_inflight_results() {
        let cache = super::ModelProbeCache(Default::default());
        let target = profile();
        assert!(cache.get(&target, || Err("offline".into())).is_err());
        for reply in [
            super::LauncherCapabilities {
                error: Some("timeout".into()),
                ..model_probe_result()
            },
            super::LauncherCapabilities {
                supports_capability_query: false,
                ..model_probe_result()
            },
        ] {
            cache.get(&target, || Ok(reply)).unwrap();
            assert!(cache.0.lock().unwrap().is_empty());
        }
        cache
            .get(&target, || {
                cache.invalidate(&target.ssh_host);
                Ok(model_probe_result())
            })
            .unwrap();
        assert!(cache.0.lock().unwrap().is_empty());
        cache.get(&target, || Ok(model_probe_result())).unwrap();
        {
            let mut entries = cache.0.lock().unwrap();
            let entry = super::Arc::get_mut(&mut entries[0]).unwrap();
            entry.result.get_mut().unwrap().0 -= super::MODEL_PROBE_TTL;
        }
        assert!(cache.get(&target, || Err("expired".into())).is_err());
    }

    fn readiness_report(
        remote_cwd: &str,
        checks: Vec<RemoteReadinessCheck>,
    ) -> RemoteReadinessReport {
        RemoteReadinessReport {
            ok: false,
            profile_id: None,
            host: "prod".into(),
            remote_cwd: remote_cwd.into(),
            launcher_path: "/opt/pi-desktop-launcher".into(),
            pi_version: Some("pi 1.0.0".into()),
            home: Some("/home/test".into()),
            checks,
        }
    }

    fn successful_readiness_checks(workspace: RemoteReadinessCheck) -> Vec<RemoteReadinessCheck> {
        vec![
            RemoteReadinessCheck::ok(CHECK_SSH, Some("prod".into())),
            RemoteReadinessCheck::ok(CHECK_LAUNCHER, None),
            RemoteReadinessCheck::ok(CHECK_NODE, Some("v20.0.0".into())),
            workspace,
            RemoteReadinessCheck::ok(CHECK_PI, Some("pi 1.0.0".into())),
            RemoteReadinessCheck::warning(
                CHECK_PI_AUTH,
                "pi_auth_missing",
                "no saved credentials detected".into(),
            ),
        ]
    }

    #[test]
    fn readiness_only_allows_intentional_optional_skips() {
        let optional_workspace = finish_report(readiness_report(
            "",
            successful_readiness_checks(RemoteReadinessCheck::skipped(CHECK_WORKSPACE)),
        ));
        assert!(
            optional_workspace.ok,
            "an omitted browse directory and auth warning must not block saving"
        );

        let configured_workspace = finish_report(readiness_report(
            "/srv/project",
            successful_readiness_checks(RemoteReadinessCheck::ok(
                CHECK_WORKSPACE,
                Some("/srv/project".into()),
            )),
        ));
        assert!(configured_workspace.ok);

        let unexpected_workspace_skip = finish_report(readiness_report(
            "/srv/project",
            successful_readiness_checks(RemoteReadinessCheck::skipped(CHECK_WORKSPACE)),
        ));
        assert!(!unexpected_workspace_skip.ok);

        let upstream_failure = finish_report(readiness_report(
            "",
            vec![RemoteReadinessCheck::failed(
                CHECK_SSH,
                "ssh_unreachable",
                "unreachable".into(),
            )],
        ));
        assert!(!upstream_failure.ok);

        let workspace_failure = finish_report(readiness_report(
            "",
            successful_readiness_checks(RemoteReadinessCheck::failed(
                CHECK_WORKSPACE,
                "workspace_unavailable",
                "unavailable".into(),
            )),
        ));
        assert!(!workspace_failure.ok);
    }

    fn batch_repository_spec(files: &[RemoteRepositoryMutationFile]) -> Result<LaunchSpec, String> {
        ssh_repository_spec(
            &profile(),
            "/srv/work",
            "stageBatch",
            Some("/srv/work"),
            None,
            None,
            Some("reviewed-generation"),
            None,
            Some(files),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        )
    }

    fn binding(profile: &RemotePiProfile) -> ExecutionBinding {
        ExecutionBinding::Ssh {
            profile_id: profile.id.clone(),
            profile_revision: profile.revision,
            host_alias: profile.ssh_host.clone(),
            remote_cwd: profile.remote_cwd.clone().unwrap(),
            launcher_protocol_version: profile.launcher_protocol_version,
            remote_task_id: None,
            remote_task_pending: false,
            expected_server_id: None,
        }
    }

    #[test]
    fn shell_quotes_single_quotes() {
        assert_eq!(shell_quote("a'b"), "'a'\\''b'");
    }

    #[cfg(windows)]
    #[test]
    fn bounded_commands_do_not_allocate_a_windows_console() {
        let probe = r#"
Add-Type -Namespace Win32 -Name NativeMethods -MemberDefinition '[DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();'
if ([Win32.NativeMethods]::GetConsoleWindow() -eq [IntPtr]::Zero) { exit 0 }
exit 1
"#;
        let spec = LaunchSpec::new("powershell.exe")
            .arg("-NoProfile")
            .arg("-NonInteractive")
            .arg("-Command")
            .arg(probe);
        let output =
            super::run_bounded_command(&spec, std::time::Duration::from_secs(15), None, 64 * 1024)
                .unwrap();

        assert!(!output.timed_out);
        assert!(
            output.status.success(),
            "child console probe failed: stdout={}, stderr={}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr),
        );
    }

    #[test]
    fn rejects_unsafe_profile_identifiers_and_fields() {
        assert!(validate_profile_id("prod_01-west").is_ok());
        assert!(validate_profile_id("../prod").is_err());
        assert!(validate_profile_id("").is_err());

        assert!(validate_profile_fields(
            "Server",
            "prod.example",
            Some("/srv/project"),
            Some("pi"),
            "/usr/local/bin/pi-desktop-launcher",
            1,
        )
        .is_ok());
        assert!(validate_profile_fields(
            "Server",
            "-oProxyCommand=bad",
            Some("/srv/project"),
            None,
            "/usr/local/bin/pi-desktop-launcher",
            1,
        )
        .is_err());
        assert!(validate_profile_fields(
            "Server",
            "prod",
            Some("relative/project"),
            None,
            "/usr/local/bin/pi-desktop-launcher",
            1,
        )
        .is_err());
        assert!(validate_profile_fields(
            "Server",
            "prod",
            Some("/srv/project"),
            None,
            "/usr/local/bin/pi-desktop-launcher",
            2,
        )
        .is_err());
    }

    #[test]
    fn binding_requires_the_host_snapshot_but_allows_a_conversation_workspace() {
        let profile = profile();
        let binding = binding(&profile);
        assert!(validate_binding(&profile, &binding).is_ok());

        let stale = ExecutionBinding::Ssh {
            profile_id: profile.id.clone(),
            profile_revision: profile.revision - 1,
            host_alias: profile.ssh_host.clone(),
            remote_cwd: profile.remote_cwd.clone().unwrap(),
            launcher_protocol_version: profile.launcher_protocol_version,
            remote_task_id: None,
            remote_task_pending: false,
            expected_server_id: None,
        };
        assert!(validate_binding(&profile, &stale).is_err());

        let moved = ExecutionBinding::Ssh {
            profile_id: profile.id.clone(),
            profile_revision: profile.revision,
            host_alias: profile.ssh_host.clone(),
            remote_cwd: "/srv/other".into(),
            launcher_protocol_version: profile.launcher_protocol_version,
            remote_task_id: None,
            remote_task_pending: false,
            expected_server_id: None,
        };
        assert!(validate_binding(&profile, &moved).is_ok());

        let relative = ExecutionBinding::Ssh {
            profile_id: profile.id.clone(),
            profile_revision: profile.revision,
            host_alias: profile.ssh_host.clone(),
            remote_cwd: "srv/other".into(),
            launcher_protocol_version: profile.launcher_protocol_version,
            remote_task_id: None,
            remote_task_pending: false,
            expected_server_id: None,
        };
        assert!(validate_binding(&profile, &relative).is_err());
    }

    /// The checklist is only useful if each failure lands on the row whose fix
    /// text is correct, so the stderr patterns are pinned here.
    #[test]
    fn transport_failures_route_to_the_row_that_fixes_them() {
        let launcher = "/home/u/.local/bin/pi-desktop-launcher";
        let case = |stderr: &str, code: Option<i32>| {
            let (check, error_code, _) = classify_transport_failure(code, stderr, launcher);
            (check, error_code)
        };

        assert_eq!(
            case("prod: Permission denied (publickey).", Some(255)),
            (CHECK_SSH, "ssh_auth_failed")
        );
        assert_eq!(
            case("Host key verification failed.", Some(255)),
            (CHECK_SSH, "ssh_host_key")
        );
        assert_eq!(
            case("ssh: Could not resolve hostname prod", Some(255)),
            (CHECK_SSH, "ssh_host_unknown")
        );
        assert_eq!(
            case(
                "connect to host prod port 22: Connection refused",
                Some(255)
            ),
            (CHECK_SSH, "ssh_unreachable")
        );
        // node missing must not be reported as a launcher problem: both exit 127,
        // and the message names the launcher path in both cases. Verbatim dash
        // output from a host where nvm owned node.
        assert_eq!(
            case(
                "/root/.local/bin/pi-desktop-launcher: 28: exec: node: not found",
                Some(127)
            ),
            (CHECK_NODE, "node_missing")
        );
        assert_eq!(
            case(
                "sh: 1: /home/u/.local/bin/pi-desktop-launcher: not found",
                Some(127)
            ),
            (CHECK_LAUNCHER, "launcher_missing")
        );
        assert_eq!(
            case(
                "sh: 1: /home/u/.local/bin/pi-desktop-launcher: Permission denied",
                Some(126)
            ),
            (CHECK_LAUNCHER, "launcher_not_executable")
        );
        // An auth failure mentioning the launcher path stays an SSH failure.
        assert_eq!(
            case(
                "Permission denied (publickey). /home/u/.local/bin/pi-desktop-launcher",
                Some(255)
            ),
            (CHECK_SSH, "ssh_auth_failed")
        );
        assert_eq!(case("", Some(255)), (CHECK_SSH, "ssh_failed"));

        // A host enrolled before V2 rejects `--workspace` / `--attach` / the task
        // modes this way. It must not read as an SSH fault: the connection is fine
        // and the fix is a reinstall.
        assert_eq!(
            case("invalid launcher mode", Some(64)),
            (CHECK_LAUNCHER, "launcher_mode_unsupported")
        );
        // Exit 64 also carries this side's argument bugs, which are not the user's
        // to fix and must not offer a reinstall.
        assert_eq!(
            case("task_invalid_arguments", Some(64)),
            (CHECK_SSH, "ssh_failed")
        );
        // The same text without exit 64 is not the launcher's mode dispatch.
        assert_eq!(
            case("invalid launcher mode", Some(255)),
            (CHECK_SSH, "ssh_failed")
        );

        // An empty stderr still describes the exit rather than showing nothing.
        let (_, _, described) = classify_transport_failure(Some(3), "", launcher);
        assert_eq!(described, "ssh exited with 3");
    }

    #[test]
    fn launcher_error_codes_map_onto_their_rows() {
        assert_eq!(
            classify_launcher_failure(Some("workspace_missing")),
            (CHECK_WORKSPACE, "workspace_missing")
        );
        assert_eq!(
            classify_launcher_failure(Some("pi_not_found")),
            (CHECK_PI, "pi_not_found")
        );
        // Unknown codes got past the workspace check, so they are pi-side.
        assert_eq!(
            classify_launcher_failure(Some("something_new")),
            (CHECK_PI, "preflight_failed")
        );
        assert_eq!(
            classify_launcher_failure(None),
            (CHECK_PI, "preflight_failed")
        );
    }

    /// `shell_quote` wraps in single quotes, so a single quote inside the
    /// installer would survive as an escape sequence in the remote script.
    #[test]
    fn installer_script_survives_shell_quoting() {
        assert!(!LAUNCHER_INSTALLER.contains('\''));
        let quoted = shell_quote(LAUNCHER_INSTALLER);
        assert!(quoted.starts_with('\'') && quoted.ends_with('\''));
        assert!(quoted.contains("cat > \"$temporary\""));
    }

    #[test]
    fn launch_plan_contains_fixed_ssh_policy_and_opaque_payload() {
        let profile = profile();
        let binding = ExecutionBinding::Ssh {
            profile_id: "p1".into(),
            profile_revision: 2,
            host_alias: "prod".into(),
            remote_cwd: profile.remote_cwd.clone().unwrap(),
            launcher_protocol_version: 1,
            remote_task_id: None,
            remote_task_pending: false,
            expected_server_id: None,
        };
        let spec = ssh_launch_spec(&profile, &binding, Some("/remote/session path")).unwrap();
        let args = spec
            .args
            .iter()
            .map(|arg| arg.to_string_lossy().to_string())
            .collect::<Vec<_>>();
        assert!(args.contains(&"-T".into()));
        assert!(args.contains(&"BatchMode=yes".into()));
        assert!(args.contains(&"StrictHostKeyChecking=yes".into()));
        assert!(args.iter().all(|arg| !arg.contains("/remote/session path")));
        assert_reuse_shape(&args, ConnectionReuse::Dedicated);
        assert_every_ssh_option_has_a_value(&args);
    }

    #[test]
    fn terminal_plan_forces_a_tty_and_quotes_the_remote_working_directory() {
        let mut profile = profile();
        profile.remote_cwd = Some("/srv/team's workspace".into());
        let binding = ExecutionBinding::Ssh {
            profile_id: "p1".into(),
            profile_revision: 2,
            host_alias: "prod".into(),
            remote_cwd: profile.remote_cwd.clone().unwrap(),
            launcher_protocol_version: 1,
            remote_task_id: None,
            remote_task_pending: false,
            expected_server_id: None,
        };

        let args = argv(&ssh_terminal_spec(&profile, &binding).unwrap());
        assert!(args.contains(&"-tt".into()));
        assert!(args.contains(&"RequestTTY=force".into()));
        assert!(!args.contains(&"-T".into()));
        assert!(!args.contains(&"RequestTTY=no".into()));
        assert!(args.contains(&"BatchMode=yes".into()));
        assert_every_ssh_option_has_a_value(&args);
        assert_reuse_shape(&args, ConnectionReuse::Dedicated);
        assert_eq!(args[args.len() - 2], "prod");
        assert!(args
            .last()
            .unwrap()
            .contains("cd '/srv/team'\\''s workspace'"));
        assert!(args.last().unwrap().contains("exec \"$SHELL\" -l"));

        let mut drifted = profile.clone();
        drifted.revision += 1;
        assert!(ssh_terminal_spec(&drifted, &binding)
            .unwrap_err()
            .contains("changed from revision"));

        let local = ExecutionBinding::Local {
            target_id: "local".into(),
        };
        assert!(ssh_terminal_spec(&profile, &local)
            .unwrap_err()
            .contains("local execution binding"));
    }

    /// The capability query must be answerable before node is involved: it is
    /// most needed precisely when node is broken, which is when every other mode
    /// fails. So it lives in the `sh` prologue, ahead of PATH recovery.
    #[test]
    fn capability_mode_is_answered_before_node_discovery() {
        let source = LAUNCHER_SOURCE;
        let capability_branch = source
            .find("--capabilities")
            .expect("launcher must handle --capabilities");
        let node_probe = source
            .find("if ! command -v node")
            .expect("launcher must still recover node");
        assert!(
            capability_branch < node_probe,
            "--capabilities must be handled before any node discovery"
        );
        // `exec node` is what every other mode ends at; the reply must precede it.
        let exec_node = source.find("exec node").expect("launcher must exec node");
        assert!(capability_branch < exec_node);
    }

    fn detached_profile() -> RemotePiProfile {
        RemotePiProfile {
            lifecycle: "detached".into(),
            ..profile()
        }
    }

    fn argv(spec: &LaunchSpec) -> Vec<String> {
        spec.args
            .iter()
            .map(|argument| argument.to_string_lossy().to_string())
            .collect()
    }

    fn assert_every_ssh_option_has_a_value(args: &[String]) {
        for (index, argument) in args.iter().enumerate() {
            if argument == "-o" {
                let option = args.get(index + 1).expect("every -o must have an option");
                assert!(
                    !option.starts_with('-'),
                    "SSH -o was left without its option: {args:?}"
                );
            }
        }
    }

    fn assert_reuse_shape(args: &[String], expected: ConnectionReuse) {
        let has_master = args.iter().any(|argument| argument == "ControlMaster=no");
        let control_path = args
            .iter()
            .find(|argument| argument.starts_with("ControlPath="));
        match expected {
            ConnectionReuse::Dedicated => {
                assert!(
                    !has_master,
                    "dedicated spec must not join a control master: {args:?}"
                );
                assert!(
                    control_path.is_none(),
                    "dedicated spec leaked a ControlPath: {args:?}"
                );
            }
            ConnectionReuse::Shared => match ssh_reuse_options() {
                Some(_) => {
                    assert!(
                        has_master,
                        "shared spec must use the control master: {args:?}"
                    );
                    let path = control_path.expect("shared spec must include ControlPath");
                    assert!(
                        path.ends_with("%C"),
                        "control path must use the tuple hash: {path}"
                    );
                }
                None => {
                    assert!(
                        !has_master,
                        "unsupported platform must keep legacy argv: {args:?}"
                    );
                    assert!(
                        control_path.is_none(),
                        "unsupported platform must keep legacy argv: {args:?}"
                    );
                }
            },
        }
    }

    fn detached_binding(profile: &RemotePiProfile, task_id: Option<&str>) -> ExecutionBinding {
        ExecutionBinding::Ssh {
            profile_id: profile.id.clone(),
            profile_revision: profile.revision,
            host_alias: profile.ssh_host.clone(),
            remote_cwd: profile.remote_cwd.clone().unwrap(),
            launcher_protocol_version: profile.launcher_protocol_version,
            remote_task_id: task_id.map(str::to_owned),
            remote_task_pending: false,
            expected_server_id: None,
        }
    }

    #[test]
    fn image_ssh_payload_is_dedicated_scoped_and_has_no_prompt_or_task_state() {
        let mut profile = detached_profile();
        profile.pi_executable = Some("/opt/example/pi".into());
        let mut binding = detached_binding(&profile, Some("t-123456"));
        if let ExecutionBinding::Ssh {
            expected_server_id,
            remote_cwd,
            ..
        } = &mut binding
        {
            *expected_server_id = Some("account-id".into());
            *remote_cwd = "/srv/other project".into();
        }
        let spec = super::ssh_image_spec(&profile, &binding).unwrap();
        let args = argv(&spec);
        assert_reuse_shape(&args, ConnectionReuse::Dedicated);
        assert_eq!(args[args.len() - 2], "'--generate-image'");
        let data = STANDARD
            .decode(args.last().unwrap().trim_matches('\''))
            .unwrap();
        let payload: serde_json::Value = serde_json::from_slice(&data).unwrap();
        assert_eq!(
            payload,
            serde_json::json!({
                "protocolVersion": 1, "cwd": "/srv/other project",
                "expectedServerId": "account-id", "piExecutable": "/opt/example/pi",
                "resumePath": null,
            })
        );
        profile.revision += 1;
        assert!(super::ssh_image_spec(&profile, &binding).is_err());
        assert!(super::ssh_image_spec(
            &profile,
            &ExecutionBinding::Local {
                target_id: "local".into()
            }
        )
        .is_err());
    }

    #[test]
    fn image_launcher_is_bundled_and_requires_explicit_capability() {
        let source = super::bundled_launcher();
        assert!(!source.contains("__PI_DESKTOP_IMAGE_"));
        assert!(source.contains(&STANDARD.encode(crate::provider_auth::images::SOURCE)));
        assert!(source.contains("pi-image-generation-v1"));
        assert!(source.contains(&format!("\"launcherRevision\":{LAUNCHER_REVISION}")));
        let mut probe = super::LauncherCapabilities {
            host: "test".into(),
            launcher_path: "/opt/launcher".into(),
            launcher_protocol_version: 1,
            launcher_revision: LAUNCHER_REVISION,
            status_version: 1,
            capabilities: vec!["pi-models-types-v1".into()],
            supports_capability_query: true,
            error_code: None,
            error: None,
        };
        assert_eq!(
            super::require_image_capability(&probe, false),
            Err("launcherUpgrade")
        );
        probe.capabilities.push("pi-image-generation-v1".into());
        assert_eq!(super::require_image_capability(&probe, false), Ok(()));
        assert_eq!(
            super::require_image_capability(&probe, true),
            Err("launcherUpgrade")
        );
        probe.capabilities.push("pi-image-catalog-v1".into());
        assert_eq!(super::require_image_capability(&probe, true), Ok(()));
        probe.error_code = Some("timeout".into());
        assert_eq!(
            super::require_image_capability(&probe, true),
            Err("remoteUnavailable")
        );
    }

    #[test]
    fn remote_sessions_guard_process_and_task_operations_with_server_identity() {
        fn on_server(mut binding: ExecutionBinding) -> ExecutionBinding {
            if let ExecutionBinding::Ssh {
                expected_server_id, ..
            } = &mut binding
            {
                *expected_server_id = Some("account-id".into());
            }
            binding
        }

        let attached = profile();
        let launch = ssh_launch_spec(&attached, &on_server(binding(&attached)), None).unwrap();
        let detached = detached_profile();
        let detached_binding = on_server(detached_binding(&detached, Some("t-123456")));
        let start =
            ssh_start_detached_spec(&detached, &detached_binding, Some("/native.jsonl")).unwrap();
        let attach = ssh_attach_spec(&detached, &detached_binding, Some(42), true).unwrap();
        for (spec, mode) in [
            (launch, "'--run-session'"),
            (start, "'--start-detached-session'"),
            (attach, "'--attach-session'"),
        ] {
            let args = argv(&spec);
            assert_eq!(args[args.len() - 2], mode);
            let bytes = STANDARD
                .decode(args.last().unwrap().trim_matches('\''))
                .unwrap();
            let payload: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(payload["expectedServerId"], "account-id");
        }
        for mode in [
            RemoteTaskMode::Status,
            RemoteTaskMode::Stop,
            RemoteTaskMode::Send,
        ] {
            let spec = super::ssh_task_spec_on_server(
                &detached,
                mode,
                Some("t-123456"),
                Some("account-id"),
            )
            .unwrap();
            let args = argv(&spec);
            assert_eq!(&args[args.len() - 2..], &["'t-123456'", "'account-id'"]);
        }
        assert!(super::ssh_task_spec_on_server(
            &detached,
            RemoteTaskMode::Send,
            Some("t-123456"),
            Some("../other"),
        )
        .is_err());
    }

    #[test]
    fn remote_sessions_native_pin_uses_required_launcher_modes() {
        let server_id = "b473b1a6-3789-481b-989e-921b30a2698a";
        let session_id = "native_session-2";
        let pin = |mut binding: ExecutionBinding| {
            if let ExecutionBinding::Ssh {
                expected_server_id, ..
            } = &mut binding
            {
                *expected_server_id = Some(server_id.into());
            }
            binding
        };
        let attached = profile();
        let attached_binding = pin(binding(&attached));
        let detached = detached_profile();
        let guarded_task = pin(detached_binding(&detached, Some("t-123456")));
        let path = Some("/remote/transcripts/native_session-2.jsonl");

        let run = super::ssh_launch_spec_for_native_session(
            &attached,
            &attached_binding,
            path,
            Some(session_id),
        )
        .unwrap();
        let start = super::ssh_start_detached_spec_with_questionnaire(
            &detached,
            &guarded_task,
            path,
            false,
            Some(session_id),
        )
        .unwrap();
        let attach = super::ssh_attach_spec_for_native_session(
            &detached,
            &guarded_task,
            Some(42),
            true,
            Some(session_id),
        )
        .unwrap();
        for (spec, mode) in [
            (run, "'--run-native-session'"),
            (start, "'--start-detached-native-session'"),
            (attach, "'--attach-native-session'"),
        ] {
            let args = argv(&spec);
            assert_eq!(args[args.len() - 2], mode);
            let bytes = STANDARD
                .decode(args.last().unwrap().trim_matches('\''))
                .unwrap();
            let payload: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(payload["expectedServerId"], server_id);
            assert_eq!(payload["expectedNativeSessionId"], session_id);
            if mode == "'--attach-native-session'" {
                assert!(payload.get("resumePath").is_none());
                assert_eq!(payload["remoteTaskId"], "t-123456");
                assert_eq!(payload["after"], 42);
            }
        }

        assert!(super::ssh_launch_spec_for_native_session(
            &attached,
            &binding(&attached),
            path,
            Some(session_id),
        )
        .is_err());
        assert!(super::ssh_launch_spec_for_native_session(
            &attached,
            &attached_binding,
            None,
            Some(session_id),
        )
        .is_err());
        assert!(super::ssh_start_detached_spec_with_questionnaire(
            &detached,
            &guarded_task,
            None,
            false,
            Some(session_id),
        )
        .is_err());
        assert!(super::ssh_attach_spec_for_native_session(
            &detached,
            &guarded_task,
            None,
            true,
            Some("../other"),
        )
        .is_err());
        assert!(super::validate_native_session_pin(None, Some(session_id)).is_err());
        assert!(
            super::validate_native_session_pin(Some(server_id), Some(&"a".repeat(129))).is_err()
        );

        let legacy = ssh_attach_spec(&detached, &guarded_task, None, true).unwrap();
        let args = argv(&legacy);
        assert_eq!(args[args.len() - 2], "'--attach-session'");
        let json = STANDARD
            .decode(args.last().unwrap().trim_matches('\''))
            .unwrap();
        let payload: serde_json::Value = serde_json::from_slice(&json).unwrap();
        assert!(payload.get("expectedNativeSessionId").is_none());
    }

    #[test]
    fn remote_task_control_wires_only_valid_controller_arguments() {
        use super::{RemoteTaskControlOperation, RemoteTaskControlRequest};
        let profile = detached_profile();
        let server = "e1de9e1a-4055-4dc4-b48b-13f8d28a1e0f";
        let controller = "3de35724-972e-47ac-8c95-caa6f6f0f834";
        let task_id = "t-123456";
        let request = RemoteTaskControlRequest {
            protocol_version: super::LAUNCHER_PROTOCOL_VERSION,
            expected_server_id: server,
            remote_task_id: task_id,
            controller_id: controller,
            operation: RemoteTaskControlOperation::Renew,
        };
        let spec = super::task_control_spec(&profile, &request).unwrap();
        let args = argv(&spec);
        assert_eq!(args[args.len() - 2], "'--control'");
        let bytes = STANDARD
            .decode(args.last().unwrap().trim_matches('\''))
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&bytes).unwrap(),
            serde_json::json!({
                "protocolVersion": 1,
                "expectedServerId": server,
                "remoteTaskId": task_id,
                "controllerId": controller,
                "operation": "renew"
            })
        );
        for mode in [RemoteTaskMode::Send, RemoteTaskMode::Stop] {
            let spec = super::ssh_task_spec_with_controller(
                &profile,
                mode,
                Some(task_id),
                Some(server),
                Some(controller),
            )
            .unwrap();
            let args = argv(&spec);
            assert_eq!(
                &args[args.len() - 3..],
                &[
                    format!("'{task_id}'"),
                    format!("'{server}'"),
                    format!("'{controller}'"),
                ]
            );
            assert!(super::ssh_task_spec_with_controller(
                &profile,
                mode,
                Some(task_id),
                None,
                Some(controller),
            )
            .is_err());
        }
        assert!(super::ssh_task_spec_with_controller(
            &profile,
            RemoteTaskMode::Send,
            Some(task_id),
            Some(server),
            Some("not-a-uuid"),
        )
        .is_err());
        assert!(super::ssh_task_spec_with_controller(
            &profile,
            RemoteTaskMode::Status,
            Some(task_id),
            Some(server),
            Some(controller),
        )
        .is_err());
    }

    #[test]
    fn remote_task_control_replies_bound_lease_duration_and_do_not_echo_controller_ids() {
        let parse = super::parse_task_control_reply;
        let vacant = parse(
            br#"{"ok":true,"owned":false,"occupied":false,"expiresAt":null,"remainingMs":0}"#,
        )
        .unwrap();
        assert!(!vacant.owned);
        let owner = parse(
            br#"{"ok":true,"owned":true,"occupied":true,"expiresAt":260000,"remainingMs":45000}"#,
        )
        .unwrap();
        assert!(owner.owned);
        assert_eq!(owner.remaining_ms, 45000);
        for reply in [
            br#"{"ok":true,"owned":true,"occupied":false,"expiresAt":null,"remainingMs":0}"#.as_slice(),
            br#"{"ok":true,"owned":false,"occupied":true,"expiresAt":null,"remainingMs":10}"#,
            br#"{"ok":true,"owned":true,"occupied":true,"expiresAt":260000,"remainingMs":45001}"#,
            br#"{"ok":true,"owned":true,"occupied":true,"expiresAt":260000,"remainingMs":45000,"controllerId":"secret"}"#,
        ] {
            assert!(parse(reply).is_err());
        }
        assert_eq!(
            parse(br#"{"ok":false,"errorCode":"serverIdentityChanged"}"#)
                .err()
                .as_deref(),
            Some("serverIdentityChanged")
        );
    }

    /// The same pattern the launcher enforces. Both ends check it: the desktop so a
    /// malformed id never reaches a host, the launcher so it never trusts one.
    #[test]
    fn remote_task_ids_match_the_launcher_pattern() {
        for accepted in ["task-0001", "t0000000", "abcdefgh-0123", &"a".repeat(64)] {
            assert!(validate_remote_task_id(accepted).is_ok(), "{accepted}");
        }
        for rejected in [
            "short7",
            "Task-0001",
            "-leading",
            "task_0001",
            "task 0001",
            &"a".repeat(65),
        ] {
            assert!(validate_remote_task_id(rejected).is_err(), "{rejected}");
        }
    }

    #[test]
    fn legacy_attached_bindings_cannot_carry_a_task_id() {
        let detached = detached_profile();
        assert!(
            validate_binding(&detached, &detached_binding(&detached, Some("task-0001"))).is_ok()
        );
        assert!(validate_binding(&detached, &detached_binding(&detached, None)).is_err());
        assert!(validate_binding(&detached, &detached_binding(&detached, Some("BAD"))).is_err());

        let attached = profile();
        assert!(validate_binding(&attached, &binding(&attached)).is_ok());
        assert!(
            validate_binding(&attached, &detached_binding(&attached, Some("task-0001"))).is_err()
        );
    }

    #[test]
    fn attached_profile_can_reattach_guarded_existing_task_without_minting_one() {
        let profile = profile();
        let task_id = "task-0001";
        let server_id = "e1de9e1a-4055-4dc4-b48b-13f8d28a1e0f";
        let controller = "3de35724-972e-47ac-8c95-caa6f6f0f834";
        let make_binding = |guard: &str, pending| {
            let mut binding = detached_binding(&profile, Some(task_id));
            if let ExecutionBinding::Ssh {
                expected_server_id,
                remote_task_pending,
                ..
            } = &mut binding
            {
                *expected_server_id = Some(guard.into());
                *remote_task_pending = pending;
            }
            binding
        };

        let binding = make_binding(server_id, false);
        let attach = ssh_attach_spec(&profile, &binding, None, true).unwrap();
        let args = argv(&attach);
        assert_eq!(args[args.len() - 2], "'--attach-session'");
        assert!(ssh_launch_spec(&profile, &binding, None).is_err());
        assert!(ssh_start_detached_spec(&profile, &binding, None).is_err());
        assert!(ssh_attach_spec(&profile, &make_binding(server_id, true), None, true).is_err());
        assert!(ssh_attach_spec(&profile, &make_binding("other", false), None, true).is_err());
        assert!(
            super::validate_task_profile_revision(&profile, Some(profile.revision + 1)).is_err()
        );

        assert!(super::task_control_spec(
            &profile,
            &super::RemoteTaskControlRequest {
                protocol_version: super::LAUNCHER_PROTOCOL_VERSION,
                expected_server_id: server_id,
                remote_task_id: task_id,
                controller_id: controller,
                operation: super::RemoteTaskControlOperation::Inspect,
            }
        )
        .is_ok());

        let send = |identity, controller, line| {
            super::validate_task_send_transport(&profile, identity, controller, line)
        };
        assert!(send(Some(server_id), None, r#"{"type":"get_state"}"#).is_ok());
        assert!(send(Some(server_id), Some(controller), r#"{"type":"prompt"}"#).is_ok());
        assert_eq!(
            send(Some(server_id), None, r#"{"type":"prompt"}"#).unwrap_err(),
            "taskControlRequired"
        );
        assert!(send(None, None, r#"{"type":"get_state"}"#).is_err());
    }

    /// `--run` holds a channel open for Pi's stdio. A supervised task uses attach.
    #[test]
    fn the_two_lifecycles_cannot_borrow_each_other_s_launch_path() {
        let detached = detached_profile();
        let attached = profile();
        assert!(ssh_launch_spec(
            &detached,
            &detached_binding(&detached, Some("task-0001")),
            None
        )
        .is_err());
        assert!(ssh_start_detached_spec(&attached, &binding(&attached), None).is_err());
    }

    #[test]
    fn detached_start_carries_the_task_id_inside_the_payload_not_the_argv() {
        let profile = detached_profile();
        let binding = detached_binding(&profile, Some("task-0001"));
        let spec =
            ssh_start_detached_spec(&profile, &binding, Some("/remote/session path")).unwrap();
        let args = argv(&spec);
        assert_eq!(args[args.len() - 2], "'--start-detached'");
        // The id travels base64-encoded with the rest of the payload; the argv shows
        // one opaque token, so a remote path can never be read as a shell word.
        let encoded = args.last().cloned().unwrap();
        assert!(!encoded.contains("task-0001"));
        let decoded = STANDARD.decode(encoded.trim_matches('\'')).unwrap();
        let payload: serde_json::Value = serde_json::from_slice(&decoded).unwrap();
        assert_eq!(payload["remoteTaskId"], "task-0001");
        assert_eq!(payload["cwd"], profile.remote_cwd.clone().unwrap());
        assert_eq!(payload["resumePath"], "/remote/session path");
        assert!(args.contains(&"ServerAliveInterval=15".to_owned()));
        assert_reuse_shape(&args, ConnectionReuse::Dedicated);
        assert_every_ssh_option_has_a_value(&args);
    }

    /// `--status`/`--stop`/`--send` take the id as itself. Encoding an id already
    /// constrained to `[a-z0-9-]` would only hide a malformed one.
    #[test]
    fn task_modes_pass_the_id_unencoded_and_refuse_the_wrong_arity() {
        let profile = detached_profile();
        let status = ssh_task_spec(&profile, RemoteTaskMode::Status, Some("task-0001")).unwrap();
        let status_args = argv(&status);
        assert_eq!(status_args.last().map(String::as_str), Some("'task-0001'"));
        assert_reuse_shape(&status_args, ConnectionReuse::Shared);
        assert_every_ssh_option_has_a_value(&status_args);
        // --status with no id lists every task; the other two require one.
        assert!(ssh_task_spec(&profile, RemoteTaskMode::Status, None).is_ok());
        assert!(ssh_task_spec(&profile, RemoteTaskMode::Stop, None).is_err());
        assert!(ssh_task_spec(&profile, RemoteTaskMode::Send, None).is_err());
        assert!(ssh_task_spec(&profile, RemoteTaskMode::Reap, Some("task-0001")).is_err());
        assert!(ssh_task_spec(&profile, RemoteTaskMode::Stop, Some("Bad Id")).is_err());
        for mode in [RemoteTaskMode::Status, RemoteTaskMode::Reap] {
            let spec = ssh_task_spec(&profile, mode, None).unwrap();
            assert!(
                argv(&spec).contains(&"ServerAliveInterval=15".to_owned()),
                "{mode:?}"
            );
        }
    }

    /// The shipped launcher and this build's capability names must not drift: the
    /// source is embedded with `include_str!`, so the assertion is against the exact
    /// bytes that get installed.
    #[test]
    fn the_embedded_launcher_advertises_and_implements_every_task_mode() {
        assert!(LAUNCHER_SOURCE.contains("detached-tasks-v1"));
        assert!(LAUNCHER_SOURCE.contains("attach-v1"));
        for mode in [
            "--start-detached",
            "--supervise",
            "--status",
            "--stop",
            "--send",
            "--reap",
            "--attach",
        ] {
            assert!(LAUNCHER_SOURCE.contains(mode), "{mode}");
        }
        // --supervise is internal: it must not be advertised as a capability.
        assert!(!LAUNCHER_SOURCE.contains("supervise-v1"));
    }

    /// The binding crosses the IPC boundary as JSON the *frontend* writes, so it has to be
    /// asserted against that JSON verbatim. Every other test here builds
    /// `ExecutionBinding::Ssh { .. }` in Rust, which exercises the struct and not the
    /// contract — and that gap is exactly how `rename_all` came to rename the variants
    /// while the fields stayed snake_case, breaking `chat_session_save` and `pi_start` for
    /// every remote conversation while the suite stayed green.
    #[test]
    fn the_wire_shape_is_what_the_frontend_actually_sends() {
        // Verbatim from ExecutionTargetPicker.tsx, including the field order.
        let attached = r#"{"kind":"ssh","profileId":"remote-18d0a0eaf11dcf48","profileRevision":1,"hostAlias":"yuyun","remoteCwd":"/root/turb-gpt-free-register","launcherProtocolVersion":1}"#;
        let parsed: ExecutionBinding =
            serde_json::from_str(attached).expect("frontend ssh binding");
        assert_eq!(
            parsed,
            ExecutionBinding::Ssh {
                profile_id: "remote-18d0a0eaf11dcf48".into(),
                profile_revision: 1,
                host_alias: "yuyun".into(),
                remote_cwd: "/root/turb-gpt-free-register".into(),
                launcher_protocol_version: 1,
                remote_task_id: None,
                remote_task_pending: false,
                expected_server_id: None,
            }
        );

        // A detached profile adds the task id; an explicit `null` must read the same as
        // absent, because `prepareRemoteBinding` writes null to clear one.
        for json in [
            r#"{"kind":"ssh","profileId":"p1","profileRevision":2,"hostAlias":"h","remoteCwd":"/srv","launcherProtocolVersion":1,"remoteTaskId":"t-000100ab"}"#,
            r#"{"kind":"ssh","profileId":"p1","profileRevision":2,"hostAlias":"h","remoteCwd":"/srv","launcherProtocolVersion":1,"remoteTaskId":null}"#,
        ] {
            let value: ExecutionBinding = serde_json::from_str(json).expect(json);
            let ExecutionBinding::Ssh { profile_id, .. } = &value else {
                panic!("expected ssh");
            };
            assert_eq!(profile_id, "p1");
        }

        // Local, as `pi-process.ts` and `local_execution_binding()` both spell it.
        assert_eq!(
            serde_json::from_str::<ExecutionBinding>(r#"{"kind":"local","targetId":"local"}"#)
                .expect("frontend local binding"),
            ExecutionBinding::Local {
                target_id: "local".into()
            }
        );

        // And the write direction, because this is what lands in sqlite and what the
        // frontend reads back out of `chat_sessions_list`. Snake_case here would make
        // every persisted remote session load as `undefined` on the TS side.
        let serialized = serde_json::to_string(&ExecutionBinding::Ssh {
            profile_id: "p1".into(),
            profile_revision: 2,
            host_alias: "h".into(),
            remote_cwd: "/srv".into(),
            launcher_protocol_version: 1,
            remote_task_id: None,
            remote_task_pending: false,
            expected_server_id: None,
        })
        .unwrap();
        assert!(serialized.contains("\"profileId\":\"p1\""), "{serialized}");
        assert!(!serialized.contains("profile_id"), "{serialized}");
        // Absent rather than null, so a reader cannot mistake "no task" for "some task".
        assert!(!serialized.contains("remoteTaskId"), "{serialized}");
        assert_eq!(
            serde_json::from_str::<ExecutionBinding>(&serialized).unwrap(),
            ExecutionBinding::Ssh {
                profile_id: "p1".into(),
                profile_revision: 2,
                host_alias: "h".into(),
                remote_cwd: "/srv".into(),
                launcher_protocol_version: 1,
                remote_task_id: None,
                remote_task_pending: false,
                expected_server_id: None,
            }
        );
    }

    /// The `--capabilities` reply is a hand-written string in the `sh` preamble, so the
    /// versions it reports can drift from both this build's constants and the node-side
    /// STATUS_VERSION further down the same file. Every drift is silent and dangerous:
    /// a stale `launcherRevision` makes an upgraded host look old and reinstall forever,
    /// and a stale `statusVersion` makes an unsafe overwrite look safe. Asserted against
    /// the exact bytes that get installed.
    #[test]
    fn the_shell_preamble_reports_the_node_side_versions() {
        assert!(
            LAUNCHER_SOURCE.contains(&format!("\"launcherRevision\":{LAUNCHER_REVISION}")),
            "sh preamble does not report launcherRevision {LAUNCHER_REVISION}"
        );
        assert!(
            LAUNCHER_SOURCE.contains(&format!("\"statusVersion\":{LAUNCHER_STATUS_VERSION}")),
            "sh preamble does not report statusVersion {LAUNCHER_STATUS_VERSION}"
        );
        // The node half is the authority on what the state files actually contain, so
        // the preamble is only correct if it agrees with this line.
        assert!(
            LAUNCHER_SOURCE.contains(&format!(
                "const STATUS_VERSION = {LAUNCHER_STATUS_VERSION};"
            )),
            "node STATUS_VERSION is not {LAUNCHER_STATUS_VERSION}"
        );
    }

    /// The gate, as a table. Written out because every wrong cell has a concrete cost:
    /// a spurious upgrade strands tasks, a spurious downgrade breaks another desktop,
    /// and a spurious "already current" leaves a dead mode dead.
    #[test]
    fn the_upgrade_gate_only_replaces_a_launcher_when_that_is_safe() {
        let current = LAUNCHER_REVISION;
        let status = LAUNCHER_STATUS_VERSION;
        let newer = current + 1;
        let other_status = status + 1;

        // Same revision: never touch the host, whatever else is true.
        assert_eq!(
            decide_upgrade(true, current, status, true, None),
            UpgradeDecision::AlreadyCurrent
        );
        assert_eq!(
            decide_upgrade(true, current, status, true, Some(9)),
            UpgradeDecision::AlreadyCurrent
        );

        // The case this feature exists for: a host enrolled before revisions, which
        // reports 0. It must upgrade — skipping it would leave every pre-V2 host in the
        // fleet running dead modes forever, which is the whole bug. Its capability list
        // has no task support, so nothing can be stranded and no count is needed.
        assert_eq!(
            decide_upgrade(true, 0, 0, false, None),
            UpgradeDecision::Upgrade
        );
        // Same host, but too old to answer the query at all (exit 64). Still ours, still
        // upgraded, and notably *not* read as current just because both revisions are 0.
        assert_eq!(
            decide_upgrade(false, 0, 0, false, None),
            UpgradeDecision::Upgrade
        );

        // A host some newer desktop already upgraded. Overwriting would take working
        // features away from that desktop, so this is never automatic.
        assert_eq!(
            decide_upgrade(true, newer, status, true, Some(0)),
            UpgradeDecision::RemoteIsNewer
        );
        // Newer wins over everything, including an unreadable task list.
        assert_eq!(
            decide_upgrade(true, newer, other_status, true, None),
            UpgradeDecision::RemoteIsNewer
        );

        // The rest only becomes reachable once revisions advance past 1, so it is
        // asserted against a hypothetical future pair rather than `current - 1`.
        // Behind with the same state format is safe even with tasks running, because
        // this build reads exactly the status.json they already wrote.
        assert_eq!(
            decide_upgrade(true, current, status, true, Some(3)),
            UpgradeDecision::AlreadyCurrent,
            "sanity: current means current"
        );

        // Behind, state format would change, host supports tasks. Empty is fine;
        // anything else waits — including a count that could not be established,
        // because one unparseable status file aborts the whole listing, so "cannot
        // count" is evidence of the problem rather than of an idle host.
        for (live, want) in [
            (Some(0), UpgradeDecision::Upgrade),
            (Some(1), UpgradeDecision::BlockedByLiveTasks),
            (None, UpgradeDecision::BlockedByLiveTasks),
        ] {
            assert_eq!(
                decide_upgrade(true, 0, other_status, true, live),
                want,
                "live={live:?}"
            );
        }
        // Same, but the host cannot have tasks at all: never blocked on a count it
        // could never answer.
        assert_eq!(
            decide_upgrade(true, 0, other_status, false, None),
            UpgradeDecision::Upgrade
        );
    }

    /// Attach is the long-lived channel, so it has to carry the same liveness probe as
    /// `--run`: without it a partition leaves the local ssh blocked on a socket that
    /// will never answer, and the UI stays "running" with no exit event.
    #[test]
    fn attach_carries_the_cursor_in_its_payload_and_the_liveness_probe_in_its_argv() {
        let profile = detached_profile();
        let binding = detached_binding(&profile, Some("task-0001"));
        let spec = ssh_attach_spec(&profile, &binding, Some(41), true).unwrap();
        let args = argv(&spec);
        assert_eq!(args[args.len() - 2], "'--attach'");
        assert!(args.contains(&"ServerAliveInterval=15".to_owned()));
        assert!(args.contains(&"ServerAliveCountMax=3".to_owned()));
        let decoded = STANDARD
            .decode(args.last().unwrap().trim_matches('\''))
            .unwrap();
        let payload: serde_json::Value = serde_json::from_slice(&decoded).unwrap();
        assert_eq!(payload["remoteTaskId"], "task-0001");
        assert_eq!(payload["after"], 41);
        assert_eq!(payload["follow"], true);
        // Addresses a task rather than describing a launch, so none of the run
        // payload's fields belong here.
        for absent in ["cwd", "piExecutable", "resumePath"] {
            assert!(payload.get(absent).is_none(), "{absent}");
        }
        // A fresh attach starts from the oldest retained record.
        let fresh = ssh_attach_spec(&profile, &binding, None, false).unwrap();
        let fresh_payload: serde_json::Value = serde_json::from_slice(
            &STANDARD
                .decode(argv(&fresh).last().unwrap().trim_matches('\''))
                .unwrap(),
        )
        .unwrap();
        assert_eq!(fresh_payload["after"], serde_json::Value::Null);
        assert_eq!(fresh_payload["follow"], false);
        assert_reuse_shape(&args, ConnectionReuse::Dedicated);
        assert_every_ssh_option_has_a_value(&args);
    }

    /// Connection reuse exists on the platforms whose OpenSSH implements it, and nowhere
    /// else. Win32-OpenSSH has no multiplexing, so a Windows build must keep dialing per
    /// call — pinned here so the platform policy cannot drift silently.
    #[test]
    fn the_control_socket_exists_exactly_where_multiplexing_does() {
        assert_eq!(ssh_reuse_options().is_some(), !cfg!(windows));
        let Some(options) = ssh_reuse_options() else {
            return;
        };
        // `ControlMaster=no` is load-bearing, not decoration: a client that promoted
        // itself to master would inherit the pipes `run_bounded_command` waits on for
        // EOF, and every bounded call would then block for the whole persist window.
        assert_eq!(options[0], "-o");
        assert_eq!(options[1], "ControlMaster=no");
        assert_eq!(options[2], "-o");
        let path = options[3]
            .strip_prefix("ControlPath=")
            .expect("the fourth option must be the control path");
        // `%C` is OpenSSH's hash of the connection tuple: one socket per
        // (local host, remote host, port, remote user), and no name in a filename.
        assert!(path.ends_with("%C"), "{path}");
        assert!(path.len() <= super::MAX_CONTROL_PATH_BYTES, "{path}");
    }

    /// The one rule that must never bend: short launcher calls share a connection, and
    /// the channels that carry pi's stdio or a PTY never do. Getting this backwards would
    /// tie a running agent's fate to a folder listing.
    #[test]
    fn shared_launcher_calls_reuse_a_connection_and_long_lived_channels_never_do() {
        let profile = profile();
        let detached = detached_profile();
        let shared = [
            argv(&ssh_workspace_spec(&profile, "list", "/srv", None, None, None).unwrap()),
            argv(&ssh_management_spec(&profile)),
            argv(&ssh_capabilities_spec(
                &profile.ssh_host,
                &profile.launcher_path,
            )),
            argv(&ssh_provider_sync_spec(&profile)),
            argv(&ssh_task_spec(&detached, RemoteTaskMode::Reap, None).unwrap()),
        ];
        for args in &shared {
            assert_reuse_shape(args, ConnectionReuse::Shared);
            assert_every_ssh_option_has_a_value(args);
            // Reuse is additive: it must not displace the base connection policy.
            assert!(args.contains(&"BatchMode=yes".to_owned()), "{args:?}");
            assert!(
                args.contains(&"StrictHostKeyChecking=yes".to_owned()),
                "{args:?}"
            );
            assert!(
                args.contains(&"ServerAliveInterval=15".to_owned()),
                "{args:?}"
            );
        }

        let dedicated = [
            argv(&ssh_launch_spec(&profile, &binding(&profile), None).unwrap()),
            argv(&ssh_terminal_spec(&profile, &binding(&profile)).unwrap()),
            argv(
                &ssh_attach_spec(
                    &detached,
                    &detached_binding(&detached, Some("task-0001")),
                    None,
                    false,
                )
                .unwrap(),
            ),
            argv(
                &ssh_start_detached_spec(
                    &detached,
                    &detached_binding(&detached, Some("task-0001")),
                    None,
                )
                .unwrap(),
            ),
        ];
        for args in &dedicated {
            assert_reuse_shape(args, ConnectionReuse::Dedicated);
            assert_every_ssh_option_has_a_value(args);
        }
    }

    /// The management transport puts only the stored host, stored launcher path, and fixed
    /// `--manage` mode in argv. Target and operation data travel through bounded stdin.
    #[test]
    fn management_ssh_spec_exposes_only_the_stored_launcher_manage_mode() {
        let profile = profile();
        let spec = ssh_management_spec(&profile);
        assert_eq!(spec.program.to_string_lossy(), "ssh");
        assert_eq!(
            argv(&spec),
            [
                "-T",
                "-o",
                "BatchMode=yes",
                "-o",
                "StrictHostKeyChecking=yes",
                "-o",
                "KbdInteractiveAuthentication=no",
                "-o",
                "PasswordAuthentication=no",
                "-o",
                "NumberOfPasswordPrompts=0",
                "-o",
                "ForwardAgent=no",
                "-o",
                "ForwardX11=no",
                "-o",
                "ClearAllForwardings=yes",
                "-o",
                "PermitLocalCommand=no",
                "-o",
                "RemoteCommand=none",
                "-o",
                "EscapeChar=none",
                "-o",
                "ConnectTimeout=15",
                "-o",
                "ServerAliveInterval=15",
                "-o",
                "ServerAliveCountMax=3",
                "-o",
                "RequestTTY=no",
                "prod",
                "'/opt/pi launcher'",
                "--manage",
            ]
        );
    }

    /// Workspace browsing is profile-scoped and lifecycle-agnostic: an attached
    /// profile browses the same host the same way. Only the operation, the path and
    /// the encoding are constrained.
    #[test]
    fn workspace_requests_are_constrained_and_travel_base64_encoded() {
        let profile = profile();
        let spec = ssh_workspace_spec(
            &profile,
            "read",
            "/srv/project with spaces/a.txt",
            Some("base64"),
            None,
            None,
        )
        .unwrap();
        let args = argv(&spec);
        assert_eq!(args[args.len() - 2].trim_matches('\''), "--workspace");
        assert!(args.contains(&"ServerAliveInterval=15".to_owned()));
        // One opaque token: a remote path with a space or a quote can never be read
        // as a shell word.
        let encoded = args.last().cloned().unwrap();
        assert!(!encoded.contains("a.txt"));
        let payload: serde_json::Value =
            serde_json::from_slice(&STANDARD.decode(encoded.trim_matches('\'')).unwrap()).unwrap();
        assert_eq!(payload["operation"], "read");
        assert_eq!(payload["path"], "/srv/project with spaces/a.txt");
        assert_eq!(payload["encoding"], "base64");
        assert_eq!(payload["protocolVersion"], 1);

        // Omitted encoding stays omitted rather than defaulting on the wire: the
        // launcher owns that default, so only one side gets to choose it.
        let listing = ssh_workspace_spec(&profile, "list", "/srv", None, None, None).unwrap();
        let listed: serde_json::Value = serde_json::from_slice(
            &STANDARD
                .decode(argv(&listing).last().unwrap().trim_matches('\''))
                .unwrap(),
        )
        .unwrap();
        assert!(listed.get("encoding").is_none());

        for (operation, path, encoding) in [
            ("chmod", "/srv", None),
            ("list", "relative", None),
            ("read", "/srv/a.txt", Some("hex")),
            ("stat", "/srv/evil", None),
        ] {
            assert!(
                ssh_workspace_spec(&profile, operation, path, encoding, None, None).is_err(),
                "{operation} {path}"
            );
        }
    }
    /// The three states of `expectedHash` are distinct and the launcher acts
    /// differently on each, so the wire has to preserve all three: absent means the
    /// caller has not decided (refused), explicit null asserts the path is free, and a
    /// token is If-Match.
    #[test]
    fn a_write_preserves_all_three_expected_hash_states() {
        let profile = profile();
        let decode = |spec: &LaunchSpec| -> serde_json::Value {
            serde_json::from_slice(
                &STANDARD
                    .decode(argv(spec).last().unwrap().trim_matches('\''))
                    .unwrap(),
            )
            .unwrap()
        };
        let token = format!("sha256-{}", "a".repeat(64));

        let absent = decode(
            &ssh_workspace_spec(&profile, "write", "/srv/a.txt", Some("utf8"), None, None).unwrap(),
        );
        assert!(absent.get("expectedHash").is_none());

        let free = decode(
            &ssh_workspace_spec(
                &profile,
                "write",
                "/srv/a.txt",
                Some("utf8"),
                None,
                Some(None),
            )
            .unwrap(),
        );
        assert_eq!(free["expectedHash"], serde_json::Value::Null);

        let matched = decode(
            &ssh_workspace_spec(
                &profile,
                "write",
                "/srv/a.txt",
                Some("utf8"),
                None,
                Some(Some(&token)),
            )
            .unwrap(),
        );
        assert_eq!(matched["expectedHash"], token);
        assert_eq!(matched["operation"], "write");
    }

    /// A malformed hash is a caller bug, and letting one through would surface as a
    /// mysterious mismatch from the far end instead of an error at the boundary.
    #[test]
    fn a_malformed_hash_or_a_stray_destination_is_refused_locally() {
        let profile = profile();
        for hash in [
            "deadbeef",
            "sha256-",
            &format!("sha256-{}", "A".repeat(64)),
            &format!("sha256-{}", "a".repeat(63)),
        ] {
            assert!(
                ssh_workspace_spec(
                    &profile,
                    "write",
                    "/srv/a.txt",
                    None,
                    None,
                    Some(Some(hash))
                )
                .is_err(),
                "{hash}"
            );
        }
        // `to` belongs to rename and to nothing else.
        assert!(ssh_workspace_spec(&profile, "rename", "/srv/a.txt", None, None, None).is_err());
        assert!(ssh_workspace_spec(
            &profile,
            "write",
            "/srv/a.txt",
            None,
            Some("/srv/b.txt"),
            None
        )
        .is_err());
        assert!(ssh_workspace_spec(
            &profile,
            "rename",
            "/srv/a.txt",
            None,
            Some("relative"),
            None
        )
        .is_err());
        let renamed = ssh_workspace_spec(
            &profile,
            "rename",
            "/srv/a.txt",
            None,
            Some("/srv/b.txt"),
            None,
        )
        .unwrap();
        let payload: serde_json::Value = serde_json::from_slice(
            &STANDARD
                .decode(argv(&renamed).last().unwrap().trim_matches('\''))
                .unwrap(),
        )
        .unwrap();
        assert_eq!(payload["to"], "/srv/b.txt");
    }
    #[test]
    fn only_a_detached_binding_can_be_attached() {
        let attached = profile();
        assert!(ssh_attach_spec(&attached, &binding(&attached), None, true).is_err());
        let detached = detached_profile();
        assert!(
            ssh_attach_spec(&detached, &detached_binding(&detached, None), None, true).is_err()
        );
        assert!(ssh_attach_spec(
            &detached,
            &ExecutionBinding::Local {
                target_id: "local".into()
            },
            None,
            true
        )
        .is_err());
    }

    #[test]
    fn capability_spec_carries_no_payload_argument() {
        let spec = ssh_capabilities_spec("prod", "/opt/pi-desktop-launcher");
        let args = spec
            .args
            .iter()
            .map(|arg| arg.to_string_lossy().to_string())
            .collect::<Vec<_>>();
        assert_eq!(args.last().map(String::as_str), Some("--capabilities"));
        assert!(args.contains(&"BatchMode=yes".into()));
        assert!(args.contains(&"ServerAliveInterval=15".into()));
        // The launcher rejects --capabilities with any extra argument, so sending
        // one would turn every probe into exit 64 and look like an old launcher.
        assert_eq!(
            args.iter()
                .filter(|arg| arg.starts_with("--capabilities"))
                .count(),
            1
        );
    }

    /// The reply is parsed leniently on purpose: a newer launcher adding fields
    /// must not be able to break an older desktop.
    #[test]
    fn capability_reply_ignores_unknown_fields() {
        let reply: CapabilitiesReply = serde_json::from_str(
            r#"{"launcherProtocolVersion":1,"capabilities":["run-v1"],"somethingNew":{"a":1}}"#,
        )
        .expect("unknown fields must be ignored, not rejected");
        assert_eq!(reply.launcher_protocol_version, 1);
        assert_eq!(reply.capabilities, vec!["run-v1".to_owned()]);
    }

    /// A run channel that cannot notice a partition is the root cause of
    /// "SSH disconnected; remote process status is unknown": without a liveness
    /// probe the local `ssh` never exits, so no code path gets to run at all.
    #[test]
    fn every_ssh_invocation_carries_a_liveness_probe() {
        let profile = profile();
        let binding = ExecutionBinding::Ssh {
            profile_id: "p1".into(),
            profile_revision: 2,
            host_alias: "prod".into(),
            remote_cwd: profile.remote_cwd.clone().unwrap(),
            launcher_protocol_version: 1,
            remote_task_id: None,
            remote_task_pending: false,
            expected_server_id: None,
        };
        let specs = [
            ssh_launch_spec(&profile, &binding, None).unwrap(),
            ssh_provider_sync_spec(&profile),
        ];
        for spec in specs {
            let args = spec
                .args
                .iter()
                .map(|arg| arg.to_string_lossy().to_string())
                .collect::<Vec<_>>();
            assert!(args.contains(&"ServerAliveInterval=15".into()));
            assert!(args.contains(&"ServerAliveCountMax=3".into()));
        }
    }

    #[test]
    fn repository_batch_request_bounds_use_utf8_bytes_and_exact_limits() {
        let max_count = (0..4096)
            .map(|index| RemoteRepositoryMutationFile {
                path: format!("{index:03x}"),
                original_path: None,
            })
            .collect::<Vec<_>>();
        assert!(batch_repository_spec(&max_count).is_ok());

        let mut too_many = max_count.clone();
        too_many.push(RemoteRepositoryMutationFile {
            path: "1000".into(),
            original_path: None,
        });
        assert!(batch_repository_spec(&too_many).is_err());

        let exact_budget = vec![
            RemoteRepositoryMutationFile {
                path: "a".repeat(4096),
                original_path: None,
            },
            RemoteRepositoryMutationFile {
                path: "b".repeat(4096),
                original_path: None,
            },
            RemoteRepositoryMutationFile {
                path: "c".repeat(4096),
                original_path: None,
            },
            RemoteRepositoryMutationFile {
                path: "d".repeat(4096),
                original_path: None,
            },
        ];
        assert!(batch_repository_spec(&exact_budget).is_ok());

        let mut over_budget = exact_budget.clone();
        over_budget.push(RemoteRepositoryMutationFile {
            path: "e".into(),
            original_path: None,
        });
        assert!(batch_repository_spec(&over_budget).is_err());

        let unicode_over_path_limit = vec![RemoteRepositoryMutationFile {
            path: "界".repeat(1366),
            original_path: None,
        }];
        assert_eq!(unicode_over_path_limit[0].path.len(), 4098);
        assert!(batch_repository_spec(&unicode_over_path_limit).is_err());
    }

    #[test]
    fn integration_replies_fail_closed_when_semantically_ambiguous() {
        let valid = serde_json::json!({
            "ok": true,
            "repoRoot": "/srv/repo",
            "porcelain": "",
            "generation": "repo-sha256-reviewed",
            "repositoryOperation": null,
            "upstreamRemote": "origin",
            "upstreamBranch": "main",
            "upstreamOid": "1111111111111111111111111111111111111111",
            "mergeBaseOid": "1111111111111111111111111111111111111111",
            "remotes": ["origin"],
            "branches": [{
                "name": "feature",
                "oid": "2222222222222222222222222222222222222222"
            }],
            "applied": true
        });
        let bytes = serde_json::to_vec(&valid).unwrap();
        assert_eq!(
            parse_remote_repository_reply("integrateMerge", &bytes).unwrap(),
            valid
        );

        let authentication_failure = serde_json::json!({
            "ok": false,
            "reason": "remoteAuthenticationUnavailable",
            "detail": "Git credentials for this HTTPS remote are unavailable.",
            "applied": false
        });
        assert_eq!(
            parse_remote_repository_reply(
                "push",
                &serde_json::to_vec(&authentication_failure).unwrap(),
            )
            .unwrap(),
            authentication_failure
        );

        let valid_phase3 = serde_json::json!({
            "ok": true,
            "repoRoot": "/srv/repo",
            "porcelain": "",
            "generation": "repo-sha256-phase3",
            "repositoryOperation": null,
            "upstreamRemote": "origin",
            "upstreamBranch": "main",
            "upstreamOid": "1111111111111111111111111111111111111111",
            "mergeBaseOid": "1111111111111111111111111111111111111111",
            "remotes": ["origin"],
            "branches": [{
                "name": "main",
                "oid": "2222222222222222222222222222222222222222"
            }],
            "applied": true
        });
        assert_eq!(
            parse_remote_repository_reply("fetch", &serde_json::to_vec(&valid_phase3).unwrap())
                .unwrap(),
            valid_phase3
        );
        let mut malformed_phase3 = valid_phase3.clone();
        malformed_phase3.as_object_mut().unwrap().remove("applied");
        assert!(parse_remote_repository_reply(
            "fetch",
            &serde_json::to_vec(&malformed_phase3).unwrap()
        )
        .is_err());
        let incoherent_failure = serde_json::json!({
            "ok": false,
            "reason": "remoteUnavailable",
            "detail": "network failed",
            "applied": true
        });
        assert!(parse_remote_repository_reply(
            "push",
            &serde_json::to_vec(&incoherent_failure).unwrap()
        )
        .is_err());

        let valid_batch = serde_json::json!({
            "ok": true,
            "repoRoot": "/srv/repo",
            "porcelain": "",
            "generation": "repo-sha256-batch",
            "repositoryOperation": null,
            "commitOid": null,
            "upstreamRemote": null,
            "upstreamBranch": null,
            "upstreamOid": null,
            "mergeBaseOid": null,
            "remotes": [],
            "branches": [{
                "name": "main",
                "oid": "2222222222222222222222222222222222222222"
            }],
            "applied": true
        });
        let batch_bytes = serde_json::to_vec(&valid_batch).unwrap();
        assert_eq!(
            parse_remote_repository_reply("stageBatch", &batch_bytes).unwrap(),
            valid_batch
        );
        let mut invalid_batch = valid_batch.clone();
        invalid_batch["commitOid"] = serde_json::json!("2222222222222222222222222222222222222222");
        assert!(
            parse_remote_repository_reply(
                "unstageBatch",
                &serde_json::to_vec(&invalid_batch).unwrap(),
            )
            .is_err(),
            "batch replies cannot claim a commit"
        );

        for malformed in [
            b"{}".as_slice(),
            br#"{"ok":false,"reason":"integrationConflict"}"#.as_slice(),
            br#"{"ok":false,"reason":"invented","applied":false}"#.as_slice(),
            br#"{"ok":true,"repoRoot":"/srv/repo"}"#.as_slice(),
            b"banner\n{\"ok\":false,\"reason\":\"integrationConflict\",\"applied\":false}\n"
                .as_slice(),
            &[0xff, 0xfe],
        ] {
            assert!(
                parse_remote_repository_reply("integrateRebase", malformed).is_err(),
                "ambiguous integration reply must fail closed: {malformed:?}"
            );
        }

        let ordinary = b"banner\n{\"ok\":false}\n";
        assert!(
            parse_remote_repository_reply("status", ordinary).is_ok(),
            "non-integration compatibility keeps accepting a preceding login banner"
        );
    }
}
