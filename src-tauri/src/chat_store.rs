//! Chat-session persistence for the desktop app — SQLite at
//! `~/.pi/agent/desktop-chat.sqlite`, owned by the desktop app (never read by
//! the pi CLI). Message payloads are stored as an opaque JSON string so the
//! frontend owns the schema; Rust only indexes metadata for the session list.

use crate::remote_profiles::ExecutionBinding;
use pi_backend_core::chat_store::{
    configure_and_migrate, validate_local_session_payload, validate_session_payload,
};
use pi_backend_core::session_files::{SessionRestoreOutcome, SessionTrashOutcome};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::State;

pub struct ChatDb(Mutex<Option<Connection>>);

impl Default for ChatDb {
    fn default() -> Self {
        Self(Mutex::new(None))
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
fn cache_source() -> String {
    "cache".into()
}

fn local_execution_binding() -> ExecutionBinding {
    ExecutionBinding::Local {
        target_id: "local".into(),
    }
}

fn open_db() -> Result<Connection, String> {
    let path = crate::pi_settings::home_dir()?
        .join(".pi")
        .join("agent")
        .join("desktop-chat.sqlite");
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let mut conn = Connection::open(&path).map_err(|e| e.to_string())?;
    // Legacy backfill is best-effort. A corrupt desktop.json must not make the
    // independent chat database unavailable.
    let legacy_project_root = crate::projects::last_project()
        .ok()
        .flatten()
        .map(|root| crate::projects::project_key(&root));
    configure_and_migrate(&mut conn, legacy_project_root.as_deref())
        .map_err(|error| error.to_string())?;
    Ok(conn)
}

/// Run `f` with the (lazily opened) connection.
fn with_db<T>(
    db: &State<'_, ChatDb>,
    f: impl FnOnce(&mut Connection) -> Result<T, String>,
) -> Result<T, String> {
    let mut guard = db.0.lock().map_err(|e| e.to_string())?;
    if guard.is_none() {
        *guard = Some(open_db()?);
    }
    f(guard.as_mut().expect("connection just opened"))
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ChatSessionMeta {
    pub id: String,
    pub name: String,
    pub session_path: String,
    pub preview: String,
    /// Project root this conversation belongs to (canonical key).
    pub project_root: String,
    pub execution_binding: ExecutionBinding,
    pub target_key: String,
    pub authority_session_id: Option<String>,
    pub source: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TrashedSessionMeta {
    pub tombstone_id: i64,
    pub session_id: String,
    pub name: String,
    pub session_path: String,
    pub preview: String,
    pub project_root: String,
    pub execution_binding: ExecutionBinding,
    pub target_key: String,
    pub authority_session_id: Option<String>,
    pub source: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub deleted_at: i64,
    pub trash_file: Option<String>,
    pub trash_directory: Option<String>,
}

#[derive(Clone)]
struct RecycleRecord {
    meta: TrashedSessionMeta,
    messages: String,
}

fn decode_binding(value: String) -> ExecutionBinding {
    serde_json::from_str(&value).unwrap_or_else(|_| local_execution_binding())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSessionSave {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub session_path: String,
    #[serde(default)]
    pub preview: String,
    #[serde(default)]
    pub project_root: String,
    #[serde(default = "local_execution_binding")]
    pub execution_binding: ExecutionBinding,
    #[serde(default)]
    pub authority_session_id: Option<String>,
    #[serde(default = "cache_source")]
    pub source: String,
    /// Serialized ChatMessage[]. Only oversized desktop saves project image metadata.
    pub messages: String,
    pub created_at: i64,
    #[serde(default)]
    pub preserve_updated_at: bool,
}

fn merge_native_sessions(
    conn: &mut Connection,
    project_root: &str,
    target_key: &str,
    sessions: Vec<pi_backend_core::session_discovery::NativeSessionMetadata>,
) -> Result<(), String> {
    let transaction = conn.transaction().map_err(|error| error.to_string())?;
    let local_binding = serde_json::to_string(&local_execution_binding())
        .map_err(|error| format!("serialize local execution binding: {error}"))?;
    for session in sessions {
        let tombstoned: bool = transaction
            .query_row(
                "SELECT EXISTS(
                   SELECT 1 FROM chat_session_tombstones
                   WHERE target_key = ?1
                     AND (authority_session_id = ?2 OR session_path = ?3)
                 )",
                params![
                    target_key,
                    session.authority_session_id,
                    session.session_path
                ],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())?;
        if tombstoned {
            continue;
        }

        let existing_id = transaction
            .query_row(
                "SELECT id FROM chat_sessions
                 WHERE target_key = ?1 AND authority_session_id = ?2 LIMIT 1",
                params![target_key, session.authority_session_id],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|error| error.to_string())?
            .or_else(|| {
                transaction
                    .query_row(
                        "SELECT id FROM chat_sessions
                         WHERE target_key = ?1 AND session_path = ?2 LIMIT 1",
                        params![target_key, session.session_path],
                        |row| row.get::<_, String>(0),
                    )
                    .optional()
                    .ok()
                    .flatten()
            });

        if let Some(id) = existing_id {
            transaction
                .execute(
                    "UPDATE chat_sessions SET
                       authority_session_id = ?2,
                       session_path = ?3,
                       project_root = ?4,
                       name = CASE
                         WHEN TRIM(name) = '' AND TRIM(?5) <> '' THEN ?5
                         ELSE name
                       END,
                       preview = CASE
                         WHEN TRIM(preview) = '' AND TRIM(?6) <> '' THEN ?6
                         ELSE preview
                       END,
                       source = 'native',
                       created_at = MIN(created_at, ?7),
                       updated_at = ?8
                     WHERE id = ?1 AND target_key = ?9",
                    params![
                        id,
                        session.authority_session_id,
                        session.session_path,
                        project_root,
                        session.name,
                        session.preview,
                        session.created_at,
                        session.updated_at,
                        target_key
                    ],
                )
                .map_err(|error| error.to_string())?;
        } else {
            let id = format!("native:{target_key}:{}", session.authority_session_id);
            transaction
                .execute(
                    "INSERT INTO chat_sessions (
                       id, name, session_path, preview, messages, project_root,
                       execution_binding, target_key, authority_session_id, source,
                       created_at, updated_at
                     ) VALUES (?1, ?2, ?3, ?4, '[]', ?5, ?6, ?7, ?8, 'native', ?9, ?10)",
                    params![
                        id,
                        session.name,
                        session.session_path,
                        session.preview,
                        project_root,
                        local_binding,
                        target_key,
                        session.authority_session_id,
                        session.created_at,
                        session.updated_at
                    ],
                )
                .map_err(|error| error.to_string())?;
        }
    }
    transaction.commit().map_err(|error| error.to_string())
}

/// Sessions belonging to one project and execution target, most recently updated first.
#[tauri::command]
pub fn chat_sessions_list(
    db: State<'_, ChatDb>,
    project_root: String,
    target_key: String,
) -> Result<Vec<ChatSessionMeta>, String> {
    let key = crate::projects::project_key(&project_root);
    with_db(&db, |conn| {
        if target_key == "local" {
            let discovered = crate::pi_sessions::discover_local_sessions(&project_root)?;
            merge_native_sessions(conn, &key, &target_key, discovered)?;
        }
        let mut stmt = conn
            .prepare(
                "SELECT id, name, session_path, preview, project_root, execution_binding,
                        target_key, authority_session_id, source, created_at, updated_at
                 FROM chat_sessions
                 WHERE project_root = ?1 AND target_key = ?2
                 ORDER BY updated_at DESC",
            )
            .map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map(params![key, target_key], |row| {
                Ok(ChatSessionMeta {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    session_path: row.get(2)?,
                    preview: row.get(3)?,
                    project_root: row.get(4)?,
                    execution_binding: row
                        .get::<_, String>(5)
                        .ok()
                        .and_then(|value| serde_json::from_str(&value).ok())
                        .unwrap_or_else(local_execution_binding),
                    target_key: row.get(6)?,
                    authority_session_id: row.get(7)?,
                    source: row.get(8)?,
                    created_at: row.get(9)?,
                    updated_at: row.get(10)?,
                })
            })
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())
    })
}

/// Message payload (JSON string) for one scoped session, `None` if absent.
#[tauri::command]
pub fn chat_session_load(
    db: State<'_, ChatDb>,
    project_root: String,
    target_key: String,
    id: String,
) -> Result<Option<String>, String> {
    let key = crate::projects::project_key(&project_root);
    with_db(&db, |conn| {
        conn.query_row(
            "SELECT messages FROM chat_sessions
             WHERE id = ?1 AND project_root = ?2 AND target_key = ?3",
            params![id, key, target_key],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|error| error.to_string())
    })
}

// Read oversized transcripts one borrowed item at a time. In particular, never
// build a second tree of all the strings or a Vec for untrusted array lengths.
fn visit_array<'de, D, T, F>(de: D, visit: F) -> Result<(), D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
    F: FnMut(T),
{
    struct Items<T, F>(F, std::marker::PhantomData<T>);
    impl<'de, T: Deserialize<'de>, F: FnMut(T)> serde::de::Visitor<'de> for Items<T, F> {
        type Value = ();
        fn expecting(&self, fmt: &mut std::fmt::Formatter) -> std::fmt::Result {
            fmt.write_str("an array")
        }
        fn visit_seq<A: serde::de::SeqAccess<'de>>(mut self, mut seq: A) -> Result<(), A::Error> {
            while let Some(item) = seq.next_element()? {
                (self.0)(item);
            }
            Ok(())
        }
    }
    de.deserialize_seq(Items(visit, std::marker::PhantomData))
}

