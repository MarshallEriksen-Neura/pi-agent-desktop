use super::*;
use crate::weixin::runner::{self, ModelChoice};
use crate::weixin::Replies;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

const SIZE: usize = 8;
pub(super) const LIFETIME: Duration = Duration::from_secs(180);

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct MenuCopy {
    sessions: String,
    models: String,
    choice: String,
    next: String,
    back: String,
    cancelled: String,
    expired: String,
    changed_session: String,
    changed_model: String,
    empty_sessions: String,
    empty_models: String,
    failed_models: String,
    model_timeout: String,
    untitled: String,
    providers: String,
    use_default: String,
    default_model: String,
    dashboard: String,
    new_session: String,
    workspaces: String,
    tasks: String,
    status: String,
    workspace_label: String,
    session_label: String,
    model_label: String,
    status_label: String,
    queue: String,
    latest_result: String,
    stop: String,
    loading_models: String,
    pub(super) offline: String,
    pub(super) online: String,
    pub(super) waiting_target: String,
    route_prompt: String,
    wait_for_target: String,
    route_footer: String,
    pub(super) route_closed: String,
}

impl MenuCopy {
    fn fallback(zh: bool) -> Self {
        let copy = |en: &str, chinese: &str| {
            if zh {
                chinese.to_owned()
            } else {
                en.to_owned()
            }
        };
        Self {
            sessions: copy("Recent conversations", "最近会话"),
            models: copy("Models", "模型"),
            choice: copy("Reply with a number.", "回复数字选择。"),
            next: copy("Reply next for more.", "回复「更多」翻页。"),
            back: copy("Reply 0 to exit.", "回复 0 退出。"),
            cancelled: copy("Menu closed.", "已退出菜单。"),
            expired: copy(
                "Menu expired. Reopen it to choose again.",
                "菜单已过期，请重新打开。",
            ),
            changed_session: copy("Conversation selected", "已切换会话"),
            changed_model: copy("Model for the next task", "下次任务使用"),
            empty_sessions: copy(
                "No recent conversations. Send a message or type new session.",
                "还没有会话，发条消息或输入「新建会话」。",
            ),
            empty_models: copy(
                "No available models in this workspace.",
                "此工作区没有可用模型。",
            ),
            failed_models: copy(
                "Could not load or select the model. Check Pi and provider settings.",
                "模型读取或切换失败，请检查 Pi 和提供商配置。",
            ),
            model_timeout: copy(
                "Pi took too long to respond. Send /model to retry.",
                "等待 Pi 响应超时。请发送 /model 重试。",
            ),
            untitled: copy("New conversation", "新会话"),
            providers: copy("Model providers", "模型提供商"),
            use_default: copy("Use workspace default", "使用工作区默认模型"),
            default_model: copy("Workspace default", "工作区默认模型"),
            dashboard: "Pi Desktop".to_owned(),
            new_session: copy("New session", "新建会话"),
            workspaces: copy("Workspaces", "切换工作区"),
            tasks: copy("Tasks", "任务管理"),
            status: copy("Status", "当前状态"),
            workspace_label: copy("Workspace", "当前工作区"),
            session_label: copy("Session", "当前会话"),
            model_label: copy("Model preference", "模型偏好"),
            status_label: copy("Status", "任务状态"),
            queue: copy("Task queue", "任务队列"),
            latest_result: copy("Latest result", "最近任务结果"),
            stop: copy("Stop the current task", "停止当前任务"),
            loading_models: copy("Reading the workspace’s models…", "正在查询工作区模型…"),
            offline: copy("Offline", "离线"),
            online: copy("Online", "在线"),
            waiting_target: copy("Waiting for original workspace", "等待原工作区上线"),
            route_prompt: copy(
                "Request saved. Choose a workspace to continue.",
                "请求已保留，请选择要继续执行的工作区。",
            ),
            wait_for_target: copy("Wait for the original workspace", "等待原工作区上线"),
            route_footer: copy(
                "Reply wait to keep waiting or 0 to cancel.",
                "回复「等待」等原工作区上线，回复 0 取消。",
            ),
            route_closed: copy(
                "This choice has expired. Use /queue to find saved requests.",
                "此选择已失效。发送 /queue 查看保留的请求。",
            ),
        }
    }

    pub(super) fn from_replies(replies: &Replies) -> Self {
        let fallback = Self::fallback(
            replies.help.contains("查看工作区")
                || matches!(replies.local.as_str(), "本地" | "服务器"),
        );
        let Some(mut copy) = replies.menu.clone() else {
            return fallback;
        };
        macro_rules! fill {
            ($($field:ident),+ $(,)?) => {
                $(if copy.$field.is_empty() { copy.$field = fallback.$field; })+
            };
        }
        fill!(
            cancelled,
            dashboard,
            new_session,
            workspaces,
            tasks,
            status,
            workspace_label,
            session_label,
            model_label,
            status_label,
            queue,
            latest_result,
            stop,
            loading_models,
            model_timeout,
            offline,
            online,
            waiting_target,
            route_prompt,
            wait_for_target,
            route_footer,
            route_closed,
        );
        copy
    }
}

#[derive(Clone, Copy)]
enum Page {
    Main,
    Sessions,
    Workspaces,
    Models,
    Tasks,
}

