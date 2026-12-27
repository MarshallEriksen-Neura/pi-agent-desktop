use super::{
    blocking, execute, load_profile, manager, owner, service_artifact, Channel, Manager,
    RemotePiProfile, ServerStatus,
};
use std::time::Duration;

pub(super) const UPGRADE: &str = include_str!("../../../../remote-launcher/pi-weixin-upgrade.sh");
const BUSY_RETRY: Duration = Duration::from_secs(60);
const ERROR_RETRY: Duration = Duration::from_secs(15 * 60);

impl Manager {
    pub(crate) fn new(package: tauri::PackageInfo) -> Self {
        Self {
            package,
            control: Default::default(),
            installation: Default::default(),
            updates: Default::default(),
        }
    }

    fn outdated(&self, status: &ServerStatus) -> bool {
        status.installed
            && status.available
            && status.version.as_deref().is_some_and(|s| {
                s.parse()
                    .is_ok_and(|version| self.package.version.cmp_precedence(&version).is_gt())
            })
    }

    pub(in crate::weixin) fn check_receiver(&self, local: Channel) {
        let remote = self.clone();
        tauri::async_runtime::spawn(async move {
            if let Ok(Some(profile)) = local.server_profile().await {
                remote.begin_check(&local, &profile);
            }
        });
    }

    pub(super) fn schedule_update(
        &self,
        local: &Channel,
        profile: &RemotePiProfile,
        status: &mut ServerStatus,
    ) {
        if self.outdated(status)
            && (owns_receiver(local, profile) || (!status.running && !status.enabled))
        {
            status.auto_update = self.begin_check(local, profile);
        }
    }

    // Only one download per SSH target, even when startup and settings polling overlap.
    fn begin_check(&self, local: &Channel, profile: &RemotePiProfile) -> Option<&'static str> {
        let key = (profile.id.clone(), profile.ssh_host.clone());
        let mut updates = self.updates.lock().ok()?;
        if let Some(phase) = updates.get(&key) {
            return Some(*phase);
        }
        updates.insert(key.clone(), "pending");
        let (remote, local, profile) = (self.clone(), local.clone(), profile.clone());
        tauri::async_runtime::spawn(async move {
            loop {
                let result = remote.try_update(&local, &profile).await;
                let (phase, delay) = match result {
                    Ok(()) => break,
                    Err(code) if code == "busy" => ("pending", BUSY_RETRY),
                    Err(_) => {
                        eprintln!("[weixin] automatic service update deferred");
                        ("retry", ERROR_RETRY)
                    }
                };
                if let Ok(mut updates) = remote.updates.lock() {
                    updates.insert(key.clone(), phase);
                }
                tokio::time::sleep(delay).await;
                // Stopped services are rechecked on the next settings visit or start.
                if !owns_receiver(&local, &profile) {
                    break;
                }
            }
            if let Ok(mut updates) = remote.updates.lock() {
                updates.remove(&key);
            }
        });
        Some("pending")
    }

    async fn try_update(&self, local: &Channel, profile: &RemotePiProfile) -> Result<(), String> {
        let status = manager(profile, "status", None).await?;
        if !self.outdated(&status) {
            return Ok(());
        }
        if !status.idle || (status.running && status.error.is_some()) {
            return Err("busy".into());
        }
        let old = status.version.as_deref().ok_or("protocol")?;
        let key = (profile.id.clone(), profile.ssh_host.clone());
        self.updates
            .lock()
            .map_err(|_| "storage")?
            .insert(key, "updating");
        // Download before taking the control lock. Stop and question replies must
        // remain available during slow transfers. The script rechecks idle at swap.
        let version = self.package.version.to_string();
        let (digest, body) =
            service_artifact(profile, &version, &super::InstallTracker::new()).await?;
        let control = self.control.lock().await;
        if control.is_some() {
            return Err("busy".into());
        }
        let id = profile.id.clone();
        let current = blocking(move || load_profile(&id).map_err(|_| "target")).await?;
        if current.ssh_host != profile.ssh_host || current.revision != profile.revision {
            return Ok(());
        }
        let latest = manager(profile, "status", None).await?;
        if latest.version != status.version || !self.outdated(&latest) {
            return Ok(());
        }
        if !latest.idle
            || (latest.running && latest.error.is_some())
            || ((latest.running || latest.enabled) && !owns_receiver(local, profile))
        {
            return Err("busy".into());
        }
        let argument = format!("{digest}:{old}:{}:{version}", latest.running);
        let reply = execute(profile, UPGRADE, &argument, Some(body)).await?;
        if reply["ok"] == true {
            Ok(())
        } else if reply["error"] == "busy" {
            Err("busy".into())
        } else {
            Err("serviceManager".into())
        }
    }
}

fn owns_receiver(local: &Channel, profile: &RemotePiProfile) -> bool {
    local
        .disk
        .get()
        .and_then(|store| owner(store).ok().flatten())
        .is_some_and(|binding| binding.id == profile.id && binding.host == profile.ssh_host)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_older_managed_versions_are_upgraded() {
        let manager = Manager::new(tauri::PackageInfo {
            name: "test".into(),
            version: "0.18.10".parse().unwrap(),
            authors: "",
            description: "",
            crate_name: "test",
        });
        let mut state = ServerStatus {
            available: true,
            installed: true,
            ..Default::default()
        };
        for (version, expected) in [
            ("0.18.9", true),
            ("0.18.10-alpha.2", true),
            ("0.18.10", false),
            ("0.18.10+build", false),
            ("0.19.0", false),
            ("broken", false),
        ] {
            state.version = Some(version.into());
            assert_eq!(manager.outdated(&state), expected, "{version}");
        }
        state.version = Some("0.18.9".into());
        state.installed = false;
        assert!(!manager.outdated(&state));
    }

    #[test]
    fn automatic_update_requires_an_explicit_idle_snapshot() {
        let state = json!({"running":true, "service":{"running":true,"busy":false,"queued":0,"awaitingInput":false}});
        assert!(ServerStatus::from_manager(state.clone()).idle);
        for (field, value) in [
            ("busy", json!(true)),
            ("queued", json!(1)),
            ("awaitingInput", json!(true)),
            ("busy", json!(null)),
            ("running", json!(false)),
            ("question", json!({})),
        ] {
            let mut changed = state.clone();
            changed["service"][field] = value;
            assert!(!ServerStatus::from_manager(changed).idle, "{field}");
        }
    }
}