#[derive(Deserialize)]
struct ImageOptions<'a> {
    provider: &'a str,
    model: &'a str,
    #[serde(borrow, rename = "targetKey")]
    target_key: Option<&'a str>,
}

#[derive(Deserialize)]
struct ImageTurn<'a> {
    id: &'a str,
    role: &'a str,
    #[serde(borrow, rename = "imageGeneration")]
    generation: Option<ImageOptions<'a>>,
    #[serde(default, borrow, deserialize_with = "image_list")]
    images: Vec<&'a str>,
    #[serde(default, borrow, deserialize_with = "single_tool")]
    tools: Option<ImageTool<'a>>,
}

#[derive(Deserialize)]
struct ImageTool<'a> {
    id: &'a str,
    status: &'a str,
    #[serde(default, borrow, deserialize_with = "image_list")]
    images: Vec<&'a str>,
}

fn image_list<'de, D: serde::Deserializer<'de>>(de: D) -> Result<Vec<&'de str>, D::Error> {
    let mut images = Vec::new();
    visit_array(de, |image: &'de str| {
        if images.len() <= 8 {
            images.push(image);
        }
    })?;
    if images.len() > 8 {
        images.clear();
    }
    Ok(images)
}

fn single_tool<'de, D: serde::Deserializer<'de>>(
    de: D,
) -> Result<Option<ImageTool<'de>>, D::Error> {
    let mut tool = None;
    let mut count = 0;
    visit_array(de, |item| {
        count += 1;
        tool = Some(item);
    })?;
    Ok(if count == 1 { tool } else { None })
}

