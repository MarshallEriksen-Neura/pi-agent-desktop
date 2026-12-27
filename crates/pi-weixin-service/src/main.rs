pub(crate) mod desktop_proxy;
mod weixin;

use serde_json::json;
use std::io::{self, Write};
use std::path::PathBuf;
use std::process::ExitCode;

const VERSION: &str = match option_env!("PI_WEIXIN_SERVICE_VERSION") {
    Some(version) => version,
    None => env!("CARGO_PKG_VERSION"),
};

fn emit(value: &impl serde::Serialize) -> Result<(), &'static str> {
    let mut out = io::stdout().lock();
    serde_json::to_writer(&mut out, value).map_err(|_| "output")?;
    out.write_all(b"\n").map_err(|_| "output")?;
    out.flush().map_err(|_| "output")
}

fn default_dir() -> Option<PathBuf> {
    std::env::var_os("XDG_STATE_HOME")
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
        .map(|path| path.join("pi-weixin-service"))
        .or_else(|| {
            std::env::var_os("HOME")
                .map(|home| PathBuf::from(home).join(".local/state/pi-weixin-service"))
        })
}

async fn execute() -> Result<(), &'static str> {
    let mut args = std::env::args_os().skip(1);
    let first = args.next().ok_or("invalidArguments")?;
    let (root, verb) = if first == "--state-dir" {
        let root = PathBuf::from(args.next().ok_or("invalidArguments")?);
        (Some(root), args.next().ok_or("invalidArguments")?)
    } else {
        (None, first)
    };
    if args.next().is_some() {
        return Err("invalidArguments");
    }
    let verb = verb.to_str().ok_or("invalidArguments")?;
    if verb == "version" || verb == "--version" {
        return emit(&json!({"ok":true, "version":VERSION, "protocol":1}));
    }
    if verb == "upgrade-probe" {
        return weixin::upgrade_probe();
    }
    if matches!(
        verb,
        "desktop-discover" | "desktop-register" | "desktop-proxy"
    ) {
        let root = root.or_else(default_dir).ok_or("stateDir")?;
        return desktop_proxy::execute(&root, verb);
    }
    if !matches!(
        verb,
        "status"
            | "configure"
            | "pair"
            | "run"
            | "unlink"
            | "history"
            | "history-page"
            | "fork"
            | "answer-question"
    ) {
        return Err("invalidArguments");
    }
    let root = root.or_else(default_dir).ok_or("stateDir")?;
    weixin::execute(&root, verb).await
}

#[tokio::main]
async fn main() -> ExitCode {
    match execute().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            let phase = match error {
                "auth" | "missing" | "unlinked" => "reauth",
                "expired" => "expired",
                _ => "error",
            };
            if error != "output" {
                let _ = emit(&json!({"ok":false, "phase":phase, "error":error}));
            }
            match phase {
                "reauth" => ExitCode::from(3),
                _ => ExitCode::FAILURE,
            }
        }
    }
}
