//! Local, process-scoped power requests for the Weixin polling worker.
use serde::{Deserialize, Serialize};
use std::{io::Write, path::Path, sync::Mutex, time::Duration};
use tokio::sync::watch;

const FILE_NAME: &str = "power-mode";

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Mode {
    #[default]
    Off,
    Ac,
    Always,
}

impl Mode {
    fn parse(raw: &str) -> Self {
        match raw.trim() {
            "ac" => Self::Ac,
            "always" => Self::Always,
            _ => Self::Off,
        }
    }

    fn wire(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Ac => "ac",
            Self::Always => "always",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum State {
    #[default]
    Off,
    Disconnected,
    Battery,
    Active,
    Unavailable,
    Error,
}

#[derive(Clone, Copy, Debug, Default, Serialize)]
pub(crate) struct Status {
    mode: Mode,
    state: State,
}

pub(super) struct Power {
    mode: watch::Sender<Mode>,
    state: Mutex<State>,
}

impl Default for Power {
    fn default() -> Self {
        let (mode, _) = watch::channel(Mode::Off);
        Self {
            mode,
            state: Mutex::new(State::Disconnected),
        }
    }
}

impl Power {
    pub(super) fn restore(&self, directory: &Path) -> Result<(), &'static str> {
        let setting = match std::fs::read_to_string(directory.join(FILE_NAME)) {
            Ok(setting) => setting,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(_) => return Err("storage"),
        };
        self.mode.send_replace(Mode::parse(&setting));
        Ok(())
    }

    pub(super) fn save(directory: &Path, mode: Mode) -> Result<(), &'static str> {
        let mut file = tempfile::NamedTempFile::new_in(directory).map_err(|_| "storage")?;
        file.write_all(mode.wire().as_bytes())
            .map_err(|_| "storage")?;
        file.as_file().sync_all().map_err(|_| "storage")?;
        file.persist(directory.join(FILE_NAME))
            .map_err(|_| "storage")?;
        Ok(())
    }

    pub(super) fn set(&self, mode: Mode) {
        self.mode.send_replace(mode);
    }

    pub(super) fn snapshot(&self) -> Status {
        let mode = *self.mode.borrow();
        let state = *self.state.lock().unwrap_or_else(|err| err.into_inner());
        Status {
            mode,
            state: if mode == Mode::Off {
                State::Off
            } else if !platform::SUPPORTED {
                State::Unavailable
            } else {
                state
            },
        }
    }

    /// Wait for policy changes or AC transitions while the poller is active.
    /// Dropping this future synchronously releases the platform request.
    pub(super) async fn monitor(&self) {
        let mut monitor = Monitor {
            power: self,
            request: None,
            mode: self.mode.subscribe(),
            source: None,
        };
        loop {
            monitor.apply();
            let needs_power_probe = platform::SUPPORTED && *monitor.mode.borrow() != Mode::Off;
            tokio::select! {
                _ = monitor.mode.changed() => (),
                _ = tokio::time::sleep(Duration::from_secs(2)), if needs_power_probe => (),
            }
        }
    }

    fn set_state(&self, state: State) {
        *self.state.lock().unwrap_or_else(|err| err.into_inner()) = state;
    }
}

fn decision(mode: Mode, supported: bool, plugged_in: Option<bool>) -> State {
    match (mode, supported, plugged_in) {
        (Mode::Off, _, _) => State::Off,
        (_, false, _) => State::Unavailable,
        (Mode::Ac, true, Some(false)) => State::Battery,
        (Mode::Ac, true, None) => State::Error,
        _ => State::Active,
    }
}

struct Monitor<'a> {
    power: &'a Power,
    mode: watch::Receiver<Mode>,
    request: Option<platform::Request>,
    source: Option<bool>,
}

impl Monitor<'_> {
    fn apply(&mut self) {
        let mode = *self.mode.borrow_and_update();
        let plugged_in = if mode == Mode::Off {
            None
        } else {
            platform::on_ac_power()
        };
        let mut state = decision(mode, platform::SUPPORTED, plugged_in);
        if state != State::Active || plugged_in != self.source {
            self.request.take();
        }
        self.source = plugged_in;
        if state == State::Active && self.request.is_none() {
            self.request = platform::Request::acquire();
            if self.request.is_none() {
                state = State::Error;
            }
        }
        self.power.set_state(state);
    }
}

