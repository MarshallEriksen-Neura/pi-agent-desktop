//! Provider login (OAuth subscriptions and API keys) driven through pi's own
//! auth flows.
//!
//! pi implements every flow and owns `auth.json`; RPC mode exposes no login
//! command and `/login` is TUI-only. So this module runs a Node sidecar
//! (`provider_auth_sidecar.mjs`, embedded at compile time) against the
//! installed `@earendil-works/pi-coding-agent` package and forwards pi's
//! `AuthInteraction` over stdio: sidecar stdout lines become
//! `provider-auth://event` Tauri events, and prompt answers are written back to
//! its stdin.
//!
//! A credential written here is picked up by an already-running `pi --mode rpc`
//! child without a restart: pi's `AuthStorage` compares the auth.json file
//! revision on every read and reloads when it changed. The model *list* is a
//! separate snapshot that only refreshes on demand, which is why the UI still
//! offers a restart after a successful login.

use serde::Serialize;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};

use pi_backend_core::process_command::configure_headless;

#[path = "image_generation.rs"]
pub mod images;

/// The sidecar is embedded so it cannot drift from this file or go missing from
/// an installed bundle.
const SIDECAR_SOURCE: &str = include_str!("provider_auth_sidecar.mjs");

/// Tauri event channel for sidecar messages. Deliberately not `pi://…`: the
/// backend-boundary check locks that namespace to the three pi process events.
const EVENT_NAME: &str = "provider-auth://event";

/// Upper bound for one-shot auth and catalog commands, including background refresh.
const ONESHOT_TIMEOUT: Duration = Duration::from_secs(45);
/// A login waits on a human in a browser.
const LOGIN_TIMEOUT: Duration = Duration::from_secs(600);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SidecarEvent {
    /// Raw JSONL line from the sidecar; parsed by the frontend adapter.
    line: String,
}

/// Sidecar script materialized next to nothing else, removed on drop.
struct SidecarScript(tempfile::NamedTempFile);

impl SidecarScript {
    fn write() -> Result<Self, String> {
        Self::from_source(SIDECAR_SOURCE)
    }

    fn from_source(source: &str) -> Result<Self, String> {
        // Catalog reads can overlap each other and a login in the same process.
        let mut file = tempfile::Builder::new()
            .prefix("pi-provider-auth-")
            .suffix(".mjs")
            .tempfile()
            .map_err(|error| format!("cannot create login helper: {error}"))?;
        file.write_all(source.as_bytes())
            .map_err(|error| format!("cannot write login helper: {error}"))?;
        Ok(Self(file))
    }
}

/// Kills the child if it is still running when the handle goes away, so a
/// browser-pending login can never outlive the app or a cancel.
struct SidecarChild(Child);

impl Drop for SidecarChild {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// Build the sidecar invocation from one coherent Pi runtime.
fn sidecar_command(script: &SidecarScript, args: &[&str]) -> Result<Command, String> {
    let runtime = crate::pi_command::PiRuntime::discover(None)?;
    let dist = runtime.dist_index()?;
    let mut command = Command::new(runtime.require_node()?);
    runtime.configure_command(&mut command);
    command.arg(script.0.path());
    command.arg(dist);
    command.args(args);
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    configure_headless(&mut command);
    Ok(command)
}

/// Run a subcommand to completion and return its stdout lines.
///
/// Catalog and auth queries produce a single terminal message.
fn run_oneshot(args: &[&str]) -> Result<Vec<String>, String> {
    let script = SidecarScript::write()?;
    let mut command = sidecar_command(&script, args)?;
    let mut child = SidecarChild(
        command
            .spawn()
            .map_err(|error| format!("failed to start the login helper: {error}"))?,
    );
    // The helper only reads stdin during a login; dropping it here signals EOF.
    drop(child.0.stdin.take());
    let stdout = child.0.stdout.take().ok_or("login helper has no stdout")?;
    let stderr = child.0.stderr.take().ok_or("login helper has no stderr")?;

    let (sender, receiver) = mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if sender.send(line).is_err() {
                break;
            }
        }
    });
    // Drained on its own thread so a chatty helper cannot fill the pipe and
    // deadlock against our stdout reader.
    let diagnostics = std::thread::spawn(move || {
        BufReader::new(stderr)
            .lines()
            .map_while(Result::ok)
            .collect::<Vec<_>>()
            .join("\n")
    });

    let deadline = Instant::now() + ONESHOT_TIMEOUT;
    let mut lines = Vec::new();
    while let Some(remaining) = deadline.checked_duration_since(Instant::now()) {
        match receiver.recv_timeout(remaining) {
            Ok(line) => lines.push(line),
            Err(mpsc::RecvTimeoutError::Timeout) => {
                return Err("the login helper timed out".into());
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }

    if lines.is_empty() {
        let detail = diagnostics.join().unwrap_or_default();
        let detail = detail.lines().last().unwrap_or("no output").to_owned();
        return Err(format!("the login helper produced no output: {detail}"));
    }
    Ok(lines)
}

/// Active login. Only one runs at a time — the UI drives a single dialog, and a
/// second concurrent flow would race for the same loopback callback port.
struct LoginSession {
    generation: u64,
    stdin: ChildStdin,
    /// Held so dropping the session kills a browser-pending login.
    _child: SidecarChild,
    /// Held so the temp script outlives the process using it.
    _script: SidecarScript,
}

#[derive(Default)]
pub struct ProviderAuthState(Mutex<Option<LoginSession>>);

impl ProviderAuthState {
    /// Terminate any active login (cancel, replacement, or app shutdown).
    pub fn shutdown(&self) {
        if let Ok(mut guard) = self.0.lock() {
            guard.take();
        }
    }
}

/// Provider inventory with the login methods each one supports.
#[tauri::command]
pub async fn provider_auth_list() -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(|| run_oneshot(&["list"]))
        .await
        .map_err(|error| format!("login helper task failed: {error}"))?
}

