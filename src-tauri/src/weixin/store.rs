use super::{
    ilink::{self, AccountInfo},
    interaction::QuestionView,
    Replies,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::{
    path::Path,
    sync::{Arc, Mutex, MutexGuard},
};

pub(super) type Result<T> = std::result::Result<T, &'static str>;

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Binding {
    pub account: AccountInfo,
    pub key: String,
    pub targets: Vec<String>,
    pub auto_connect: bool,
    pub paused: bool,
    pub replies: Replies,
}

#[derive(Clone)]
pub(super) struct Store(Arc<Mutex<Connection>>);

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Record {
    pub id: i64,
    pub target_id: String,
    pub label: String,
    pub kind: String,
    pub prompt: String,
    pub answer: String,
    pub state: String,
    pub created_at: u64,
    pub conversation_id: i64,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Conversation {
    pub id: i64,
    pub title: String,
    pub updated_at: u64,
}

#[derive(Clone, Debug, PartialEq)]
pub(super) struct Detached {
    pub task: i64,
    pub remote: String,
    pub sent: bool,
    pub stop: bool,
    pub started: u64,
}

const FIELDS: &str = "id,target,label,kind,prompt,answer,state,created,conversation";
fn row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Record> {
    Ok(Record {
        id: r.get(0)?,
        target_id: r.get(1)?,
        label: r.get(2)?,
        kind: r.get(3)?,
        prompt: r.get(4)?,
        answer: r.get(5)?,
        state: r.get(6)?,
        created_at: r.get(7)?,
        conversation_id: r.get(8)?,
    })
}

fn db<T>(value: rusqlite::Result<T>) -> Result<T> {
    value.map_err(|_| "storage")
}

impl Store {
    pub fn lock_instance(path: &Path) -> Result<Connection> {
        let connection = db(Connection::open(path))?;
        db(connection.busy_timeout(std::time::Duration::ZERO))?;
        db(connection.execute_batch("BEGIN EXCLUSIVE"))?;
        Ok(connection)
    }

    pub fn open(path: Option<&Path>) -> Result<Self> {
        let mut connection = db(match path {
            Some(path) => Connection::open(path),
            None => Connection::open_in_memory(),
        })?;
        db(connection.execute_batch(
            "
            PRAGMA synchronous=FULL;
            PRAGMA secure_delete=FAST;
            CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS session (target TEXT PRIMARY KEY, path TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS session_source (target TEXT PRIMARY KEY, task INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS conversation (
                id INTEGER PRIMARY KEY, target TEXT NOT NULL, title TEXT NOT NULL,
                updated INTEGER NOT NULL, path TEXT, source_task INTEGER, last_attempt INTEGER
            );
            CREATE INDEX IF NOT EXISTS conversation_target ON conversation(target,updated,id);
            CREATE TABLE IF NOT EXISTS selected_conversation (
                target TEXT PRIMARY KEY, conversation INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS detached (
                task INTEGER PRIMARY KEY, remote TEXT NOT NULL, sent INTEGER NOT NULL DEFAULT 0,
                stop INTEGER NOT NULL DEFAULT 0, started INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS detached_interaction_delivery (
                task INTEGER NOT NULL, request TEXT NOT NULL, delivered INTEGER NOT NULL,
                PRIMARY KEY(task, request)
            );
            CREATE TABLE IF NOT EXISTS task_reply (
                task INTEGER PRIMARY KEY, context TEXT NOT NULL,
                pending INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS task_question (
                task INTEGER PRIMARY KEY, request TEXT NOT NULL, revision TEXT NOT NULL,
                expires INTEGER NOT NULL, prompt TEXT NOT NULL, draft TEXT NOT NULL,
                feedback TEXT, input TEXT
            );
            CREATE TABLE IF NOT EXISTS task_attachment (
                task INTEGER NOT NULL, position INTEGER NOT NULL, name TEXT NOT NULL,
                mime TEXT, bytes BLOB NOT NULL, PRIMARY KEY(task, position)
            );
            CREATE TABLE IF NOT EXISTS task (
                id INTEGER PRIMARY KEY, message_id TEXT NOT NULL UNIQUE,
                target TEXT NOT NULL, label TEXT NOT NULL, kind TEXT NOT NULL,
                prompt TEXT NOT NULL, answer TEXT NOT NULL DEFAULT '',
                state TEXT NOT NULL, created INTEGER NOT NULL, conversation INTEGER
            );
        ",
        ))?;
        migrate_conversations(&mut connection)?;
        Ok(Self(Arc::new(Mutex::new(connection))))
    }

    fn conn(&self) -> Result<MutexGuard<'_, Connection>> {
        self.0.lock().map_err(|_| "storage")
    }

    pub fn get(&self, key: &str) -> Result<String> {
        Ok(db(self
            .conn()?
            .query_row("SELECT value FROM meta WHERE key=?1", [key], |r| r.get(0))
            .optional())?
        .unwrap_or_default())
    }

    pub fn set(&self, key: &str, value: &str) -> Result<()> {
        db(self.conn()?.execute(
            "INSERT OR REPLACE INTO meta VALUES (?1,?2)",
            params![key, value],
        ))?;
        Ok(())
    }

    pub fn binding(&self) -> Result<Option<Binding>> {
        let data = self.get("binding")?;
        if data.is_empty() {
            Ok(None)
        } else {
            serde_json::from_str(&data).map(Some).map_err(|_| "storage")
        }
    }

    pub fn save(&self, binding: &Binding) -> Result<()> {
        self.set(
            "binding",
            &serde_json::to_string(binding).map_err(|_| "storage")?,
        )
    }

    pub fn link(&self, binding: &Binding, reset_cursor: bool) -> Result<()> {
        let data = serde_json::to_string(binding).map_err(|_| "storage")?;
        let mut connection = self.conn()?;
        let transaction = db(connection.transaction())?;
        // Attachments and reply tokens belong to the original binding.
        db(transaction.execute(
            "UPDATE task SET state='stopped' WHERE id IN (SELECT task FROM task_attachment)",
            [],
        ))?;
        db(transaction.execute("DELETE FROM task_attachment", []))?;
        // A new login establishes a new reply scope, even when the bot identity stays the same.
        db(transaction.execute("DELETE FROM task_reply", []))?;
        db(transaction.execute("DELETE FROM task_question", []))?;
        db(transaction.execute(
            "UPDATE task SET state='stopped' WHERE state IN ('offline','waiting_target')",
            [],
        ))?;
        if reset_cursor {
            db(transaction.execute("DELETE FROM meta WHERE key='cursor'", []))?;
            db(transaction.execute("DELETE FROM seen", []))?;
        }
        db(transaction.execute("INSERT OR REPLACE INTO meta VALUES ('binding',?1)", [data]))?;
        db(transaction.commit())
    }

    pub fn clear(&self) -> Result<()> {
        let mut connection = self.conn()?;
        let transaction = db(connection.transaction())?;
        db(transaction.execute_batch(
            "DELETE FROM meta; DELETE FROM task_attachment; DELETE FROM task; DELETE FROM seen; DELETE FROM session;
             DELETE FROM detached; DELETE FROM detached_interaction_delivery;
             DELETE FROM task_question;
             DELETE FROM session_source; DELETE FROM task_reply;
             DELETE FROM selected_conversation; DELETE FROM conversation;",
        ))?;
        db(transaction.commit())
    }

    pub fn recover(&self) -> Result<()> {
        let mut connection = self.conn()?;
        let transaction = db(connection.transaction())?;
        db(transaction.execute_batch(
            "UPDATE task_question SET input=NULL WHERE input IS NOT NULL;
             DELETE FROM task_question WHERE task NOT IN (SELECT task FROM detached);
             DELETE FROM task_reply WHERE task IN (
                SELECT id FROM task WHERE state='queued'
                OR (state IN ('running','awaiting_input') AND id NOT IN (SELECT task FROM detached))
             );
             UPDATE task SET state=CASE WHEN state='queued' THEN 'confirm' ELSE 'unknown' END
             WHERE state='queued' OR (state IN ('running','awaiting_input')
                AND id NOT IN (SELECT task FROM detached));
             DELETE FROM task_attachment WHERE task IN (SELECT id FROM task WHERE state='unknown');",
        ))?;
        db(transaction.commit())
    }

    pub fn save_question(
        &self,
        question: &QuestionView,
        request: &str,
        expires: u64,
        draft: &str,
    ) -> Result<()> {
        db(self.conn()?.execute(
            "INSERT OR REPLACE INTO task_question(task,request,revision,expires,prompt,draft,feedback)
             SELECT ?1,?2,?3,?4,?5,?6,?7 WHERE EXISTS
             (SELECT 1 FROM task WHERE id=?1 AND state='awaiting_input')",
            params![question.task_id, request, question.revision, expires, question.prompt, draft, question.feedback],
        ))?;
        Ok(())
    }

    pub fn question_draft(&self, task: i64, request: &str) -> Result<Option<String>> {
        db(self
            .conn()?
            .query_row(
                "SELECT draft FROM task_question WHERE task=?1 AND request=?2 AND expires>?3",
                params![task, request, ilink::now_ms()],
                |row| row.get(0),
            )
            .optional())
    }

    pub fn question_view(&self) -> Result<Option<QuestionView>> {
        db(self
            .conn()?
            .query_row(
                "SELECT q.task,q.revision,q.prompt,q.feedback FROM task_question q
             JOIN task ON task.id=q.task
             WHERE task.state='awaiting_input' AND q.expires>?1 AND length(q.revision)=32
             ORDER BY task.id LIMIT 1",
                [ilink::now_ms()],
                |row| {
                    Ok(QuestionView {
                        task_id: row.get(0)?,
                        revision: row.get(1)?,
                        prompt: row.get(2)?,
                        feedback: row.get(3)?,
                    })
                },
            )
            .optional())
    }

    pub fn queue_interaction_input(&self, task: i64, revision: &str, text: &str) -> Result<bool> {
        let text = text.trim();
        if text.is_empty() || text.len() > 32 * 1024 || revision.len() != 32 {
            return Ok(false);
        }
        Ok(db(self.conn()?.execute(
            "UPDATE task_question SET input=?1 WHERE task=?2 AND revision=?3
             AND expires>?4 AND input IS NULL AND EXISTS
             (SELECT 1 FROM task WHERE id=?2 AND state='awaiting_input')",
            params![text, task, revision, ilink::now_ms()],
        ))? == 1)
    }

    pub fn take_question_input(
        &self,
        task: i64,
        request: &str,
        revision: &str,
    ) -> Result<Option<String>> {
        let mut connection = self.conn()?;
        let transaction =
            db(connection.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate))?;
        let input = db(transaction
            .query_row(
                "SELECT input FROM task_question WHERE task=?1 AND request=?2
             AND revision=?3 AND input IS NOT NULL AND expires>?4",
                params![task, request, revision, ilink::now_ms()],
                |row| row.get(0),
            )
            .optional())?;
        if input.is_some() {
            db(transaction.execute(
                "UPDATE task_question SET input=NULL,revision='' WHERE task=?1",
                [task],
            ))?;
        }
        db(transaction.commit())?;
        Ok(input)
    }

    pub fn clear_question(&self, task: i64) -> Result<()> {
        db(self
            .conn()?
            .execute("DELETE FROM task_question WHERE task=?1", [task]))?;
        Ok(())
    }

    pub fn begin_detached(&self, id: i64, remote: &str, now: u64) -> Result<Option<Detached>> {
        let mut connection = self.conn()?;
        let transaction = db(connection.transaction())?;
        if db(transaction.execute(
            "UPDATE task SET state='running' WHERE id=?1 AND state='queued'",
            [id],
        ))? == 0
        {
            return Ok(None);
        }
        db(transaction.execute(
            "INSERT INTO detached(task,remote,started) VALUES (?1,?2,?3)",
            params![id, remote, now],
        ))?;
        db(transaction.commit())?;
        Ok(Some(Detached {
            task: id,
            remote: remote.to_owned(),
            sent: false,
            stop: false,
            started: now,
        }))
    }

    pub fn pending_detached(&self) -> Result<Option<Detached>> {
        db(self.conn()?.query_row(
            "SELECT detached.task,remote,sent,stop,started FROM detached JOIN task ON task.id=detached.task
             WHERE task.state IN ('running','awaiting_input') ORDER BY task.id LIMIT 1",
            [],
            |row| Ok(Detached {task:row.get(0)?,remote:row.get(1)?,sent:row.get(2)?,stop:row.get(3)?,started:row.get(4)?}),
        ).optional())
    }

    pub fn has_running_detached(&self) -> Result<bool> {
        Ok(self.pending_detached()?.is_some())
    }

    pub fn mark_detached_send(&self, id: i64) -> Result<bool> {
        Ok(db(self.conn()?.execute(
            "UPDATE detached SET sent=1 WHERE task=?1 AND sent=0 AND stop=0",
            [id],
        ))? == 1)
    }

    pub fn request_detached_stop(&self, id: i64) -> Result<()> {
        db(self
            .conn()?
            .execute("UPDATE detached SET stop=1 WHERE task=?1", [id]))?;
        Ok(())
    }

    pub fn detached_interaction_delivered(&self, id: i64, request: &str) -> Result<Option<bool>> {
        db(self
            .conn()?
            .query_row(
                "SELECT delivered FROM detached_interaction_delivery WHERE task=?1 AND request=?2",
                params![id, request],
                |row| row.get(0),
            )
            .optional())
    }

    pub fn record_detached_interaction_delivery(
        &self,
        id: i64,
        request: &str,
        delivered: bool,
    ) -> Result<()> {
        let changed = db(self.conn()?.execute(
            "INSERT INTO detached_interaction_delivery(task,request,delivered)
             SELECT ?1,?2,?3 WHERE EXISTS (SELECT 1 FROM detached WHERE task=?1)
             ON CONFLICT(task,request) DO UPDATE SET delivered=MAX(delivered,excluded.delivered)",
            params![id, request, delivered],
        ))?;
        if changed == 1 {
            Ok(())
        } else {
            Err("storage")
        }
    }

    pub fn finish(
        &self,
        id: i64,
        target: &str,
        state: &str,
        answer: &str,
        path: Option<&str>,
    ) -> Result<()> {
        let mut connection = self.conn()?;
        let transaction = db(connection.transaction())?;
        if db(transaction.execute(
            "UPDATE task SET state=?1,answer=?2 WHERE id=?3 AND state IN ('running','awaiting_input') AND target=?4",
            params![state, answer, id, target],
        ))? == 1
        {
            if let Some(path) = path {
                db(transaction.execute(
                    "UPDATE conversation SET path=?1,source_task=?2
                     WHERE target=?3 AND id=(SELECT conversation FROM task WHERE id=?2)",
                    params![path, id, target],
                ))?;
            }
            db(transaction.execute("DELETE FROM task_attachment WHERE task=?1", [id]))?;
            db(transaction.execute("DELETE FROM detached WHERE task=?1", [id]))?;
            db(transaction.execute("DELETE FROM task_question WHERE task=?1", [id]))?;
            db(transaction.execute("DELETE FROM detached_interaction_delivery WHERE task=?1", [id]))?;
            if matches!(state, "done" | "failed" | "unknown" | "interaction_unavailable" | "interaction_expired") {
                db(transaction.execute("UPDATE task_reply SET pending=1 WHERE task=?1", [id]))?;
            } else {
                db(transaction.execute("DELETE FROM task_reply WHERE task=?1", [id]))?;
            }
        }
        db(transaction.commit())
    }

    pub fn fork_source(&self, id: i64) -> Result<Option<(Record, String)>> {
        db(self.conn()?.query_row(
            "SELECT t.id,t.target,t.label,t.kind,t.prompt,t.answer,t.state,t.created,t.conversation,c.path
             FROM task t JOIN conversation c ON c.id=t.conversation AND c.target=t.target
             WHERE t.id=?1 AND t.state='done' AND c.path IS NOT NULL AND c.last_attempt=t.id
             AND (c.source_task IS NULL OR c.source_task=t.id)
             AND NOT EXISTS (SELECT 1 FROM task running
                            WHERE running.conversation=t.conversation
                            AND running.state IN ('running','awaiting_input'))",
            [id],
            |result| Ok((row(result)?, result.get(9)?)),
        ).optional())
    }

    pub fn claim(&self, id: &str) -> Result<bool> {
        Ok(db(self.conn()?.execute(
            "INSERT OR IGNORE INTO seen
                 SELECT ?1 WHERE NOT EXISTS (SELECT 1 FROM task WHERE message_id=?1)",
            [id],
        ))? == 1)
    }

    pub fn seen_message(&self, id: &str) -> Result<bool> {
        message_exists(&*self.conn()?, id)
    }

    pub fn stage(
        &self,
        message_id: &str,
        target: &super::runner::Target,
        prompt: &str,
        created: u64,
        state: &str,
        context: &str,
    ) -> Result<Option<i64>> {
        self.stage_with_attachments(message_id, target, prompt, created, state, context, &[])
    }

    pub fn stage_with_attachments(
        &self,
        message_id: &str,
        target: &super::runner::Target,
        prompt: &str,
        created: u64,
        state: &str,
        context: &str,
        files: &[super::attachment::Attachment],
    ) -> Result<Option<i64>> {
        let mut connection = self.conn()?;
        let transaction = db(connection.transaction())?;
        if !files.is_empty() {
            let (used, pending): (usize, usize) = db(transaction.query_row(
                "SELECT COALESCE(SUM(length(bytes)),0),COUNT(DISTINCT task) FROM task_attachment",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            ))?;
            if pending >= 32 {
                return Err("attachmentCapacity");
            }
            let incoming: usize = files.iter().map(|file| file.bytes.len()).sum();
            if incoming > super::attachment::MAX_BYTES
                || used.saturating_add(incoming) > 64 * 1024 * 1024
            {
                return Err("attachmentCapacity");
            }
        }
        if message_exists(&transaction, message_id)? {
            return Ok(None);
        }
        let conversation = match active_conversation_id(&transaction, &target.id)? {
            Some(id) => id,
            None => insert_conversation(&transaction, &target.id, created)?,
        };
        db(transaction.execute(
            "INSERT INTO task(message_id,target,label,kind,prompt,state,created,conversation)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
            params![
                message_id,
                target.id,
                target.label,
                target.kind,
                prompt,
                state,
                created,
                conversation
            ],
        ))?;
        let id = transaction.last_insert_rowid();
        for (position, file) in files.iter().enumerate() {
            db(transaction.execute(
                "INSERT INTO task_attachment(task,position,name,mime,bytes) VALUES(?1,?2,?3,?4,?5)",
                params![id, position, file.name, file.mime, file.bytes],
            ))?;
        }
        if matches!(state, "queued" | "offline") {
            save_reply_context(&transaction, id, context)?;
        }
        db(transaction.execute(
            "UPDATE conversation SET updated=MAX(updated,?1),
             title=CASE WHEN title='' THEN ?2 ELSE title END WHERE id=?3",
            params![created, title_from_prompt(prompt), conversation],
        ))?;
        db(transaction.commit())?;
        Ok(Some(id))
    }

    pub fn attachments(&self, task: i64) -> Result<Vec<super::attachment::Attachment>> {
        let connection = self.conn()?;
        let mut query = db(connection.prepare(
            "SELECT name,mime,bytes FROM task_attachment WHERE task=?1 ORDER BY position",
        ))?;
        let files = db(query.query_map([task], |row| {
            Ok(super::attachment::Attachment {
                name: row.get(0)?,
                mime: row.get(1)?,
                bytes: row.get(2)?,
            })
        }))?;
        db(files.collect())
    }

    pub fn transition(&self, id: i64, from: &str, to: &str, answer: &str) -> Result<bool> {
        let mut connection = self.conn()?;
        let transaction = db(connection.transaction())?;
        let changed = db(transaction.execute(
            "UPDATE task SET state=?1,answer=?2 WHERE id=?3 AND state=?4",
            params![to, answer, id, from],
        ))? == 1;
        if changed && matches!(to, "stopped" | "failed") {
            db(transaction.execute("DELETE FROM task_attachment WHERE task=?1", [id]))?;
        }
        if changed && matches!(to, "confirm" | "stopped" | "failed") {
            db(transaction.execute("DELETE FROM task_reply WHERE task=?1", [id]))?;
        }
        db(transaction.commit())?;
        Ok(changed)
    }

    pub fn confirm(&self, id: i64, context: &str) -> Result<bool> {
        let mut connection = self.conn()?;
        let transaction = db(connection.transaction())?;
        let changed = db(transaction.execute(
            "UPDATE task SET state='queued',answer='' WHERE id=?1 AND state='confirm'",
            [id],
        ))? == 1;
        if changed {
            save_reply_context(&transaction, id, context)?;
        }
        db(transaction.commit())?;
        Ok(changed)
    }

    pub fn waiting_for_target(&self, target: &str, limit: usize) -> Result<Vec<(i64, String)>> {
        let connection = self.conn()?;
        let mut statement = db(connection.prepare(
            "SELECT task.id,task_reply.context FROM task
             JOIN task_reply ON task_reply.task=task.id
             WHERE target=?1 AND state='waiting_target' ORDER BY task.id LIMIT ?2",
        ))?;
        let rows =
            db(statement.query_map(params![target, limit], |row| Ok((row.get(0)?, row.get(1)?))))?;
        db(rows.collect())
    }

    pub fn wait_for_target(&self, id: i64, context: &str) -> Result<bool> {
        let mut connection = self.conn()?;
        let transaction = db(connection.transaction())?;
        let changed = db(transaction.execute(
            "UPDATE task SET state='waiting_target' WHERE id=?1 AND state IN ('offline','waiting_target')",
            [id],
        ))? == 1;
        if changed {
            save_reply_context(&transaction, id, context)?;
        }
        db(transaction.commit())?;
        Ok(changed)
    }

    pub fn hold_after_failed_preflight(&self, id: i64) -> Result<()> {
        let mut connection = self.conn()?;
        let transaction = db(connection.transaction())?;
        if db(transaction.execute(
            "UPDATE task SET state='offline' WHERE id=?1 AND state='running'
             AND NOT EXISTS (SELECT 1 FROM detached WHERE task=?1)",
            [id],
        ))? == 1
        {
            db(transaction.execute("UPDATE task_reply SET pending=1 WHERE task=?1", [id]))?;
        }
        db(transaction.commit())
    }

    pub fn route_task(
        &self,
        id: i64,
        target: &super::runner::Target,
        context: &str,
        now: u64,
    ) -> Result<bool> {
        let mut connection = self.conn()?;
        let transaction = db(connection.transaction())?;
        let Some(record) = db(transaction.query_row(
            &format!("SELECT {FIELDS} FROM task WHERE id=?1 AND state IN ('offline','waiting_target')"),
            [id],
            row,
        ).optional())? else {
            return Ok(false);
        };
        let conversation = if record.target_id == target.id {
            record.conversation_id
        } else {
            match active_conversation_id(&transaction, &target.id)? {
                Some(id) => id,
                None => insert_conversation(&transaction, &target.id, now)?,
            }
        };
        db(transaction.execute(
            "UPDATE task SET state='queued',target=?2,label=?3,kind=?4,conversation=?5,answer='' WHERE id=?1",
            params![id, target.id, target.label, target.kind, conversation],
        ))?;
        db(transaction.execute(
            "UPDATE conversation SET updated=MAX(updated,?1),
             title=CASE WHEN title='' THEN ?2 ELSE title END WHERE id=?3",
            params![now, title_from_prompt(&record.prompt), conversation],
        ))?;
        save_reply_context(&transaction, id, context)?;
        db(transaction.execute(
            "INSERT OR REPLACE INTO meta(key,value) VALUES ('active',?1)",
            [&target.id],
        ))?;
        db(transaction.commit())?;
        Ok(true)
    }

    pub fn pending_notification(&self) -> Result<Option<(i64, String)>> {
        db(self
            .conn()?
            .query_row(
                "SELECT task,context FROM task_reply WHERE pending=1 ORDER BY task LIMIT 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional())
    }

    pub fn reply_context(&self, id: i64) -> Result<Option<String>> {
        db(self
            .conn()?
            .query_row(
                "SELECT context FROM task_reply WHERE task=?1",
                [id],
                |row| row.get(0),
            )
            .optional())
    }

    pub fn set_reply_context(&self, id: i64, context: &str) -> Result<()> {
        let connection = self.conn()?;
        save_reply_context(&connection, id, context)
    }

    pub fn consume_notification(&self, id: i64) -> Result<bool> {
        Ok(db(self
            .conn()?
            .execute("DELETE FROM task_reply WHERE task=?1 AND pending=1", [id]))?
            == 1)
    }

    pub fn record(&self, id: i64) -> Result<Option<Record>> {
        db(self
            .conn()?
            .query_row(&format!("SELECT {FIELDS} FROM task WHERE id=?1"), [id], row)
            .optional())
    }

    pub fn history(&self) -> Result<Vec<Record>> {
        self.history_before(None)
    }

    pub fn history_before(&self, before: Option<i64>) -> Result<Vec<Record>> {
        if before.is_some_and(|id| id <= 0) {
            return Err("input");
        }
        let connection = self.conn()?;
        let mut stmt = db(connection.prepare(&format!(
            "SELECT {FIELDS} FROM task WHERE id <= ?1 ORDER BY id DESC LIMIT 100"
        )))?;
        let records = db(stmt.query_map([before.map_or(i64::MAX, |id| id - 1)], row))?;
        db(records.collect())
    }

    pub fn latest_for_target(&self, target: &str) -> Result<Option<Record>> {
        db(self
            .conn()?
            .query_row(
                &format!("SELECT {FIELDS} FROM task WHERE target=?1 ORDER BY id DESC LIMIT 1"),
                [target],
                row,
            )
            .optional())
    }

    pub fn active_conversation(&self, target: &str) -> Result<Option<i64>> {
        active_conversation_id(&*self.conn()?, target)
    }

    pub fn conversations(&self, target: &str) -> Result<Vec<Conversation>> {
        let connection = self.conn()?;
        let mut statement = db(connection.prepare(
            "SELECT c.id,c.title,c.updated FROM conversation c
             LEFT JOIN selected_conversation s ON s.target=c.target AND s.conversation=c.id
             WHERE c.target=?1 ORDER BY s.conversation IS NULL,c.updated DESC,c.id DESC LIMIT 100",
        ))?;
        let rows = db(statement.query_map([target], |r| {
            Ok(Conversation {
                id: r.get(0)?,
                title: r.get(1)?,
                updated_at: r.get(2)?,
            })
        }))?;
        db(rows.collect())
    }

    pub fn create_conversation(&self, target: &str, now: u64) -> Result<i64> {
        let mut connection = self.conn()?;
        let transaction = db(connection.transaction())?;
        let id = insert_conversation(&transaction, target, now)?;
        db(transaction.commit())?;
        Ok(id)
    }

    pub fn select_conversation(&self, target: &str, id: i64) -> Result<bool> {
        Ok(db(self.conn()?.execute(
            "INSERT OR REPLACE INTO selected_conversation(target,conversation)
             SELECT target,id FROM conversation WHERE target=?1 AND id=?2",
            params![target, id],
        ))? == 1)
    }

    pub fn conversation_path(&self, target: &str, id: i64) -> Result<Option<String>> {
        Ok(db(self
            .conn()?
            .query_row(
                "SELECT path FROM conversation WHERE target=?1 AND id=?2",
                params![target, id],
                |r| r.get(0),
            )
            .optional())?
        .flatten())
    }
}

fn message_exists(connection: &Connection, id: &str) -> Result<bool> {
    db(connection.query_row(
        "SELECT EXISTS (
            SELECT 1 FROM seen WHERE id=?1
            UNION ALL SELECT 1 FROM task WHERE message_id=?1
        )",
        [id],
        |row| row.get(0),
    ))
}

fn save_reply_context(connection: &Connection, id: i64, context: &str) -> Result<()> {
    if !context.is_empty() {
        db(connection.execute(
            "INSERT OR REPLACE INTO task_reply(task,context) VALUES (?1,?2)",
            params![id, context],
        ))?;
    }
    Ok(())
}

fn active_conversation_id(connection: &Connection, target: &str) -> Result<Option<i64>> {
    db(connection
        .query_row(
            "SELECT conversation FROM selected_conversation WHERE target=?1",
            [target],
            |r| r.get(0),
        )
        .optional())
}

fn insert_conversation(connection: &Connection, target: &str, now: u64) -> Result<i64> {
    db(connection.execute(
        "INSERT INTO conversation(target,title,updated) VALUES (?1,'',?2)",
        params![target, now],
    ))?;
    let id = connection.last_insert_rowid();
    db(connection.execute(
        "INSERT OR REPLACE INTO selected_conversation VALUES (?1,?2)",
        params![target, id],
    ))?;
    Ok(id)
}

fn title_from_prompt(prompt: &str) -> String {
    prompt
        .split_whitespace()
        .enumerate()
        .flat_map(|(index, word)| (index != 0).then_some(' ').into_iter().chain(word.chars()))
        .filter(|character| !character.is_control())
        .take(44)
        .collect()
}

fn migrate_conversations(connection: &mut Connection) -> Result<()> {
    let transaction = db(connection.transaction())?;
    let has_column = {
        let mut statement = db(transaction.prepare("PRAGMA table_info(task)"))?;
        let columns = db(statement.query_map([], |row| row.get::<_, String>(1)))?;
        db(columns.collect::<rusqlite::Result<Vec<_>>>())?
            .iter()
            .any(|column| column == "conversation")
    };
    if !has_column {
        db(transaction.execute("ALTER TABLE task ADD COLUMN conversation INTEGER", []))?;
        db(transaction.execute_batch(
        "INSERT INTO conversation(target,title,updated,path,source_task,last_attempt)
         SELECT legacy.target,
             COALESCE((SELECT SUBSTR(REPLACE(REPLACE(TRIM(prompt),CHAR(10),' '),CHAR(13),' '),1,44)
                       FROM task t WHERE t.target=legacy.target ORDER BY t.id DESC LIMIT 1),''),
             COALESCE((SELECT MAX(created) FROM task t WHERE t.target=legacy.target),0),
             (SELECT path FROM session WHERE target=legacy.target),
             (SELECT task FROM session_source WHERE target=legacy.target),
             (SELECT MAX(id) FROM task t WHERE t.target=legacy.target
              AND t.state NOT IN ('queued','confirm'))
         FROM (SELECT target FROM session UNION SELECT target FROM task WHERE conversation IS NULL) legacy;
         INSERT INTO selected_conversation(target,conversation)
         SELECT target,id FROM conversation;
         UPDATE task SET conversation=(SELECT conversation FROM selected_conversation WHERE target=task.target)
         WHERE conversation IS NULL;",
        ))?;
    }
    db(transaction.execute_batch(
        "CREATE INDEX IF NOT EXISTS task_conversation ON task(conversation,id);
         CREATE INDEX IF NOT EXISTS task_target ON task(target,id);
         CREATE TRIGGER IF NOT EXISTS remember_attempt AFTER UPDATE OF state ON task
         WHEN NEW.state='running' AND OLD.state!='running'
         BEGIN
            UPDATE conversation SET last_attempt=NEW.id WHERE id=NEW.conversation;
         END;",
    ))?;
    db(transaction.commit())
}

#[cfg(test)]
mod tests {

    #[test]
    fn attachments_follow_rerouted_task_and_are_removed_after_finish() {
        let store = Store::open(None).unwrap();
        let first = super::super::runner::Target::fixture("desktop");
        let second = super::super::runner::Target::fixture("server");
        let files = [super::super::attachment::Attachment {
            name: "report.txt".into(),
            mime: None,
            bytes: b"contents".to_vec(),
        }];
        let id = store
            .stage_with_attachments(
                "wx-attachment",
                &first,
                "Review",
                1,
                "offline",
                "context",
                &files,
            )
            .unwrap()
            .unwrap();
        assert_eq!(
            store
                .stage_with_attachments(
                    "wx-attachment",
                    &first,
                    "Review",
                    1,
                    "offline",
                    "context",
                    &files
                )
                .unwrap(),
            None
        );
        assert!(store.route_task(id, &second, "new-context", 2).unwrap());
        let record = store.record(id).unwrap().unwrap();
        assert_eq!(record.target_id, second.id);
        assert_eq!(record.prompt, "Review");
        assert_eq!(store.attachments(id).unwrap()[0].bytes, b"contents");
        assert!(store.transition(id, "queued", "running", "").unwrap());
        store
            .finish(id, &second.id, "done", "Read report", None)
            .unwrap();
        assert!(store.attachments(id).unwrap().is_empty());
    }

    use super::super::runner::Target;
    use super::*;

    #[test]
    fn awaiting_input_recovers_only_detached_tasks() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("interactions.db");
        let target = Target::fixture("ssh");
        let (attached, detached) = {
            let store = Store::open(Some(&path)).unwrap();
            let attached = store
                .stage("wx-1", &target, "attached", 1, "queued", "old")
                .unwrap()
                .unwrap();
            let detached = store
                .stage("wx-2", &target, "detached", 2, "queued", "old")
                .unwrap()
                .unwrap();
            assert!(store.transition(attached, "queued", "running", "").unwrap());
            assert!(store
                .begin_detached(detached, "remote-2", 2)
                .unwrap()
                .is_some());
            for id in [attached, detached] {
                assert!(store
                    .transition(id, "running", "awaiting_input", "")
                    .unwrap());
            }
            store.set_reply_context(detached, "new").unwrap();
            store
                .record_detached_interaction_delivery(detached, "question-1", true)
                .unwrap();
            store
                .record_detached_interaction_delivery(detached, "question-1", false)
                .unwrap();
            store
                .record_detached_interaction_delivery(detached, "question-2", false)
                .unwrap();
            (attached, detached)
        };
        let store = Store::open(Some(&path)).unwrap();
        store.recover().unwrap();
        assert_eq!(store.record(attached).unwrap().unwrap().state, "unknown");
        assert_eq!(store.reply_context(attached).unwrap(), None);
        assert_eq!(
            store.record(detached).unwrap().unwrap().state,
            "awaiting_input"
        );
        assert_eq!(store.pending_detached().unwrap().unwrap().task, detached);
        assert_eq!(
            store.reply_context(detached).unwrap().as_deref(),
            Some("new")
        );
        assert_eq!(
            store
                .detached_interaction_delivered(detached, "question-1")
                .unwrap(),
            Some(true)
        );
        assert_eq!(
            store
                .detached_interaction_delivered(detached, "question-2")
                .unwrap(),
            Some(false)
        );
        assert_eq!(
            store
                .detached_interaction_delivered(detached, "question-3")
                .unwrap(),
            None
        );
        store
            .finish(detached, &target.id, "interaction_expired", "expired", None)
            .unwrap();
        assert_eq!(
            store.pending_notification().unwrap(),
            Some((detached, "new".into()))
        );
        assert_eq!(
            store
                .detached_interaction_delivered(detached, "question-1")
                .unwrap(),
            None
        );
        assert!(store.pending_detached().unwrap().is_none());
    }

    #[test]
    fn detached_tasks_keep_send_and_stop_intents_across_restart() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("restart.db");
        let target = Target::fixture("ssh");
        let id = {
            let store = Store::open(Some(&path)).unwrap();
            let id = store
                .stage("wx-1", &target, "run", 1, "queued", "reply")
                .unwrap()
                .unwrap();
            assert!(store
                .begin_detached(id, "weixin-remote-01", 123)
                .unwrap()
                .is_some());
            assert!(store.mark_detached_send(id).unwrap());
            assert!(!store.mark_detached_send(id).unwrap());
            store.request_detached_stop(id).unwrap();
            id
        };
        let store = Store::open(Some(&path)).unwrap();
        store.recover().unwrap();
        let task = store.pending_detached().unwrap().unwrap();
        assert_eq!(
            task,
            Detached {
                task: id,
                remote: "weixin-remote-01".into(),
                sent: true,
                stop: true,
                started: 123
            }
        );
        assert_eq!(store.record(id).unwrap().unwrap().state, "running");
        assert!(store.has_running_detached().unwrap());
        assert_eq!(store.pending_notification().unwrap(), None);
        let completed_path = "/var/tmp/completed.jsonl";
        store
            .finish(id, &target.id, "done", "result", Some(completed_path))
            .unwrap();
        assert!(!store.has_running_detached().unwrap());
        assert_eq!(
            store.pending_notification().unwrap(),
            Some((id, "reply".into()))
        );
        assert_eq!(store.fork_source(id).unwrap().unwrap().1, completed_path);

        let newer = store
            .stage("wx-2", &target, "run again", 2, "queued", "")
            .unwrap()
            .unwrap();
        assert!(store.fork_source(id).unwrap().is_some());
        store
            .begin_detached(newer, "weixin-remote-02", 124)
            .unwrap()
            .unwrap();
        assert!(store.fork_source(id).unwrap().is_none());
        store
            .finish(newer, &target.id, "unknown", "unconfirmed", None)
            .unwrap();
        assert!(store.fork_source(id).unwrap().is_none());
    }
    #[test]
    fn only_one_process_can_own_the_saved_channel() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("instance.sqlite3");
        let owner = Store::lock_instance(&path).unwrap();
        assert!(Store::lock_instance(&path).is_err());
        drop(owner);
        assert!(Store::lock_instance(&path).is_ok());
    }

    #[test]
    fn replay_cannot_switch_between_command_and_task() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("dedup.db");
        let target = Target::fixture("local");
        let store = Store::open(Some(&path)).unwrap();
        assert!(store.claim("bot:menu-choice").unwrap());
        assert!(store
            .stage("bot:prompt", &target, "run", 1, "queued", "context")
            .unwrap()
            .is_some());
        drop(store);

        let store = Store::open(Some(&path)).unwrap();
        assert!(store.seen_message("bot:menu-choice").unwrap());
        assert_eq!(
            store
                .stage("bot:menu-choice", &target, "2", 2, "queued", "context")
                .unwrap(),
            None
        );
        assert!(store.seen_message("bot:prompt").unwrap());
        assert!(!store.claim("bot:prompt").unwrap());
        assert!(!store.seen_message("other-bot:prompt").unwrap());
        assert_eq!(store.history().unwrap().len(), 1);
    }

    #[test]
    fn terminal_notification_survives_restart_and_can_be_consumed_once() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("outbox.db");
        let target = Target::fixture("ssh");
        let store = Store::open(Some(&path)).unwrap();
        let id = store
            .stage("bot:task", &target, "run", 1, "confirm", "original")
            .unwrap()
            .unwrap();
        assert!(store.confirm(id, "confirmed").unwrap());
        assert!(!store.confirm(id, "discarded").unwrap());
        assert!(store
            .begin_detached(id, "weixin-remote-01", 2)
            .unwrap()
            .is_some());
        drop(store);

        let store = Store::open(Some(&path)).unwrap();
        store.recover().unwrap();
        assert_eq!(store.pending_notification().unwrap(), None);
        store
            .finish(id, &target.id, "done", "result", None)
            .unwrap();
        drop(store);

        let store = Store::open(Some(&path)).unwrap();
        assert_eq!(
            store.pending_notification().unwrap(),
            Some((id, "confirmed".into()))
        );
        assert!(store.consume_notification(id).unwrap());
        assert!(!store.consume_notification(id).unwrap());
        store
            .finish(id, &target.id, "done", "duplicate", None)
            .unwrap();
        assert_eq!(store.pending_notification().unwrap(), None);
        assert_eq!(store.record(id).unwrap().unwrap().answer, "result");
    }

    #[test]
    fn relink_and_unlink_clear_notification_context() {
        let target = Target::fixture("ssh");
        let store = Store::open(None).unwrap();
        let binding = Binding {
            account: AccountInfo {
                base: "https://example.test/".into(),
                owner: "owner".into(),
                bot: "bot".into(),
            },
            key: String::new(),
            targets: vec![target.id.clone()],
            auto_connect: true,
            paused: false,
            replies: Replies::default(),
        };
        store.link(&binding, false).unwrap();
        let id = store
            .stage("bot:old", &target, "run", 1, "queued", "old")
            .unwrap()
            .unwrap();
        assert!(store
            .begin_detached(id, "weixin-remote-01", 2)
            .unwrap()
            .is_some());
        store.link(&binding, false).unwrap();
        store
            .finish(id, &target.id, "done", "result", None)
            .unwrap();
        assert_eq!(store.pending_notification().unwrap(), None);
        assert_eq!(store.record(id).unwrap().unwrap().answer, "result");

        let id = store
            .stage("bot:new", &target, "run", 2, "queued", "new")
            .unwrap()
            .unwrap();
        assert!(store
            .begin_detached(id, "weixin-remote-02", 3)
            .unwrap()
            .is_some());
        store
            .finish(id, &target.id, "failed", "failed", None)
            .unwrap();
        assert_eq!(
            store.pending_notification().unwrap(),
            Some((id, "new".into()))
        );
        store.clear().unwrap();
        assert_eq!(store.pending_notification().unwrap(), None);
        assert!(!store.seen_message("bot:new").unwrap());
    }

    #[test]
    fn restart_preserves_cursor_and_prevents_automatic_task_replay() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("test.db");
        let target = Target::fixture("ssh");
        let id = {
            let store = Store::open(Some(&path)).unwrap();
            assert!(store.claim("command").unwrap());
            let id = store
                .stage("msg", &target, "test", 1, "queued", "")
                .unwrap()
                .unwrap();
            store
                .stage("offline", &target, "test", 1, "queued", "")
                .unwrap();
            assert!(store.transition(id, "queued", "running", "").unwrap());
            store.set("cursor", "saved").unwrap();
            id
        };
        let store = Store::open(Some(&path)).unwrap();
        store.recover().unwrap();
        assert_eq!(store.get("cursor").unwrap(), "saved");
        assert!(!store.claim("command").unwrap());
        assert_eq!(
            store
                .stage("msg", &target, "test", 1, "queued", "")
                .unwrap(),
            None
        );
        assert_eq!(store.record(id).unwrap().unwrap().state, "unknown");
        assert_eq!(store.record(id + 1).unwrap().unwrap().state, "confirm");
        assert!(!store.transition(id, "queued", "running", "").unwrap());
        assert_eq!(store.conversations("ssh").unwrap().len(), 1);
        assert_eq!(store.conversations("local").unwrap().len(), 0);
    }

    #[test]
    fn history_cursor_keeps_all_turns_when_new_tasks_arrive() {
        let store = Store::open(None).unwrap();
        let target = Target::fixture("host");
        for i in 1..=102 {
            store
                .stage(
                    &format!("wx-{i}"),
                    &target,
                    "question",
                    i,
                    "queued",
                    "context",
                )
                .unwrap();
        }
        let first = store.history().unwrap();
        assert_eq!(first.len(), 100);
        assert_eq!(first[0].id, 102);
        store
            .stage("new", &target, "new task", 103, "queued", "context")
            .unwrap();
        let next = store.history_before(Some(first[99].id)).unwrap();
        assert_eq!(next.iter().map(|r| r.id).collect::<Vec<_>>(), [2, 1]);
        assert_eq!(next[1].conversation_id, first[0].conversation_id);
        assert!(store.history_before(Some(1)).unwrap().is_empty());
        assert!(store.history_before(Some(0)).is_err());
    }

    #[test]
    fn conversation_switch_preserves_queued_tasks_and_paths() {
        let target = Target::fixture("ssh");
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("switch.db");
        let store = Store::open(Some(&path)).unwrap();
        let first = store
            .stage("first", &target, "  原始\n会话  ", 1, "queued", "")
            .unwrap()
            .unwrap();
        let first_conversation = store.record(first).unwrap().unwrap().conversation_id;
        let second_conversation = store.create_conversation(&target.id, 2).unwrap();
        assert_ne!(first_conversation, second_conversation);
        let second = store
            .stage("second", &target, "another", 3, "queued", "")
            .unwrap()
            .unwrap();
        assert_eq!(
            store.record(second).unwrap().unwrap().conversation_id,
            second_conversation
        );

        assert!(store.transition(first, "queued", "running", "").unwrap());
        store
            .finish(
                first,
                &target.id,
                "done",
                "answer",
                Some("/var/tmp/first.jsonl"),
            )
            .unwrap();
        assert_eq!(
            store.fork_source(first).unwrap().unwrap().1,
            "/var/tmp/first.jsonl"
        );
        assert_eq!(
            store
                .conversation_path(&target.id, first_conversation)
                .unwrap()
                .as_deref(),
            Some("/var/tmp/first.jsonl")
        );
        assert_eq!(
            store
                .conversation_path(&target.id, second_conversation)
                .unwrap(),
            None
        );
        assert!(!store
            .select_conversation("local", first_conversation)
            .unwrap());
        assert!(store
            .select_conversation(&target.id, first_conversation)
            .unwrap());
        drop(store);

        let store = Store::open(Some(&path)).unwrap();
        let conversations = store.conversations(&target.id).unwrap();
        assert_eq!(conversations.len(), 2);
        assert_eq!(conversations[0].id, first_conversation);
        assert_eq!(conversations[0].title, "原始 会话");
        assert_eq!(conversations[1].id, second_conversation);
        assert_eq!(
            store.active_conversation(&target.id).unwrap(),
            Some(first_conversation)
        );
        assert_eq!(
            store.record(second).unwrap().unwrap().conversation_id,
            second_conversation
        );
    }

    #[test]
    fn confirming_an_older_task_invalidates_the_fork_until_that_attempt_finishes() {
        let target = Target::fixture("local");
        let store = Store::open(None).unwrap();
        let held = store
            .stage("held", &target, "confirm me", 1, "confirm", "")
            .unwrap()
            .unwrap();
        let later = store
            .stage("later", &target, "run now", 2, "queued", "")
            .unwrap()
            .unwrap();
        assert!(store.transition(later, "queued", "running", "").unwrap());
        let path = "/var/tmp/current.jsonl";
        store
            .finish(later, &target.id, "done", "answer", Some(path))
            .unwrap();
        assert!(store.fork_source(later).unwrap().is_some());
        assert!(store.transition(held, "confirm", "queued", "").unwrap());
        assert!(store.transition(held, "queued", "running", "").unwrap());
        assert!(store.fork_source(later).unwrap().is_none());
        store
            .finish(held, &target.id, "done", "answer", Some(path))
            .unwrap();
        assert_eq!(store.fork_source(held).unwrap().unwrap().1, path);
    }

    #[test]
    fn migration_retains_the_preexisting_session_and_task() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("legacy.db");
        let legacy = Connection::open(&path).unwrap();
        legacy.execute_batch("
            CREATE TABLE session(target TEXT PRIMARY KEY,path TEXT NOT NULL);
            CREATE TABLE session_source(target TEXT PRIMARY KEY,task INTEGER NOT NULL);
            CREATE TABLE task(id INTEGER PRIMARY KEY,message_id TEXT NOT NULL UNIQUE,target TEXT NOT NULL,
                label TEXT NOT NULL,kind TEXT NOT NULL,prompt TEXT NOT NULL,answer TEXT NOT NULL DEFAULT '',
                state TEXT NOT NULL,created INTEGER NOT NULL);
            INSERT INTO session VALUES ('local','/var/tmp/legacy.jsonl');
            INSERT INTO session_source VALUES ('local',7);
            INSERT INTO task VALUES (7,'old','local','work','local','historic','answer','done',123);
        ").unwrap();
        drop(legacy);

        let store = Store::open(Some(&path)).unwrap();
        let id = store.active_conversation("local").unwrap().unwrap();
        assert_eq!(store.record(7).unwrap().unwrap().conversation_id, id);
        assert_eq!(
            store.conversation_path("local", id).unwrap().as_deref(),
            Some("/var/tmp/legacy.jsonl")
        );
        assert_eq!(
            store.fork_source(7).unwrap().unwrap().1,
            "/var/tmp/legacy.jsonl"
        );
        assert_eq!(store.conversations("local").unwrap()[0].title, "historic");
        drop(store);
        let store = Store::open(Some(&path)).unwrap();
        assert_eq!(store.active_conversation("local").unwrap(), Some(id));
        assert_eq!(store.conversations("local").unwrap().len(), 1);
    }
}