enum Choice {
    Conversation(i64),
    Provider(Vec<ModelChoice>),
    Model(ModelChoice),
    Default,
    Target(usize),
    RouteTarget(i64, usize),
    Open(Page),
    Command(&'static str),
}
struct Row {
    label: String,
    choice: Choice,
}
pub(super) struct Menu {
    target: String,
    caption: String,
    rows: Vec<Row>,
    offset: usize,
    sent: Instant,
    route: Option<(i64, u64)>,
}

pub(super) enum MenuAction {
    Reply(Option<String>),
    Models(ModelRequest),
}

impl MenuAction {
    fn reply(text: String) -> Self {
        Self::Reply(Some(text))
    }
}

pub(super) struct ModelRequest {
    target: Target,
    operation: ModelOperation,
}

enum ModelOperation {
    List,
    Select(ModelChoice),
    Default,
}

pub(super) struct ModelResult {
    target: Target,
    outcome: ModelOutcome,
}

enum ModelOutcome {
    List(Vec<ModelChoice>),
    Selected {
        model: ModelChoice,
        follow_default: bool,
    },
    Failed,
    TimedOut,
}

impl ModelRequest {
    pub(super) fn changes_preference(&self) -> bool {
        !matches!(self.operation, ModelOperation::List)
    }

    pub(super) fn run(self, cancel: &AtomicBool) -> ModelResult {
        let outcome = match self.operation {
            ModelOperation::List => {
                runner::available_models(&self.target, cancel).map(ModelOutcome::List)
            }
            ModelOperation::Select(model) => runner::validate_model(&self.target, &model, cancel)
                .map(|()| ModelOutcome::Selected {
                    model,
                    follow_default: false,
                }),
            ModelOperation::Default => runner::default_model(&self.target, cancel)
                .and_then(|model| model.ok_or_else(|| "No default model available".to_owned()))
                .map(|model| ModelOutcome::Selected {
                    model,
                    follow_default: true,
                }),
        }
        .unwrap_or_else(|error| {
            if error == runner::MODEL_TIMEOUT_ERROR {
                ModelOutcome::TimedOut
            } else {
                ModelOutcome::Failed
            }
        });
        ModelResult {
            target: self.target,
            outcome,
        }
    }
}

impl Menu {
    fn render(&self, copy: &MenuCopy) -> String {
        let mut lines = Vec::new();
        if !self.caption.is_empty() {
            lines.push(self.caption.clone());
        }
        lines.extend(
            self.rows[self.offset..]
                .iter()
                .take(SIZE)
                .enumerate()
                .map(|(i, row)| format!("{}. {}", i + 1, visible(&row.label))),
        );
        if !self.rows.is_empty() {
            lines.push(copy.choice.clone());
        }
        if self.offset + SIZE < self.rows.len() {
            lines.push(copy.next.clone());
        }
        lines.push(if self.route.is_some() {
            copy.route_footer.clone()
        } else {
            copy.back.clone()
        });
        lines.join("\n")
    }
}

fn visible(text: &str) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(96)
        .collect()
}

pub(super) fn command(text: &str) -> &str {
    match text {
        "菜单" => "/menu",
        "会话" => "/sessions",
        "新建会话" => "/new",
        "模型" | "提供商" | "模型提供商" | "/model" => "/models",
        "工作区" => "/workspaces",
        "帮助" => "/help",
        _ => text,
    }
}

pub(super) fn normalized_choice(text: &str) -> Option<usize> {
    if text.is_empty() || text.chars().count() > 2 {
        return None;
    }
    text.chars().try_fold(0usize, |number, ch| {
        let ch = match ch {
            '０'..='９' => char::from_u32(ch as u32 - '０' as u32 + '0' as u32)?,
            _ => ch,
        };
        Some(number * 10 + ch.to_digit(10)? as usize)
    })
}

#[derive(Deserialize)]
#[serde(untagged)]
pub(super) enum ModelPreference {
    Model(ModelChoice),
    FollowDefault(bool),
}

impl ModelPreference {
    pub(super) fn resolve(
        self,
        target: &Target,
        cancel: &AtomicBool,
    ) -> std::result::Result<ModelChoice, String> {
        match self {
            Self::Model(model) => Ok(model),
            Self::FollowDefault(true) => runner::default_model(target, cancel)?
                .ok_or_else(|| "No default model available".into()),
            Self::FollowDefault(false) => Err("Invalid model preference".into()),
        }
    }
}

pub(super) fn model(store: &Store, target: &str) -> Result<Option<ModelPreference>> {
    let raw = store.get(&format!("model:{target}"))?;
    if raw.is_empty() {
        Ok(None)
    } else {
        serde_json::from_str(&raw).map(Some).map_err(|_| "storage")
    }
}

impl Router {
    pub(super) fn model_load_notice(&self) -> String {
        MenuCopy::from_replies(&self.binding.replies).loading_models
    }

    pub(super) fn model_failure_notice(&self) -> String {
        MenuCopy::from_replies(&self.binding.replies).failed_models
    }
    fn start_menu(
        &mut self,
        target: String,
        caption: String,
        rows: Vec<Row>,
        copy: &MenuCopy,
    ) -> String {
        let menu = Menu {
            target,
            caption,
            rows,
            offset: 0,
            sent: Instant::now(),
            route: None,
        };
        let text = menu.render(copy);
        self.menu = Some(menu);
        text
    }

