//! Read/write pi's settings.json and run pi package-management CLI commands.
//!
//! Pi uses the home agent directory by default. Model writes also honor an
//! explicit PI_CODING_AGENT_DIR. Project settings live under <cwd>/.pi. RPC has no
//! settings commands, so the desktop app edits the JSON files directly and
//! restarts pi to apply.

use serde::Serialize;
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;

pub(crate) fn tool_image_bytes(data_url: &str) -> Result<(&'static str, Vec<u8>), String> {
    use base64::Engine;
    let (kind, encoded) = data_url.split_once(',').ok_or("invalid image")?;
    let extension = match kind {
        "data:image/png;base64" => "png",
        "data:image/jpeg;base64" => "jpeg",
        "data:image/gif;base64" => "gif",
        "data:image/webp;base64" => "webp",
        _ => return Err("unsupported image type".into()),
    };
    if encoded.len() > 16 * 1024 * 1024 {
        return Err("image too large".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|_| "invalid base64")?;
    let valid = match extension {
        "png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "jpeg" => bytes.starts_with(&[0xff, 0xd8, 0xff]),
        "gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
        _ => false,
    };
    if !valid {
        return Err("invalid image signature".into());
    }
    Ok((extension, bytes))
}

/// The renderer can supply bytes, never the destination on this machine.
#[tauri::command]
pub async fn save_tool_image(app: tauri::AppHandle, data_url: String) -> Result<(), String> {
    use tauri_plugin_dialog::DialogExt;
    let (ext, bytes) = tool_image_bytes(&data_url)?;
    let Some(file) = app
        .dialog()
        .file()
        .add_filter(ext, &[ext])
        .set_file_name(format!("pi-image.{ext}"))
        .blocking_save_file()
    else {
        return Ok(());
    };
    let mut path = file.into_path().map_err(|error| error.to_string())?;
    if path.extension().is_none() {
        path.set_extension(ext);
        return fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(path)
            .and_then(|mut file| std::io::Write::write_all(&mut file, &bytes))
            .map_err(|e| e.to_string());
    }
    if !path
        .extension()
        .is_some_and(|value| value.eq_ignore_ascii_case(ext))
    {
        return Err("image extension mismatch".into());
    }
    fs::write(path, bytes).map_err(|e| e.to_string())
}

#[test]
fn tool_image_export_rejects_active_or_mismatched_content() {
    assert!(tool_image_bytes("data:image/svg+xml;base64,PHN2Zy8+").is_err());
    assert!(tool_image_bytes("data:image/png;base64,PHN2Zy8+").is_err());
    assert_eq!(
        tool_image_bytes("data:image/png;base64,iVBORw0KGgo=")
            .unwrap()
            .0,
        "png"
    );
}

pub(crate) fn home_dir() -> Result<PathBuf, String> {
    #[cfg(windows)]
    const VAR: &str = "USERPROFILE";
    #[cfg(not(windows))]
    const VAR: &str = "HOME";
    std::env::var(VAR)
        .map(PathBuf::from)
        .map_err(|_| format!("{VAR} is not set"))
}

fn models_path(home: &Path, agent_dir: Option<&Path>) -> Result<PathBuf, String> {
    let dir = match agent_dir.filter(|dir| !dir.as_os_str().is_empty()) {
        None => home.join(".pi").join("agent"),
        Some(dir) => match dir.strip_prefix("~") {
            Ok(rest) => home.join(rest),
            Err(_) => dir.to_owned(),
        },
    };
    // Pi resolves relative paths against each task's cwd. The settings command
    // has no trusted task cwd, so it must never guess a different profile.
    if !dir.is_absolute() || dir.components().any(|part| part == Component::ParentDir) {
        return Err("invalidPiAgentDirectory".into());
    }
    Ok(dir.join("models.json"))
}

fn settings_path(scope: &str, root: Option<&str>) -> Result<PathBuf, String> {
    match scope {
        "global" => Ok(home_dir()?.join(".pi").join("agent").join("settings.json")),
        "models" => models_path(
            &home_dir()?,
            std::env::var_os("PI_CODING_AGENT_DIR")
                .as_deref()
                .map(Path::new),
        ),
        "project" => match root {
            Some(r) => Ok(PathBuf::from(r).join(".pi").join("settings.json")),
            None => std::env::current_dir()
                .map(|d| d.join(".pi").join("settings.json"))
                .map_err(|e| e.to_string()),
        },
        other => Err(format!("unknown settings scope: {other}")),
    }
}

// Both manual saves and automatic catalog updates must use the same lock.
static MODEL_WRITE_LOCK: Mutex<()> = Mutex::new(());

fn model_metadata(path: &Path) -> Result<Option<fs::Metadata>, String> {
    let mut file = None;
    // Inspect directories first so a symlinked ancestor is rejected before
    // we even try to stat the file it would redirect us to.
    for item in path.ancestors().collect::<Vec<_>>().into_iter().rev() {
        let metadata = match fs::symlink_metadata(item) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.to_string()),
        };
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            // Junctions and other reparse points may redirect the model directory.
            if metadata.file_attributes() & 0x400 != 0 {
                return Err("unsafeModelPath".into());
            }
        }
        if item == path && metadata.is_file() {
            file = Some(metadata);
        } else if item == path || !metadata.is_dir() {
            return Err("unsafeModelPath".into());
        }
    }
    Ok(file)
}

