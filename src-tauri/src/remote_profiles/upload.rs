use super::{
    load_profile, probe_launcher_capabilities, run_with_writer, ssh_spec_for,
    validate_expected_server_id, validate_profile, validate_remote_path,
    validate_task_profile_revision, ConnectionReuse, RemotePiProfile, LAUNCHER_PROTOCOL_VERSION,
    MAX_SAFE_JS_INTEGER, PREFLIGHT_OUTPUT_MAX_BYTES, STANDARD,
};
use base64::Engine as _;
use pi_backend_core::pi_process::LaunchSpec;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{self, Read, Seek, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tauri::ipc::Channel;
use tauri_plugin_dialog::DialogExt;

const TIMEOUT: Duration = Duration::from_secs(60 * 60);
const CHUNK: usize = 64 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct UploadRequest {
    profile_id: String,
    profile_revision: u64,
    expected_server_id: Option<String>,
    directory: String,
    dialog_title: String,
    dropped_paths: Option<Vec<String>>,
}

// Only a native OS drop can grant access. The webview must echo the exact
// selection once, promptly, and cannot add files or expand a dropped directory.
#[derive(Default)]
pub(crate) struct PendingDrop(Mutex<Option<(Instant, Vec<PathBuf>)>>);

impl PendingDrop {
    pub(crate) fn record(&self, paths: &[PathBuf]) {
        if let Ok(mut pending) = self.0.lock() {
            *pending = Some((Instant::now(), paths.to_vec()));
        }
    }

    fn claim(&self, requested: &[String]) -> Result<Vec<PathBuf>, &'static str> {
        let (when, paths) = self
            .0
            .lock()
            .ok()
            .and_then(|mut pending| pending.take())
            .ok_or("uploadDropExpired")?;
        if when.elapsed() > Duration::from_secs(10)
            || paths.is_empty()
            || paths.len() != requested.len()
            || !paths.iter().zip(requested).all(|(actual, supplied)| {
                actual.is_absolute() && actual.to_str() == Some(supplied.as_str())
            })
        {
            return Err("uploadDropExpired");
        }
        Ok(paths)
    }
}

#[derive(Serialize, Clone)]
pub(crate) struct Progress {
    name: String,
    index: usize,
    total: usize,
    stage: &'static str,
    percent: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UploadResult {
    name: String,
    error_code: Option<String>,
}

// The channel id scopes cancellation to this batch.
static ACTIVE: Mutex<Option<(u32, Arc<AtomicBool>)>> = Mutex::new(None);

struct Batch(Arc<AtomicBool>);

impl Batch {
    fn start(id: u32) -> Result<Self, String> {
        let mut active = ACTIVE.lock().map_err(|_| "uploadBusy")?;
        if active.is_some() {
            return Err("uploadBusy".into());
        }
        let flag = Arc::new(AtomicBool::new(false));
        *active = Some((id, flag.clone()));
        Ok(Self(flag))
    }
}

impl Drop for Batch {
    fn drop(&mut self) {
        if let Ok(mut active) = ACTIVE.lock() {
            *active = None;
        }
    }
}

#[tauri::command]
pub(crate) fn remote_upload_cancel(id: u32) {
    if let Ok(active) = ACTIVE.lock() {
        if let Some((current, flag)) = active.as_ref() {
            if *current == id {
                flag.store(true, Ordering::Relaxed);
            }
        }
    }
}

fn destination(directory: &str, name: &str) -> Result<String, &'static str> {
    if directory != "/"
        && directory
            .split('/')
            .skip(1)
            .any(|part| matches!(part, "" | "." | ".."))
    {
        return Err("uploadInvalidPath");
    }
    if matches!(name, "" | "." | "..") || name.contains('/') {
        return Err("uploadInvalidPath");
    }
    let target = format!("{}/{name}", directory.trim_end_matches('/'));
    validate_remote_path(directory, "directory").map_err(|_| "uploadInvalidPath")?;
    validate_remote_path(&target, "upload").map_err(|_| "uploadInvalidPath")?;
    Ok(target)
}

impl UploadRequest {
    fn profile(&self) -> Result<RemotePiProfile, &'static str> {
        let profile = load_profile(&self.profile_id).map_err(|_| "uploadProfileChanged")?;
        validate_profile(&profile).map_err(|_| "uploadProfileChanged")?;
        validate_task_profile_revision(&profile, Some(self.profile_revision))
            .map_err(|_| "uploadProfileChanged")?;
        Ok(profile)
    }

    fn upload_spec(&self, encoded: &str) -> Result<LaunchSpec, &'static str> {
        // Recheck after the native dialog and potentially lengthy local read.
        let profile = self.profile()?;
        Ok(ssh_spec_for(
            &profile.ssh_host,
            &profile.launcher_path,
            "--workspace",
            encoded,
            ConnectionReuse::Shared,
        ))
    }
}

