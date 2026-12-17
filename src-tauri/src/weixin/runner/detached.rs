//! Each job has its own remote journal. Recovery reads that journal without
//! retrying the prompt, including when the original send reply was lost.
use super::{assistant, attached, ModelChoice, Target, MODEL_RPC_TIMEOUT};
use crate::remote_profiles::{self, ExecutionBinding, RemotePiProfile};
use crate::weixin::interaction::{Exchange, Request};
use crate::weixin::store::{Detached, Store};
use pi_backend_core::pi_process::{PiProcess, ProcessEvent, ProcessLimits};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::VecDeque,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc,
    },
    time::{Duration, Instant},
};

const PROMPT_ID: &str = "weixin-prompt";
const STATE_ID: &str = "weixin-session-file";
const MODEL_ID: &str = "weixin-set-model";
const MAX_RUNTIME_MS: u64 = 30 * 60 * 1000;
const MAX_PENDING_INTERACTIONS: usize = 32;

#[derive(Debug, PartialEq)]
pub(in crate::weixin) enum Completion {
    Done {
        answer: String,
        path: Option<String>,
    },
    Stopped,
    Failed,
    InteractionUnavailable,
    InteractionExpired,
    Unknown,
    Abandoned,
}

pub(in crate::weixin) fn is_enabled(target: &Target) -> Result<bool, String> {
    let ExecutionBinding::Ssh { profile_id, .. } = &target.binding else {
        return Ok(false);
    };
    let profile = remote_profiles::load_profile(profile_id)?;
    remote_profiles::validate_binding(&attached(profile.clone()), &target.binding)?;
    Ok(profile.lifecycle == "detached")
}

fn bound_profile(
    target: &Target,
    job: &Detached,
) -> Result<(RemotePiProfile, ExecutionBinding), String> {
    let mut binding = target.binding.clone();
    let ExecutionBinding::Ssh {
        profile_id,
        remote_task_id,
        ..
    } = &mut binding
    else {
        return Err("SSH task lost its execution binding".into());
    };
    let profile = remote_profiles::load_profile(profile_id)?;
    *remote_task_id = Some(job.remote.clone());
    remote_profiles::validate_binding(&profile, &binding)?;
    Ok((profile, binding))
}

pub(in crate::weixin) struct Control {
    pub abandon: AtomicBool,
    pub stop: AtomicBool,
}

impl Control {
    pub fn new(stop: bool) -> Self {
        Self {
            abandon: AtomicBool::new(false),
            stop: AtomicBool::new(stop),
        }
    }
}

struct InteractionDelivery<'a> {
    exchange: &'a Exchange,
    store: &'a Store,
    task: i64,
}

struct PendingInteraction {
    request: Request,
    key: String,
    expires: Option<Instant>,
}

pub(in crate::weixin) fn run(
    target: &Target,
    job: &Detached,
    launch: Option<(&str, Option<&str>, Option<&ModelChoice>)>,
    control: &Control,
    store: &Store,
    exchange: &Exchange,
) -> Completion {
    if control.abandon.load(Ordering::Acquire) {
        return Completion::Abandoned;
    }
    let Ok((profile, binding)) = bound_profile(target, job) else {
        return Completion::Unknown;
    };
    let mut sent = job.sent;
    let delivery = InteractionDelivery {
        exchange,
        store,
        task: job.task,
    };
    if let Some((prompt, resume, model)) = launch {
        if !control.stop.load(Ordering::Acquire) {
            let started = remote_profiles::ensure_weixin_task_on_profile(
                &profile,
                &job.remote,
                &target.detail,
                resume,
            )
            .is_ok_and(|task| task.started && task.state == "running");
            // A timeout can leave a live supervisor behind. Reconcile that id
            // through status before dropping the record, without sending input.
            if !started {
                return watch(target, job, sent, binding, control, &delivery, None);
            }
            if control.abandon.load(Ordering::Acquire) {
                return Completion::Abandoned;
            }
            if let Some(model) = model {
                if !set_model(&profile, &binding, &job.remote, model, control) {
                    let completed =
                        (!control.stop.load(Ordering::Acquire)).then_some(Completion::Failed);
                    return watch(target, job, sent, binding, control, &delivery, completed);
                }
            }
            if control.abandon.load(Ordering::Acquire) {
                return Completion::Abandoned;
            }
            if control.stop.load(Ordering::Acquire) {
                return watch(target, job, sent, binding, control, &delivery, None);
            }
            match store.mark_detached_send(job.task) {
                Ok(true) => {
                    sent = true;
                    let line = json!({"id":PROMPT_ID,"type":"prompt","message":prompt}).to_string();
                    let _ = remote_profiles::send_to_task_on_profile(
                        &profile,
                        &job.remote,
                        &line,
                        Some(PROMPT_ID),
                    );
                }
                Ok(false) => (),
                Err(_) => return Completion::Abandoned,
            }
        }
    }
    watch(target, job, sent, binding, control, &delivery, None)
}