impl Drop for Monitor<'_> {
    fn drop(&mut self) {
        self.request.take();
        self.power.set_state(State::Disconnected);
    }
}

#[cfg(windows)]
mod platform {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::{
        Foundation::INVALID_HANDLE_VALUE,
        System::{
            Power::{
                GetSystemPowerStatus, PowerClearRequest, PowerCreateRequest,
                PowerRequestExecutionRequired, PowerRequestSystemRequired, PowerSetRequest,
                SYSTEM_POWER_STATUS,
            },
            SystemServices::POWER_REQUEST_CONTEXT_VERSION,
            Threading::{POWER_REQUEST_CONTEXT_SIMPLE_STRING, REASON_CONTEXT, REASON_CONTEXT_0},
        },
    };

    pub(super) const SUPPORTED: bool = true;

    pub(super) fn on_ac_power() -> Option<bool> {
        let mut status = std::mem::MaybeUninit::<SYSTEM_POWER_STATUS>::uninit();
        // Windows initializes SYSTEM_POWER_STATUS on success.
        if unsafe { GetSystemPowerStatus(status.as_mut_ptr()) } == 0 {
            return None;
        }
        match unsafe { status.assume_init().ACLineStatus } {
            0 => Some(false),
            1 => Some(true),
            _ => None,
        }
    }

    pub(super) struct Request(OwnedHandle);

    impl Request {
        pub(super) fn acquire() -> Option<Self> {
            let mut reason = "Pi Desktop Weixin connection\0"
                .encode_utf16()
                .collect::<Vec<_>>();
            let context = REASON_CONTEXT {
                Version: POWER_REQUEST_CONTEXT_VERSION,
                Flags: POWER_REQUEST_CONTEXT_SIMPLE_STRING,
                Reason: REASON_CONTEXT_0 {
                    SimpleReasonString: reason.as_mut_ptr(),
                },
            };
            // PowerCreateRequest consumes the supplied reason during the call.
            let raw = unsafe { PowerCreateRequest(&context) };
            if raw == INVALID_HANDLE_VALUE || raw.is_null() {
                return None;
            }
            let handle = unsafe { OwnedHandle::from_raw_handle(raw) };
            if unsafe { PowerSetRequest(raw, PowerRequestSystemRequired) } == 0 {
                return None;
            }
            if unsafe { PowerSetRequest(raw, PowerRequestExecutionRequired) } == 0 {
                unsafe { PowerClearRequest(raw, PowerRequestSystemRequired) };
                return None;
            }
            Some(Self(handle))
        }
    }

    impl Drop for Request {
        fn drop(&mut self) {
            let raw = self.0.as_raw_handle();
            unsafe {
                PowerClearRequest(raw, PowerRequestExecutionRequired);
                PowerClearRequest(raw, PowerRequestSystemRequired);
            }
        }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use std::ffi::c_void;

    pub(super) const SUPPORTED: bool = true;
    type CfObject = *const c_void;
    const UTF8: u32 = 0x0800_0100;
    const ASSERTION_LEVEL_ON: u32 = 255;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFStringCreateWithCString(
            allocator: CfObject,
            string: *const std::ffi::c_char,
            encoding: u32,
        ) -> CfObject;
        fn CFEqual(left: CfObject, right: CfObject) -> u8;
        fn CFRelease(value: CfObject);
    }

    #[link(name = "IOKit", kind = "framework")]
    extern "C" {
        fn IOPSCopyPowerSourcesInfo() -> CfObject;
        fn IOPSGetProvidingPowerSourceType(info: CfObject) -> CfObject;
        fn IOPMAssertionCreateWithName(
            assertion_type: CfObject,
            level: u32,
            name: CfObject,
            assertion: *mut u32,
        ) -> i32;
        fn IOPMAssertionRelease(assertion: u32) -> i32;
    }

    // Owns only objects returned by the Core Foundation create/copy convention.
    struct OwnedCf(CfObject);

