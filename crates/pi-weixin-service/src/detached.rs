//! The standalone service launches Pi directly on its own host.
use super::{ModelChoice, Target};
use crate::weixin::interaction::Exchange;
use crate::weixin::store::{Detached, Store};
use std::sync::atomic::AtomicBool;

#[allow(dead_code)]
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

pub(in crate::weixin) fn is_enabled(_: &Target) -> Result<bool, String> {
    Ok(false)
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

pub(in crate::weixin) fn run(
    _: &Target,
    _: &Detached,
    _: Option<(&str, Option<&str>, Option<&ModelChoice>)>,
    _: &Control,
    _: &Store,
    _: &Exchange,
) -> Completion {
    // A desktop database belongs to the desktop host. Never execute a
    // migrated detached job on this server or an unconfigured host.
    Completion::Unknown
}