    pub(super) fn is_menu_input(&self, text: &str) -> bool {
        let lower = text.to_ascii_lowercase();
        matches!(
            command(&lower),
            "/menu"
                | "menu"
                | "/sessions"
                | "/models"
                | "/workspaces"
                | "sessions"
                | "models"
                | "workspaces"
                | "new session"
        ) || self.menu.as_ref().is_some_and(|menu| {
            normalized_choice(text).is_some()
                || matches!(lower.as_str(), "更多" | "next")
                || (menu.route.is_some() && matches!(lower.as_str(), "等待" | "wait"))
        })
    }

    #[cfg(test)]
    pub(super) fn handle_menu(&mut self, text: &str) -> Result<MenuAction> {
        self.handle_menu_message(text, None)
    }

    pub(super) fn handle_menu_message(
        &mut self,
        text: &str,
        message: Option<&Message>,
    ) -> Result<MenuAction> {
        let copy = MenuCopy::from_replies(&self.binding.replies);
        let lower = text.to_ascii_lowercase();
        let text = command(&lower);
        let existing = self.menu.take();
        let target = self.target(self.active).cloned();
        let scope = target.as_ref().map_or("", |target| target.id.as_str());
        let page = match text {
            "/menu" | "menu" => Some(Page::Main),
            "/workspaces" | "workspaces" => Some(Page::Workspaces),
            "/sessions" | "sessions" => Some(Page::Sessions),
            "/models" | "models" => Some(Page::Models),
            "new session" => return self.menu_command("/new"),
            _ => None,
        };
        if let Some(page) = page {
            return self.open_menu(page, target, &copy);
        }

        let next = matches!(text, "更多" | "next");
        let index = normalized_choice(text);
        let Some(mut menu) = existing else {
            return Ok(MenuAction::Reply(None));
        };
        if let Some((task, shown_at)) = menu.route {
            let message = message.ok_or("protocol")?;
            if message.created < shown_at {
                self.menu = Some(menu);
                return Ok(MenuAction::Reply(None));
            }
            if menu.target != scope || menu.sent.elapsed() > LIFETIME {
                return Ok(MenuAction::reply(copy.expired));
            }
            if index == Some(0) {
                return self
                    .handle_command(&format!("/discard {task}"), false, Some(message))
                    .map(MenuAction::Reply);
            }
            if matches!(text, "等待" | "wait") {
                let reply = if self.store.wait_for_target(task, &message.context)? {
                    format!("#{task} · {}", copy.waiting_target)
                } else {
                    self.binding.replies.invalid.clone()
                };
                return Ok(MenuAction::reply(reply));
            }
        } else if index == Some(0) {
            return Ok(MenuAction::reply(copy.cancelled));
        }
        if !next && index.is_none() {
            self.menu = Some(menu);
            return Ok(MenuAction::Reply(None));
        }
        if menu.target != scope || menu.sent.elapsed() > LIFETIME {
            return Ok(MenuAction::reply(copy.expired));
        }
        if next {
            if menu.offset + SIZE < menu.rows.len() {
                menu.offset += SIZE;
            }
            menu.sent = Instant::now();
            if let Some((_, shown_at)) = menu.route.as_mut() {
                *shown_at = ilink::now_ms();
            }
            let answer = menu.render(&copy);
            self.menu = Some(menu);
            return Ok(MenuAction::reply(answer));
        }
        let Some(index) = index else {
            return Err("protocol");
        };
        if index > SIZE || menu.offset + index > menu.rows.len() {
            let answer = format!("{}\n{}", self.binding.replies.invalid, menu.render(&copy));
            self.menu = Some(menu);
            return Ok(MenuAction::reply(answer));
        }
        let choice = menu.rows.remove(menu.offset + index - 1).choice;
        if let Choice::RouteTarget(task, destination) = choice {
            let message = message.ok_or("protocol")?;
            let reply = self.route_request(task, destination, &message.context)?;
            return Ok(MenuAction::reply(reply));
        }
        self.select_menu_item(choice, target, &copy)
    }

    fn menu_command(&mut self, command: &str) -> Result<MenuAction> {
        self.handle_command(command, false, None)
            .map(MenuAction::Reply)
    }

    fn open_menu(
        &mut self,
        page: Page,
        target: Option<Target>,
        copy: &MenuCopy,
    ) -> Result<MenuAction> {
        let scope = target
            .as_ref()
            .map_or("", |target| target.id.as_str())
            .to_owned();
        match page {
            Page::Main => Ok(MenuAction::reply(self.main_menu(target.as_ref(), copy)?)),
            Page::Workspaces => Ok(MenuAction::reply(self.workspace_menu(scope, copy))),
            Page::Tasks => {
                let rows = vec![
                    Row {
                        label: copy.queue.clone(),
                        choice: Choice::Command("/queue"),
                    },
                    Row {
                        label: copy.latest_result.clone(),
                        choice: Choice::Command("/result"),
                    },
                    Row {
                        label: copy.stop.clone(),
                        choice: Choice::Command("/stop"),
                    },
                ];
                let caption = format!("{}\n{}", copy.tasks, self.status_detail()?);
                Ok(MenuAction::reply(
                    self.start_menu(scope, caption, rows, copy),
                ))
            }
            Page::Sessions | Page::Models => {
                let Some(target) = target else {
                    return Ok(MenuAction::reply(self.binding.replies.missing.clone()));
                };
                if matches!(page, Page::Models) {
                    return Ok(MenuAction::Models(ModelRequest {
                        target,
                        operation: ModelOperation::List,
                    }));
                }
                self.session_menu(&target, copy).map(MenuAction::reply)
            }
        }
    }