#[tauri::command]
pub(crate) async fn remote_upload_files(
    app: tauri::AppHandle,
    window: tauri::Window,
    pending: tauri::State<'_, PendingDrop>,
    request: UploadRequest,
    progress: Channel<Progress>,
) -> Result<Vec<UploadResult>, String> {
    if window.label() != "main" {
        return Err("uploadDropExpired".into());
    }
    let dropped = request
        .dropped_paths
        .as_deref()
        .map(|paths| pending.claim(paths))
        .transpose()?;
    let batch = Batch::start(progress.id())?;
    tauri::async_runtime::spawn_blocking(move || {
        validate_expected_server_id(request.expected_server_id.as_deref())
            .map_err(|_| "serverIdentityChanged")?;
        validate_remote_path(&request.directory, "directory").map_err(|_| "uploadInvalidPath")?;
        let profile = request.profile()?;
        let files: Vec<Option<PathBuf>> = match dropped {
            Some(paths) => paths.into_iter().map(Some).collect(),
            None => {
                let Some(files) = app
                    .dialog()
                    .file()
                    .set_title(&request.dialog_title)
                    .blocking_pick_files()
                else {
                    return Ok(Vec::new());
                };
                files
                    .into_iter()
                    .map(|file| file.into_path().ok())
                    .collect()
            }
        };
        if batch.0.load(Ordering::Relaxed) {
            return Err("uploadCancelled".into());
        }
        let capabilities = probe_launcher_capabilities(&profile.ssh_host, &profile.launcher_path)
            .map_err(|_| "uploadTransport")?;
        if capabilities.error_code.is_some() {
            return Err("uploadTransport".into());
        }
        if !capabilities
            .capabilities
            .iter()
            .any(|cap| cap == "workspace-upload-v1")
        {
            return Err("uploadLauncherOutdated".into());
        }
        let total = files.len();
        let mut results = Vec::with_capacity(total);
        let mut stop = None;
        for (offset, local) in files.into_iter().enumerate() {
            let name = local
                .as_deref()
                .and_then(Path::file_name)
                .and_then(|n| n.to_str())
                .unwrap_or_default()
                .to_owned();
            let outcome = if batch.0.load(Ordering::Relaxed) {
                Err("uploadCancelled")
            } else if let Some(reason) = stop {
                Err(reason)
            } else if let Some(path) = local {
                let progress_for_file = progress.clone();
                let event = Progress {
                    name: name.clone(),
                    index: offset + 1,
                    total,
                    stage: "hashing",
                    percent: 0,
                };
                upload_file(
                    &request,
                    &path,
                    &batch.0,
                    |encoded| request.upload_spec(encoded),
                    move |stage, percent| {
                        let _ = progress_for_file.send(Progress {
                            stage,
                            percent,
                            ..event.clone()
                        });
                    },
                )
            } else {
                Err("uploadLocalRead")
            };
            if let Err(
                reason @ ("uploadTransport"
                | "uploadTimeout"
                | "uploadProfileChanged"
                | "serverIdentityChanged"),
            ) = outcome
            {
                stop = Some(reason);
            }
            results.push(UploadResult {
                name,
                error_code: outcome.err().map(str::to_owned),
            });
        }
        Ok(results)
    })
    .await
    .map_err(|_| "uploadTransport".to_string())?
}

// The same open handle is hashed, rewound and streamed. The receiver checks
// both length and digest before publishing, including if the file changes.
fn copy_chunks(
    file: &mut File,
    mut output: impl Write,
    bytes: u64,
    cancel: &AtomicBool,
    report: impl Fn(u64),
) -> io::Result<()> {
    let mut chunk = [0; CHUNK];
    let mut written = 0;
    let mut last = 0;
    report(0);
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(io::ErrorKind::Interrupted.into());
        }
        let count = file.read(&mut chunk)?;
        if count == 0 {
            break;
        }
        written += count as u64;
        if written > bytes {
            return Err(io::ErrorKind::InvalidData.into());
        }
        output.write_all(&chunk[..count])?;
        let percent = written * 100 / bytes;
        if last != percent {
            report(percent);
            last = percent;
        }
    }
    if written != bytes {
        return Err(io::ErrorKind::UnexpectedEof.into());
    }
    Ok(())
}

