//! Linux half of the Weixin desktop tunnel. The SSH login owns registration.
#[path = "../../../src-tauri/src/weixin/desktop_protocol.rs"]
#[cfg_attr(not(unix), allow(dead_code))]
mod protocol;

use pi_backend_core::pi_process::LaunchSpec;
use serde::{Deserialize, Serialize};
use std::path::Path;

const ENDPOINT_ENV: &str = "PI_WEIXIN_DESKTOP_ENDPOINT";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Endpoint {
    device_id: String,
    workspace_id: String,
    resume: Option<String>,
}

impl Endpoint {
    fn checked(device: &str, workspace: &str, resume: Option<&str>) -> Result<Self, String> {
        if !protocol::hex(device, 32)
            || !protocol::hex(workspace, 64)
            || resume.is_some_and(|value| value.len() > 600 || !value.starts_with("desktop:"))
        {
            return Err("target".into());
        }
        Ok(Self {
            device_id: device.to_owned(),
            workspace_id: workspace.to_owned(),
            resume: resume.map(str::to_owned),
        })
    }
}

pub(crate) fn launch_spec(
    root: &Path,
    device: &str,
    workspace: &str,
    resume: Option<&str>,
) -> Result<LaunchSpec, String> {
    let endpoint = Endpoint::checked(device, workspace, resume)?;
    let mut spec = LaunchSpec::new(std::env::current_exe().map_err(|_| "target")?)
        .arg("--state-dir")
        .arg(root)
        .arg("desktop-proxy");
    spec.env.push((
        ENDPOINT_ENV.into(),
        Some(
            serde_json::to_string(&endpoint)
                .map_err(|_| "target")?
                .into(),
        ),
    ));
    Ok(spec)
}