fn direct_image_bytes(messages: &str, image_target: &str) -> usize {
    let mut bytes = 0;
    let mut de = serde_json::Deserializer::from_str(messages);
    let result = visit_array(&mut de, |message: ImageTurn<'_>| {
        let Some(options) = message.generation else {
            return;
        };
        // Images created before SSH support have no target and belong only to local.
        if options.target_key.unwrap_or("local:") != image_target
            || options.provider.trim().is_empty()
            || options.model.trim().is_empty()
        {
            return;
        }
        let images = match (message.role, message.tools) {
            ("user", _) => message.images,
            ("assistant", Some(tool))
                if tool.status == "done" && tool.id.strip_prefix("image-") == Some(message.id) =>
            {
                tool.images
            }
            _ => return,
        };
        for image in images {
            if crate::pi_settings::tool_image_bytes(image).is_ok() {
                // Count only base64 content. JSON syntax and metadata remain charged.
                bytes += image.split_once(',').map_or(0, |(_, data)| data.len());
            }
        }
    });
    if result.is_ok() && de.end().is_ok() {
        bytes
    } else {
        0
    }
}

fn validate_chat_save(target_key: &str, session: &ChatSessionSave) -> Result<(), String> {
    // SQLite is local even for an SSH conversation. Keep piManagementTargetKey's
    // revision and workspace checks in addition to the database profile key.
    let image_target = match &session.execution_binding {
        ExecutionBinding::Local { target_id } if target_key == "local" && target_id == "local" => {
            "local:".to_owned()
        }
        ExecutionBinding::Ssh {
            profile_id,
            profile_revision,
            remote_cwd,
            ..
        } if target_key == format!("ssh:{profile_id}") => {
            format!("ssh:{profile_id}@{profile_revision}:{remote_cwd}")
        }
        _ => {
            return validate_session_payload(&session.name, &session.preview, &session.messages)
                .map_err(|error| error.to_string());
        }
    };
    validate_local_session_payload(
        &session.name,
        &session.preview,
        &session.messages,
        |messages| direct_image_bytes(messages, &image_target),
    )
    .map_err(|error| error.to_string())
}

/// Upsert — `updated_at` is stamped server-side so ordering survives clock weirdness.
#[tauri::command]
pub fn chat_session_save(
    db: State<'_, ChatDb>,
    target_key: String,
    session: ChatSessionSave,
) -> Result<(), String> {
    validate_chat_save(&target_key, &session)?;
    let key = crate::projects::project_key(&session.project_root);
    let execution_binding = serde_json::to_string(&session.execution_binding)
        .map_err(|error| format!("serialize execution binding: {error}"))?;
    let source = if session.source == "native" {
        "native"
    } else {
        "cache"
    };
    with_db(&db, |conn| {
        let changed = conn
            .execute(
                "INSERT INTO chat_sessions (
                   id, name, session_path, preview, messages, project_root, execution_binding,
                   target_key, authority_session_id, source, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
                 ON CONFLICT(id) DO UPDATE SET
                   name = excluded.name,
                   session_path = excluded.session_path,
                   preview = excluded.preview,
                   messages = CASE
                       -- An empty restore must not erase a real cached transcript.
                       WHEN TRIM(excluded.messages) = '[]' AND TRIM(chat_sessions.messages) <> '[]' THEN chat_sessions.messages
                       ELSE excluded.messages
                   END,
                   project_root = excluded.project_root,
                   execution_binding = excluded.execution_binding,
                   authority_session_id = COALESCE(excluded.authority_session_id, chat_sessions.authority_session_id),
                   source = CASE WHEN chat_sessions.source = 'native' THEN 'native' ELSE excluded.source END,
                   updated_at = CASE WHEN ?13 THEN chat_sessions.updated_at ELSE excluded.updated_at END
                 WHERE chat_sessions.target_key = excluded.target_key",
                params![
                    session.id,
                    session.name,
                    session.session_path,
                    session.preview,
                    session.messages,
                    key,
                    execution_binding,
                    target_key,
                    session.authority_session_id,
                    source,
                    session.created_at,
                    now_ms(),
                    session.preserve_updated_at
                ],
            )
            .map_err(|error| error.to_string())?;
        if changed == 0 {
            return Err("session id belongs to a different execution target".into());
        }
        Ok(())
    })
}