    fn main_menu(&mut self, target: Option<&Target>, copy: &MenuCopy) -> Result<String> {
        let (workspace, conversation, preference) = match target {
            Some(target) => (
                self.label(target),
                conversation_title(&self.store, &target.id, &copy.untitled)?,
                model_preference(&self.store, &target.id, copy)?,
            ),
            None => (
                self.binding.replies.missing.clone(),
                "—".to_owned(),
                "—".to_owned(),
            ),
        };
        let caption = format!(
            "{}\n{} · {}\n{} · {}\n{} · {}\n{} · {}\n",
            copy.dashboard,
            copy.workspace_label,
            visible(&workspace),
            copy.session_label,
            visible(&conversation),
            copy.model_label,
            visible(&preference),
            copy.status_label,
            self.status_detail()?,
        );
        let rows = vec![
            Row {
                label: copy.new_session.clone(),
                choice: Choice::Command("/new"),
            },
            Row {
                label: copy.sessions.clone(),
                choice: Choice::Open(Page::Sessions),
            },
            Row {
                label: copy.models.clone(),
                choice: Choice::Open(Page::Models),
            },
            Row {
                label: copy.workspaces.clone(),
                choice: Choice::Open(Page::Workspaces),
            },
            Row {
                label: copy.tasks.clone(),
                choice: Choice::Open(Page::Tasks),
            },
            Row {
                label: copy.status.clone(),
                choice: Choice::Command("/status"),
            },
        ];
        let scope = target.map_or("", |target| target.id.as_str()).to_owned();
        Ok(self.start_menu(scope, caption, rows, copy))
    }

    fn session_menu(&mut self, target: &Target, copy: &MenuCopy) -> Result<String> {
        let current = self.store.active_conversation(&target.id)?;
        let rows = self
            .store
            .conversations(&target.id)?
            .into_iter()
            .map(|conversation| {
                let label = if conversation.title.is_empty() {
                    &copy.untitled
                } else {
                    &conversation.title
                };
                let mark = if Some(conversation.id) == current {
                    "✓ "
                } else {
                    ""
                };
                Row {
                    label: format!("{mark}{label}"),
                    choice: Choice::Conversation(conversation.id),
                }
            })
            .collect::<Vec<_>>();
        if rows.is_empty() {
            return Ok(copy.empty_sessions.clone());
        }
        Ok(self.start_menu(
            target.id.clone(),
            format!("{} · {}", copy.sessions, visible(&target.label)),
            rows,
            copy,
        ))
    }

    fn select_menu_item(
        &mut self,
        choice: Choice,
        target: Option<Target>,
        copy: &MenuCopy,
    ) -> Result<MenuAction> {
        let choice = match choice {
            Choice::Open(page) => return self.open_menu(page, target, copy),
            Choice::Command(command) => return self.menu_command(command),
            Choice::Target(index) => {
                let Some(target) = self.target(index) else {
                    return Ok(MenuAction::reply(self.binding.replies.missing.clone()));
                };
                let label = self.label(target);
                self.store.set("active", &target.id)?;
                self.active = index;
                return Ok(MenuAction::reply(visible(&label)));
            }
            choice => choice,
        };
        let Some(target) = target else {
            return Ok(MenuAction::reply(self.binding.replies.missing.clone()));
        };
        match choice {
            Choice::Conversation(id) => {
                let title = self
                    .store
                    .conversations(&target.id)?
                    .into_iter()
                    .find(|s| s.id == id)
                    .map(|s| visible(&s.title))
                    .filter(|title| !title.is_empty())
                    .unwrap_or_else(|| copy.untitled.clone());
                let reply = if self.store.select_conversation(&target.id, id)? {
                    format!(
                        "{} · {} · {}",
                        copy.changed_session,
                        visible(&target.label),
                        title
                    )
                } else {
                    copy.expired.clone()
                };
                Ok(MenuAction::reply(reply))
            }
            Choice::Provider(mut models) if models.len() == 1 => {
                Ok(MenuAction::Models(ModelRequest {
                    target,
                    operation: ModelOperation::Select(models.remove(0)),
                }))
            }
            Choice::Provider(models) => {
                let provider = models
                    .first()
                    .map(|model| visible(&model.provider))
                    .unwrap_or_default();
                Ok(MenuAction::reply(self.start_menu(
                    target.id,
                    format!("{} · {provider}", copy.models),
                    model_rows(models),
                    copy,
                )))
            }
            Choice::Model(model) => Ok(MenuAction::Models(ModelRequest {
                target,
                operation: ModelOperation::Select(model),
            })),
            Choice::Default => Ok(MenuAction::Models(ModelRequest {
                target,
                operation: ModelOperation::Default,
            })),
            Choice::Open(_) | Choice::Command(_) | Choice::Target(_) | Choice::RouteTarget(..) => {
                Err("protocol")
            }
        }
    }