#[cfg(unix)]
mod platform {
    use super::*;
    use serde_json::{json, Value};
    use std::{
        fs::{self, File},
        io::{self, BufReader, Read, Write},
        net::Shutdown,
        os::unix::{
            fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt},
            net::UnixStream,
        },
        path::PathBuf,
        time::Duration,
    };

    fn directory(root: &Path) -> Result<PathBuf, &'static str> {
        let root = fs::canonicalize(root).map_err(|_| "storage")?;
        for path in [&root, &root.join("desktop")] {
            fs::DirBuilder::new()
                .mode(0o700)
                .create(path)
                .or_else(|error| {
                    if error.kind() == io::ErrorKind::AlreadyExists {
                        Ok(())
                    } else {
                        Err(error)
                    }
                })
                .map_err(|_| "storage")?;
            let meta = fs::symlink_metadata(path).map_err(|_| "storage")?;
            if !meta.is_dir()
                || meta.mode() & 0o077 != 0
                || meta.uid() != unsafe { libc::geteuid() }
            {
                return Err("stateDirPermissions");
            }
        }
        let directory = root.join("desktop");
        if !directory.to_str().is_some_and(|path| {
            path.len() <= 69 && !path.contains(':') && !path.chars().any(char::is_control)
        }) {
            return Err("desktopSocketPath");
        }
        Ok(directory)
    }

    fn load(directory: &Path, device: &str) -> Result<protocol::Registration, &'static str> {
        if !protocol::hex(device, 32) {
            return Err("target");
        }
        let path = directory.join(device);
        let meta = fs::symlink_metadata(&path).map_err(|_| "desktopOffline")?;
        if !meta.is_file() || meta.mode() & 0o077 != 0 || meta.uid() != unsafe { libc::geteuid() } {
            return Err("desktopOffline");
        }
        let mut file = BufReader::new(File::open(path).map_err(|_| "desktopOffline")?);
        let registration: protocol::Registration =
            protocol::read(&mut file, protocol::HELLO_LIMIT).map_err(|_| "desktopOffline")?;
        if !registration.valid() || registration.device_id != device {
            return Err("desktopOffline");
        }
        Ok(registration)
    }

    fn connection(
        root: &Path,
        endpoint: Endpoint,
        probe: bool,
    ) -> Result<BufReader<UnixStream>, &'static str> {
        let directory = directory(root)?;
        let registration = load(&directory, &endpoint.device_id)?;
        let path = directory.join(registration.socket_name());
        let metadata = fs::symlink_metadata(&path).map_err(|_| "desktopOffline")?;
        if !metadata.file_type().is_socket() || metadata.uid() != unsafe { libc::geteuid() } {
            return Err("desktopOffline");
        }
        let stream = UnixStream::connect(path).map_err(|_| "desktopOffline")?;
        let timeout = Some(Duration::from_secs(3));
        stream
            .set_read_timeout(timeout)
            .map_err(|_| "desktopOffline")?;
        stream
            .set_write_timeout(timeout)
            .map_err(|_| "desktopOffline")?;
        let mut socket = BufReader::new(stream);
        protocol::write(
            socket.get_mut(),
            &protocol::Hello {
                key: registration.key,
                workspace_id: endpoint.workspace_id,
                resume: endpoint.resume,
                probe,
            },
        )
        .map_err(|_| "desktopOffline")?;
        let response: Value =
            protocol::read(&mut socket, protocol::HELLO_LIMIT).map_err(|_| "desktopOffline")?;
        if response["ok"] != true {
            return Err("desktopOffline");
        }
        socket
            .get_ref()
            .set_read_timeout(None)
            .map_err(|_| "desktopOffline")?;
        Ok(socket)
    }

    pub(super) fn probe(root: &Path, endpoint: Endpoint) -> bool {
        connection(root, endpoint, true).is_ok()
    }

    fn register(root: &Path) -> Result<(), &'static str> {
        let directory = directory(root)?;
        let mut input = BufReader::new(io::stdin().lock());
        let registration: protocol::Registration =
            protocol::read(&mut input, protocol::HELLO_LIMIT).map_err(|_| "invalidArguments")?;
        if !registration.valid() {
            return Err("invalidArguments");
        }
        let socket = directory.join(registration.socket_name());
        let metadata = fs::symlink_metadata(&socket).map_err(|_| "desktopOffline")?;
        if !metadata.file_type().is_socket() || metadata.uid() != unsafe { libc::geteuid() } {
            return Err("desktopOffline");
        }
        let mut file = tempfile::NamedTempFile::new_in(&directory).map_err(|_| "storage")?;
        file.as_file()
            .set_permissions(fs::Permissions::from_mode(0o600))
            .map_err(|_| "storage")?;
        protocol::write(&mut file, &registration).map_err(|_| "storage")?;
        file.as_file().sync_all().map_err(|_| "storage")?;
        file.persist(directory.join(&registration.device_id))
            .map_err(|_| "storage")?;
        let result = crate::emit(&json!({"ok":true})).and_then(|_| {
            // The forwarding registration is scoped to this SSH connection.
            // A second stdin byte is unexpected and expires this registration.
            let mut unexpected = [0];
            input
                .read(&mut unexpected)
                .map(|_| ())
                .map_err(|_| "desktopOffline")
        });
        // Each connection has a unique socket. Leave the registration record
        // alone because a reconnect may have already replaced it.
        let _ = fs::remove_file(socket);
        result
    }

    fn proxy(root: &Path) -> Result<(), &'static str> {
        let raw = std::env::var(ENDPOINT_ENV).map_err(|_| "invalidArguments")?;
        if raw.len() > protocol::HELLO_LIMIT {
            return Err("invalidArguments");
        }
        let endpoint: Endpoint = serde_json::from_str(&raw).map_err(|_| "invalidArguments")?;
        let endpoint = Endpoint::checked(
            &endpoint.device_id,
            &endpoint.workspace_id,
            endpoint.resume.as_deref(),
        )
        .map_err(|_| "invalidArguments")?;
        let mut socket = connection(root, endpoint, false)?;
        let mut input_socket = socket.get_ref().try_clone().map_err(|_| "desktopOffline")?;
        std::thread::spawn(move || {
            let mut input = BufReader::new(io::stdin().lock());
            while let Ok(Some(bytes)) = protocol::line(&mut input, protocol::LINE_LIMIT) {
                if input_socket.write_all(&bytes).is_err() {
                    break;
                }
            }
            let _ = input_socket.shutdown(Shutdown::Both);
        });
        let mut output = io::stdout().lock();
        while let Some(bytes) =
            protocol::line(&mut socket, protocol::LINE_LIMIT).map_err(|_| "desktopOffline")?
        {
            output
                .write_all(&bytes)
                .and_then(|_| output.flush())
                .map_err(|_| "output")?;
        }
        Ok(())
    }

    pub(super) fn execute(root: &Path, verb: &str) -> Result<(), &'static str> {
        match verb {
            "desktop-discover" => crate::emit(&json!({"ok":true, "directory":directory(root)?})),
            "desktop-register" => register(root),
            "desktop-proxy" => proxy(root),
            _ => Err("invalidArguments"),
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::os::unix::net::UnixListener;

        #[test]
        fn desktop_probe_requires_the_registered_socket_and_workspace() {
            let root = tempfile::tempdir_in("/tmp").unwrap();
            fs::set_permissions(root.path(), fs::Permissions::from_mode(0o700)).unwrap();
            let directory = directory(root.path()).unwrap();
            let registration = protocol::Registration {
                device_id: "1".repeat(32),
                generation: "2".repeat(32),
                key: "3".repeat(32),
            };
            let workspace_id = "4".repeat(64);
            let listener = UnixListener::bind(directory.join(registration.socket_name())).unwrap();
            let mut file = tempfile::NamedTempFile::new_in(&directory).unwrap();
            protocol::write(&mut file, &registration).unwrap();
            file.persist(directory.join(&registration.device_id))
                .unwrap();
            let worker = std::thread::spawn({
                let key = registration.key;
                let workspace = workspace_id.clone();
                move || {
                    for _ in 0..2 {
                        let (stream, _) = listener.accept().unwrap();
                        let mut stream = BufReader::new(stream);
                        let hello: protocol::Hello =
                            protocol::read(&mut stream, protocol::HELLO_LIMIT).unwrap();
                        protocol::write(
                            stream.get_mut(),
                            &json!({"ok":
                                hello.probe && hello.workspace_id == workspace
                                   && protocol::same_key(&key, &hello.key)
                            }),
                        )
                        .unwrap();
                    }
                }
            });
            assert!(!probe(
                root.path(),
                Endpoint::checked(&"9".repeat(32), &workspace_id, None).unwrap()
            ));
            assert!(!probe(
                root.path(),
                Endpoint::checked(&registration.device_id, &"5".repeat(64), None).unwrap()
            ));
            assert!(probe(
                root.path(),
                Endpoint::checked(&registration.device_id, &workspace_id, None).unwrap()
            ));
            worker.join().unwrap();
            assert!(!probe(
                root.path(),
                Endpoint::checked(&registration.device_id, &workspace_id, None).unwrap()
            ));
        }
    }
}

pub(crate) fn probe(root: &Path, device: &str, workspace: &str) -> bool {
    #[cfg(unix)]
    {
        Endpoint::checked(device, workspace, None)
            .is_ok_and(|endpoint| platform::probe(root, endpoint))
    }
    #[cfg(not(unix))]
    {
        let _ = (root, device, workspace);
        false
    }
}

pub(crate) fn execute(root: &Path, verb: &str) -> Result<(), &'static str> {
    #[cfg(unix)]
    return platform::execute(root, verb);
    #[cfg(not(unix))]
    {
        let _ = (root, verb);
        Err("platform")
    }
}
