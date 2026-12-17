use base64::{engine::general_purpose::STANDARD, Engine};
use pi_backend_core::pi_process::{LaunchSpec, PiProcess, ProcessEvent, ProcessLimits};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{sync::mpsc, time::Duration};

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct SshWorker {
    pub host: String,
    pub launcher_path: Option<String>,
    pub pi_executable: Option<String>,
}

pub(super) fn remote_path(path: &str) -> bool {
    path.starts_with('/') && path.len() <= 4096 && !path.chars().any(char::is_control)
}

impl SshWorker {
    pub fn valid(&self) -> bool {
        !self.host.is_empty()
            && self.host.len() <= 253
            && self.host.as_bytes()[0].is_ascii_alphanumeric()
            && self
                .host
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            && self.launcher_path.as_deref().map_or(true, remote_path)
            && self
                .pi_executable
                .as_deref()
                .map_or(true, |path| path == "pi" || remote_path(path))
    }

    pub fn launch(&self, path: &str, resume: Option<&str>) -> Result<LaunchSpec, String> {
        if resume.is_some_and(|resume| !remote_path(resume)) {
            return Err("session".into());
        }
        self.spec("--run", path, resume)
    }

    fn spec(&self, mode: &str, path: &str, resume: Option<&str>) -> Result<LaunchSpec, String> {
        if !self.valid() || !remote_path(path) {
            return Err("workspace".into());
        }
        let launcher = self.launcher_path.as_deref().map_or_else(
            || "\"$HOME/.local/bin/pi-desktop-launcher\"".to_owned(),
            |path| format!("'{}'", path.replace('\'', "'\"'\"'")),
        );
        let payload = STANDARD.encode(
            json!({
                "protocolVersion":1,
                "cwd":path,
                "piExecutable":self.pi_executable.as_deref().unwrap_or("pi"),
                "resumePath":resume,
                "weixinQuestionnaire":true,
            })
            .to_string(),
        );
        let mut spec = LaunchSpec::new("ssh");
        for arg in [
            "-T",
            "-oBatchMode=yes",
            "-oStrictHostKeyChecking=yes",
            "-oClearAllForwardings=yes",
            "-oForwardAgent=no",
            "-oForwardX11=no",
            "-oPermitLocalCommand=no",
            "-oRemoteCommand=none",
            "-oControlMaster=no",
            "-oControlPath=none",
            "-oConnectTimeout=5",
            "-oConnectionAttempts=1",
            "-oServerAliveInterval=10",
            "-oServerAliveCountMax=2",
            "--",
        ] {
            spec = spec.arg(arg);
        }
        Ok(spec
            .arg(&self.host)
            .arg(format!("{launcher} {mode} {payload}")))
    }

    pub fn probe(&self, path: &str) -> bool {
        let Ok(spec) = self.spec("--preflight", path, None) else {
            return false;
        };
        let (sender, receiver) = mpsc::sync_channel(1);
        let Ok(_process) = PiProcess::spawn(
            1,
            &spec,
            ProcessLimits {
                max_output_line_bytes: 16 * 1024,
                ..ProcessLimits::default()
            },
            move |event| match event {
                ProcessEvent::Stdout(line) => {
                    if let Ok(parsed) = serde_json::from_str::<Value>(&line) {
                        if let Some(ok) = parsed["ok"].as_bool() {
                            let _ = sender.try_send(ok);
                        }
                    }
                }
                ProcessEvent::Exit(_) => {
                    let _ = sender.try_send(false);
                }
                _ => {}
            },
        ) else {
            return false;
        };
        receiver
            .recv_timeout(Duration::from_secs(15))
            .unwrap_or(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gateway_ssh_keeps_command_configuration_separate_from_the_workspace() {
        let mut worker = SshWorker {
            host: "developer-a".into(),
            launcher_path: Some("/users/me/it's a launcher".into()),
            pi_executable: None,
        };
        let spec = worker.launch("/work/project name", None).unwrap();
        assert!(spec
            .args
            .iter()
            .any(|arg| arg == "-oStrictHostKeyChecking=yes"));
        let remote = spec.args.last().unwrap().to_str().unwrap();
        assert!(remote.starts_with("'/users/me/it'\"'\"'s a launcher' --run "));
        let blob = STANDARD.decode(remote.rsplit_once(' ').unwrap().1).unwrap();
        let payload: Value = serde_json::from_slice(&blob).unwrap();
        assert_eq!(payload["cwd"], "/work/project name");
        assert_eq!(payload["weixinQuestionnaire"], true);
        worker.host = "-oProxyCommand=test".into();
        assert!(worker.launch("/work/project", None).is_err());
    }
}