    pub(super) fn finish_model_menu(&mut self, result: ModelResult) -> Result<Option<String>> {
        if self.target(self.active).map(|target| target.id.as_str())
            != Some(result.target.id.as_str())
        {
            return Ok(None);
        }
        let copy = MenuCopy::from_replies(&self.binding.replies);
        let reply = match result.outcome {
            ModelOutcome::List(_) if self.has_active_route() => return Ok(None),
            ModelOutcome::List(models) => self.models_menu(result.target, models, &copy)?,
            ModelOutcome::Selected {
                model,
                follow_default,
            } => {
                let raw = if follow_default {
                    "true".to_owned()
                } else {
                    serde_json::to_string(&model).map_err(|_| "storage")?
                };
                self.store
                    .set(&format!("model:{}", result.target.id), &raw)?;
                format!("{} · {}", copy.changed_model, visible(&model_label(&model)))
            }
            ModelOutcome::Failed => copy.failed_models,
            ModelOutcome::TimedOut => copy.model_timeout,
        };
        Ok(Some(reply))
    }

    fn models_menu(
        &mut self,
        target: Target,
        models: Vec<ModelChoice>,
        copy: &MenuCopy,
    ) -> Result<String> {
        let mut providers = BTreeMap::<String, Vec<ModelChoice>>::new();
        for model in models {
            providers
                .entry(model.provider.clone())
                .or_default()
                .push(model);
        }
        if providers.is_empty() {
            return Ok(copy.empty_models.clone());
        }
        let current = model_preference(&self.store, &target.id, copy)?;
        let mut rows = vec![Row {
            label: copy.use_default.clone(),
            choice: Choice::Default,
        }];
        let heading = if providers.len() == 1 {
            let (_, models) = providers.into_iter().next().ok_or("protocol")?;
            rows.extend(model_rows(models));
            &copy.models
        } else {
            rows.extend(providers.into_iter().map(|(label, models)| Row {
                label,
                choice: Choice::Provider(models),
            }));
            &copy.providers
        };
        let caption = format!(
            "{heading} · {}\n✓ {}",
            visible(&target.label),
            visible(&current)
        );
        Ok(self.start_menu(target.id, caption, rows, copy))
    }

    fn workspace_menu(&mut self, target: String, copy: &MenuCopy) -> String {
        let rows = self
            .binding
            .targets
            .iter()
            .enumerate()
            .filter_map(|(index, _)| {
                let workspace = self.target(index)?;
                let mark = if self.active == index { "✓ " } else { "" };
                Some(Row {
                    label: format!("{mark}{}", self.label_with_availability(workspace, copy)),
                    choice: Choice::Target(index),
                })
            })
            .collect();
        self.start_menu(target, String::new(), rows, copy)
    }

    pub(super) fn route_menu(&mut self, record: Record) -> String {
        let copy = MenuCopy::from_replies(&self.binding.replies);
        let scope = self
            .target(self.active)
            .map_or(String::new(), |t| t.id.clone());
        let state = if record.state == "waiting_target" {
            &copy.waiting_target
        } else {
            &copy.offline
        };
        let caption = format!(
            "#{} · {} · {}\n{}",
            record.id,
            visible(&record.label),
            state,
            copy.route_prompt
        );
        let rows = (0..self.binding.targets.len())
            .filter_map(|index| {
                let target = self.target(index)?;
                (target.availability() != Some(false)).then(|| Row {
                    label: self.label_with_availability(target, &copy),
                    choice: Choice::RouteTarget(record.id, index),
                })
            })
            .collect();
        let mut menu = Menu {
            target: scope,
            caption,
            rows,
            offset: 0,
            sent: Instant::now(),
            route: Some((record.id, ilink::now_ms())),
        };
        // A task waiting for its original workspace can be cancelled or rerouted.
        if record.state == "waiting_target" && menu.rows.is_empty() {
            menu.caption = format!("#{} · {}", record.id, copy.wait_for_target);
        }
        let text = menu.render(&copy);
        self.menu = Some(menu);
        self.route_recent = Some(Instant::now());
        text
    }

    fn has_active_route(&self) -> bool {
        self.menu
            .as_ref()
            .is_some_and(|menu| menu.route.is_some() && menu.sent.elapsed() < LIFETIME)
    }

    pub(super) fn offer_route(&mut self, record: Record) -> String {
        if self.has_active_route() || self.current_question().is_some() {
            let copy = MenuCopy::from_replies(&self.binding.replies);
            return format!(
                "#{} · {} · /route {}",
                record.id, copy.route_prompt, record.id
            );
        }
        self.route_menu(record)
    }
}

fn model_label(model: &ModelChoice) -> String {
    format!(
        "{} · {}",
        model.provider,
        if model.name.is_empty() {
            &model.id
        } else {
            &model.name
        }
    )
}

fn model_preference(store: &Store, target: &str, copy: &MenuCopy) -> Result<String> {
    Ok(match model(store, target)? {
        Some(ModelPreference::Model(model)) => model_label(&model),
        _ => copy.default_model.clone(),
    })
}

fn conversation_title(store: &Store, target: &str, untitled: &str) -> Result<String> {
    let selected = store.active_conversation(target)?;
    Ok(store
        .conversations(target)?
        .into_iter()
        .find(|conversation| Some(conversation.id) == selected)
        .map(|conversation| conversation.title)
        .filter(|title| !title.is_empty())
        .unwrap_or_else(|| untitled.to_owned()))
}