fn upload_file(
    request: &UploadRequest,
    local: &Path,
    cancel: &Arc<AtomicBool>,
    transport: impl FnOnce(&str) -> Result<LaunchSpec, &'static str>,
    report: impl Fn(&'static str, u64) + Send + 'static,
) -> Result<(), &'static str> {
    let name = local
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or("uploadInvalidPath")?;
    let target = destination(&request.directory, name)?;
    let metadata = local.symlink_metadata().map_err(|_| "uploadLocalRead")?;
    if metadata.is_dir() {
        return Err("uploadDirectory");
    }
    if !metadata.is_file() {
        return Err("uploadLocalRead");
    }
    let mut file = File::open(local).map_err(|_| "uploadLocalRead")?;
    let info = file.metadata().map_err(|_| "uploadLocalRead")?;
    if !info.is_file() || info.len() > MAX_SAFE_JS_INTEGER {
        return Err("uploadLocalRead");
    }
    let bytes = info.len();
    let mut digest = Sha256::new();
    copy_chunks(&mut file, &mut digest, bytes, cancel, |p| {
        report("hashing", p)
    })
    .map_err(|_| {
        if cancel.load(Ordering::Relaxed) {
            "uploadCancelled"
        } else {
            "uploadLocalRead"
        }
    })?;
    file.rewind().map_err(|_| "uploadLocalRead")?;
    let sha256 = format!("{:x}", digest.finalize());
    let mut header = json!({
        "protocolVersion": LAUNCHER_PROTOCOL_VERSION,
        "operation": "upload",
        "path": target,
        "bytes": bytes,
        "sha256": sha256,
    });
    if let Some(id) = &request.expected_server_id {
        header["expectedServerId"] = json!(id);
    }
    let spec = transport(&STANDARD.encode(header.to_string()))?;
    if cancel.load(Ordering::Relaxed) {
        return Err("uploadCancelled");
    }
    let flag = cancel.clone();
    let writer = Box::new(move |stdin: std::process::ChildStdin| {
        copy_chunks(&mut file, stdin, bytes, &flag, |p| report("sending", p))?;
        report("verifying", 100);
        Ok(())
    });
    let (output, input) = run_with_writer(
        &spec,
        TIMEOUT,
        Some(writer),
        PREFLIGHT_OUTPUT_MAX_BYTES,
        Some(cancel),
    )
    .map_err(|_| "uploadTransport")?;
    if output.timed_out || !output.status.success() {
        return Err(if cancel.load(Ordering::Relaxed) {
            "uploadCancelled"
        } else if output.timed_out {
            "uploadTimeout"
        } else {
            "uploadTransport"
        });
    }
    let result = check_reply(&output.stdout, bytes, &sha256);
    if result.is_err() && cancel.load(Ordering::Relaxed) {
        return Err("uploadCancelled");
    }
    result?;
    input.map_err(|_| "uploadTransport")
}