fn watch(
    target: &Target,
    job: &Detached,
    sent: bool,
    binding: ExecutionBinding,
    control: &Control,
    delivery: &InteractionDelivery<'_>,
    mut completed: Option<Completion>,
) -> Completion {
    loop {
        if control.abandon.load(Ordering::Acquire) {
            return Completion::Abandoned;
        }
        let Ok((profile, _)) = bound_profile(target, job) else {
            return Completion::Unknown;
        };
        let requested_stop = control.stop.load(Ordering::Acquire);
        let expired = crate::weixin::ilink::now_ms().saturating_sub(job.started) >= MAX_RUNTIME_MS;
        match remote_profiles::read_remote_task(&profile, &job.remote) {
            Ok(Some(status)) if status.state == "exited" && !status.pi_alive => {
                // The terminal journal still contains the authoritative reply.
                return if let Some(result) = completed {
                    result
                } else if requested_stop {
                    Completion::Stopped
                } else if !sent {
                    Completion::Unknown
                } else {
                    read_journal(&profile, &binding, target, job, control, delivery, true)
                        .unwrap_or(Completion::Unknown)
                };
            }
            Ok(None) => {
                return if let Some(result) = completed {
                    result
                } else if requested_stop {
                    Completion::Stopped
                } else {
                    Completion::Unknown
                }
            }
            Ok(Some(_)) if requested_stop || !sent || expired || completed.is_some() => {
                match remote_profiles::stop_task_on_profile(&profile, &job.remote) {
                    Ok(report)
                        if !report.exists || (report.state == "exited" && !report.pi_alive) =>
                    {
                        return if let Some(result) = completed {
                            result
                        } else if requested_stop {
                            Completion::Stopped
                        } else {
                            Completion::Unknown
                        };
                    }
                    _ => (),
                }
            }
            Ok(Some(_)) => {
                match read_journal(&profile, &binding, target, job, control, delivery, false) {
                    Some(Completion::Abandoned) => return Completion::Abandoned,
                    Some(result) => {
                        completed = Some(result);
                        continue;
                    }
                    None => (),
                }
            }
            Err(_) => (),
        }
        let until = Instant::now() + Duration::from_secs(2);
        while Instant::now() < until && !control.abandon.load(Ordering::Acquire) {
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

#[derive(Debug, PartialEq)]
enum Frame {
    PromptAccepted,
    PromptRejected,
    ModelResponse(bool),
    LastText(Option<String>),
    End(Option<String>),
    TurnFailed,
    Settled,
    State(Option<String>),
    Interaction { event: Value, emitted_at: u64 },
    CaughtUp(u64),
    Gap,
    Closed,
}

fn parse_frame(line: &str, remote: &str) -> Option<Frame> {
    let frame: Value = serde_json::from_str(line).ok()?;
    match frame["type"].as_str() {
        Some("attached")
            if frame["snapshotRequired"] == true
                || frame["remoteTaskId"] != remote
                || (frame["after"].is_null()
                    && frame["baseSequence"].as_u64().is_some_and(|base| base > 1)) =>
        {
            return Some(Frame::Gap)
        }
        Some("gap") => return Some(Frame::Gap),
        Some("detached") if frame["reason"] == "caughtUp" => {
            return frame["nextSequence"]
                .as_u64()
                .and_then(|next| next.checked_sub(1))
                .map(Frame::CaughtUp);
        }
        Some("detached") => return Some(Frame::Closed),
        Some("event") if frame["stream"] == "stdout" && frame["truncated"] != true => (),
        _ => return None,
    }
    let message: Value = serde_json::from_str(frame["data"].as_str()?).ok()?;
    match message["type"].as_str()? {
        "response" if message["id"] == MODEL_ID && message["command"] == "set_model" => {
            Some(Frame::ModelResponse(message["success"] == true))
        }
        "response" if message["id"] == PROMPT_ID && message["command"] == "prompt" => {
            Some(if message["success"] == true {
                Frame::PromptAccepted
            } else {
                Frame::PromptRejected
            })
        }
        "response" if message["id"] == STATE_ID && message["command"] == "get_state" => {
            Some(Frame::State(
                message["data"]["sessionFile"]
                    .as_str()
                    .filter(|path| {
                        path.starts_with('/')
                            && path.len() <= 4096
                            && !path.chars().any(char::is_control)
                    })
                    .map(str::to_owned),
            ))
        }
        "message_end" if message["message"]["role"] == "assistant" => {
            Some(Frame::LastText(assistant(&message["message"])))
        }
        "agent_end" if message["willRetry"] != true => {
            let last = message["messages"].as_array().and_then(|messages| {
                messages
                    .iter()
                    .rev()
                    .find(|message| message["role"] == "assistant")
            });
            if last.is_some_and(|last| {
                matches!(
                    last["stopReason"].as_str(),
                    Some("aborted" | "error" | "toolUse")
                )
            }) {
                Some(Frame::TurnFailed)
            } else {
                Some(Frame::End(last.and_then(assistant)))
            }
        }
        "agent_settled" => Some(Frame::Settled),
        "extension_ui_request" => Some(Frame::Interaction {
            event: message,
            emitted_at: frame["ts"].as_u64().unwrap_or(0),
        }),
        _ => None,
    }
}

fn set_model(
    profile: &RemotePiProfile,
    binding: &ExecutionBinding,
    remote: &str,
    model: &ModelChoice,
    control: &Control,
) -> bool {
    let Ok(spec) = remote_profiles::ssh_attach_spec(profile, binding, None, true) else {
        return false;
    };
    let (send, receive) = mpsc::sync_channel(1);
    let remote_for_parse = remote.to_owned();
    let Ok(_process) = PiProcess::spawn(1, &spec, ProcessLimits::default(), move |event| {
        let response = match event {
            ProcessEvent::Stdout(line) => match parse_frame(&line, &remote_for_parse) {
                Some(Frame::ModelResponse(success)) => Some(success),
                Some(Frame::Gap | Frame::Closed) => Some(false),
                _ => None,
            },
            ProcessEvent::Exit(_) => Some(false),
            _ => None,
        };
        if let Some(response) = response {
            let _ = send.try_send(response);
        }
    }) else {
        return false;
    };
    if control.abandon.load(Ordering::Acquire) || control.stop.load(Ordering::Acquire) {
        return false;
    }
    // A successful send acknowledges SSH/FIFO delivery. Wait for Pi's own
    // correlated response before submitting a prompt that depends on the model.
    let command = model.command(MODEL_ID).to_string();
    let _ = remote_profiles::send_to_task_on_profile(profile, remote, &command, Some(MODEL_ID));
    let deadline = Instant::now() + MODEL_RPC_TIMEOUT;
    while Instant::now() < deadline
        && !control.abandon.load(Ordering::Acquire)
        && !control.stop.load(Ordering::Acquire)
    {
        match receive.recv_timeout(Duration::from_millis(100)) {
            Ok(success) => return success,
            Err(mpsc::RecvTimeoutError::Disconnected) => return false,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
    }
    false
}

struct JournalReader {
    frames: mpsc::Receiver<Frame>,
    overflow: Arc<AtomicBool>,
    _process: PiProcess,
}

fn attach(
    profile: &RemotePiProfile,
    binding: &ExecutionBinding,
    remote: &str,
    after: Option<u64>,
) -> Option<JournalReader> {
    let spec = remote_profiles::ssh_attach_spec(profile, binding, after, after.is_some()).ok()?;
    let (send, receive) = mpsc::sync_channel(64);
    let remote_for_parse = remote.to_owned();
    let overflow = Arc::new(AtomicBool::new(false));
    let lost = overflow.clone();
    let process = PiProcess::spawn(1, &spec, ProcessLimits::default(), move |event| {
        let frame = match event {
            ProcessEvent::Stdout(line) => parse_frame(&line, &remote_for_parse),
            ProcessEvent::Exit(_) => Some(Frame::Closed),
            _ => None,
        };
        if let Some(frame) = frame {
            if send.try_send(frame).is_err() {
                lost.store(true, Ordering::Release);
            }
        }
    })
    .ok()?;
    Some(JournalReader {
        frames: receive,
        overflow,
        _process: process,
    })
}

impl InteractionDelivery<'_> {
    fn pending(
        &self,
        event: &Value,
        emitted_at: u64,
    ) -> Result<Option<PendingInteraction>, Completion> {
        let Some(request) =
            Request::from_event(event).map_err(|_| Completion::InteractionUnavailable)?
        else {
            return Ok(None);
        };
        let key = format!("weixin-input-{:x}", Sha256::digest(request.id.as_bytes()));
        match self.store.detached_interaction_delivered(self.task, &key) {
            Ok(Some(true)) => return Ok(None),
            Ok(None) => (),
            Ok(Some(false)) | Err(_) => return Err(Completion::InteractionUnavailable),
        }
        let expires = {
            let timeout = request.timeout.unwrap_or(super::super::interaction::LIMIT)
                .min(super::super::interaction::LIMIT);
            let age = if emitted_at == 0 {
                Duration::ZERO
            } else {
                Duration::from_millis(crate::weixin::ilink::now_ms().saturating_sub(emitted_at))
            };
            let Some(remaining) = timeout.checked_sub(age).filter(|left| !left.is_zero()) else {
                if request.timeout.is_some_and(|native| native <= age) {
                    return Ok(None);
                }
                return Err(Completion::InteractionExpired);
            };
            Instant::now().checked_add(remaining)
        };
        Ok(Some(PendingInteraction {
            request,
            key,
            expires,
        }))
    }

    fn respond(
        &self,
        target: &Target,
        job: &Detached,
        control: &Control,
        pending: PendingInteraction,
    ) -> Result<(), Completion> {
        let task_age = crate::weixin::ilink::now_ms().saturating_sub(job.started);
        let runtime_remaining = Duration::from_millis(MAX_RUNTIME_MS.saturating_sub(task_age));
        let remaining = pending
            .expires
            .map(|deadline| {
                deadline
                    .saturating_duration_since(Instant::now())
                    .min(runtime_remaining)
            })
            .unwrap_or(runtime_remaining);
        if remaining.is_zero() || control.stop.load(Ordering::Acquire) {
            return Ok(());
        }
        let PendingInteraction {
            mut request, key, ..
        } = pending;
        request.timeout = Some(remaining);
        let response = self.exchange.ask(request, &control.abandon);
        if control.abandon.load(Ordering::Acquire) {
            return Err(Completion::Abandoned);
        }
        if control.stop.load(Ordering::Acquire) {
            return Ok(());
        }
        let response = response.map_err(|reason| match reason {
            "interaction_expired" => Completion::InteractionExpired,
            _ => Completion::InteractionUnavailable,
        })?;
        // Revalidate the pinned profile after waiting for the user. Persist delivery
        // intent before SSH, so a crash or lost reply cannot replay an approval.
        let (profile, _) = bound_profile(target, job).map_err(|_| Completion::Unknown)?;
        self.store
            .record_detached_interaction_delivery(self.task, &key, false)
            .map_err(|_| Completion::InteractionUnavailable)?;
        remote_profiles::send_to_task_on_profile(
            &profile,
            &job.remote,
            &response.to_string(),
            Some(&key),
        )
        .map_err(|_| Completion::InteractionUnavailable)?;
        self.store
            .record_detached_interaction_delivery(self.task, &key, true)
            .map_err(|_| Completion::InteractionUnavailable)
    }
}

fn read_journal(
    profile: &RemotePiProfile,
    binding: &ExecutionBinding,
    target: &Target,
    job: &Detached,
    control: &Control,
    delivery: &InteractionDelivery<'_>,
    exited: bool,
) -> Option<Completion> {
    let remote = &job.remote;
    // Drain a bounded snapshot first, so replayed requests from a settled turn
    // are never presented. Follow from its cursor to avoid losing new events.
    let mut reader = attach(profile, binding, remote, None)?;
    let mut following = false;
    let mut until = Instant::now() + Duration::from_secs(60);
    let mut accepted = false;
    let mut last = None;
    let mut final_reply = None;
    let mut path = None;
    let mut state_requested = false;
    let mut pending: VecDeque<PendingInteraction> = VecDeque::new();
    let mut interaction_error = None;
    loop {
        if control.abandon.load(Ordering::Acquire) {
            return Some(Completion::Abandoned);
        }
        if control.stop.load(Ordering::Acquire)
            || Instant::now() >= until
            || reader.overflow.load(Ordering::Acquire)
        {
            return None;
        }
        match reader.frames.recv_timeout(Duration::from_millis(100)) {
            Ok(Frame::PromptAccepted) => accepted = true,
            Ok(Frame::ModelResponse(_)) => (),
            Ok(Frame::PromptRejected) => return Some(Completion::Failed),
            Ok(Frame::Interaction { event, emitted_at }) if !exited && final_reply.is_none() => {
                match delivery.pending(&event, emitted_at) {
                    Ok(Some(candidate))
                        if pending.iter().any(|queued| candidate.key == queued.key) =>
                    {
                        ()
                    }
                    Ok(Some(candidate)) if pending.len() < MAX_PENDING_INTERACTIONS => {
                        pending.push_back(candidate);
                    }
                    Ok(None) => (),
                    Ok(Some(_)) => interaction_error = Some(Completion::InteractionUnavailable),
                    Err(error) => interaction_error = Some(error),
                }
            }
            Ok(Frame::Interaction { .. }) => (),
            Ok(Frame::CaughtUp(cursor)) if !following && !exited => {
                reader = attach(profile, binding, remote, Some(cursor))?;
                following = true;
            }
            Ok(Frame::CaughtUp(_)) => return None,
            Ok(Frame::LastText(text)) => last = text,
            Ok(Frame::End(text)) => final_reply = Some(text.or_else(|| last.take())),
            Ok(Frame::TurnFailed) => final_reply = Some(None),
            Ok(Frame::Settled) if final_reply.is_none() => final_reply = Some(last.take()),
            Ok(Frame::Settled) => (),
            Ok(Frame::State(state)) => path = Some(state),
            Ok(Frame::Gap) => return Some(Completion::Unknown),
            Ok(Frame::Closed) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                if exited && accepted {
                    return final_reply.map(|answer| {
                        answer.map_or(Completion::Failed, |answer| Completion::Done {
                            answer,
                            path: path.flatten(),
                        })
                    });
                }
                return None;
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if following && accepted && final_reply.is_none() {
                    if let Some(error) = interaction_error {
                        return Some(error);
                    }
                    if let Some(request) = pending.pop_front() {
                        if let Err(completion) = delivery.respond(target, job, control, request) {
                            return Some(completion);
                        }
                        until = Instant::now() + Duration::from_secs(60);
                    }
                }
            }
        }
        if accepted {
            if let Some(answer) = final_reply.as_ref() {
                let Some(answer) = answer else {
                    return Some(Completion::Failed);
                };
                if let Some(path) = path.take() {
                    return Some(Completion::Done {
                        answer: answer.clone(),
                        path,
                    });
                }
                if !state_requested && !exited {
                    state_requested = true;
                    let line = json!({"id":STATE_ID,"type":"get_state"}).to_string();
                    if remote_profiles::send_to_task_on_profile(
                        profile,
                        remote,
                        &line,
                        Some(STATE_ID),
                    )
                    .is_err()
                    {
                        return None;
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(data: Value) -> String {
        json!({"type":"event","sequence":1,"stream":"stdout","data":data.to_string()}).to_string()
    }

    #[test]
    fn detached_frame_reading_pins_identity_and_accepts_only_correlated_prompt() {
        assert_eq!(
            parse_frame(r#"{"type":"attached","remoteTaskId":"other"}"#, "mine"),
            Some(Frame::Gap)
        );
        assert_eq!(
            parse_frame(
                r#"{"type":"attached","remoteTaskId":"mine","snapshotRequired":true}"#,
                "mine"
            ),
            Some(Frame::Gap)
        );
        assert_eq!(
            parse_frame(
                &event(json!({"type":"response","id":"other","command":"prompt","success":true})),
                "mine"
            ),
            None
        );
        assert_eq!(
            parse_frame(
                &event(json!({"type":"response","id":PROMPT_ID,"command":"prompt","success":true})),
                "mine"
            ),
            Some(Frame::PromptAccepted)
        );
        assert_eq!(
            parse_frame(
                &event(json!({"type":"response","id":"old","command":"set_model","success":true})),
                "mine"
            ),
            None
        );
        for success in [false, true] {
            assert_eq!(
                parse_frame(
                    &event(
                        json!({"type":"response","id":MODEL_ID,"command":"set_model","success":success})
                    ),
                    "mine"
                ),
                Some(Frame::ModelResponse(success))
            );
        }
        assert_eq!(
            parse_frame(
                &event(
                    json!({"type":"response","id":STATE_ID,"command":"get_state","success":true,"data":{"sessionFile":"/home/session.jsonl"}})
                ),
                "mine"
            ),
            Some(Frame::State(Some("/home/session.jsonl".into())))
        );
    }

    #[test]
    fn detached_interactions_retain_request_identity_and_replay_cursor() {
        let request = json!({
            "type":"extension_ui_request",
            "method":"select",
            "id":"question-1",
            "title":"Choose a time",
            "options":["08:30","12:00"]
        });
        let line = json!({
            "type":"event","sequence":8,"ts":123,"stream":"stdout","data":request.to_string()
        })
        .to_string();
        assert_eq!(
            parse_frame(&line, "mine"),
            Some(Frame::Interaction {
                event: request,
                emitted_at: 123,
            })
        );
        assert_eq!(
            parse_frame(
                r#"{"type":"detached","reason":"caughtUp","nextSequence":9}"#,
                "mine"
            ),
            Some(Frame::CaughtUp(8))
        );
        assert_eq!(
            parse_frame(
                r#"{"type":"attached","remoteTaskId":"mine","baseSequence":7}"#,
                "mine"
            ),
            Some(Frame::Gap)
        );
    }
}
