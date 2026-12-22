use super::{
    attachment,
    ilink::{self, Account},
    interaction::{self, Exchange},
    runner::{detached, Session, Target},
    store::{Binding, Detached, Record, Result, Store},
    SessionRoot, View,
};
use serde_json::Value;
use std::{
    collections::VecDeque,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tokio::{
    sync::mpsc,
    time::{sleep, Instant},
};

const MAX_QUEUE: usize = 16;
const PAGE_LENGTH: usize = 1600;

#[path = "menu.rs"]
mod menu;
pub(crate) use menu::MenuCopy;

struct Message {
    id: String,
    text: String,
    context: String,
    created: u64,
}
impl Message {
    fn parse(msg: &Value, owner: &str, bot: &str) -> Option<Self> {
        if msg["message_type"] != 1
            || msg["from_user_id"] != owner
            || (!msg["to_user_id"].is_null() && msg["to_user_id"] != bot)
            || (!msg["group_id"].is_null() && msg["group_id"] != "")
            || (!msg["message_state"].is_null() && msg["message_state"] != 2)
            || msg["delete_time_ms"].as_u64().unwrap_or(0) != 0
        {
            return None;
        }
        let created = msg["create_time_ms"].as_u64()?;
        if created == 0 || created > ilink::now_ms() + 60_000 {
            return None;
        }
        let id = match &msg["message_id"] {
            Value::Number(id) => id.to_string(),
            Value::String(id) if !id.is_empty() => id.clone(),
            _ => msg["client_id"].as_str()?.to_owned(),
        };
        let items = msg["item_list"].as_array()?;
        if items.is_empty() || items.len() > 16 {
            return None;
        }
        let text = items
            .iter()
            .filter(|item| item["type"] == 1)
            .filter_map(|item| item["text_item"]["text"].as_str())
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        let media = items
            .iter()
            .any(|item| matches!(item["type"].as_u64(), Some(2 | 4)));
        let context = msg["context_token"].as_str()?;
        if id.is_empty() || id.len() > 256 || (text.is_empty() && !media) || context.is_empty() {
            return None;
        }
        Some(Self {
            id: format!("{bot}:{id}"),
            text,
            context: context.to_owned(),
            created,
        })
    }
}

struct Pending {
    id: i64,
    context: String,
}
struct Turn {
    task: Pending,
    target: String,
    conversation_id: i64,
    cancel: Arc<AtomicBool>,
    detached: Option<Arc<detached::Control>>,
    started: Instant,
    exchange: Exchange,
    shown: Option<String>,
}
impl Drop for Turn {
    fn drop(&mut self) {
        self.cancel.store(true, Ordering::Release);
        self.exchange.close();
        if let Some(detached) = &self.detached {
            detached.abandon.store(true, Ordering::Release);
        }
    }
}
enum Outcome {
    Attached(std::result::Result<(Session, String, Option<String>), String>),
    Detached(detached::Completion),
}

struct ModelJob {
    context: String,
    cancel: Arc<AtomicBool>,
    changes_preference: bool,
}

impl ModelJob {
    fn start(
        request: menu::ModelRequest,
        context: String,
        sender: mpsc::Sender<Option<menu::ModelResult>>,
    ) -> Self {
        let cancel = Arc::new(AtomicBool::new(false));
        let worker_cancel = cancel.clone();
        let changes_preference = request.changes_preference();
        tokio::spawn(async move {
            let result = tokio::task::spawn_blocking(move || {
                if worker_cancel.load(Ordering::Acquire) {
                    return None;
                }
                Some(request.run(&worker_cancel))
            })
            .await
            .ok()
            .flatten();
            let _ = sender.send(result).await;
        });
        Self {
            context,
            cancel,
            changes_preference,
        }
    }
}

impl Drop for ModelJob {
    fn drop(&mut self) {
        self.cancel.store(true, Ordering::Release);
    }
}

struct Router {
    catalog: Vec<Target>,
    binding: Binding,
    active: usize,
    store: Store,
    root: Option<SessionRoot>,
    execution: Arc<Mutex<()>>,
    sessions: VecDeque<(String, i64, Session)>,
    menu: Option<menu::Menu>,
    queue: VecDeque<Pending>,
    turn: Option<Turn>,
    more: Option<(i64, usize)>,
    interaction_recent: Option<Instant>,
    route_recent: Option<Instant>,
    interaction_tx: mpsc::Sender<()>,
}

pub(super) fn normalized_interaction_choice(text: &str) -> Option<usize> {
    menu::normalized_choice(text)
}

impl Router {
    fn interaction_copy(&self) -> interaction::Copy {
        self.binding
            .replies
            .interaction
            .clone()
            .unwrap_or_else(|| interaction::Copy::for_locale(self.binding.replies.local == "本地"))
    }

    fn current_question(&self) -> Option<(i64, String, interaction::Question)> {
        let turn = self.turn.as_ref()?;
        let q = turn.exchange.question()?;
        let label = self
            .catalog
            .iter()
            .find(|target| target.id == turn.target)
            .map(|target| self.label(target))
            .unwrap_or_else(|| self.binding.replies.missing.clone());
        Some((turn.task.id, label, q))
    }

    fn show_question(&mut self, only_new: bool) -> Result<Option<(i64, String)>> {
        let Some((id, label, q)) = self.current_question() else {
            return Ok(None);
        };
        let copy = self.interaction_copy();
        let turn = self.turn.as_mut().ok_or("protocol")?;
        let is_new = turn.shown.as_deref() != Some(q.id());
        if only_new && !is_new {
            return Ok(None);
        }
        if is_new {
            if let Some(draft) = self.store.question_draft(id, &q.key())? {
                turn.exchange.restore_draft(q.id(), &draft);
            }
        }
        if !turn.exchange.show(q.id()) {
            return Ok(None);
        }
        self.store.transition(id, "running", "awaiting_input", "")?;
        turn.shown = Some(q.id().to_owned());
        self.menu = None;
        self.interaction_recent = Some(Instant::now());
        let Some(q) = turn.exchange.question() else {
            return Ok(None);
        };
        let prompt = q.prompt(id, &label, &copy);
        if is_new {
            self.publish_question(id, &q, &prompt, None)?;
        }
        Ok(Some((id, prompt)))
    }

    fn publish_question(
        &self,
        id: i64,
        q: &interaction::Question,
        prompt: &str,
        feedback: Option<String>,
    ) -> Result<()> {
        self.store.save_question(
            &interaction::QuestionView {
                task_id: id,
                revision: super::vault::new_key()?,
                prompt: prompt.to_owned(),
                feedback,
            },
            &q.key(),
            q.expires_at(),
            &q.saved_draft(),
        )
    }

    fn is_interaction_input(&self, text: &str) -> bool {
        if interaction::reference(text) {
            return true;
        }
        let command = menu::command(text);
        if self.current_question().is_some() {
            return !command.starts_with('/')
                || matches!(
                    command,
                    "/status" | "/menu" | "/models" | "/sessions" | "/workspaces" | "/new"
                )
                || command.starts_with("/use ");
        }
        self.menu.is_none()
            && self
                .interaction_recent
                .is_some_and(|at| at.elapsed() < Duration::from_secs(900))
            && (interaction::numeric_reply(text) || interaction::is_questionnaire_command(text))
    }

    fn handle_interaction(&mut self, msg: &Message) -> Result<String> {
        let copy = self.interaction_copy();
        let command = menu::command(&msg.text);
        if interaction::is_show(&msg.text)
            || command.starts_with('/') && !interaction::is_cancel(&msg.text)
        {
            if let Some((id, prompt)) = self.show_question(false)? {
                self.store.set_reply_context(id, &msg.context)?;
                return Ok(prompt);
            }
            return Ok(copy.stale);
        }
        self.apply_interaction(&msg.text, Some(msg))
    }

    fn apply_interaction(&self, text: &str, message: Option<&Message>) -> Result<String> {
        let copy = self.interaction_copy();
        let Some(turn) = self.turn.as_ref() else {
            return Ok(copy.stale);
        };
        let id = turn.task.id;
        let rejected = match turn
            .exchange
            .apply(id, text, message.map(|msg| msg.created), &copy)
        {
            interaction::Reply::Delivered(reply) => {
                if let Some(msg) = message {
                    self.store.set_reply_context(id, &msg.context)?;
                }
                self.store.clear_question(id)?;
                self.store.transition(id, "awaiting_input", "running", "")?;
                return Ok(reply);
            }
            interaction::Reply::Rejected(reason) if message.is_some() => return Ok(reason),
            interaction::Reply::Rejected(reason) => Some(reason),
            interaction::Reply::Updated => None,
        };
        if let Some((_, label, q)) = self.current_question() {
            if let Some(msg) = message {
                self.store.set_reply_context(id, &msg.context)?;
            }
            let prompt = q.prompt(id, &label, &copy);
            self.publish_question(id, &q, &prompt, rejected.clone())?;
            return Ok(rejected.unwrap_or(prompt));
        }
        self.store.clear_question(id)?;
        Ok(copy.stale)
    }

    fn consume_desktop_reply(&self) -> Result<Option<(i64, String)>> {
        let Some((id, _, q)) = self.current_question() else {
            return Ok(None);
        };
        let Some(view) = self
            .store
            .question_view()?
            .filter(|view| view.task_id == id)
        else {
            return Ok(None);
        };
        let Some(text) = self
            .store
            .take_question_input(id, &q.key(), &view.revision)?
        else {
            return Ok(None);
        };
        Ok(Some((id, self.apply_interaction(&text, None)?)))
    }

    fn target(&self, index: usize) -> Option<&Target> {
        let id = self.binding.targets.get(index)?;
        self.catalog.iter().find(|t| &t.id == id)
    }

    fn label(&self, target: &Target) -> String {
        let kind = match target.kind.as_str() {
            "ssh" => "SSH",
            "desktop" => "Desktop",
            _ => &self.binding.replies.local,
        };
        format!("[{kind}] {}", target.label)
    }

    fn label_with_availability(&self, target: &Target, copy: &MenuCopy) -> String {
        let label = self.label(target);
        match target.availability() {
            Some(true) => format!("{label} · {}", copy.online),
            Some(false) => format!("{label} · {}", copy.offline),
            None => label,
        }
    }

    fn status(&self) -> Result<String> {
        let copy = MenuCopy::from_replies(&self.binding.replies);
        let label = self
            .target(self.active)
            .map(|t| self.label_with_availability(t, &copy))
            .unwrap_or_else(|| self.binding.replies.missing.clone());
        Ok(format!("{label}\n{}", self.status_detail()?))
    }

    fn status_detail(&self) -> Result<String> {
        let r = &self.binding.replies;
        if let Some(turn) = &self.turn {
            let source = self
                .catalog
                .iter()
                .find(|target| target.id == turn.target)
                .map(|target| self.label(target))
                .or_else(|| {
                    self.store
                        .record(turn.task.id)
                        .ok()
                        .flatten()
                        .map(|record| record.label)
                })
                .unwrap_or_else(|| r.missing.clone());
            let copy = self.interaction_copy();
            let state = if turn.exchange.question().is_some() {
                copy.waiting()
            } else {
                &r.busy
            };
            return Ok(format!(
                "#{} · {} · {} · {} {}",
                turn.task.id,
                source,
                state,
                r.elapsed,
                turn.started.elapsed().as_secs()
            ));
        }
        if let Some(target) = self.target(self.active) {
            if let Some(record) = self.store.latest_for_target(&target.id)? {
                return Ok(format!(
                    "{} · #{} · {}",
                    r.ready,
                    record.id,
                    self.state(
                        &record,
                        &self.interaction_copy(),
                        &MenuCopy::from_replies(r)
                    )
                ));
            }
        }
        Ok(r.ready.clone())
    }

    fn state<'a>(
        &'a self,
        record: &Record,
        copy: &'a interaction::Copy,
        menu: &'a MenuCopy,
    ) -> &'a str {
        let r = &self.binding.replies;
        match record.state.as_str() {
            "queued" => &r.queued,
            "running" => &r.busy,
            "awaiting_input" => copy.waiting(),
            "interaction_expired" => &copy.expired,
            "interaction_unavailable" => &copy.unavailable,
            "confirm" => &r.confirm,
            "offline" => &menu.offline,
            "waiting_target" => &menu.waiting_target,
            "unknown" => &r.unknown,
            "done" => &r.done,
            "stopped" => &r.stopped,
            _ => &r.failed,
        }
    }

    fn list_tasks(&self) -> Result<String> {
        let copy = self.interaction_copy();
        let menu_copy = MenuCopy::from_replies(&self.binding.replies);
        let rows = self
            .store
            .history()?
            .into_iter()
            .filter(|r| {
                matches!(
                    r.state.as_str(),
                    "queued"
                        | "confirm"
                        | "running"
                        | "awaiting_input"
                        | "offline"
                        | "waiting_target"
                )
            })
            .take(20)
            .map(|r| match r.state.as_str() {
                "offline" => format!(
                    "#{} · {} · {} · /route {}",
                    r.id, r.label, menu_copy.offline, r.id
                ),
                "waiting_target" => format!(
                    "#{} · {} · {} · /route {}",
                    r.id, r.label, menu_copy.waiting_target, r.id
                ),
                _ => format!(
                    "#{} · {} · {}",
                    r.id,
                    r.label,
                    self.state(&r, &copy, &menu_copy)
                ),
            })
            .collect::<Vec<_>>();
        Ok(if rows.is_empty() {
            self.binding.replies.empty.clone()
        } else {
            rows.join("\n")
        })
    }

    fn page(&mut self, id: i64, offset: usize) -> Result<String> {
        let Some(record) = self.store.record(id)? else {
            return Ok(self.binding.replies.empty.clone());
        };
        let copy = self.interaction_copy();
        let menu = MenuCopy::from_replies(&self.binding.replies);
        let heading = format!(
            "#{} · {} · {}",
            id,
            record.label,
            self.state(&record, &copy, &menu)
        );
        let mut rest = record.answer.chars().skip(offset);
        let page = rest.by_ref().take(PAGE_LENGTH).collect::<String>();
        let has_more = rest.next().is_some();
        self.more = has_more.then_some((id, offset + PAGE_LENGTH));
        let hint = if has_more {
            format!("\n{}", self.binding.replies.more)
        } else {
            String::new()
        };
        if page.is_empty()
            || (matches!(
                record.state.as_str(),
                "failed" | "unknown" | "interaction_expired" | "interaction_unavailable"
            ) && page == self.state(&record, &copy, &menu))
        {
            return Ok(heading);
        }
        Ok(format!("{heading}\n{page}{hint}"))
    }

    fn handle(&mut self, msg: &Message, offline: bool) -> Result<Option<String>> {
        self.handle_command(&msg.text, offline, Some(msg))
    }

    fn route_request(&mut self, id: i64, index: usize, context: &str) -> Result<String> {
        if self.queue.len() >= MAX_QUEUE {
            return Ok(self.binding.replies.busy.clone());
        }
        let Some(target) = self.target(index).cloned() else {
            return Ok(self.binding.replies.missing.clone());
        };
        if target.availability() == Some(false) {
            let Some(record) = self
                .store
                .record(id)?
                .filter(|r| matches!(r.state.as_str(), "offline" | "waiting_target"))
            else {
                return Ok(self.binding.replies.invalid.clone());
            };
            return Ok(self.route_menu(record));
        }
        if !self
            .store
            .route_task(id, &target, context, ilink::now_ms())?
        {
            return Ok(self.binding.replies.invalid.clone());
        }
        self.active = index;
        self.queue.push_back(Pending {
            id,
            context: context.to_owned(),
        });
        Ok(format!(
            "#{id} · {} · {}",
            self.label(&target),
            self.binding.replies.queued
        ))
    }

    fn enqueue_waiting_targets(&mut self) -> Result<bool> {
        let mut queued = false;
        for target in self
            .catalog
            .iter()
            .filter(|t| self.binding.targets.contains(&t.id) && t.availability() == Some(true))
        {
            let slots = MAX_QUEUE.saturating_sub(self.queue.len());
            if slots == 0 {
                break;
            }
            for (id, context) in self.store.waiting_for_target(&target.id, slots)? {
                if self.store.transition(id, "waiting_target", "queued", "")? {
                    self.queue.push_back(Pending { id, context });
                    queued = true;
                }
            }
        }
        Ok(queued)
    }

    fn handle_command(
        &mut self,
        text: &str,
        offline: bool,
        msg: Option<&Message>,
    ) -> Result<Option<String>> {
        let r = self.binding.replies.clone();
        let text = menu::command(text);
        let response = match text {
            "/help" => r.help,
            "/list" => {
                let copy = MenuCopy::from_replies(&self.binding.replies);
                (0..self.binding.targets.len())
                    .map(|i| {
                        let label = self
                            .target(i)
                            .map(|t| self.label_with_availability(t, &copy))
                            .unwrap_or_else(|| r.missing.clone());
                        format!(
                            "{}{}. {}",
                            if i == self.active { "✓ " } else { "" },
                            i + 1,
                            label
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            }
            "/status" => self.status()?,
            "/queue" => self.list_tasks()?,
            "/result" => match self.store.history()?.first() {
                Some(record) => self.page(record.id, 0)?,
                None => r.empty,
            },
            "/more" => match self.more {
                Some((id, offset)) => self.page(id, offset)?,
                None => r.empty,
            },
            _ if text.starts_with("/result ") => match parse_id(text) {
                Some(id) => self.page(id, 0)?,
                None => r.invalid,
            },
            _ if text.starts_with("/route ") => {
                match parse_id(text)
                    .map(|id| self.store.record(id))
                    .transpose()?
                    .flatten()
                {
                    Some(record)
                        if matches!(record.state.as_str(), "offline" | "waiting_target") =>
                    {
                        self.route_menu(record)
                    }
                    _ => r.invalid,
                }
            }
            _ if offline && text.starts_with('/') => return Ok(None),
            _ if self.menu.is_none()
                && self
                    .route_recent
                    .is_some_and(|shown| shown.elapsed() < menu::LIFETIME)
                && (menu::normalized_choice(text).is_some() || matches!(text, "等待" | "wait")) =>
            {
                MenuCopy::from_replies(&self.binding.replies).route_closed
            }
            "/stop" => {
                if let Some(turn) = &self.turn {
                    if let Some(detached) = &turn.detached {
                        self.store.request_detached_stop(turn.task.id)?;
                        detached.stop.store(true, Ordering::Release);
                    } else {
                        turn.cancel.store(true, Ordering::Release);
                    }
                    turn.exchange.close();
                    self.store.clear_question(turn.task.id)?;
                }
                for pending in self.queue.drain(..) {
                    self.store.transition(pending.id, "queued", "confirm", "")?;
                }
                r.stopped
            }
            "/new" => {
                if let Some(target) = self.target(self.active) {
                    if self
                        .turn
                        .as_ref()
                        .is_some_and(|turn| turn.target == target.id)
                    {
                        return Ok(Some(r.busy));
                    }
                    self.store
                        .create_conversation(&target.id, ilink::now_ms())?;
                    self.menu = None;
                    r.fresh
                } else {
                    r.missing
                }
            }
            _ if text.starts_with("/use ") => {
                let index = parse_id(text).and_then(|id| usize::try_from(id - 1).ok());
                match index.and_then(|i| self.target(i).map(|t| (i, t.clone()))) {
                    Some((i, target)) => {
                        self.store.set("active", &target.id)?;
                        self.active = i;
                        self.menu = None;
                        self.label(&target)
                    }
                    None => r.missing,
                }
            }
            _ if text.starts_with("/confirm ") => {
                let Some(id) = parse_id(text) else {
                    return Ok(Some(r.invalid));
                };
                if self.queue.len() >= MAX_QUEUE {
                    return Ok(Some(r.busy));
                }
                let context = &msg.ok_or("protocol")?.context;
                if self.store.confirm(id, context)? {
                    self.queue.push_back(Pending {
                        id,
                        context: context.clone(),
                    });
                    format!("#{} · {}", id, r.queued)
                } else {
                    r.invalid
                }
            }
            _ if text.starts_with("/discard ") => {
                let Some(id) = parse_id(text) else {
                    return Ok(Some(r.invalid));
                };
                let discarded = self.store.transition(id, "confirm", "stopped", "")?
                    || self.store.transition(id, "queued", "stopped", "")?
                    || self.store.transition(id, "offline", "stopped", "")?
                    || self.store.transition(id, "waiting_target", "stopped", "")?;
                if discarded {
                    self.queue.retain(|item| item.id != id);
                    format!("#{} · {}", id, r.stopped)
                } else {
                    r.invalid
                }
            }
            _ if text.starts_with('/') => r.invalid,
            _ if text.len() > 32 * 1024 => r.too_long,
            _ => return self.enqueue(msg.ok_or("protocol")?, text, offline, &[]),
        };
        Ok(Some(response))
    }

    fn enqueue(
        &mut self,
        msg: &Message,
        text: &str,
        offline: bool,
        files: &[attachment::Attachment],
    ) -> Result<Option<String>> {
        let r = self.binding.replies.clone();
        if text.len() > 32 * 1024 {
            return Ok(Some(r.too_long));
        }
        let response = {
            let Some(target) = self.target(self.active) else {
                return Ok(Some(r.missing));
            };
            let requires_confirmation = offline || self.queue.len() >= MAX_QUEUE;
            let state = if target.availability() == Some(false) {
                "offline"
            } else if requires_confirmation {
                "confirm"
            } else {
                "queued"
            };
            let staged = if files.is_empty() {
                self.store
                    .stage(&msg.id, target, text, msg.created, state, &msg.context)
            } else {
                self.store.stage_with_attachments(
                    &msg.id,
                    target,
                    text,
                    msg.created,
                    state,
                    &msg.context,
                    files,
                )
            };
            let Some(id) = staged? else { return Ok(None) };
            if state == "offline" {
                let record = self.store.record(id)?.ok_or("storage")?;
                self.offer_route(record)
            } else if requires_confirmation {
                format!("#{id} · {}", r.confirm)
            } else {
                let queued = self.turn.is_some() || !self.queue.is_empty();
                self.queue.push_back(Pending {
                    id,
                    context: msg.context.clone(),
                });
                if queued {
                    format!("#{id} · {}", r.queued)
                } else {
                    return Ok(None);
                }
            }
        };
        Ok(Some(response))
    }

    fn dispatch(&mut self, done: &mpsc::Sender<Outcome>) -> Result<Vec<(String, String)>> {
        let mut notifications = Vec::new();
        while self.turn.is_none() {
            let Some(task) = self.queue.pop_front() else {
                break;
            };
            let Some(record) = self.store.record(task.id)? else {
                continue;
            };
            if record.state != "queued" {
                continue;
            }
            let Some(target) = self
                .catalog
                .iter()
                .find(|t| t.id == record.target_id && self.binding.targets.contains(&t.id))
                .cloned()
            else {
                self.store.transition(
                    task.id,
                    "queued",
                    "failed",
                    &self.binding.replies.missing,
                )?;
                notifications.push((
                    task.context,
                    format!("#{} · {}", task.id, self.binding.replies.missing),
                ));
                continue;
            };
            if target.availability() == Some(false) {
                if self.store.transition(record.id, "queued", "offline", "")? {
                    let record = self.store.record(record.id)?.ok_or("storage")?;
                    notifications.push((task.context, self.offer_route(record)));
                }
                continue;
            }
            let saved = self
                .store
                .conversation_path(&target.id, record.conversation_id)?;
            let model = menu::model(&self.store, &target.id)?;
            let root = self.root.clone();
            let execution = self.execution.clone();
            let files = self.store.attachments(task.id)?;
            if files.is_empty() && root.as_ref().is_some_and(SessionRoot::is_remembered) {
                match detached::is_enabled(&target) {
                    Ok(true) => {
                        let remote = format!("weixin-{}", super::vault::new_key()?);
                        if let Some(job) =
                            self.store
                                .begin_detached(task.id, &remote, ilink::now_ms())?
                        {
                            notifications.push((
                                task.context.clone(),
                                format!(
                                    "#{} · {} · {}",
                                    task.id,
                                    self.label(&target),
                                    self.binding.replies.started
                                ),
                            ));
                            self.spawn_detached(
                                task,
                                job,
                                target,
                                record.conversation_id,
                                Some((record.prompt, saved, model)),
                                done,
                            );
                        }
                        continue;
                    }
                    Ok(false) => (),
                    Err(_) => {
                        self.store.transition(
                            task.id,
                            "queued",
                            "failed",
                            &self.binding.replies.missing,
                        )?;
                        notifications.push((
                            task.context,
                            format!("#{} · {}", task.id, self.binding.replies.missing),
                        ));
                        continue;
                    }
                }
            }
            if !self.store.transition(task.id, "queued", "running", "")? {
                continue;
            }
            let existing = self
                .sessions
                .iter()
                .position(|(id, conversation, _)| {
                    id == &target.id && *conversation == record.conversation_id
                })
                .and_then(|index| self.sessions.remove(index))
                .map(|(_, _, session)| session);
            if self.root.is_some() {
                self.sessions.clear();
            }
            let cancel = Arc::new(AtomicBool::new(false));
            let exchange = Exchange::new(self.interaction_tx.clone());
            notifications.push((
                task.context.clone(),
                format!(
                    "#{} · {} · {}",
                    task.id,
                    self.label(&target),
                    self.binding.replies.started
                ),
            ));
            self.turn = Some(Turn {
                task,
                target: target.id.clone(),
                conversation_id: record.conversation_id,
                cancel: cancel.clone(),
                detached: None,
                started: Instant::now(),
                exchange: exchange.clone(),
                shown: None,
            });
            let done = done.clone();
            tokio::spawn(async move {
                let result = tokio::task::spawn_blocking(move || {
                    let _lease = execution.lock().map_err(|_| "worker")?;
                    if cancel.load(Ordering::Acquire) {
                        return Err("cancelled".into());
                    }
                    let mut session = match existing {
                        Some(session) if session.is_running() => session,
                        _ => Session::start(
                            &target,
                            root.as_ref().map(SessionRoot::path),
                            saved.as_deref(),
                        )?,
                    };
                    session.ensure_ready(&cancel)?;
                    if let Some(preference) = model {
                        let selected = preference.resolve(&target, &cancel)?;
                        session.set_model(&selected, &cancel)?;
                    }
                    let answer = session.turn_with_attachments(
                        &record.prompt,
                        &files,
                        &cancel,
                        &exchange,
                    )?;
                    let path = if root.is_some() {
                        session.path(&cancel)
                    } else {
                        None
                    };
                    Ok((session, answer, path))
                })
                .await
                .unwrap_or_else(|_| Err("worker".into()));
                let _ = done.send(Outcome::Attached(result)).await;
            });
        }
        Ok(notifications)
    }

    fn restore_detached(&mut self, done: &mpsc::Sender<Outcome>) -> Result<()> {
        let Some(job) = self.store.pending_detached()? else {
            return Ok(());
        };
        let Some(record) = self.store.record(job.task)? else {
            return Ok(());
        };
        let Some(target) = self
            .catalog
            .iter()
            .find(|target| {
                target.id == record.target_id && self.binding.targets.contains(&target.id)
            })
            .cloned()
        else {
            return self.store.finish(
                job.task,
                &record.target_id,
                "unknown",
                &self.binding.replies.missing,
                None,
            );
        };
        self.spawn_detached(
            Pending {
                id: job.task,
                context: String::new(),
            },
            job,
            target,
            record.conversation_id,
            None,
            done,
        );
        Ok(())
    }

    fn spawn_detached(
        &mut self,
        task: Pending,
        job: Detached,
        target: Target,
        conversation_id: i64,
        launch: Option<(String, Option<String>, Option<menu::ModelPreference>)>,
        done: &mpsc::Sender<Outcome>,
    ) {
        let control = Arc::new(detached::Control::new(job.stop));
        let exchange = Exchange::new(self.interaction_tx.clone());
        let elapsed = Duration::from_millis(ilink::now_ms().saturating_sub(job.started));
        self.turn = Some(Turn {
            task,
            target: target.id.clone(),
            conversation_id,
            cancel: Arc::new(AtomicBool::new(false)),
            detached: Some(control.clone()),
            started: Instant::now()
                .checked_sub(elapsed)
                .unwrap_or_else(Instant::now),
            exchange: exchange.clone(),
            shown: None,
        });
        self.sessions.clear();
        let store = self.store.clone();
        let execution = self.execution.clone();
        let done = done.clone();
        tokio::spawn(async move {
            let result = tokio::task::spawn_blocking(move || {
                let Ok(_lease) = execution.lock() else {
                    return detached::Completion::Abandoned;
                };
                let prepared = match launch {
                    Some((prompt, path, preference)) => {
                        let selected = match preference {
                            Some(preference) => match preference.resolve(&target, &control.abandon)
                            {
                                Ok(model) => Some(model),
                                Err(_) => return detached::Completion::Failed,
                            },
                            None => None,
                        };
                        Some((prompt, path, selected))
                    }
                    None => None,
                };
                let launch = prepared.as_ref().map(|(prompt, path, model)| {
                    (prompt.as_str(), path.as_deref(), model.as_ref())
                });
                detached::run(&target, &job, launch, &control, &store, &exchange)
            })
            .await
            .unwrap_or(detached::Completion::Abandoned);
            let _ = done.send(Outcome::Detached(result)).await;
        });
    }

    fn finish(&mut self, result: Outcome) -> Result<()> {
        let Some(turn) = self.turn.take() else {
            return Ok(());
        };
        let cancelled = turn.cancel.load(Ordering::Acquire);
        let id = turn.task.id;
        let copy = self.interaction_copy();
        match result {
            Outcome::Attached(_) if cancelled => {
                self.store.finish(id, &turn.target, "stopped", "", None)?;
            }
            Outcome::Attached(Ok((session, answer, path))) => {
                self.store
                    .finish(id, &turn.target, "done", &answer, path.as_deref())?;
                self.sessions
                    .push_front((turn.target.clone(), turn.conversation_id, session));
                self.sessions
                    .truncate(if self.root.is_some() { 1 } else { 8 });
            }
            Outcome::Attached(Err(ref error)) if error == "interaction_unavailable" => {
                self.store.finish(
                    id,
                    &turn.target,
                    "interaction_unavailable",
                    &copy.unavailable,
                    None,
                )?;
            }
            Outcome::Attached(Err(ref error)) if error.starts_with("attachment") => {
                let message = attachment::copy(&self.binding.replies, error);
                self.store
                    .finish(id, &turn.target, "failed", &message, None)?;
            }
            Outcome::Attached(Err(ref error)) if error == "target_offline" => {
                self.store.hold_after_failed_preflight(id)?;
            }
            Outcome::Attached(Err(ref error)) if error == "interaction_expired" => {
                self.store
                    .finish(id, &turn.target, "interaction_expired", &copy.expired, None)?;
            }
            Outcome::Detached(detached::Completion::InteractionUnavailable) => {
                self.store.finish(
                    id,
                    &turn.target,
                    "interaction_unavailable",
                    &copy.unavailable,
                    None,
                )?;
            }
            Outcome::Detached(detached::Completion::InteractionExpired) => {
                self.store
                    .finish(id, &turn.target, "interaction_expired", &copy.expired, None)?;
            }
            Outcome::Attached(Err(_)) | Outcome::Detached(detached::Completion::Failed) => {
                self.store.finish(
                    id,
                    &turn.target,
                    "failed",
                    &self.binding.replies.failed,
                    None,
                )?;
            }
            Outcome::Detached(detached::Completion::Done { answer, path }) => {
                self.store
                    .finish(id, &turn.target, "done", &answer, path.as_deref())?;
            }
            Outcome::Detached(detached::Completion::Stopped) => {
                self.store.finish(id, &turn.target, "stopped", "", None)?;
            }
            Outcome::Detached(detached::Completion::Unknown) => {
                self.store.finish(
                    id,
                    &turn.target,
                    "unknown",
                    &self.binding.replies.unknown,
                    None,
                )?;
            }
            Outcome::Detached(detached::Completion::Abandoned) => {
                // Recoverable work remains associated with its remote journal.
                return Err("target");
            }
        }
        Ok(())
    }

    fn show(&self, view: &View) {
        let waiting = self.current_question().is_some();
        view.update(|s| {
            s.active_id = self.binding.targets.get(self.active).cloned();
            s.busy = self.turn.is_some();
            s.awaiting_input = waiting;
            s.question = if waiting {
                self.store.question_view().ok().flatten()
            } else {
                None
            };
            s.queued = self.queue.len();
            if self.target(self.active).is_none() {
                s.error = Some("target");
            }
        });
    }
}

fn parse_id(text: &str) -> Option<i64> {
    text.split_once(' ')?
        .1
        .trim()
        .parse::<i64>()
        .ok()
        .filter(|id| *id > 0)
}

// Read-only entry points can reopen a menu after reconnect. A queued numeric
// reply still belongs to the old menu, and an offline mutation still needs
// a fresh message.
fn can_reopen_menu_after_offline(text: &str) -> bool {
    matches!(
        menu::command(&text.to_ascii_lowercase()),
        "/menu"
            | "menu"
            | "/workspaces"
            | "workspaces"
            | "/sessions"
            | "sessions"
            | "/models"
            | "models"
    )
}

async fn send(
    account: &Account,
    view: &View,
    store: &Store,
    context: &str,
    text: &str,
) -> Result<()> {
    let output = text.chars().take(1800).collect::<String>();
    match account.reply(context, &output).await {
        Err("auth") => return Err("auth"),
        Err(_) => view.update(|s| s.error = Some("send")),
        Ok(()) => {
            let now = ilink::now_ms();
            store.set("sent", &now.to_string())?;
            view.update(|s| {
                s.last_sent_at = Some(now);
                s.error = None;
            });
        }
    }
    Ok(())
}

pub(super) async fn listen(
    view: &View,
    account: &Account,
    catalog: Vec<Target>,
    binding: Binding,
    store: Store,
    root: Option<SessionRoot>,
    execution: Arc<Mutex<()>>,
) -> Result<()> {
    let target_id = store.get("active")?;
    let active = binding
        .targets
        .iter()
        .position(|id| id == &target_id)
        .unwrap_or(0);
    let (interaction_tx, mut interaction_events) = mpsc::channel(1);
    let mut router = Router {
        catalog,
        binding,
        active,
        store: store.clone(),
        root,
        execution,
        sessions: VecDeque::new(),
        menu: None,
        queue: VecDeque::new(),
        turn: None,
        more: None,
        interaction_recent: None,
        route_recent: None,
        interaction_tx,
    };
    let (tx, mut results) = mpsc::channel(1);
    let (model_tx, mut model_results) = mpsc::channel(1);
    let mut desktop_replies = tokio::time::interval(Duration::from_millis(300));
    desktop_replies.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut route_waits = tokio::time::interval(Duration::from_secs(3));
    route_waits.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut model_job: Option<ModelJob> = None;
    let mut waiting_model: Option<(menu::ModelRequest, String)> = None;
    router.restore_detached(&tx)?;
    let mut cursor = store.get("cursor")?;
    let mut cutoff = account.since;
    let mut backoff = Duration::ZERO;
    let mut last_poll_at = ilink::now_ms();
    loop {
        if backoff.is_zero() && view.snapshot().phase == "connected" {
            while let Some((id, context)) = store.pending_notification()? {
                let reply = match store.record(id)? {
                    Some(record) if record.state == "offline" => router.offer_route(record),
                    _ => router.page(id, 0)?,
                };
                if store.consume_notification(id)? {
                    send(account, view, &store, &context, &reply).await?;
                }
            }
        }
        if !waiting_model
            .as_ref()
            .is_some_and(|(request, _)| request.changes_preference())
            && !model_job
                .as_ref()
                .is_some_and(|job| job.changes_preference && !job.cancel.load(Ordering::Acquire))
        {
            for (context, text) in router.dispatch(&tx)? {
                router.show(view);
                send(account, view, &store, &context, &text).await?;
            }
        }
        router.show(view);
        let result = {
            let poll = async {
                if !backoff.is_zero() {
                    sleep(backoff).await;
                }
                account.updates(&cursor).await
            };
            tokio::pin!(poll);
            loop {
                tokio::select! {
                    result=&mut poll=>break result,
                    _=route_waits.tick(), if router.turn.is_none()=>{
                        if router.enqueue_waiting_targets()? {
                            break Err("dispatch");
                        }
                    }
                    _=desktop_replies.tick(), if router.turn.is_some()=>{
                        if let Some((id, reply)) = router.consume_desktop_reply()? {
                            router.show(view);
                            if backoff.is_zero() {
                                if let Some(context) = store.reply_context(id)? {
                                    send(account,view,&store,&context,&reply).await?;
                                }
                            }
                        }
                    }
                    Some(())=interaction_events.recv()=>{
                        if let Some((id, prompt)) = router.show_question(true)? {
                            router.show(view);
                            if let Some(context) = store.reply_context(id)? {
                                send(account,view,&store,&context,&prompt).await?;
                            }
                        }
                    }
                    Some(outcome)=results.recv()=>{
                        router.finish(outcome)?;
                        router.show(view);
                        if backoff.is_zero() || !router.queue.is_empty() {
                            break Err("dispatch");
                        }
                    }
                    Some(model_result)=model_results.recv()=>{
                        if let Some(job)=model_job.take() {
                            if !job.cancel.load(Ordering::Acquire) {
                                let reply = match model_result {
                                    Some(result) => router.finish_model_menu(result)?,
                                    None => Some(router.model_failure_notice()),
                                };
                                if let Some(text)=reply {
                                    send(account,view,&store,&job.context,&text).await?;
                                }
                            }
                        }
                        if let Some((request, context)) = waiting_model.take() {
                            model_job = Some(ModelJob::start(request, context, model_tx.clone()));
                        }
                        if !router.queue.is_empty(){break Err("dispatch");}
                    }
                }
            }
        };
        let batch = match result {
            Ok(batch) => batch,
            Err("dispatch") => continue,
            Err("timeout") => {
                let now = ilink::now_ms();
                if now.saturating_sub(last_poll_at) > 55_000 {
                    cutoff = now;
                }
                last_poll_at = now;
                continue;
            }
            Err("network") => {
                view.update(|s| {
                    s.phase = "retrying";
                    s.error = Some("network");
                });
                backoff = (backoff * 2).clamp(Duration::from_secs(2), Duration::from_secs(30));
                cutoff = ilink::now_ms();
                continue;
            }
            Err("limited") => {
                view.update(|s| {
                    s.phase = "retrying";
                    s.error = Some("limited");
                });
                backoff = Duration::from_secs(3600);
                cutoff = ilink::now_ms();
                continue;
            }
            Err(error) => return Err(error),
        };
        view.update(|s| {
            s.phase = "connected";
            if matches!(s.error, Some("network" | "limited")) {
                s.error = None;
            }
        });
        let now = ilink::now_ms();
        // A long wall-clock gap also covers laptop sleep without a network
        // error. Treat messages received during that gap as offline requests.
        if !backoff.is_zero() || now.saturating_sub(last_poll_at) > 55_000 {
            cutoff = now;
        }
        last_poll_at = now;
        backoff = Duration::ZERO;
        if let Some(messages) = batch["msgs"].as_array() {
            for raw in messages {
                let Some(msg) = Message::parse(raw, &account.info.owner, &account.info.bot) else {
                    continue;
                };
                if store.seen_message(&msg.id)? {
                    continue;
                }
                let items = raw["item_list"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|item| matches!(item["type"].as_u64(), Some(2 | 4)))
                    .collect::<Vec<_>>();
                if !items.is_empty() {
                    let result = if items.len() > attachment::MAX_ITEMS {
                        Err("attachmentTooLarge")
                    } else if router.current_question().is_some() {
                        Err("attachmentQuestion")
                    } else if msg.text.len() > 32 * 1024 {
                        Err("attachmentTooLarge")
                    } else if let Some(media) = items
                        .into_iter()
                        .map(attachment::Media::parse)
                        .collect::<Option<Vec<_>>>()
                    {
                        let notice =
                            attachment::copy(&router.binding.replies, "attachmentReceiving");
                        send(account, view, &store, &msg.context, &notice).await?;
                        attachment::download(media).await.and_then(|files| {
                            let prompt = if msg.text.is_empty() {
                                attachment::copy(&router.binding.replies, "attachmentPrompt")
                            } else {
                                msg.text.clone()
                            };
                            router.enqueue(&msg, &prompt, msg.created < cutoff, &files)
                        })
                    } else {
                        Err("attachmentFailed")
                    };
                    let reply = match result {
                        Ok(reply) => reply,
                        Err(error) if error.starts_with("attachment") => {
                            if !store.claim(&msg.id)? {
                                continue;
                            }
                            Some(attachment::copy(&router.binding.replies, error))
                        }
                        Err(error) => return Err(error),
                    };
                    let now = ilink::now_ms();
                    store.set("received", &now.to_string())?;
                    view.update(|status| status.last_received_at = Some(now));
                    if let Some(reply) = reply {
                        send(account, view, &store, &msg.context, &reply).await?;
                    }
                    continue;
                }
                if router.is_interaction_input(&msg.text) {
                    if store.claim(&msg.id)? {
                        let now = ilink::now_ms();
                        store.set("received", &now.to_string())?;
                        view.update(|s| s.last_received_at = Some(now));
                        let reply = router.handle_interaction(&msg)?;
                        router.show(view);
                        send(account, view, &store, &msg.context, &reply).await?;
                    }
                    continue;
                }
                let menu_number_while_loading = (waiting_model.is_some()
                    || model_job
                        .as_ref()
                        .is_some_and(|job| !job.cancel.load(Ordering::Acquire)))
                    && menu::normalized_choice(&msg.text).is_some()
                    && !router.is_menu_input(&msg.text);
                let is_menu = router.is_menu_input(&msg.text) || menu_number_while_loading;
                let is_command = menu::command(&msg.text).starts_with('/') || is_menu;
                if is_command && !store.claim(&msg.id)? {
                    continue;
                }
                let now = ilink::now_ms();
                store.set("received", &now.to_string())?;
                view.update(|s| s.last_received_at = Some(now));
                let offline = msg.created < cutoff;
                let reply = if offline && is_menu && !can_reopen_menu_after_offline(&msg.text) {
                    None
                } else if menu_number_while_loading {
                    if menu::normalized_choice(&msg.text) == Some(0) {
                        waiting_model = None;
                        if let Some(job) = &model_job {
                            job.cancel.store(true, Ordering::Release);
                        }
                        None
                    } else {
                        Some(router.model_load_notice())
                    }
                } else if is_menu {
                    waiting_model = None;
                    if let Some(job) = &model_job {
                        job.cancel.store(true, Ordering::Release);
                    }
                    match router.handle_menu_message(&msg.text, Some(&msg))? {
                        menu::MenuAction::Reply(reply) => reply,
                        menu::MenuAction::Models(request) => {
                            if model_job.is_some() {
                                waiting_model = Some((request, msg.context.clone()));
                            } else {
                                model_job = Some(ModelJob::start(
                                    request,
                                    msg.context.clone(),
                                    model_tx.clone(),
                                ));
                            }
                            Some(router.model_load_notice())
                        }
                    }
                } else {
                    let command = menu::command(&msg.text);
                    if !offline
                        && (matches!(command, "/new" | "/stop") || command.starts_with("/use "))
                    {
                        waiting_model = None;
                        if let Some(job) = &model_job {
                            job.cancel.store(true, Ordering::Release);
                        }
                    }
                    router.handle(&msg, offline)?
                };
                router.show(view);
                if let Some(reply) = reply {
                    send(account, view, &store, &msg.context, &reply).await?;
                }
            }
        }
        if let Some(next) = batch["get_updates_buf"].as_str().filter(|s| !s.is_empty()) {
            store.set("cursor", next)?;
            cursor = next.to_owned();
        }
        sleep(Duration::from_millis(150)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn offline_navigation_only_reopens_read_only_menus() {
        for input in ["菜单", "/menu", "会话", "工作区", "模型"] {
            assert!(can_reopen_menu_after_offline(input), "{input}");
        }
        for input in ["新建会话", "/use 2", "/stop", "/confirm 2", "2", "更多"] {
            assert!(!can_reopen_menu_after_offline(input), "{input}");
        }
    }
    #[test]
    fn inbox_only_accepts_completed_owner_private_text() {
        let original = json!({"message_type":1,"message_id":7,"create_time_ms":200,"message_state":2,
            "context_token":"ctx","from_user_id":"owner","to_user_id":"bot",
            "item_list":[{"type":1,"text_item":{"text":" hello "}}]});
        for (key, value) in [
            ("group_id", json!("g")),
            ("to_user_id", json!("other")),
            ("from_user_id", json!("other")),
            ("message_type", json!(2)),
            ("context_token", json!("")),
            ("message_state", json!(1)),
        ] {
            let mut msg = original.clone();
            msg[key] = value;
            assert!(Message::parse(&msg, "owner", "bot").is_none());
        }
        assert_eq!(
            Message::parse(&original, "owner", "bot").unwrap().text,
            "hello"
        );
    }
}