fn model_rows(mut models: Vec<ModelChoice>) -> Vec<Row> {
    models.sort_by(|a, b| a.name.cmp(&b.name).then(a.id.cmp(&b.id)));
    models
        .into_iter()
        .map(|model| {
            let label = if model.name.is_empty() || model.name == model.id {
                model.id.clone()
            } else {
                format!("{} · {}", model.name, model.id)
            };
            Row {
                label,
                choice: Choice::Model(model),
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::weixin::ilink::AccountInfo;

    fn router() -> Router {
        Router {
            catalog: vec![Target::fixture("workspace")],
            binding: Binding {
                account: AccountInfo {
                    base: String::new(),
                    owner: String::new(),
                    bot: String::new(),
                },
                key: String::new(),
                targets: vec!["workspace".into()],
                auto_connect: false,
                paused: false,
                replies: Replies {
                    help: "查看工作区".into(),
                    ..Default::default()
                },
            },
            active: 0,
            store: Store::open(None).unwrap(),
            root: None,
            execution: Arc::new(Mutex::new(())),
            sessions: VecDeque::new(),
            menu: None,
            queue: VecDeque::new(),
            turn: None,
            more: None,
            interaction_recent: None,
            route_recent: None,
            interaction_tx: tokio::sync::mpsc::channel(1).0,
        }
    }

    fn reply(router: &mut Router, text: &str) -> String {
        match router.handle_menu(text).unwrap() {
            MenuAction::Reply(Some(reply)) => reply,
            _ => panic!("Expected immediate reply for {text}"),
        }
    }

    #[test]
    fn offline_gateway_request_routes_once_with_original_prompt_and_id() {
        let mut router = router();
        router.catalog[0].set_availability(false);
        let destination = Target::fixture("remote");
        destination.set_availability(true);
        router.binding.targets.push(destination.id.clone());
        router.catalog.push(destination);

        let request = Message {
            id: "original".into(),
            text: "Inspect my project".into(),
            context: "old".into(),
            created: ilink::now_ms(),
        };
        let menu = router.handle(&request, false).unwrap().unwrap();
        assert!(menu.contains("1. [] remote · 在线"), "{menu}");
        assert!(router.queue.is_empty());
        let original = router.store.history().unwrap().remove(0);
        assert_eq!(original.state, "offline");

        router.store.recover().unwrap();
        router.menu = None;
        assert!(router.list_tasks().unwrap().contains("/route 1"));
        let route = format!("/route {}", original.id);
        assert!(router
            .handle_command(&route, false, None)
            .unwrap()
            .is_some());
        let stale = Message {
            created: 1,
            ..request
        };
        assert!(matches!(
            router.handle_menu_message("1", Some(&stale)).unwrap(),
            MenuAction::Reply(None)
        ));
        let selected = Message {
            created: ilink::now_ms(),
            context: "new".into(),
            ..stale
        };
        assert!(matches!(
            router.handle_menu_message("1", Some(&selected)).unwrap(),
            MenuAction::Reply(Some(_))
        ));
        let rerouted = router.store.record(original.id).unwrap().unwrap();
        assert_eq!(rerouted.target_id, "remote");
        assert_eq!(rerouted.prompt, original.prompt);
        assert_ne!(rerouted.conversation_id, original.conversation_id);
        assert_eq!(rerouted.state, "queued");
        assert_eq!(router.active, 1);
        assert_eq!(router.queue.len(), 1);
        router.route_request(original.id, 1, "duplicate").unwrap();
        assert_eq!(router.queue.len(), 1);
        assert_eq!(
            router.store.reply_context(original.id).unwrap().as_deref(),
            Some("new")
        );
    }

    #[test]
    fn offline_gateway_wait_resumes_only_original_target_after_recovery() {
        let mut router = router();
        let target = router.catalog[0].clone();
        target.set_availability(false);
        let request = Message {
            id: "original".into(),
            text: "Check the backlog".into(),
            context: "original".into(),
            created: ilink::now_ms(),
        };
        assert!(router
            .handle(&request, false)
            .unwrap()
            .unwrap()
            .contains("等待"));
        let original = router.store.history().unwrap().remove(0);
        assert!(!router.enqueue_waiting_targets().unwrap());
        let wait = Message {
            created: ilink::now_ms(),
            context: "wait".into(),
            ..request
        };
        router.handle_menu_message("等待", Some(&wait)).unwrap();
        assert_eq!(
            router.store.record(original.id).unwrap().unwrap().state,
            "waiting_target"
        );
        router.store.recover().unwrap();
        assert!(!router.enqueue_waiting_targets().unwrap());
        target.set_availability(true);
        assert!(router.enqueue_waiting_targets().unwrap());
        assert!(!router.enqueue_waiting_targets().unwrap());
        let resumed = router.queue.pop_front().unwrap();
        assert_eq!(resumed.id, original.id);
        assert_eq!(resumed.context, "wait");
        assert_eq!(
            router.store.record(original.id).unwrap().unwrap().target_id,
            target.id
        );
    }

    #[test]
    fn offline_gateway_keeps_numbered_choices_bound_to_the_active_offer() {
        let mut router = router();
        router.catalog[0].set_availability(false);
        let destination = Target::fixture("remote");
        destination.set_availability(true);
        router.binding.targets.push(destination.id.clone());
        router.catalog.push(destination);
        let message = |id: &str, text: &str| Message {
            id: id.into(),
            text: text.into(),
            context: id.into(),
            created: ilink::now_ms(),
        };
        assert!(router
            .handle(&message("one", "first"), false)
            .unwrap()
            .unwrap()
            .contains("1. [] remote"));
        assert!(router
            .handle(&message("two", "second"), false)
            .unwrap()
            .unwrap()
            .contains("/route 2"));
        router
            .handle_menu_message("1", Some(&message("reply", "1")))
            .unwrap();
        router.handle(&message("late", "1"), false).unwrap();
        assert_eq!(router.store.history().unwrap().len(), 2);
        assert_eq!(router.queue.front().unwrap().id, 1);
        assert_eq!(router.store.record(2).unwrap().unwrap().state, "offline");
        router
            .handle(&message("reopen", "/route 2"), false)
            .unwrap();
        router
            .handle_menu_message("0", Some(&message("cancel", "0")))
            .unwrap();
        assert_eq!(router.store.record(2).unwrap().unwrap().state, "stopped");
    }

    #[test]
    fn interaction_reply_resumes_task_without_using_a_menu_or_queue_slot() {
        let mut router = router();
        let workspace = router.target(0).unwrap().clone();
        let task = router
            .store
            .stage(
                "prompt",
                &workspace,
                "Choose topics",
                1,
                "queued",
                "initial",
            )
            .unwrap()
            .unwrap();
        router
            .store
            .transition(task, "queued", "running", "")
            .unwrap();
        let record = router.store.record(task).unwrap().unwrap();
        let (tx, mut ready) = tokio::sync::mpsc::channel(1);
        let exchange = Exchange::new(tx);
        let cancel = Arc::new(AtomicBool::new(false));
        router.turn = Some(Turn {
            task: Pending {
                id: task,
                context: "initial".into(),
            },
            target: workspace.id,
            conversation_id: record.conversation_id,
            cancel: cancel.clone(),
            detached: None,
            started: Instant::now(),
            exchange: exchange.clone(),
            shown: None,
        });
        let request = interaction::Request::from_event(&serde_json::json!({
            "type":"extension_ui_request", "id":"topic", "method":"select",
            "title":"Choose a topic", "options":["Travel","Science"], "timeout":2000
        }))
        .unwrap()
        .unwrap();
        std::thread::scope(|scope| {
            let worker = scope.spawn(|| exchange.ask(request, &cancel));
            ready.blocking_recv().unwrap();
            let (_, prompt) = router.show_question(true).unwrap().unwrap();
            assert!(prompt.contains("2. Science"));
            assert_eq!(
                router.store.record(task).unwrap().unwrap().state,
                "awaiting_input"
            );
            let msg = Message {
                id: "answer".into(),
                text: "2".into(),
                context: "answer-context".into(),
                created: ilink::now_ms(),
            };
            assert!(router.is_interaction_input(&msg.text));
            assert!(router.store.claim(&msg.id).unwrap());
            router.handle_interaction(&msg).unwrap();
            assert_eq!(worker.join().unwrap().unwrap()["value"], "Science");
            assert!(!router.store.claim(&msg.id).unwrap());
            assert!(router.queue.is_empty());
            assert_eq!(router.store.record(task).unwrap().unwrap().state, "running");
            assert_eq!(
                router.store.reply_context(task).unwrap().as_deref(),
                Some("answer-context")
            );
        });
    }

    #[test]
    fn questionnaire_draft_resumes_across_wechat_desktop_and_detached_reconnect() {
        let mut router = router();
        router.binding.replies.local = "本地".into();
        let target = router.target(0).unwrap().clone();
        let task = router
            .store
            .stage("form", &target, "Plan a digest", 1, "queued", "ctx")
            .unwrap()
            .unwrap();
        router
            .store
            .begin_detached(task, "remote-form", 1)
            .unwrap()
            .unwrap();
        let conversation_id = router.store.record(task).unwrap().unwrap().conversation_id;
        let questionnaire = serde_json::json!({"questions":[
            {"question":"哪个主题？","options":[{"label":"科技","recommended":true},{"label":"艺术"}]},
            {"question":"何时发送？","options":[{"label":"早上","recommended":true},{"label":"晚上"}]}
        ]});
        let request = || {
            interaction::Request::from_event(&serde_json::json!({
            "type":"extension_ui_request", "id":"stable-form", "method":"input",
            "title":"Weixin questionnaire", "placeholder":format!("pi-weixin-questionnaire-v1:{questionnaire}"),
            "timeout":3000
        })).unwrap().unwrap()
        };
        let turn = |exchange: Exchange| Turn {
            task: Pending {
                id: task,
                context: "ctx".into(),
            },
            target: target.id.clone(),
            conversation_id,
            cancel: Arc::new(AtomicBool::new(false)),
            detached: None,
            started: Instant::now(),
            exchange,
            shown: None,
        };
        let (tx, mut ready) = tokio::sync::mpsc::channel(1);
        let first = Exchange::new(tx);
        router.turn = Some(turn(first.clone()));
        std::thread::scope(|scope| {
            let before = scope.spawn(|| first.ask(request(), &AtomicBool::new(false)));
            ready.blocking_recv().unwrap();
            router.show_question(true).unwrap().unwrap();
            let original = router.store.question_view().unwrap().unwrap();
            let msg = Message {
                id: "recommended".into(),
                text: "按推荐".into(),
                context: "wx".into(),
                created: ilink::now_ms(),
            };
            let review = router.handle_interaction(&msg).unwrap();
            assert!(review.contains("科技") && review.contains("早上"));
            assert!(!router
                .store
                .queue_interaction_input(task, &original.revision, "提交")
                .unwrap());
            router.turn = None;
            assert_eq!(before.join().unwrap(), Err("cancelled"));
            router.store.recover().unwrap();

            let (tx, mut ready) = tokio::sync::mpsc::channel(1);
            let restored = Exchange::new(tx);
            router.turn = Some(turn(restored.clone()));
            let worker = scope.spawn(move || restored.ask(request(), &AtomicBool::new(false)));
            ready.blocking_recv().unwrap();
            let (_, restored_prompt) = router.show_question(true).unwrap().unwrap();
            assert!(restored_prompt.contains("科技") && restored_prompt.contains("早上"));
            for command in ["修改 2", "2", "提交"] {
                let view = router.store.question_view().unwrap().unwrap();
                assert!(router
                    .store
                    .queue_interaction_input(task, &view.revision, command)
                    .unwrap());
                assert!(!router
                    .store
                    .queue_interaction_input(task, &view.revision, command)
                    .unwrap());
                assert!(router.consume_desktop_reply().unwrap().is_some());
            }
            let response = worker.join().unwrap().unwrap();
            let submitted: serde_json::Value =
                serde_json::from_str(response["value"].as_str().unwrap()).unwrap();
            assert_eq!(response["id"], "stable-form");
            assert_eq!(
                submitted["answers"],
                serde_json::json!([{"selected":[0]},{"selected":[1]}])
            );
            assert!(router.store.question_view().unwrap().is_none());
            assert_eq!(router.store.record(task).unwrap().unwrap().state, "running");
        });
    }

    #[test]
    fn weixin_short_words_create_list_and_restore_the_original_conversation() {
        let mut router = router();
        let first = router.store.create_conversation("workspace", 1).unwrap();
        assert!(router
            .handle_command("新建会话", false, None)
            .unwrap()
            .is_some());
        assert_ne!(
            router.store.active_conversation("workspace").unwrap(),
            Some(first)
        );

        assert!(!router.is_menu_input("２"));
        let menu = reply(&mut router, "会话");
        assert!(menu.contains("最近会话"));
        assert!(menu.contains("2. 新会话"));
        assert!(router.is_menu_input("２"));
        assert!(reply(&mut router, "２").contains("已切换会话"));
        assert_eq!(
            router.store.active_conversation("workspace").unwrap(),
            Some(first)
        );
        assert!(!router.is_menu_input("２"));
    }

    #[test]
    fn weixin_menu_pages_and_expires_without_treating_numbers_as_tasks() {
        let mut router = router();
        for when in 0..9 {
            router.store.create_conversation("workspace", when).unwrap();
        }
        let first = reply(&mut router, "/sessions");
        assert!(first.contains("8. "));
        assert!(first.contains("更多"));
        let next = reply(&mut router, "更多");
        assert!(next.contains("1. "));
        assert!(!next.contains("2. "));
        router.menu.as_mut().unwrap().sent -= LIFETIME + Duration::from_secs(1);
        assert!(reply(&mut router, "1").contains("已过期"));
        assert!(router.queue.is_empty());
    }

    #[test]
    fn main_menu_shows_context_and_starts_model_lookup_without_waiting() {
        let mut router = router();
        let menu = reply(&mut router, "菜单");
        assert!(menu.contains("Pi Desktop"));
        assert!(menu.contains("当前工作区 ·"));
        assert!(menu.contains("模型偏好 · 工作区默认模型"));
        assert!(menu.contains("1. 新建会话"));
        assert!(menu.contains("5. 任务管理"));
        assert!(reply(&mut router, "5").contains("1. 任务队列"));
        assert!(reply(&mut router, "1").is_empty());
        assert!(reply(&mut router, "MENU").contains("6. 当前状态"));
        let MenuAction::Models(request) = router.handle_menu("3").unwrap() else {
            panic!("Expected a model lookup request");
        };
        assert!(!request.changes_preference());
        assert_eq!(request.target.id, "workspace");
        assert!(router.queue.is_empty());
    }

    #[test]
    fn model_results_preserve_workspace_scope_and_store_validated_preferences() {
        let mut router = router();
        let workspace = Target::fixture("workspace");
        let model = ModelChoice {
            provider: "example".into(),
            id: "example-v1".into(),
            name: "Example".into(),
        };
        let stale = ModelResult {
            target: Target::fixture("other-workspace"),
            outcome: ModelOutcome::Selected {
                model: model.clone(),
                follow_default: false,
            },
        };
        assert!(router.finish_model_menu(stale).unwrap().is_none());
        assert!(
            model_preference(&router.store, "workspace", &MenuCopy::fallback(false))
                .unwrap()
                .contains("default")
        );

        let available = ModelResult {
            target: workspace.clone(),
            outcome: ModelOutcome::List(vec![model.clone()]),
        };
        let listing = router.finish_model_menu(available).unwrap().unwrap();
        assert!(listing.contains("2. Example · example-v1"));
        let MenuAction::Models(request) = router.handle_menu("2").unwrap() else {
            panic!("Expected a model selection request");
        };
        assert!(request.changes_preference());
        let validated = ModelResult {
            target: workspace,
            outcome: ModelOutcome::Selected {
                model,
                follow_default: false,
            },
        };
        assert!(router
            .finish_model_menu(validated)
            .unwrap()
            .unwrap()
            .contains("Example"));
        assert!(reply(&mut router, "菜单").contains("模型偏好 · example · Example"));
    }
}
