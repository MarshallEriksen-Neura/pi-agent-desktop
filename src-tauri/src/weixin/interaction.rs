//! Bridges one blocking Pi dialog to the bound Weixin conversation.
use super::ilink;
#[path = "interaction/questionnaire.rs"]
mod questionnaire;
pub(super) fn is_questionnaire_command(text: &str) -> bool {
    questionnaire::is_command(text)
}
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, RecvTimeoutError, SyncSender},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

pub(super) const LIMIT: Duration = Duration::from_secs(15 * 60);

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QuestionView {
    pub task_id: i64,
    pub revision: String,
    pub prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub feedback: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Copy {
    #[serde(skip)]
    zh: bool,
    waiting: String,
    pub unavailable: String,
    pub expired: String,
    choose: String,
    text: String,
    confirm: String,
    invalid: String,
    accepted: String,
    cancelled: String,
    show: String,
    pub stale: String,
}

impl Copy {
    pub fn from_replies(replies: &super::Replies) -> Self {
        let zh = matches!(replies.local.as_str(), "本地" | "服务器");
        match &replies.interaction {
            Some(copy) => Self { zh, ..copy.clone() },
            None => Self::for_locale(zh),
        }
    }

    pub fn for_locale(zh: bool) -> Self {
        let tr = |zh_text: &str, en_text: &str| {
            if zh {
                zh_text.to_owned()
            } else {
                en_text.to_owned()
            }
        };
        Self {
            zh,
            waiting: tr("等待回复", "Waiting for reply"),
            unavailable: tr(
                "该交互无法在微信完成，请在 Pi 桌面端重试。",
                "This interaction could not be completed here. Retry from Pi Desktop.",
            ),
            expired: tr("问题已过期。", "The question expired."),
            choose: tr(
                "回复数字或选项文字。回复 0 取消。",
                "Reply with a number or option text. Reply 0 to cancel.",
            ),
            text: tr(
                "直接回复内容，或发送「取消」。",
                "Reply with your answer or send /cancel.",
            ),
            confirm: tr(
                "回复「确认 {code}」继续，或回复 0 取消。",
                "Reply “confirm {code}” to continue or 0 to cancel.",
            ),
            invalid: tr(
                "没有匹配的选项。",
                "That reply does not match the question.",
            ),
            accepted: tr("已收到回复。", "Reply received."),
            cancelled: tr("已取消当前问题。", "Question cancelled."),
            show: tr(
                "发送「查看问题」可重显示。",
                "Send /question to see the question again.",
            ),
            stale: tr(
                "这条回复已失效。若有待回答的问题，请先发送「查看问题」。",
                "This reply is stale. Send /question to check for a pending question.",
            ),
        }
    }

    pub fn waiting(&self) -> &str {
        &self.waiting
    }
}

#[derive(Clone)]
enum Kind {
    Select(Vec<String>),
    Input { multi_count: Option<usize> },
    Questionnaire(questionnaire::Form),
    Editor,
    Confirm,
}

#[derive(Clone)]
pub(super) struct Request {
    pub id: String,
    pub timeout: Option<Duration>,
    body: String,
    kind: Kind,
}

fn printable(value: &str) -> String {
    value
        .chars()
        .filter(|c| !c.is_control() || *c == '\n' || *c == '\t')
        .collect()
}

fn numbered_option(text: &str) -> Option<(&str, &str)> {
    let (number, label) = text.split_once(". ")?;
    number.parse::<usize>().ok()?;
    Some((number, label))
}

impl Request {
    pub fn from_event(event: &Value) -> Result<Option<Self>, ()> {
        if event["type"] != "extension_ui_request" {
            return Ok(None);
        }
        let method = event["method"].as_str().ok_or(())?;
        if matches!(
            method,
            "notify"
                | "setStatus"
                | "setWorkingMessage"
                | "setWorkingVisible"
                | "setWidget"
                | "setTitle"
                | "set_editor_text"
        ) {
            return Ok(None);
        }
        let id = event["id"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 128)
            .ok_or(())?;
        let title = event["title"].as_str().unwrap_or("");
        let message = event["message"].as_str().unwrap_or("");
        let body = printable(
            &[title, message]
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join("\n"),
        );
        if event["sensitive"] == true || event["secret"] == true {
            return Err(());
        }
        let kind = match method {
            "select" => {
                let options = event["options"]
                    .as_array()
                    .filter(|o| (1..=32).contains(&o.len()))
                    .ok_or(())?;
                let options = options
                    .iter()
                    .map(|o| {
                        o.as_str()
                            .filter(|s| !s.trim().is_empty())
                            .map(str::to_owned)
                            .ok_or(())
                    })
                    .collect::<Result<Vec<_>, _>>()?;
                Kind::Select(options)
            }
            "input" => {
                if let Some(form) =
                    questionnaire::Form::parse(event["placeholder"].as_str().unwrap_or(""))?
                {
                    Kind::Questionnaire(form)
                } else {
                    // rpiv-ask-user-question uses this placeholder for its RPC multi-select fallback.
                    let multi_count = (event["placeholder"] == "1,3; custom answer")
                        .then(|| body.lines().filter_map(numbered_option).count())
                        .filter(|count| *count > 0);
                    Kind::Input { multi_count }
                }
            }
            "editor" => Kind::Editor,
            "confirm" if !body.trim().is_empty() => Kind::Confirm,
            _ => return Err(()),
        };
        let body = match (method, event["prefill"].as_str()) {
            ("editor", Some(prefill)) if !prefill.is_empty() => {
                format!("{body}\n\n{}", printable(prefill))
            }
            _ => body,
        };
        let option_length = match &kind {
            Kind::Select(options) => options.iter().map(|s| s.chars().count() + 6).sum(),
            _ => 0,
        };
        if body.chars().count() + option_length > 1350 {
            return Err(());
        }
        Ok(Some(Self {
            id: id.to_owned(),
            timeout: event["timeout"]
                .as_u64()
                .filter(|ms| *ms > 0)
                .map(Duration::from_millis),
            body,
            kind,
        }))
    }
}

#[derive(Clone)]
pub(super) struct Question {
    request: Request,
    expires: Instant,
    visible_since: Option<u64>,
    draft: Option<questionnaire::Draft>,
}

fn confirm_code(task: i64, request: &str) -> String {
    let bytes = Sha256::digest(request.as_bytes());
    format!("{task}-{:02X}{:02X}{:02X}", bytes[0], bytes[1], bytes[2])
}

pub(super) fn is_show(text: &str) -> bool {
    matches!(text, "/question" | "查看问题")
}

pub(super) fn is_cancel(text: &str) -> bool {
    matches!(text, "取消" | "/cancel")
}

fn confirmation(text: &str) -> Option<&str> {
    text.strip_prefix("确认 ")
        .or_else(|| text.strip_prefix("confirm "))
}

fn number(text: &str) -> Option<usize> {
    let text = text
        .strip_prefix('第')
        .and_then(|s| s.strip_suffix('个'))
        .unwrap_or(text);
    super::router::normalized_interaction_choice(text)
}

pub(super) fn reference(text: &str) -> bool {
    is_show(text) || is_cancel(text) || confirmation(text).is_some()
}

pub(super) fn numeric_reply(text: &str) -> bool {
    let mut tokens = text
        .split(|c: char| c.is_whitespace() || matches!(c, ',' | '，' | '、'))
        .filter(|s| !s.is_empty());
    tokens.next().is_some_and(|s| number(s).is_some()) && tokens.all(|s| number(s).is_some())
}

impl Question {
    pub fn prompt(&self, task: i64, label: &str, copy: &Copy) -> String {
        if let (Kind::Questionnaire(form), Some(draft)) = (&self.request.kind, &self.draft) {
            return format!(
                "#{task} · {label} · {}\n{}",
                copy.waiting,
                form.prompt(draft, copy.zh)
            );
        }
        let hint = match &self.request.kind {
            Kind::Select(_) => copy.choose.clone(),
            Kind::Input { .. } | Kind::Editor => copy.text.clone(),
            Kind::Confirm => copy
                .confirm
                .replace("{code}", &confirm_code(task, &self.request.id)),
            Kind::Questionnaire(_) => return String::new(),
        };
        let mut body = self.request.body.clone();
        if let Kind::Select(options) = &self.request.kind {
            for (i, option) in options.iter().enumerate() {
                let display = printable(option);
                let display = numbered_option(&display)
                    .filter(|(n, _)| n.parse::<usize>() == Ok(i + 1))
                    .map_or(display.as_str(), |(_, label)| label);
                body.push_str(&format!("\n{}. {display}", i + 1));
            }
        }
        format!(
            "#{task} · {label} · {}\n{body}\n\n{hint}\n{}",
            copy.waiting, copy.show
        )
    }

    fn answer(&self, task: i64, text: &str) -> Option<(Value, bool)> {
        let id = &self.request.id;
        let cancelled = is_cancel(text)
            || (matches!(
                self.request.kind,
                Kind::Select(_) | Kind::Confirm | Kind::Questionnaire(_)
            ) && number(text) == Some(0));
        if cancelled {
            return Some((
                json!({"type":"extension_ui_response","id":id,"cancelled":true}),
                true,
            ));
        }
        let value = match &self.request.kind {
            Kind::Confirm => {
                let code = confirm_code(task, id);
                return confirmation(text)
                    .filter(|s| s.eq_ignore_ascii_case(&code))
                    .map(|_| {
                        (
                            json!({"type":"extension_ui_response","id":id,"confirmed":true}),
                            false,
                        )
                    });
            }
            Kind::Select(options) => {
                let option = if let Some(n) = number(text) {
                    options.get(n.checked_sub(1)?)?
                } else {
                    let mut matches = options.iter().filter(|s| {
                        s.as_str() == text
                            || numbered_option(s).is_some_and(|(_, label)| {
                                label == text
                                    || label
                                        .split_once(" — ")
                                        .is_some_and(|(label, _)| label == text)
                            })
                    });
                    let choice = matches.next()?;
                    if matches.next().is_some() {
                        return None;
                    }
                    choice
                };
                option.clone()
            }
            Kind::Input {
                multi_count: Some(count),
            } if numeric_reply(text) => text
                .split(|c: char| c.is_whitespace() || matches!(c, ',' | '，' | '、'))
                .filter(|s| !s.is_empty())
                .map(|s| {
                    number(s)
                        .filter(|n| (1..=*count).contains(n))
                        .map(|n| n.to_string())
                })
                .collect::<Option<Vec<_>>>()?
                .join(","),
            Kind::Input { .. } | Kind::Editor if text.len() <= 32 * 1024 => text.to_owned(),
            _ => return None,
        };
        Some((
            json!({"type":"extension_ui_response","id":id,"value":value}),
            false,
        ))
    }
}

struct Pending {
    question: Question,
    answer: SyncSender<Value>,
}

pub(super) enum Reply {
    Rejected(String),
    Updated,
    Delivered(String),
}

#[derive(Default)]
struct State {
    pending: Option<Pending>,
    closed: bool,
}

#[derive(Clone)]
pub(super) struct Exchange {
    state: Arc<Mutex<State>>,
    changed: tokio::sync::mpsc::Sender<()>,
}

impl Exchange {
    pub fn new(changed: tokio::sync::mpsc::Sender<()>) -> Self {
        Self {
            state: Arc::default(),
            changed,
        }
    }

    fn notify(&self) {
        let _ = self.changed.try_send(());
    }

    pub fn close(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.closed = true;
            state.pending = None;
        }
        self.notify();
    }

    pub fn ask(&self, request: Request, cancel: &AtomicBool) -> Result<Value, &'static str> {
        let expires = Instant::now() + request.timeout.unwrap_or(LIMIT).min(LIMIT);
        let (tx, rx) = mpsc::sync_channel(1);
        {
            let mut state = self.state.lock().map_err(|_| "interaction_unavailable")?;
            if state.closed || cancel.load(Ordering::Acquire) {
                return Err("cancelled");
            }
            state.pending = Some(Pending {
                question: Question {
                    draft: match &request.kind {
                        Kind::Questionnaire(form) => Some(form.draft()),
                        _ => None,
                    },
                    request,
                    expires,
                    visible_since: None,
                },
                answer: tx,
            });
        }
        self.notify();
        loop {
            if cancel.load(Ordering::Acquire) || Instant::now() >= expires {
                self.state
                    .lock()
                    .map_err(|_| "interaction_unavailable")?
                    .pending = None;
                self.notify();
                return Err(if cancel.load(Ordering::Acquire) {
                    "cancelled"
                } else {
                    "interaction_expired"
                });
            }
            match rx.recv_timeout(
                Duration::from_millis(100).min(expires.saturating_duration_since(Instant::now())),
            ) {
                Ok(answer) => return Ok(answer),
                Err(RecvTimeoutError::Disconnected) => return Err("cancelled"),
                Err(RecvTimeoutError::Timeout) => {}
            }
        }
    }

    pub fn question(&self) -> Option<Question> {
        self.state
            .lock()
            .ok()?
            .pending
            .as_ref()
            .filter(|p| Instant::now() < p.question.expires)
            .map(|p| p.question.clone())
    }

    pub fn show(&self, id: &str) -> bool {
        let Ok(mut state) = self.state.lock() else {
            return false;
        };
        let Some(p) = state.pending.as_mut() else {
            return false;
        };
        if p.question.request.id != id || Instant::now() >= p.question.expires {
            return false;
        }
        p.question.visible_since.get_or_insert_with(ilink::now_ms);
        true
    }

    pub fn restore_draft(&self, id: &str, saved: &str) {
        if let Ok(mut state) = self.state.lock() {
            if let Some(p) = state.pending.as_mut().filter(|p| p.question.id() == id) {
                if let Kind::Questionnaire(form) = &p.question.request.kind {
                    if let Ok(draft) = serde_json::from_str(saved) {
                        if form.validate_draft(&draft) {
                            p.question.draft = Some(draft);
                        }
                    }
                }
            }
        }
    }

    #[cfg(test)]
    pub fn submit(&self, task: i64, text: &str, created: u64, copy: &Copy) -> (String, bool) {
        match self.apply(task, text, Some(created), copy) {
            Reply::Rejected(reason) => (reason, false),
            Reply::Updated => (String::new(), false),
            Reply::Delivered(reply) => (reply, true),
        }
    }

    pub fn apply(&self, task: i64, text: &str, created: Option<u64>, copy: &Copy) -> Reply {
        let Ok(mut state) = self.state.lock() else {
            return Reply::Rejected(copy.unavailable.clone());
        };
        let Some(p) = state.pending.as_mut() else {
            return Reply::Rejected(copy.stale.clone());
        };
        if Instant::now() >= p.question.expires
            || created.is_some_and(|created| {
                !p.question
                    .visible_since
                    .is_some_and(|since| created >= since)
            })
        {
            return Reply::Rejected(copy.stale.clone());
        }
        let (answer, cancelled) = if let Some(answer) = p.question.answer(task, text) {
            answer
        } else if let (Kind::Questionnaire(form), Some(draft)) =
            (&p.question.request.kind, &mut p.question.draft)
        {
            match form.apply(draft, text, copy.zh) {
                questionnaire::Action::Prompt => {
                    p.question.visible_since = Some(ilink::now_ms());
                    return Reply::Updated;
                }
                questionnaire::Action::Invalid(reason) => {
                    return Reply::Rejected(reason.to_owned())
                }
                questionnaire::Action::Submit(value) => (
                    json!({"type":"extension_ui_response","id":p.question.id(),"value":value}),
                    false,
                ),
            }
        } else {
            return Reply::Rejected(copy.invalid.clone());
        };
        let Some(p) = state.pending.take() else {
            return Reply::Rejected(copy.stale.clone());
        };
        if p.answer.try_send(answer).is_err() {
            return Reply::Rejected(copy.stale.clone());
        }
        self.notify();
        Reply::Delivered(if cancelled {
            copy.cancelled.clone()
        } else {
            copy.accepted.clone()
        })
    }
}