fn check_model_snapshot(
    path: &Path,
    expected: Option<&str>,
) -> Result<Option<fs::Metadata>, String> {
    let metadata = model_metadata(path)?;
    if let Some(expected) = expected {
        if metadata.as_ref().map(fs::Metadata::len) != Some(expected.len() as u64)
            || fs::read(path).map_err(|e| e.to_string())? != expected.as_bytes()
        {
            return Err("modelConfigurationChanged".into());
        }
    }
    if metadata
        .as_ref()
        .is_some_and(|m| m.permissions().readonly())
    {
        return Err("modelConfigurationReadOnly".into());
    }
    Ok(metadata)
}

#[cfg(windows)]
fn replace_existing_models(path: &Path, staged: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::null;
    // ReplaceFile preserves the target's ACL. A rename of the temp file alone
    // would instead inherit the parent directory's potentially broader ACL.
    #[link(name = "kernel32")]
    extern "system" {
        fn ReplaceFileW(
            target: *const u16,
            replacement: *const u16,
            backup: *const u16,
            flags: u32,
            exclude: *const std::ffi::c_void,
            reserved: *const std::ffi::c_void,
        ) -> i32;
    }
    let wide = |p: &Path| {
        p.as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect::<Vec<_>>()
    };
    let target = wide(path);
    let replacement = wide(staged);
    // SAFETY: both buffers are NUL-terminated and alive through the call.
    if unsafe {
        ReplaceFileW(
            target.as_ptr(),
            replacement.as_ptr(),
            null(),
            0,
            null(),
            null(),
        )
    } == 0
    {
        return Err(std::io::Error::last_os_error().to_string());
    }
    Ok(())
}

fn write_models(path: &Path, content: &str, expected: Option<&str>) -> Result<(), String> {
    let _guard = MODEL_WRITE_LOCK
        .lock()
        .map_err(|_| "modelWriteLockFailed")?;
    let original = check_model_snapshot(path, expected)?;
    let dir = path.parent().ok_or("unsafeModelPath")?;
    if original.is_none() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let mut staged = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
    staged
        .write_all(content.as_bytes())
        .map_err(|e| e.to_string())?;
    #[cfg(unix)]
    if let Some(metadata) = &original {
        staged
            .as_file()
            .set_permissions(metadata.permissions())
            .map_err(|e| e.to_string())?;
    }
    staged.as_file().sync_all().map_err(|e| e.to_string())?;
    let staged = staged.into_temp_path();
    // An external editor could have saved while we flushed the staged file.
    check_model_snapshot(path, expected)?;
    if original.is_none() {
        return staged
            .persist_noclobber(path)
            .map_err(|e| e.error.to_string());
    }
    #[cfg(windows)]
    return replace_existing_models(path, &staged);
    #[cfg(not(windows))]
    staged.persist(path).map_err(|e| e.error.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsFile {
    pub path: String,
    pub exists: bool,
    pub content: String,
}

#[cfg(test)]
mod model_write_tests {
    use super::*;

    #[test]
    fn profile_path_matches_pi_and_never_guesses_task_cwd() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        assert_eq!(
            models_path(home, None).unwrap(),
            home.join(".pi/agent/models.json")
        );
        for custom in [home.join("personal"), PathBuf::from("~/personal")] {
            assert_eq!(
                models_path(home, Some(&custom)).unwrap(),
                home.join("personal/models.json")
            );
        }
        assert!(models_path(home, Some(Path::new("relative"))).is_err());
        assert!(models_path(home, Some(Path::new("~/../other"))).is_err());
    }

    #[test]
    fn only_one_automatic_writer_can_commit_a_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().canonicalize().unwrap().join("models.json");
        assert_eq!(
            write_models(&path, "{}", Some("")).unwrap_err(),
            "modelConfigurationChanged"
        );
        write_models(&path, "{}", None).unwrap();
        let results = std::thread::scope(|scope| {
            let first = scope.spawn(|| write_models(&path, "{ }", Some("{}")));
            let second = scope.spawn(|| write_models(&path, "{}\n", Some("{}")));
            [first.join().unwrap(), second.join().unwrap()]
        });
        assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
        assert_eq!(
            results.into_iter().find_map(Result::err).unwrap(),
            "modelConfigurationChanged"
        );
        let committed = fs::read_to_string(&path).unwrap();
        assert!(matches!(committed.as_str(), "{ }" | "{}\n"));
        assert!(write_models(&path, "{}", Some("{x}")).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), committed);
        write_models(&path, "{}", None).unwrap();
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn non_files_and_non_model_scopes_are_rejected() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(
            write_models(dir.path(), "{}", Some("")).unwrap_err(),
            "unsafeModelPath"
        );
        for (scope, root) in [("global", None), ("models", Some("other".to_string()))] {
            let result = tauri::async_runtime::block_on(pi_settings_write(
                scope.into(),
                "{}".into(),
                root,
                Some("{}".into()),
            ));
            assert_eq!(result.unwrap_err(), "invalidModelWriteScope");
        }
    }

    #[cfg(unix)]
    #[test]
    fn unix_permissions_survive_and_symlinks_are_not_followed() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let parent = dir.path().canonicalize().unwrap();
        let path = parent.join("models.json");
        write_models(&path, "{}", None).unwrap();
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o077, 0);
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        write_models(&path, "{ }", Some("{}")).unwrap();
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o640
        );
        symlink(&path, parent.join("link")).unwrap();
        symlink(&parent, parent.join("profile")).unwrap();
        for link in [parent.join("link"), parent.join("profile/models.json")] {
            assert_eq!(
                write_models(&link, "{}", Some("{ }")).unwrap_err(),
                "unsafeModelPath"
            );
        }
        assert_eq!(fs::read_to_string(path).unwrap(), "{ }");
    }
}