#[tauri::command]
pub async fn pi_image_models() -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let lines = run_oneshot(&["image-models"])?;
        let result = lines
            .iter()
            .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
            .find(|item| item["kind"] == "image-models")
            .ok_or("image catalog unavailable")?;
        Ok(result["refs"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|value| value.as_str())
            .filter(|name| name.len() <= 512 && !name.chars().any(char::is_control))
            .take(2048)
            .map(str::to_owned)
            .collect())
    })
    .await
    .map_err(|error| error.to_string())?
}

// A background download never holds the offline reader's lock. Skip duplicate
// refreshes instead of queueing another request behind a slow network.
static CATALOG_REFRESH: Mutex<()> = Mutex::new(());
static CATALOG_READ: Mutex<()> = Mutex::new(());

fn thinking_catalog(
    cache: Option<&std::path::Path>,
    refresh: bool,
    run: impl FnOnce(&[&str]) -> Result<Vec<String>, String>,
) -> Result<serde_json::Value, String> {
    let cache_dir = cache
        .filter(|path| path.is_absolute())
        .and_then(|path| path.to_str())
        .unwrap_or_default();
    let _guard = if refresh {
        let Ok(guard) = CATALOG_REFRESH.try_lock() else {
            return Ok(serde_json::Value::Null);
        };
        if cache_dir.is_empty() || std::fs::create_dir_all(cache_dir).is_err() {
            return Ok(serde_json::Value::Null);
        }
        guard
    } else {
        CATALOG_READ.lock().map_err(|_| "catalog reader failed")?
    };
    let mode = if refresh { "refresh" } else { "offline" };
    run(&["thinking-models", cache_dir, mode])?
        .into_iter()
        .filter(|line| line.len() <= 4 * 1024 * 1024)
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(&line).ok())
        .find(|item| item["kind"] == "thinking-models")
        .and_then(|mut item| item.get_mut("models").map(serde_json::Value::take))
        .filter(|models| models.is_array() || (refresh && models.is_null()))
        .ok_or_else(|| "thinking catalog unavailable".to_owned())
}

