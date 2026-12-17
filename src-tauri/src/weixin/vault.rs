#[cfg(windows)]
mod platform {
    use windows_sys::Win32::Security::Credentials::{
        CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE,
        CRED_TYPE_GENERIC,
    };

    fn name(key: &str) -> Vec<u16> {
        format!("Pi Desktop/Weixin/{key}\0")
            .encode_utf16()
            .collect()
    }

    pub fn save(key: &str, token: &str) -> Result<(), &'static str> {
        if token.is_empty() || token.len() > 2560 {
            return Err("storage");
        }
        let mut name = name(key);
        let mut blob = zeroize::Zeroizing::new(token.as_bytes().to_vec());
        // CREDENTIALW permits null for optional pointers.
        let mut credential: CREDENTIALW = unsafe { std::mem::zeroed() };
        credential.Type = CRED_TYPE_GENERIC;
        credential.TargetName = name.as_mut_ptr();
        credential.CredentialBlobSize = blob.len() as u32;
        credential.CredentialBlob = blob.as_mut_ptr();
        credential.Persist = CRED_PERSIST_LOCAL_MACHINE;
        if unsafe { CredWriteW(&credential, 0) } == 0 {
            return Err("storage");
        }
        Ok(())
    }

    fn last_error() -> &'static str {
        if std::io::Error::last_os_error().raw_os_error() == Some(1168) {
            "missing"
        } else {
            "storage"
        }
    }

    pub fn load(key: &str) -> Result<String, &'static str> {
        let name = name(key);
        let mut result = std::ptr::null_mut();
        if unsafe { CredReadW(name.as_ptr(), CRED_TYPE_GENERIC, 0, &mut result) } == 0 {
            return Err(last_error());
        }
        // The allocation returned by CredReadW owns the blob until CredFree.
        let credential = unsafe { &*result };
        let len = credential.CredentialBlobSize as usize;
        let token = if (1..=2560).contains(&len) && !credential.CredentialBlob.is_null() {
            let bytes = unsafe { std::slice::from_raw_parts_mut(credential.CredentialBlob, len) };
            let token = std::str::from_utf8(bytes)
                .map(str::to_owned)
                .map_err(|_| "storage");
            zeroize::Zeroize::zeroize(bytes);
            token
        } else {
            Err("storage")
        };
        unsafe { CredFree(result.cast()) };
        token
    }

    pub fn remove(key: &str) -> Result<(), &'static str> {
        let name = name(key);
        if unsafe { CredDeleteW(name.as_ptr(), CRED_TYPE_GENERIC, 0) } == 0
            && last_error() != "missing"
        {
            return Err("storage");
        }
        Ok(())
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use std::ffi::c_void;
    const SERVICE: &[u8] = b"Pi Desktop/Weixin";
    const MISSING: i32 = -25300;

    #[link(name = "Security", kind = "framework")]
    extern "C" {
        fn SecKeychainFindGenericPassword(
            keychain: *const c_void,
            service_len: u32,
            service: *const u8,
            name_len: u32,
            name: *const u8,
            length: *mut u32,
            data: *mut *mut u8,
            item: *mut *mut c_void,
        ) -> i32;
        fn SecKeychainAddGenericPassword(
            keychain: *const c_void,
            service_len: u32,
            service: *const u8,
            name_len: u32,
            name: *const u8,
            length: u32,
            data: *const u8,
            item: *mut *mut c_void,
        ) -> i32;
        fn SecKeychainItemDelete(item: *mut c_void) -> i32;
        fn SecKeychainItemFreeContent(attrs: *const c_void, data: *mut u8) -> i32;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(item: *const c_void);
    }

    fn status(code: i32) -> Result<(), &'static str> {
        match code {
            0 => Ok(()),
            MISSING => Err("missing"),
            _ => Err("storage"),
        }
    }
    pub fn save(key: &str, token: &str) -> Result<(), &'static str> {
        // Each completed bind gets a new random credential reference.
        status(unsafe {
            SecKeychainAddGenericPassword(
                std::ptr::null(),
                SERVICE.len() as u32,
                SERVICE.as_ptr(),
                key.len() as u32,
                key.as_ptr(),
                token.len() as u32,
                token.as_ptr(),
                std::ptr::null_mut(),
            )
        })
    }
    pub fn load(key: &str) -> Result<String, &'static str> {
        let mut len = 0;
        let mut data = std::ptr::null_mut();
        status(unsafe {
            SecKeychainFindGenericPassword(
                std::ptr::null(),
                SERVICE.len() as u32,
                SERVICE.as_ptr(),
                key.len() as u32,
                key.as_ptr(),
                &mut len,
                &mut data,
                std::ptr::null_mut(),
            )
        })?;
        let result = if data.is_null() || !(1..=65536).contains(&len) {
            Err("storage")
        } else {
            let bytes = unsafe { std::slice::from_raw_parts_mut(data, len as usize) };
            let token = std::str::from_utf8(bytes)
                .map(str::to_owned)
                .map_err(|_| "storage");
            zeroize::Zeroize::zeroize(bytes);
            token
        };
        unsafe {
            SecKeychainItemFreeContent(std::ptr::null(), data);
        }
        result
    }
    pub fn remove(key: &str) -> Result<(), &'static str> {
        let mut item = std::ptr::null_mut();
        match status(unsafe {
            SecKeychainFindGenericPassword(
                std::ptr::null(),
                SERVICE.len() as u32,
                SERVICE.as_ptr(),
                key.len() as u32,
                key.as_ptr(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut item,
            )
        }) {
            Ok(()) => {
                let result = status(unsafe { SecKeychainItemDelete(item) });
                unsafe {
                    CFRelease(item);
                }
                result
            }
            Err("missing") => Ok(()),
            Err(error) => Err(error),
        }
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
mod platform {
    use std::io::{Read, Write};
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    fn run(verb: &str, key: &str, input: Option<&str>) -> Result<Vec<u8>, &'static str> {
        let mut command = Command::new("secret-tool");
        command.arg(verb);
        if input.is_some() {
            command.args(["--label", "Pi Desktop Weixin"]);
        }
        let mut child = command
            .args(["application", "pi-desktop-weixin", "binding", key])
            .stdin(if input.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| "storage")?;
        if let Some(token) = input {
            if child
                .stdin
                .take()
                .ok_or("storage")?
                .write_all(token.as_bytes())
                .is_err()
            {
                let _ = child.kill();
                let _ = child.wait();
                return Err("storage");
            }
        }
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            match child.try_wait() {
                Ok(Some(status)) if status.success() => break,
                Ok(Some(_)) => return Err("storage"),
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(50))
                }
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("storage");
                }
            }
        }
        let mut output = Vec::new();
        child
            .stdout
            .take()
            .ok_or("storage")?
            .take(65537)
            .read_to_end(&mut output)
            .map_err(|_| "storage")?;
        Ok(output)
    }
    pub fn save(key: &str, token: &str) -> Result<(), &'static str> {
        run("store", key, Some(token)).map(drop)
    }
    pub fn load(key: &str) -> Result<String, &'static str> {
        let output = zeroize::Zeroizing::new(run("lookup", key, None)?);
        std::str::from_utf8(&output)
            .ok()
            .map(str::trim_end)
            .filter(|s| !s.is_empty() && s.len() <= 65536)
            .map(str::to_owned)
            .ok_or("missing")
    }
    pub fn remove(key: &str) -> Result<(), &'static str> {
        run("clear", key, None).map(drop)
    }
}

pub(super) use platform::{load, remove, save};

pub(super) fn new_key() -> Result<String, &'static str> {
    let mut bytes = [0; 16];
    rustls::crypto::ring::default_provider()
        .secure_random
        .fill(&mut bytes)
        .map_err(|_| "storage")?;
    Ok(format!("{:032x}", u128::from_le_bytes(bytes)))
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    #[test]
    #[ignore = "uses one random Windows Credential Manager entry and removes it"]
    fn credential_manager_round_trip() {
        let key = new_key().unwrap();
        let result = save(&key, "test-only").and_then(|()| load(&key));
        let cleanup = remove(&key);
        assert_eq!(result.as_deref(), Ok("test-only"));
        assert_eq!(cleanup, Ok(()));
        assert!(matches!(load(&key), Err("missing")));
    }
}
