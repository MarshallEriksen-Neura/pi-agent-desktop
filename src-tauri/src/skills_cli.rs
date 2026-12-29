//! Skills CLI bridge and removal of individual entries in Pi's own directories.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Component, Path};
use std::process::{Command, Stdio};
use std::time::Duration;

use pi_backend_core::process_command::configure_headless;

use crate::pi_settings::CliResult;

fn is_link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0 // includes directory junctions
    }
    #[cfg(not(windows))]
    meta.is_symlink()
}

// The CLI may target a shared .agents/skills installation even for --agent pi.
// Resolve only a direct child of the selected Pi root. Never follow a link
// when deleting, or operate through a redirected .pi or skills directory.
fn remove_entry(base: &Path, global: bool, entry: &str) -> Result<(), String> {
    if !base.is_absolute()
        || base.components().any(|part| part == Component::ParentDir)
        || !matches!(
            Path::new(entry).components().next(),
            Some(Component::Normal(_))
        )
        || entry.contains(['/', '\\', ':'])
        || entry.ends_with(['.', ' '])
    {
        return Err("invalidSkillPath".into());
    }
    let mut dir = base.to_owned();
    let parts: &[&str] = if global {
        &[".pi", "agent", "skills"]
    } else {
        &[".pi", "skills"]
    };
    for part in parts {
        dir.push(part);
        let meta = fs::symlink_metadata(&dir).map_err(|e| e.to_string())?;
        if !meta.is_dir() || is_link(&meta) {
            return Err("unsafeSkillRoot".into());
        }
    }
    let path = dir.join(entry);
    let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
    if !path.join("SKILL.md").is_file() {
        return Err("invalidSkillPath".into());
    }
    if is_link(&meta) {
        #[cfg(windows)]
        fs::remove_dir(&path).map_err(|e| e.to_string())?;
        #[cfg(not(windows))]
        fs::remove_file(&path).map_err(|e| e.to_string())?;
    } else if meta.is_dir() {
        fs::remove_dir_all(&path).map_err(|e| e.to_string())?;
    } else {
        return Err("invalidSkillPath".into());
    }
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
        Ok(_) => Err("skillStillPresent".into()),
    }
}

#[tauri::command]
pub async fn skills_remove_local(
    scope: String,
    root: Option<String>,
    entry: String,
) -> Result<(), String> {
    crate::fs_bridge::blocking(move || match scope.as_str() {
        "global" => remove_entry(&crate::pi_settings::home_dir()?, true, &entry),
        "project" => remove_entry(Path::new(&root.ok_or("missingProjectRoot")?), false, &entry),
        _ => Err("invalidSkillScope".into()),
    })
    .await
}

#[cfg(test)]
mod removal_tests {
    use super::*;

    fn skill(path: &Path) {
        fs::create_dir_all(path).unwrap();
        fs::write(path.join("SKILL.md"), "test").unwrap();
    }

    fn link(target: &Path, entry: &Path) {
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, entry).unwrap();
        #[cfg(windows)]
        assert!(Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command",
                "New-Item -ItemType Junction -Path $env:TEST_LINK -Target $env:TEST_TARGET -ErrorAction Stop | Out-Null"])
            .env("TEST_LINK", entry)
            .env("TEST_TARGET", target)
            .status().unwrap().success());
    }

    #[test]
    fn removes_only_the_pi_link_and_preserves_shared_files() {
        let home = tempfile::tempdir().unwrap();
        let shared = home.path().join(".agents/skills/demo");
        let root = home.path().join(".pi/agent/skills");
        skill(&shared);
        fs::create_dir_all(&root).unwrap();
        link(&shared, &root.join("demo"));
        remove_entry(home.path(), true, "demo").unwrap();
        assert_eq!(fs::read_dir(root).unwrap().count(), 0);
        assert_eq!(fs::read_to_string(shared.join("SKILL.md")).unwrap(), "test");
    }

    #[test]
    fn removes_only_a_direct_skill_in_the_selected_scope() {
        let home = tempfile::tempdir().unwrap();
        let project = home.path().join(".pi/skills/demo");
        let global = home.path().join(".pi/agent/skills/demo");
        skill(&project);
        skill(&global);
        fs::create_dir(project.join("other")).unwrap();
        fs::create_dir(home.path().join(".pi/skills/unrelated")).unwrap();
        for invalid in [
            "",
            ".",
            "..",
            "../agent/skills/demo",
            r"..\agent\skills\demo",
            "demo/other",
            "unrelated",
        ] {
            assert!(remove_entry(home.path(), false, invalid).is_err());
        }
        remove_entry(home.path(), false, "demo").unwrap();
        assert!(!project.exists());
        assert!(global.join("SKILL.md").is_file());
        assert!(home.path().join(".pi/skills/unrelated").is_dir());
    }

    #[test]
    fn refuses_a_redirected_skills_root() {
        let project = tempfile::tempdir().unwrap();
        let shared = project.path().join(".agents/skills");
        skill(&shared.join("demo"));
        fs::create_dir(project.path().join(".pi")).unwrap();
        link(&shared, &project.path().join(".pi/skills"));
        assert_eq!(
            remove_entry(project.path(), false, "demo").unwrap_err(),
            "unsafeSkillRoot"
        );
        assert!(shared.join("demo/SKILL.md").is_file());
    }
}

/// Anonymous catalogue search — the endpoint the Skills CLI's own `find` command
/// uses. The documented `/api/v1/*` API needs a Vercel OIDC bearer token.
const SEARCH_URL: &str = "https://skills.sh/api/search";