fn check_reply(stdout: &[u8], bytes: u64, sha256: &str) -> Result<(), &'static str> {
    if stdout.len() > PREFLIGHT_OUTPUT_MAX_BYTES {
        return Err("uploadTransport");
    }
    let reply: serde_json::Value = String::from_utf8_lossy(stdout)
        .lines()
        .rev()
        .find(|line| !line.trim().is_empty())
        .and_then(|line| serde_json::from_str(line).ok())
        .ok_or("uploadTransport")?;
    match reply["ok"].as_bool() {
        Some(true) if reply["bytes"] == bytes && reply["sha256"] == sha256 => Ok(()),
        Some(true) => Err("workspaceUploadMismatch"),
        Some(false) => Err(match reply["errorCode"].as_str() {
            Some("workspaceExists") => "workspaceExists",
            Some("workspaceNotFound") => "workspaceNotFound",
            Some("workspaceNotADirectory") => "workspaceNotADirectory",
            Some("workspacePermissionDenied") => "workspacePermissionDenied",
            Some("workspaceSymlinkRejected") => "workspaceSymlinkRejected",
            Some("workspaceUploadMismatch") => "workspaceUploadMismatch",
            Some("serverIdentityChanged") => "serverIdentityChanged",
            Some("workspacePayloadInvalid") => "uploadInvalidPath",
            _ => "workspaceWriteFailed",
        }),
        None => Err("uploadTransport"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_exact_fresh_native_drop_can_be_claimed_once() {
        let pending = PendingDrop::default();
        let dir = std::env::current_dir().unwrap();
        let files = vec![dir.join("a b.txt"), dir.join("资料.bin")];
        let requested: Vec<_> = files
            .iter()
            .map(|p| p.to_str().unwrap().to_owned())
            .collect();
        assert!(pending.claim(&requested).is_err());
        pending.record(&files);
        assert!(pending.claim(&requested[..1]).is_err());
        pending.record(&files);
        let mut forged = requested.clone();
        forged[0].push_str(".different");
        assert!(pending.claim(&forged).is_err());
        pending.record(&files);
        assert_eq!(pending.claim(&requested).unwrap(), files);
        assert!(pending.claim(&requested).is_err());
        *pending.0.lock().unwrap() = Some((Instant::now() - Duration::from_secs(20), files));
        assert!(pending.claim(&requested).is_err());
    }

    #[test]
    fn upload_paths_and_replies_fail_closed() {
        assert_eq!(destination("/", "a ' 资料.bin").unwrap(), "/a ' 资料.bin");
        for (directory, name) in [
            ("relative", "a"),
            ("/tmp/../home", "a"),
            ("/tmp//other", "a"),
            ("/tmp", "../a"),
            ("/tmp", "."),
            ("/tmp", "bad\nfile"),
        ] {
            assert_eq!(destination(directory, name), Err("uploadInvalidPath"));
        }
        let ok = b"banner\n{\"ok\":true,\"bytes\":3,\"sha256\":\"abc\"}\n";
        assert_eq!(check_reply(ok, 3, "abc"), Ok(()));
        assert_eq!(check_reply(ok, 2, "abc"), Err("workspaceUploadMismatch"));
        assert_eq!(check_reply(ok, 3, "def"), Err("workspaceUploadMismatch"));
        assert_eq!(check_reply(b"banner", 0, ""), Err("uploadTransport"));
        let request = json!({
            "directory": "/tmp", "profileId": "a", "profileRevision": 1,
            "dialogTitle": "Picker", "localPath": "/any/file"
        });
        assert!(serde_json::from_value::<UploadRequest>(request).is_err());
    }

    #[test]
    fn cancellation_is_scoped_and_releases_the_batch() {
        let batch = Batch::start(1).unwrap();
        assert!(Batch::start(2).is_err());
        remote_upload_cancel(2);
        assert!(!batch.0.load(Ordering::Relaxed));
        remote_upload_cancel(1);
        let mut file = tempfile::tempfile().unwrap();
        let err = copy_chunks(&mut file, io::sink(), 0, &batch.0, |_| {}).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::Interrupted);
        drop(batch);
        assert!(Batch::start(2).is_ok());
    }

    #[test]
    fn streams_binary_to_the_embedded_receiver_and_preserves_conflicts() {
        // Substitute just the SSH hop. Execute the same Node body as the shell
        // launcher with the desktop's real base64 header and piped binary stdin.
        let base = tempfile::tempdir_in(std::env::current_dir().unwrap()).unwrap();
        let script = base.path().join("receiver.cjs");
        let source = super::super::LAUNCHER_SOURCE.replace("\r\n", "\n");
        let (_, body) = source.split_once("3<<'__PI_DESKTOP_NODE__'\n").unwrap();
        let (body, _) = body.rsplit_once("\n__PI_DESKTOP_NODE__").unwrap();
        std::fs::write(&script, format!(
            "process.env.PI_DESKTOP_LAUNCHER_MODE='--workspace';\n\
             process.env.PI_DESKTOP_LAUNCHER_PAYLOAD=Buffer.from(process.argv[2],'base64').toString();\n{body}"
        )).unwrap();
        let source = base.path().join("资料 ' a.bin");
        let data = [0_u8, 255, 26, 13, 10, 128].repeat(400_000);
        std::fs::write(&source, &data).unwrap();
        let remote = base.path().join("remote");
        std::fs::create_dir(&remote).unwrap();
        let directory = remote.to_str().unwrap().replace('\\', "/");
        #[cfg(windows)]
        let directory = directory.split_once(':').unwrap().1.to_owned();
        let request = UploadRequest {
            profile_id: "test".into(),
            profile_revision: 1,
            expected_server_id: None,
            directory,
            dialog_title: String::new(),
            dropped_paths: None,
        };
        let send = || {
            upload_file(
                &request,
                &source,
                &Arc::new(AtomicBool::new(false)),
                |encoded| Ok(LaunchSpec::new("node").arg(&script).arg(encoded)),
                |_, percent| assert!(percent <= 100),
            )
        };
        assert_eq!(send(), Ok(()));
        std::fs::write(&source, vec![42; data.len()]).unwrap();
        assert_eq!(send(), Err("workspaceExists"));
        assert_eq!(
            std::fs::read(remote.join(source.file_name().unwrap())).unwrap(),
            data
        );
        assert_eq!(std::fs::read_dir(remote).unwrap().count(), 1);
    }
}