#[tauri::command]
pub async fn pi_thinking_models(
    app: AppHandle,
    refresh: Option<bool>,
) -> Result<serde_json::Value, String> {
    let refresh = refresh.unwrap_or(false);
    if refresh && std::env::var_os("PI_OFFLINE").is_some() {
        return Ok(serde_json::Value::Null);
    }
    tauri::async_runtime::spawn_blocking(move || {
        let cache = app
            .path()
            .app_cache_dir()
            .ok()
            .map(|dir| dir.join("pi-thinking-catalog"));
        thinking_catalog(cache.as_deref(), refresh, run_oneshot)
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Clear a stored credential.
#[tauri::command]
pub async fn provider_auth_logout(provider_id: String) -> Result<Vec<String>, String> {
    let provider = provider_id.trim().to_owned();
    if provider.is_empty() {
        return Err("providerId is required".into());
    }
    tauri::async_runtime::spawn_blocking(move || run_oneshot(&["logout", &provider]))
        .await
        .map_err(|error| format!("login helper task failed: {error}"))?
}

/// Start a login. Returns as soon as the helper is spawned; every subsequent
/// message arrives as a `provider-auth://event`.
#[tauri::command]
pub fn provider_auth_begin(
    app: AppHandle,
    state: State<'_, ProviderAuthState>,
    provider_id: String,
    method: String,
) -> Result<(), String> {
    let provider = provider_id.trim().to_owned();
    if provider.is_empty() {
        return Err("providerId is required".into());
    }
    if method != "oauth" && method != "api_key" {
        return Err(format!("unknown login method: {method}"));
    }

    let script = SidecarScript::write()?;
    let mut command = sidecar_command(&script, &["login", &provider, &method])?;
    let mut child = SidecarChild(
        command
            .spawn()
            .map_err(|error| format!("failed to start the login helper: {error}"))?,
    );
    let stdin = child.0.stdin.take().ok_or("login helper has no stdin")?;
    let stdout = child.0.stdout.take().ok_or("login helper has no stdout")?;
    let stderr = child.0.stderr.take().ok_or("login helper has no stderr")?;

    let mut guard = state
        .0
        .lock()
        .map_err(|_| "provider auth lock is poisoned".to_owned())?;
    // Replacing an in-flight login drops the old session, which kills it.
    let generation = guard.as_ref().map_or(1, |session| session.generation + 1);

    let forward = app.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if line.trim().is_empty() {
                continue;
            }
            let _ = forward.emit(EVENT_NAME, SidecarEvent { line });
        }
    });
    // Node warnings and stack traces would otherwise fill the pipe and stall
    // the flow; they are diagnostics only, so they go to the app log.
    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            eprintln!("[provider-auth] {line}");
        }
    });

    // Bound the flow so an abandoned browser tab cannot leak a live callback
    // server. Only cancels if this same login is still the active one.
    let watchdog = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(LOGIN_TIMEOUT);
        let state = watchdog.state::<ProviderAuthState>();
        let Ok(mut guard) = state.0.lock() else {
            return;
        };
        if guard
            .as_ref()
            .is_some_and(|session| session.generation == generation)
        {
            guard.take();
            let _ = watchdog.emit(
                EVENT_NAME,
                SidecarEvent {
                    line: r#"{"kind":"error","message":"login-timeout"}"#.to_owned(),
                },
            );
        }
    });

    *guard = Some(LoginSession {
        generation,
        stdin,
        _child: child,
        _script: script,
    });
    Ok(())
}

/// Answer a pending prompt.
#[tauri::command]
pub fn provider_auth_answer(
    state: State<'_, ProviderAuthState>,
    request_id: String,
    value: String,
) -> Result<(), String> {
    let mut guard = state
        .0
        .lock()
        .map_err(|_| "provider auth lock is poisoned".to_owned())?;
    let session = guard.as_mut().ok_or("no login is in progress")?;
    let message = serde_json::json!({
        "kind": "answer",
        "requestId": request_id,
        "value": value,
    });
    writeln!(session.stdin, "{message}")
        .and_then(|_| session.stdin.flush())
        .map_err(|error| format!("failed to answer the login prompt: {error}"))
}

/// Cancel the active login. Asks the helper to abort so pi can shut its callback
/// server down cleanly, then drops the session (killing the child regardless).
#[tauri::command]
pub fn provider_auth_cancel(state: State<'_, ProviderAuthState>) -> Result<(), String> {
    let mut guard = state
        .0
        .lock()
        .map_err(|_| "provider auth lock is poisoned".to_owned())?;
    if let Some(session) = guard.as_mut() {
        let _ = writeln!(session.stdin, r#"{{"kind":"cancel"}}"#);
        let _ = session.stdin.flush();
    }
    guard.take();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thinking_catalog_handles_offline_and_refresh_independently() {
        let root = tempfile::tempdir().unwrap();
        let cache = root.path().join("catalog");
        let result = thinking_catalog(Some(&cache), true, |args| {
            assert_eq!(
                args,
                ["thinking-models", cache.to_str().unwrap(), "refresh"]
            );
            assert!(cache.is_dir());
            let skipped = thinking_catalog(Some(&cache), true, |_| panic!("duplicate refresh"))?;
            assert!(skipped.is_null());
            let offline = thinking_catalog(Some(&cache), false, |args| {
                assert_eq!(args[2], "offline");
                Ok(vec![r#"{"kind":"thinking-models","models":[1]}"#.into()])
            })?;
            assert_eq!(offline, serde_json::json!([1]));
            Ok(vec![r#"{"kind":"thinking-models","models":null}"#.into()])
        });
        assert!(result.unwrap().is_null());
        assert!(thinking_catalog(Some(&cache), true, |_| {
            Ok(vec![r#"{"kind":"thinking-models"}"#.into()])
        })
        .is_err());
        let skipped = thinking_catalog(None, true, |_| panic!("cache unavailable")).unwrap();
        assert!(skipped.is_null());
        let result = thinking_catalog(None, false, |args| {
            assert_eq!(args, ["thinking-models", "", "offline"]);
            Ok(vec![r#"{"kind":"thinking-models","models":null}"#.into()])
        });
        assert!(result.is_err());
    }

    #[test]
    fn catalog_and_login_use_independent_scripts() {
        let login = SidecarScript::write().unwrap();
        let catalog = SidecarScript::write().unwrap();
        assert_ne!(login.0.path(), catalog.0.path());
        drop(catalog);
        assert_eq!(
            std::fs::read_to_string(login.0.path()).unwrap(),
            SIDECAR_SOURCE
        );
    }
}