/// Subcommands the UI may run. `add`/`remove`/`update` mutate skill
/// directories, `list` is read-only. Everything else is rejected so a renderer
/// bug can't turn this into an arbitrary-argv escape hatch.
const ALLOWED: &[&str] = &["add", "remove", "update", "list"];

/// `skills` on PATH if the user installed it globally, else npx running the
/// published package. Both resolve through `pi_command`, which handles Windows
/// `PATHEXT` and npm's `.cmd` shims.
fn skills_command(args: &[String]) -> Result<Command, String> {
    if let Some(program) = crate::pi_command::resolve_executable("skills") {
        let mut cmd = Command::new(program);
        cmd.args(args);
        return Ok(cmd);
    }

    let npx = crate::pi_command::resolve_executable("npx").ok_or_else(|| {
        "Neither `skills` nor `npx` was found on PATH. Install Node.js (it ships npx), \
         or run `npm install -g skills`, then restart Pi."
            .to_string()
    })?;
    let mut cmd = Command::new(npx);
    cmd.arg("-y").arg("skills@latest").args(args);
    Ok(cmd)
}

#[tauri::command]
pub async fn skills_cli(args: Vec<String>, cwd: Option<String>) -> Result<CliResult, String> {
    match args.first().map(String::as_str) {
        Some(sub) if ALLOWED.contains(&sub) => {}
        _ => return Err("only skills add/remove/update/list are allowed".into()),
    }

    // A first npx download plus a source clone runs into tens of seconds; keep
    // it off the synchronous command threads.
    tauri::async_runtime::spawn_blocking(move || {
        let mut cmd = skills_command(&args)?;
        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            // The CLI draws clack spinners and box-drawing prefixes; without
            // these the `--list` output is unparseable ANSI soup.
            .env("NO_COLOR", "1")
            .env("FORCE_COLOR", "0")
            // npx echoes npm's own warnings about the user's .npmrc onto stderr,
            // where they would otherwise be the loudest thing in a failure.
            .env("npm_config_loglevel", "error");
        crate::pi_command::prepend_npm_bin_to_path(&mut cmd);
        if let Some(dir) = cwd {
            cmd.current_dir(dir);
        }

        configure_headless(&mut cmd);

        let out = cmd
            .output()
            .map_err(|e| format!("failed to run the skills CLI: {e}"))?;
        Ok(CliResult {
            code: out.status.code().unwrap_or(-1),
            stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// One catalogue hit, in the shape the skills page renders.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillHit {
    /// `<source>/<skillId>` — stable, used as the react key
    pub id: String,
    /// what goes after `--skill`
    pub skill_id: String,
    pub name: String,
    /// `owner/repo`, or a bare domain for well-known sources
    pub source: String,
    pub installs: u64,
}

#[derive(Deserialize)]
struct SearchResponse {
    skills: Option<Vec<SearchSkill>>,
}

#[derive(Deserialize)]
struct SearchSkill {
    id: String,
    #[serde(rename = "skillId")]
    skill_id: Option<String>,
    name: String,
    source: Option<String>,
    installs: Option<u64>,
}

/// reqwest's `Display` stops at the outermost layer — usually just "error
/// sending request for url". The reason a request failed (timed out, tcp connect
/// error, proxy refused) lives further down the source chain.
fn chain(error: &dyn std::error::Error) -> String {
    let mut out = error.to_string();
    let mut source = error.source();
    while let Some(inner) = source {
        out.push_str(": ");
        out.push_str(&inner.to_string());
        source = inner.source();
    }
    out
}

/// Search the skills.sh catalogue.
///
/// This cannot run in the renderer: the endpoint answers without any
/// `Access-Control-Allow-Origin`, so a `fetch` from the webview is blocked by
/// CORS and reports nothing but `TypeError: Failed to fetch`. A native client
/// has no such rule, and reqwest additionally honours the user's proxy — from
/// `HTTP(S)_PROXY` or, on Windows, the Internet Settings registry key — which
/// the webview does not reliably do.
#[tauri::command]
pub async fn skills_search(query: String, limit: u32) -> Result<Vec<SkillHit>, String> {
    let query = query.trim();
    // The endpoint rejects one-character queries.
    if query.len() < 2 {
        return Ok(Vec::new());
    }
    let limit = limit.clamp(1, 50).to_string();

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .user_agent(concat!("pi-desktop/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("failed to build http client: {e}"))?;

    let response = client
        .get(SEARCH_URL)
        .query(&[("q", query), ("limit", limit.as_str())])
        .send()
        .await
        .map_err(|e| format!("skills.sh unreachable — {}", chain(&e)))?;

    let status = response.status();
    if !status.is_success() {
        return Err(format!("skills.sh returned HTTP {status}"));
    }

    let body: SearchResponse = response
        .json()
        .await
        .map_err(|e| format!("unreadable response from skills.sh — {}", chain(&e)))?;

    Ok(body
        .skills
        .unwrap_or_default()
        .into_iter()
        .map(|skill| {
            let SearchSkill {
                id,
                skill_id,
                name,
                source,
                installs,
            } = skill;
            let skill_id = skill_id.filter(|v| !v.is_empty()).unwrap_or_else(|| {
                // `<owner>/<repo>/<skill>` — everything past the source
                id.splitn(3, '/').nth(2).unwrap_or(&id).to_string()
            });
            SkillHit {
                id,
                skill_id,
                name,
                source: source.unwrap_or_default(),
                installs: installs.unwrap_or(0),
            }
        })
        .collect())
}