impl Question {
    pub fn id(&self) -> &str {
        &self.request.id
    }

    pub fn key(&self) -> String {
        format!("{:x}", Sha256::digest(self.id().as_bytes()))
    }

    pub fn saved_draft(&self) -> String {
        self.draft
            .as_ref()
            .and_then(|draft| serde_json::to_string(draft).ok())
            .unwrap_or_default()
    }

    pub fn expires_at(&self) -> u64 {
        ilink::now_ms().saturating_add(
            self.expires
                .saturating_duration_since(Instant::now())
                .as_millis() as u64,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn questionnaire_language_follows_the_channel_for_saved_and_default_replies() {
        for (local, waiting, zh) in [
            ("本地", "等待微信回复", true),
            ("服务器", "等待回复", true),
            ("Local", "Waiting for a WeChat reply", false),
        ] {
            let mut replies = super::super::Replies::default();
            replies.local = local.into();
            assert_eq!(Copy::from_replies(&replies).zh, zh);
            let mut saved = serde_json::to_value(Copy::for_locale(zh)).unwrap();
            saved["waiting"] = json!(waiting);
            replies.interaction = Some(serde_json::from_value(saved).unwrap());
            let copy = Copy::from_replies(&replies);
            assert_eq!(copy.waiting(), waiting);
            assert_eq!(copy.zh, zh);
        }
    }

    #[test]
    fn interaction_confirmation_is_bound_to_the_current_request() {
        let question = |id| Question {
            request: Request::from_event(&json!({
                "type":"extension_ui_request", "id":id, "method":"confirm",
                "title":"Publish updates?", "message":"Update the team workspace"
            }))
            .unwrap()
            .unwrap(),
            expires: Instant::now() + LIMIT,
            visible_since: None,
            draft: None,
        };
        let previous = confirm_code(4, "request-a");
        let current = confirm_code(4, "request-b");
        let question = question("request-b");
        assert!(question.answer(4, "1").is_none());
        assert!(question.answer(4, &format!("确认 {previous}")).is_none());
        let (answer, cancelled) = question.answer(4, &format!("确认 {current}")).unwrap();
        assert!(!cancelled);
        assert_eq!(answer["id"], "request-b");
        assert_eq!(answer["confirmed"], true);
        assert_eq!(question.answer(4, "0").unwrap().0["cancelled"], true);
    }

    #[test]
    fn interaction_expiry_removes_the_pending_question() {
        let request = Request::from_event(&json!({
            "type":"extension_ui_request", "id":"short", "method":"input",
            "title":"Project name", "timeout":5
        }))
        .unwrap()
        .unwrap();
        let exchange = Exchange::new(tokio::sync::mpsc::channel(1).0);
        assert_eq!(
            exchange.ask(request, &AtomicBool::new(false)),
            Err("interaction_expired")
        );
        assert!(exchange.question().is_none());
        assert!(
            !exchange
                .submit(4, "my project", ilink::now_ms(), &Copy::for_locale(true))
                .1
        );
    }
}