#[tauri::command]
pub fn chat_session_rename(
    db: State<'_, ChatDb>,
    project_root: String,
    target_key: String,
    id: String,
    name: String,
) -> Result<(), String> {
    let key = crate::projects::project_key(&project_root);
    with_db(&db, |conn| {
        conn.execute(
            "UPDATE chat_sessions SET name = ?4, updated_at = ?5
             WHERE id = ?1 AND project_root = ?2 AND target_key = ?3",
            params![id, key, target_key, name, now_ms()],
        )
        .map(|_| ())
        .map_err(|error| error.to_string())
    })
}

fn save_recycled_locations(
    conn: &Connection,
    tombstone_id: i64,
    outcome: &SessionTrashOutcome,
) -> Result<(), String> {
    let changed = conn
        .execute(
            "UPDATE chat_session_tombstones
             SET trash_file = ?2, trash_directory = ?3
             WHERE tombstone_id = ?1",
            params![
                tombstone_id,
                outcome.file.as_deref(),
                outcome.directory.as_deref(),
            ],
        )
        .map_err(|error| error.to_string())?;
    if changed != 1 {
        return Err("recycle-bin record disappeared while saving moved files".into());
    }
    Ok(())
}

fn verify_recycle_rollback(
    recycled: &SessionTrashOutcome,
    restored: &SessionRestoreOutcome,
) -> Result<(), String> {
    if recycled.file.is_some() && !restored.file_restored {
        return Err("recycled transcript was not restored to its original path".into());
    }
    if recycled.directory.is_some() && !restored.directory_restored {
        return Err("recycled subagent runs were not restored to their original path".into());
    }
    Ok(())
}

fn finish_recycle_location_update(
    database_result: Result<(), String>,
    rollback: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let Err(database_error) = database_result else {
        return Ok(());
    };
    match rollback() {
        Ok(()) => Ok(()),
        Err(rollback_error) => Err(format!(
            "could not save recycled file locations: {database_error}; rollback also failed: {rollback_error}"
        )),
    }
}