/// Off the UI thread: a settings read is the first of the several dozen filesystem
/// calls a skills or plugins scan makes, and the write does `create_dir_all` + a
/// temp-file rename. See `fs_bridge::blocking` for the reasoning in full.
#[tauri::command]
pub async fn pi_settings_read(scope: String, root: Option<String>) -> Result<SettingsFile, String> {
    crate::fs_bridge::blocking(move || {
        let path = settings_path(&scope, root.as_deref())?;
        let exists = if scope == "models" {
            model_metadata(&path)?.is_some()
        } else {
            path.is_file()
        };
        let content = if exists {
            fs::read_to_string(&path).map_err(|e| format!("cannot read {}: {e}", path.display()))?
        } else {
            String::new()
        };
        Ok(SettingsFile {
            path: path.to_string_lossy().replace('\\', "/"),
            exists,
            content,
        })
    })
    .await
}

#[tauri::command]
pub async fn pi_settings_write(
    scope: String,
    content: String,
    root: Option<String>,
    expected_content: Option<String>,
) -> Result<(), String> {
    crate::fs_bridge::blocking(move || {
        if expected_content.is_some() && (scope != "models" || root.is_some()) {
            return Err("invalidModelWriteScope".into());
        }
        serde_json::from_str::<serde_json::Value>(&content)
            .map_err(|e| format!("refusing to write invalid JSON: {e}"))?;

        let path = settings_path(&scope, root.as_deref())?;
        if scope == "models" {
            return write_models(&path, &content, expected_content.as_deref());
        }
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        // write temp + rename so a crash can't leave a truncated settings.json
        let tmp = path.with_extension("json.tmp");
        fs::write(&tmp, &content).map_err(|e| e.to_string())?;
        fs::rename(&tmp, &path).map_err(|e| e.to_string())
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliResult {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

#[tauri::command]
pub async fn pi_cli(args: Vec<String>, cwd: Option<String>) -> Result<CliResult, String> {
    const ALLOWED: &[&str] = &["install", "remove", "uninstall", "list", "update"];
    match args.first().map(String::as_str) {
        Some(sub) if ALLOWED.contains(&sub) => {}
        _ => return Err("only pi package subcommands are allowed".into()),
    }

    // `pi update --extensions` clones/reinstalls every package and can run for
    // tens of seconds; keep it off the synchronous command threads so the
    // window does not freeze while it works (mirrors `skills_cli`).
    tauri::async_runtime::spawn_blocking(move || {
        let mut cmd = crate::pi_command::command(None)?;
        cmd.args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(dir) = cwd {
            cmd.current_dir(dir);
        }

        let out = cmd.output().map_err(|e| format!("failed to run pi: {e}"))?;
        Ok(CliResult {
            code: out.status.code().unwrap_or(-1),
            stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}
