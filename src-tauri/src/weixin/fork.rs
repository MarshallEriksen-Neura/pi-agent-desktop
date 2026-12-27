#[cfg(not(weixin_headless))]
use crate::remote_profiles::{self, ExecutionBinding};
#[cfg(not(weixin_headless))]
use serde::Serialize;
use serde_json::Value;
use std::{
    fs,
    io::{Read, Write},
    path::Path,
};

#[cfg(not(weixin_headless))]
use super::runner::Target;
use super::vault;

const MAX_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg(not(weixin_headless))]
pub(crate) struct DesktopFork {
    pub(super) project_root: String,
    pub(super) execution_binding: ExecutionBinding,
    pub(super) session_path: String,
}

#[cfg(not(weixin_headless))]
pub(super) fn create(
    target: &Target,
    session_root: &Path,
    source: &str,
) -> Result<DesktopFork, &'static str> {
    let binding = target.execution_binding();
    let session_path = match &binding {
        ExecutionBinding::Local { .. } => {
            let project = Path::new(&target.detail);
            let (destination, _) = crate::pi_sessions::resolve_local_session_root(project)
                .map_err(|_| "forkStorage")?;
            local(
                &session_root.join(&target.id),
                project,
                Path::new(source),
                &destination,
            )?
        }
        ExecutionBinding::Ssh { .. } => remote_profiles::fork_weixin_session(&binding, source)?,
    };
    Ok(DesktopFork {
        project_root: target.detail.clone(),
        execution_binding: binding,
        session_path,
    })
}

fn normalize(path: &Path) -> String {
    #[cfg(not(weixin_headless))]
    {
        crate::projects::normalize(path)
    }
    #[cfg(weixin_headless)]
    {
        path.to_string_lossy().into_owned()
    }
}

pub(super) fn local(
    root: &Path,
    project: &Path,
    source: &Path,
    destination: &Path,
) -> Result<String, &'static str> {
    let root = root.canonicalize().map_err(|_| "forkUnavailable")?;
    let source = source.canonicalize().map_err(|_| "forkUnavailable")?;
    if !source.starts_with(&root)
        || source.extension().and_then(|extension| extension.to_str()) != Some("jsonl")
    {
        return Err("forkUnavailable");
    }
    let meta = fs::metadata(&source).map_err(|_| "forkUnavailable")?;
    if !meta.is_file() || meta.len() > MAX_BYTES {
        return Err("forkUnavailable");
    }
    let mut input = fs::File::open(&source).map_err(|_| "forkUnavailable")?;
    let mut content = Vec::new();
    (&mut input)
        .take(MAX_BYTES + 1)
        .read_to_end(&mut content)
        .map_err(|_| "forkStorage")?;
    let latest = input.metadata().map_err(|_| "forkUnavailable")?;
    if content.len() as u64 != meta.len()
        || latest.len() != meta.len()
        || latest.modified().ok() != meta.modified().ok()
        || !content.ends_with(b"\n")
    {
        return Err("forkUnavailable");
    }
    let split = content
        .iter()
        .position(|byte| *byte == b'\n')
        .ok_or("forkUnavailable")?;
    let (head, tail) = content.split_at(split);
    let mut header: Value = serde_json::from_slice(head).map_err(|_| "forkUnavailable")?;
    let actual_project = header["cwd"]
        .as_str()
        .and_then(|path| Path::new(path).canonicalize().ok())
        .ok_or("forkUnavailable")?;
    let has_entries = tail.len() > 1;
    let valid_entries = has_entries
        && tail[1..tail.len() - 1]
            .split(|byte| *byte == b'\n')
            .all(|line| {
                serde_json::from_slice::<Value>(line).is_ok_and(|entry| {
                    entry["type"]
                        .as_str()
                        .is_some_and(|kind| !kind.is_empty() && kind != "session")
                })
            });
    if header["type"] != "session"
        || header["id"].as_str().map_or(true, str::is_empty)
        || !matches!(header["version"].as_u64(), Some(1..=3))
        || project.canonicalize().ok().as_ref() != Some(&actual_project)
        || !valid_entries
    {
        return Err("forkUnavailable");
    }

    let key = vault::new_key().map_err(|_| "forkStorage")?;
    let id = format!(
        "{}-{}-4{}-8{}-{}",
        &key[..8],
        &key[8..12],
        &key[13..16],
        &key[17..20],
        &key[20..]
    );
    let stamp = header["timestamp"]
        .as_str()
        .filter(|stamp| {
            (1..=40).contains(&stamp.len())
                && stamp
                    .bytes()
                    .all(|b| b.is_ascii_digit() || b"-:TZ.".contains(&b))
        })
        .ok_or("forkUnavailable")?
        .replace(':', "-");
    header["id"] = Value::String(id.clone());
    header["parentSession"] = Value::String(normalize(&source));

    fs::create_dir_all(destination).map_err(|_| "forkStorage")?;
    let mut file = tempfile::NamedTempFile::new_in(destination).map_err(|_| "forkStorage")?;
    serde_json::to_writer(&mut file, &header).map_err(|_| "forkStorage")?;
    file.write_all(tail).map_err(|_| "forkStorage")?;
    file.as_file().sync_all().map_err(|_| "forkStorage")?;
    let path = destination.join(format!("{stamp}_{id}.jsonl"));
    file.persist_noclobber(&path).map_err(|_| "forkStorage")?;
    Ok(normalize(&path))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn desktop_fork_preserves_entries_and_uses_an_independent_id() {
        let fixture = tempfile::tempdir().unwrap();
        let source_dir = fixture.path().join("weixin");
        let desktop_dir = fixture.path().join("desktop");
        fs::create_dir(&source_dir).unwrap();
        let source = source_dir.join("original.jsonl");
        let header = json!({"type":"session","version":3,"id":"source","cwd":fixture.path(),
            "timestamp":"2026-12-15T10:00:00.000Z"});
        let entry = r#"{"type":"message","id":"entry","parentId":null,"message":{"role":"user","content":"hello"}}
{"type":"message","id":"reply","parentId":"entry","message":{"role":"assistant","content":"hi"}}
{"type":"compaction","id":"summary","parentId":"reply","firstKeptEntryId":"reply","summary":"Greeting"}
{"type":"message","id":"followup","parentId":"summary","message":{"role":"user","content":"continue"}}"#;
        let original = format!("{header}\n{entry}\n");
        fs::write(&source, &original).unwrap();

        let path = local(&source_dir, fixture.path(), &source, &desktop_dir).unwrap();
        let copied = fs::read_to_string(path).unwrap();
        let (head, tail) = copied.split_once('\n').unwrap();
        let child: Value = serde_json::from_str(head).unwrap();
        assert_ne!(child["id"], "source");
        assert_eq!(child["cwd"], header["cwd"]);
        assert!(child["parentSession"]
            .as_str()
            .unwrap()
            .ends_with("original.jsonl"));
        assert_eq!(tail, format!("{entry}\n"));
        assert_eq!(fs::read_to_string(&source).unwrap(), original);
        assert_eq!(
            local(&desktop_dir, fixture.path(), &source, &desktop_dir),
            Err("forkUnavailable")
        );
        let malformed = format!("{header}\n{{not-json}}\n");
        fs::write(&source, malformed).unwrap();
        assert_eq!(
            local(&source_dir, fixture.path(), &source, &desktop_dir),
            Err("forkUnavailable")
        );
    }
}