#[tauri::command]
pub fn chat_session_delete(
    db: State<'_, ChatDb>,
    project_root: String,
    target_key: String,
    id: String,
) -> Result<(), String> {
    let key = crate::projects::project_key(&project_root);
    let recycled = with_db(&db, |conn| {
        let transaction = conn.transaction().map_err(|error| error.to_string())?;
        let row = transaction
            .query_row(
                "SELECT name, session_path, preview, execution_binding,
                        authority_session_id, source, messages, created_at, updated_at
                 FROM chat_sessions
                 WHERE id = ?1 AND project_root = ?2 AND target_key = ?3",
                params![id, key, target_key],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, Option<String>>(4)?,
                        row.get::<_, String>(5)?,
                        row.get::<_, String>(6)?,
                        row.get::<_, i64>(7)?,
                        row.get::<_, i64>(8)?,
                    ))
                },
            )
            .optional()
            .map_err(|error| error.to_string())?;
        let Some((
            name,
            session_path,
            preview,
            execution_binding,
            authority_session_id,
            source,
            messages,
            created_at,
            updated_at,
        )) = row
        else {
            return Ok(None);
        };

        // A conversation that never materialized a Pi identity has no native
        // transcript to recover. It can still be deleted from the Desktop index,
        // but there is no meaningful recycle-bin file entry to create.
        let recyclable = authority_session_id.is_some() || !session_path.trim().is_empty();
        let mut tombstone_id = None;
        if recyclable {
            transaction
                .execute(
                    "DELETE FROM chat_session_tombstones
                     WHERE target_key = ?1 AND (
                       (?2 IS NOT NULL AND authority_session_id = ?2)
                       OR (?3 <> '' AND session_path = ?3)
                     )",
                    params![target_key, authority_session_id, session_path],
                )
                .map_err(|error| error.to_string())?;
            let deleted_at = now_ms();
            transaction
                .execute(
                    "INSERT INTO chat_session_tombstones (
                       target_key, authority_session_id, session_path,
                       session_id, name, preview, messages, project_root,
                       execution_binding, source, created_at, updated_at, deleted_at
                     ) VALUES (?1, ?2, NULLIF(?3, ''), ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
                    params![
                        target_key,
                        authority_session_id,
                        session_path,
                        id,
                        name,
                        preview,
                        messages,
                        key,
                        execution_binding,
                        source,
                        created_at,
                        updated_at,
                        deleted_at,
                    ],
                )
                .map_err(|error| error.to_string())?;
            tombstone_id = Some(transaction.last_insert_rowid());
        }
        transaction
            .execute(
                "DELETE FROM chat_sessions
                 WHERE id = ?1 AND project_root = ?2 AND target_key = ?3",
                params![id, key, target_key],
            )
            .map_err(|error| error.to_string())?;
        transaction.commit().map_err(|error| error.to_string())?;
        Ok(tombstone_id.map(|tombstone_id| (tombstone_id, session_path)))
    })?;

    // Row/tombstone first, file move second. A failed move leaves the original
    // transcript hidden by the tombstone, which is recoverable and safe; the
    // opposite order could strand a live DB row pointing at a missing file.
    if target_key == "local" {
        if let Some((tombstone_id, session_path)) = recycled {
            if !session_path.trim().is_empty() {
                if let Ok(outcome) =
                    crate::pi_sessions::recycle_local_transcript(&key, &session_path)
                {
                    if outcome.file.is_some() || outcome.directory.is_some() {
                        let persisted = with_db(&db, |conn| {
                            save_recycled_locations(conn, tombstone_id, &outcome)
                        });
                        // The tombstone still points at the original path when the
                        // location update fails. Put the files back so that fallback
                        // remains truthful and retryable.
                        finish_recycle_location_update(persisted, || {
                            let restored = crate::pi_sessions::restore_local_transcript(
                                &key,
                                &session_path,
                                outcome.file.as_deref(),
                                outcome.directory.as_deref(),
                            )?;
                            verify_recycle_rollback(&outcome, &restored)
                        })?;
                    }
                }
            }
        }
    }
    Ok(())
}

fn recycle_record(
    conn: &Connection,
    project_root: &str,
    target_key: &str,
    tombstone_id: i64,
) -> Result<Option<RecycleRecord>, String> {
    conn.query_row(
        "SELECT tombstone_id, session_id, name, COALESCE(session_path, ''), preview,
                project_root, execution_binding, target_key, authority_session_id,
                source, messages, created_at, updated_at, deleted_at,
                trash_file, trash_directory
         FROM chat_session_tombstones
         WHERE tombstone_id = ?1 AND project_root = ?2 AND target_key = ?3
           AND session_id IS NOT NULL",
        params![tombstone_id, project_root, target_key],
        |row| {
            let binding: String = row.get(6)?;
            Ok(RecycleRecord {
                meta: TrashedSessionMeta {
                    tombstone_id: row.get(0)?,
                    session_id: row.get(1)?,
                    name: row.get(2)?,
                    session_path: row.get(3)?,
                    preview: row.get(4)?,
                    project_root: row.get(5)?,
                    execution_binding: decode_binding(binding),
                    target_key: row.get(7)?,
                    authority_session_id: row.get(8)?,
                    source: row.get(9)?,
                    created_at: row.get(11)?,
                    updated_at: row.get(12)?,
                    deleted_at: row.get(13)?,
                    trash_file: row.get(14)?,
                    trash_directory: row.get(15)?,
                },
                messages: row.get(10)?,
            })
        },
    )
    .optional()
    .map_err(|error| error.to_string())
}

fn restore_recycle_record_in_db(
    conn: &mut Connection,
    record: &RecycleRecord,
    execution_binding: &str,
) -> Result<(), String> {
    let transaction = conn.transaction().map_err(|error| error.to_string())?;
    transaction
        .execute(
            "INSERT INTO chat_sessions (
               id, name, session_path, preview, messages, project_root,
               execution_binding, target_key, authority_session_id, source,
               created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![
                record.meta.session_id,
                record.meta.name,
                record.meta.session_path,
                record.meta.preview,
                record.messages,
                record.meta.project_root,
                execution_binding,
                record.meta.target_key,
                record.meta.authority_session_id,
                record.meta.source,
                record.meta.created_at,
                record.meta.updated_at,
            ],
        )
        .map_err(|error| error.to_string())?;
    transaction
        .execute(
            "DELETE FROM chat_session_tombstones
             WHERE target_key = ?1 AND (
                tombstone_id = ?2
                OR (?3 IS NOT NULL AND authority_session_id = ?3)
                OR (?4 <> '' AND session_path = ?4)
             )",
            params![
                record.meta.target_key,
                record.meta.tombstone_id,
                record.meta.authority_session_id,
                record.meta.session_path,
            ],
        )
        .map_err(|error| error.to_string())?;
    transaction.commit().map_err(|error| error.to_string())
}