    impl OwnedCf {
        fn new(value: CfObject) -> Option<Self> {
            (!value.is_null()).then_some(Self(value))
        }

        fn string(value: &'static std::ffi::CStr) -> Option<Self> {
            Self::new(unsafe { CFStringCreateWithCString(std::ptr::null(), value.as_ptr(), UTF8) })
        }
    }

    impl Drop for OwnedCf {
        fn drop(&mut self) {
            unsafe { CFRelease(self.0) };
        }
    }

    pub(super) fn on_ac_power() -> Option<bool> {
        let sources = OwnedCf::new(unsafe { IOPSCopyPowerSourcesInfo() })?;
        let source = unsafe { IOPSGetProvidingPowerSourceType(sources.0) };
        if source.is_null() {
            return None;
        }
        let ac = OwnedCf::string(std::ffi::CStr::from_bytes_with_nul(b"AC Power\0").ok()?)?;
        Some(unsafe { CFEqual(source, ac.0) } != 0)
    }

    pub(super) struct Request(u32);

    impl Request {
        pub(super) fn acquire() -> Option<Self> {
            let assertion_type = OwnedCf::string(
                std::ffi::CStr::from_bytes_with_nul(b"PreventUserIdleSystemSleep\0").ok()?,
            )?;
            let name = OwnedCf::string(
                std::ffi::CStr::from_bytes_with_nul(b"Pi Desktop Weixin connection\0").ok()?,
            )?;
            let mut assertion = 0;
            let result = unsafe {
                IOPMAssertionCreateWithName(
                    assertion_type.0,
                    ASSERTION_LEVEL_ON,
                    name.0,
                    &mut assertion,
                )
            };
            (result == 0).then_some(Self(assertion))
        }
    }

    impl Drop for Request {
        fn drop(&mut self) {
            unsafe { IOPMAssertionRelease(self.0) };
        }
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
mod platform {
    pub(super) const SUPPORTED: bool = false;
    pub(super) struct Request;

    pub(super) fn on_ac_power() -> Option<bool> {
        None
    }

    impl Request {
        pub(super) fn acquire() -> Option<Self> {
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn policy_is_safe_on_battery_and_when_power_source_is_unknown() {
        assert_eq!(decision(Mode::Ac, true, Some(true)), State::Active);
        assert_eq!(decision(Mode::Ac, true, Some(false)), State::Battery);
        assert_eq!(decision(Mode::Ac, true, None), State::Error);
        assert_eq!(decision(Mode::Always, true, Some(false)), State::Active);
        assert_eq!(
            decision(Mode::Always, false, Some(true)),
            State::Unavailable
        );
        assert_eq!(decision(Mode::Off, true, Some(true)), State::Off);
    }

    #[test]
    fn policy_persists_and_replaces_existing_value() {
        let dir = tempfile::tempdir().unwrap();
        let power = Power::default();
        power.restore(dir.path()).unwrap();
        assert_eq!(power.snapshot().mode, Mode::Off);
        Power::save(dir.path(), Mode::Ac).unwrap();
        power.restore(dir.path()).unwrap();
        assert_eq!(power.snapshot().mode, Mode::Ac);
        Power::save(dir.path(), Mode::Always).unwrap();
        power.restore(dir.path()).unwrap();
        assert_eq!(power.snapshot().mode, Mode::Always);
        Power::save(dir.path(), Mode::Off).unwrap();
        power.restore(dir.path()).unwrap();
        assert_eq!(power.snapshot().mode, Mode::Off);
    }

    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "briefly acquires a native power request on this computer"]
    async fn native_monitor_acquires_and_releases_request() {
        use std::sync::Arc;

        let power = Arc::new(Power::default());
        power.set(Mode::Always);
        let task = tokio::spawn({
            let power = power.clone();
            async move { power.monitor().await }
        });
        tokio::time::timeout(Duration::from_secs(3), async {
            while power.snapshot().state == State::Disconnected {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert_eq!(power.snapshot().state, State::Active);
        task.abort();
        let _ = task.await;
        assert_eq!(power.snapshot().state, State::Disconnected);
    }
}