fn finish_restore_database(
    database_result: Result<(), String>,
    restored_files: Option<&SessionRestoreOutcome>,
    rollback: impl FnOnce(&SessionRestoreOutcome) -> Result<(), String>,
) -> Result<(), String> {
    let Err(database_error) = database_result else {
        return Ok(());
    };
    if let Some(restored_files) = restored_files {
        if let Err(rollback_error) = rollback(restored_files) {
            return Err(format!(
                "could not restore recycle-bin database record: {database_error}; file rollback also failed: {rollback_error}"
            ));
        }
    }
    Err(format!(
        "could not restore recycle-bin database record: {database_error}"
    ))
}

#[tauri::command]
pub fn chat_session_trash_list(
    db: State<'_, ChatDb>,
    project_root: String,
    target_key: String,
) -> Result<Vec<TrashedSessionMeta>, String> {
    let key = crate::projects::project_key(&project_root);
    with_db(&db, |conn| {
        let mut stmt = conn
            .prepare(
                "SELECT tombstone_id, session_id, name, COALESCE(session_path, ''), preview,
                        project_root, execution_binding, target_key, authority_session_id,
                        source, created_at, updated_at, deleted_at, trash_file, trash_directory
                 FROM chat_session_tombstones
                 WHERE project_root = ?1 AND target_key = ?2 AND session_id IS NOT NULL
                 ORDER BY deleted_at DESC",
            )
            .map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map(params![key, target_key], |row| {
                let binding: String = row.get(6)?;
                Ok(TrashedSessionMeta {
                    tombstone_id: row.get(0)?,
                    session_id: row.get(1)?,
                    name: row.get(2)?,
                    session_path: row.get(3)?,
                    preview: row.get(4)?,
                    project_root: row.get(5)?,
                    execution_binding: decode_binding(binding),
                    target_key: row.get(7)?,
                    authority_session_id: row.get(8)?,
                    source: row.get(9)?,
                    created_at: row.get(10)?,
                    updated_at: row.get(11)?,
                    deleted_at: row.get(12)?,
                    trash_file: row.get(13)?,
                    trash_directory: row.get(14)?,
                })
            })
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())
    })
}

#[tauri::command]
pub fn chat_session_trash_restore(
    db: State<'_, ChatDb>,
    project_root: String,
    target_key: String,
    tombstone_id: i64,
) -> Result<(), String> {
    let key = crate::projects::project_key(&project_root);
    let record = with_db(&db, |conn| {
        recycle_record(conn, &key, &target_key, tombstone_id)
    })?;
    let Some(record) = record else {
        return Ok(());
    };

    // Serialize before moving files so every remaining failure can be compensated.
    let execution_binding = serde_json::to_string(&record.meta.execution_binding)
        .map_err(|error| format!("serialize execution binding: {error}"))?;
    let restored_files = if target_key == "local" {
        Some(crate::pi_sessions::restore_local_transcript(
            &key,
            &record.meta.session_path,
            record.meta.trash_file.as_deref(),
            record.meta.trash_directory.as_deref(),
        )?)
    } else {
        None
    };

    let database_result = with_db(&db, |conn| {
        restore_recycle_record_in_db(conn, &record, &execution_binding)
    });
    finish_restore_database(database_result, restored_files.as_ref(), |restored_files| {
        crate::pi_sessions::rollback_local_transcript_restore(
            &key,
            &record.meta.session_path,
            record.meta.trash_file.as_deref(),
            record.meta.trash_directory.as_deref(),
            restored_files,
        )
    })?;
    Ok(())
}

#[tauri::command]
pub fn chat_session_trash_purge(
    db: State<'_, ChatDb>,
    project_root: String,
    target_key: String,
    tombstone_id: i64,
) -> Result<(), String> {
    let key = crate::projects::project_key(&project_root);
    let record = with_db(&db, |conn| {
        recycle_record(conn, &key, &target_key, tombstone_id)
    })?;
    let Some(record) = record else {
        return Ok(());
    };
    if target_key == "local" {
        crate::pi_sessions::purge_local_transcript(
            &key,
            &record.meta.session_path,
            record.meta.trash_file.as_deref(),
            record.meta.trash_directory.as_deref(),
        )?;
    }
    with_db(&db, |conn| {
        conn.execute(
            "DELETE FROM chat_session_tombstones WHERE tombstone_id = ?1 AND project_root = ?2 AND target_key = ?3",
            params![record.meta.tombstone_id, key, target_key],
        )
        .map(|_| ())
        .map_err(|error| error.to_string())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_matching_direct_image_bytes_receive_extra_storage() {
        use pi_backend_core::chat_store::MAX_SESSION_MESSAGES_BYTES;
        let mut session: ChatSessionSave =
            serde_json::from_str(r#"{"id":"s","name":"","messages":"[]","createdAt":1}"#).unwrap();
        let data = format!("iVBORw0KGgoA{}", "A".repeat(MAX_SESSION_MESSAGES_BYTES / 2));
        session.messages = format!(
            r#"[
            {{"id":"chat","role":"assistant","tools":[{{"id":"other","status":"done"}}]}},
            {{"id":"u","role":"user","imageGeneration":{{"provider":"p","model":"m"}},"images":["data:image/png;base64,{data}"]}},
            {{"id":"a","role":"assistant","imageGeneration":{{"provider":"p","model":"m"}},"tools":[{{"id":"image-a","status":"done","images":["data:image/png;base64,{data}"]}}]}}
        ]"#
        );
        assert_eq!(
            direct_image_bytes(&session.messages, "local:"),
            2 * data.len()
        );
        assert!(validate_chat_save("local", &session).is_ok());
        assert!(validate_chat_save("ssh:host", &session).is_err());
        session.execution_binding = serde_json::from_str(
            r#"{"kind":"ssh","profileId":"p","profileRevision":1,"hostAlias":"host","remoteCwd":"/","launcherProtocolVersion":1}"#,
        ).unwrap();
        assert!(validate_chat_save("local", &session).is_err());
        assert!(validate_chat_save("ssh:p", &session).is_err());
        session.messages = session.messages.replace(
            r#""provider":"p""#,
            r#""provider":"p","targetKey":"ssh:p@1:/""#,
        );
        assert!(validate_chat_save("ssh:p", &session).is_ok());
        assert!(validate_chat_save("ssh:other", &session).is_err());
        session.messages = session.messages.replace("ssh:p@1:/", "ssh:p@2:/");
        assert!(validate_chat_save("ssh:p", &session).is_err());
        session.execution_binding = local_execution_binding();
        assert!(validate_chat_save("local", &session).is_err());
        session.messages = session.messages.replace("imageGeneration", "other");
        assert!(validate_chat_save("local", &session).is_err());
        session.messages = format!(
            r#"[{{"id":"u","role":"user","imageGeneration":{{"provider":"p","model":"m"}},"images":["data:image/png;base64,iVBORw0KGgo="],"text":"{}"}}]"#,
            "x".repeat(MAX_SESSION_MESSAGES_BYTES)
        );
        assert!(validate_chat_save("local", &session).is_err());
    }

    #[test]
    fn invalid_image_turns_do_not_discount_non_image_content() {
        let message = r#"[{"id":"a","role":"assistant","imageGeneration":{"provider":"p","model":"m"},"tools":[{"id":"image-a","status":"done","images":["data:image/png;base64,iVBORw0KGgo="]}]}]"#;
        assert_eq!(direct_image_bytes(message, "local:"), 12);
        for invalid in [
            message.replace("image-a", "image-b"),
            message.replace("done", "running"),
            message.replace("image/png", "image/gif"),
            message.replace("imageGeneration", "other"),
            format!("{message} trailing"),
        ] {
            assert_eq!(direct_image_bytes(&invalid, "local:"), 0);
        }
    }

    fn restore_fixture() -> (Connection, RecycleRecord) {
        let mut conn = Connection::open_in_memory().expect("in-memory database");
        configure_and_migrate(&mut conn, None).expect("schema");
        let record = RecycleRecord {
            meta: TrashedSessionMeta {
                tombstone_id: 1,
                session_id: "session-1".into(),
                name: "Recovered".into(),
                session_path: "/sessions/session-1.jsonl".into(),
                preview: "preview".into(),
                project_root: "/project".into(),
                execution_binding: local_execution_binding(),
                target_key: "local".into(),
                authority_session_id: Some("authority-1".into()),
                source: "native".into(),
                created_at: 10,
                updated_at: 20,
                deleted_at: 30,
                trash_file: Some("/trash/session-1.jsonl".into()),
                trash_directory: None,
            },
            messages: "[]".into(),
        };
        conn.execute(
            "INSERT INTO chat_session_tombstones (
               tombstone_id, target_key, authority_session_id, session_path,
               session_id, name, preview, messages, project_root, execution_binding,
               source, created_at, updated_at, trash_file, deleted_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
            params![
                record.meta.tombstone_id,
                record.meta.target_key,
                record.meta.authority_session_id,
                record.meta.session_path,
                record.meta.session_id,
                record.meta.name,
                record.meta.preview,
                record.messages,
                record.meta.project_root,
                serde_json::to_string(&record.meta.execution_binding).unwrap(),
                record.meta.source,
                record.meta.created_at,
                record.meta.updated_at,
                record.meta.trash_file,
                record.meta.deleted_at,
            ],
        )
        .expect("tombstone");
        (conn, record)
    }

    fn row_count(conn: &Connection, table: &str) -> i64 {
        conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
            row.get(0)
        })
        .unwrap()
    }

    #[test]
    fn restore_insert_failure_runs_file_compensation_and_keeps_tombstone() {
        let (mut conn, record) = restore_fixture();
        conn.execute(
            "INSERT INTO chat_sessions (id, created_at, updated_at) VALUES (?1, 1, 1)",
            [&record.meta.session_id],
        )
        .expect("conflicting live row");

        let database_result = restore_recycle_record_in_db(
            &mut conn,
            &record,
            &serde_json::to_string(&record.meta.execution_binding).unwrap(),
        );
        assert!(database_result.is_err());

        let receipt = SessionRestoreOutcome {
            file_restored: true,
            directory_restored: false,
        };
        let mut rolled_back = false;
        let error = finish_restore_database(database_result, Some(&receipt), |_| {
            rolled_back = true;
            Ok(())
        })
        .expect_err("restore must report the database failure");
        assert!(rolled_back);
        assert!(error.contains("could not restore recycle-bin database record"));

        let combined =
            finish_restore_database(Err("insert blocked".into()), Some(&receipt), |_| {
                Err("trash path occupied".into())
            })
            .expect_err("restore compensation failure must be included");
        assert!(combined.contains("insert blocked"));
        assert!(combined.contains("file rollback also failed: trash path occupied"));
        assert_eq!(row_count(&conn, "chat_session_tombstones"), 1);
        assert_eq!(row_count(&conn, "chat_sessions"), 1);
    }

    #[test]
    fn restore_delete_failure_rolls_back_insert() {
        let (mut conn, record) = restore_fixture();
        conn.execute_batch(
            "CREATE TRIGGER fail_tombstone_delete
             BEFORE DELETE ON chat_session_tombstones
             BEGIN SELECT RAISE(ABORT, 'delete blocked'); END;",
        )
        .unwrap();

        let error = restore_recycle_record_in_db(
            &mut conn,
            &record,
            &serde_json::to_string(&record.meta.execution_binding).unwrap(),
        )
        .expect_err("delete trigger must abort restore");
        assert!(error.contains("delete blocked"));
        assert_eq!(row_count(&conn, "chat_sessions"), 0);
        assert_eq!(row_count(&conn, "chat_session_tombstones"), 1);
    }

    #[test]
    fn restore_commit_failure_rolls_back_insert_and_delete() {
        let (mut conn, record) = restore_fixture();
        conn.execute_batch(
            "CREATE TABLE restore_commit_parent (id INTEGER PRIMARY KEY);
             CREATE TABLE restore_commit_child (
               parent_id INTEGER REFERENCES restore_commit_parent(id)
                 DEFERRABLE INITIALLY DEFERRED
             );
             CREATE TRIGGER fail_restore_commit
             AFTER INSERT ON chat_sessions
             BEGIN INSERT INTO restore_commit_child(parent_id) VALUES (99); END;",
        )
        .unwrap();

        let error = restore_recycle_record_in_db(
            &mut conn,
            &record,
            &serde_json::to_string(&record.meta.execution_binding).unwrap(),
        )
        .expect_err("deferred foreign key must fail commit");
        assert!(error.to_ascii_lowercase().contains("foreign key"));
        assert_eq!(row_count(&conn, "chat_sessions"), 0);
        assert_eq!(row_count(&conn, "chat_session_tombstones"), 1);
    }

    #[test]
    fn recycle_location_update_failure_restores_files_or_reports_both_errors() {
        let (conn, _) = restore_fixture();
        conn.execute_batch(
            "CREATE TRIGGER fail_location_update
             BEFORE UPDATE OF trash_file, trash_directory ON chat_session_tombstones
             BEGIN SELECT RAISE(ABORT, 'update blocked'); END;",
        )
        .unwrap();
        let outcome = SessionTrashOutcome {
            file: Some("/trash/session-1.jsonl".into()),
            directory: None,
            skipped: None,
        };
        let database_result = save_recycled_locations(&conn, 1, &outcome);
        assert!(database_result.is_err());

        let mut rolled_back = false;
        finish_recycle_location_update(database_result, || {
            rolled_back = true;
            Ok(())
        })
        .expect("successful file rollback leaves a consistent tombstone fallback");
        assert!(rolled_back);

        let missing_receipt = SessionRestoreOutcome::default();
        let verification_error = verify_recycle_rollback(&outcome, &missing_receipt)
            .expect_err("a missing expected move cannot count as compensated");
        assert!(verification_error.contains("transcript was not restored"));

        let error = finish_recycle_location_update(Err("update blocked".into()), || {
            Err("file occupied".into())
        })
        .expect_err("dual failure must not be hidden");
        assert!(error.contains("update blocked"));
        assert!(error.contains("rollback also failed: file occupied"));
    }
}
