//! Local persistent state for the Firefox tab relay (Unix hosts).
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::os::unix::process::CommandExt;
use std::{
    fs::{self, File, OpenOptions},
    io::Write,
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, UnixStream},
};

#[derive(Serialize, Deserialize)]
pub struct Credentials {
    pub port: u16,
    pub token: String,
}
pub fn root() -> Result<PathBuf> {
    let root = if let Some(dir) = std::env::var_os("CALLISTO_FIREFOX_STATE_DIR") {
        PathBuf::from(dir)
    } else {
        let base = std::env::var_os("XDG_STATE_HOME")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|s| PathBuf::from(s).join(".local/state")))
            .context("HOME or XDG_STATE_HOME is required")?;
        base.join("callisto/firefox")
    };
    fs::create_dir_all(&root)?;
    fs::set_permissions(&root, fs::Permissions::from_mode(0o700))?;
    Ok(root)
}
pub fn lock(root: &Path) -> Result<Option<File>> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(root.join("relay.lock"))?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(std::fs::TryLockError::WouldBlock) => Ok(None),
        Err(e) => Err(e.into()),
    }
}
/// Also returns whether the credentials were saved earlier, so that a browser may know them.
pub async fn listener(root: &Path) -> Result<(TcpListener, Credentials, bool)> {
    let path = root.join("pairing.json");
    let previous = match fs::read(&path) {
        Ok(bytes) => Some(
            serde_json::from_slice::<Credentials>(&bytes)
                .context("Invalid saved Firefox pairing; refusing to overwrite it")?,
        ),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.into()),
    };
    if let Some(state) = previous {
        if state.port == 0
            || state.token.len() != 64
            || !state.token.bytes().all(|b| b.is_ascii_hexdigit())
        {
            bail!("Invalid saved Firefox pairing");
        }
        let listener = TcpListener::bind(("127.0.0.1", state.port))
            .await
            .context("Saved relay port is busy; refusing to change the browser pairing")?;
        return Ok((listener, state, true));
    }
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let state = Credentials {
        port: listener.local_addr()?.port(),
        token: crate::trusted_input::nonce(),
    };
    let temp = root.join("pairing.tmp");
    // A crash before rename can leave this private temporary file behind.
    match fs::remove_file(&temp) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&temp)?;
    file.write_all(&serde_json::to_vec(&state)?)?;
    file.sync_all()?;
    fs::rename(temp, path)?;
    File::open(root)?.sync_all()?;
    Ok((listener, state, false))
}
/// Orders runtimes: the crate version, then when the executable was written.
/// Read it at startup, before an update can replace the file.
pub type Build = [u64; 4];
pub fn build() -> Build {
    let part = |text: &str| text.parse().unwrap_or(0);
    let written = std::env::current_exe()
        .and_then(fs::metadata)
        .and_then(|file| file.modified())
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |time| time.as_secs());
    [
        part(env!("CARGO_PKG_VERSION_MAJOR")),
        part(env!("CARGO_PKG_VERSION_MINOR")),
        part(env!("CARGO_PKG_VERSION_PATCH")),
        written,
    ]
}

/// Connects to the shared relay, starting it if needed. An older relay is replaced
/// when no other session uses it; otherwise it stays, and the result says `true`.
pub async fn connect(root: &Path, build: Build) -> Result<(UnixStream, bool)> {
    let mut stream = open(root).await?;
    match older_relay(&mut stream, build).await {
        // Never leave a late reply on the connection that the host will use.
        Err(_) => Ok((open(root).await?, false)),
        Ok(None) => Ok((stream, false)),
        Ok(Some(Usage::Shared)) => Ok((stream, true)),
        Ok(Some(Usage::Idle)) => {
            stop(&mut stream).await?;
            // The lock is released a moment after the connection closes.
            for _ in 0..100 {
                if lock(root)?.is_some() {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
            Ok((open(root).await?, false))
        }
    }
}

enum Usage {
    Idle,
    Shared,
}
async fn older_relay(stream: &mut UnixStream, build: Build) -> Result<Option<Usage>> {
    stream
        .write_all(b"{\"id\":0,\"method\":\"relay/status\"}\n")
        .await?;
    let mut line = String::new();
    let mut reader = BufReader::new(stream);
    let read = reader.read_line(&mut line);
    tokio::time::timeout(std::time::Duration::from_secs(2), read).await??;
    let reply: Value = serde_json::from_str(&line)?;
    // Relays from before this request existed do not say who else uses them.
    let Some(status) = reply.get("result") else {
        return Ok(Some(Usage::Shared));
    };
    let running: Build = serde_json::from_value(status["build"].clone())?;
    Ok((running < build).then(|| {
        if status["clients"] == 1 {
            Usage::Idle
        } else {
            Usage::Shared
        }
    }))
}
pub fn status(build: Build, clients: usize) -> Value {
    json!({"build":build,"clients":clients})
}

/// Ends the relay and waits until it has closed the connection.
pub async fn stop(stream: &mut UnixStream) -> Result<()> {
    stream
        .write_all(b"{\"id\":0,\"method\":\"relay/shutdown\"}\n")
        .await?;
    let _ = stream.read_u8().await;
    Ok(())
}

async fn open(root: &Path) -> Result<UnixStream> {
    let socket = root.join("relay.sock");
    if let Ok(stream) = UnixStream::connect(&socket).await {
        return Ok(stream);
    }
    let current = std::env::current_exe()?;
    // A development build can replace the running proxy's inode. Linux then
    // reports a non-existent "(deleted)" executable path. Prefer the updated
    // absolute launch path in that case; never search PATH for a replacement.
    let executable = if current.is_file() {
        current
    } else {
        let launch = PathBuf::from(std::env::args_os().next().context("Missing launch path")?);
        if !launch.is_absolute() || !launch.is_file() {
            bail!("The runtime executable was replaced; restart the MCP server");
        }
        launch
    };
    let mut child = std::process::Command::new(executable)
        .arg("--relay")
        .process_group(0)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()?;
    for _ in 0..100 {
        if let Ok(stream) = UnixStream::connect(&socket).await {
            return Ok(stream);
        }
        if let Some(status) = child.try_wait()? {
            if !status.success() {
                bail!("Firefox relay failed to start ({status}); run callisto-firefox-tab-mcp --relay to see the error");
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    bail!("Firefox relay did not start; run callisto-firefox-tab-mcp --relay for diagnostics")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn credentials_survive_restart_and_are_private() {
        let dir = tempfile::tempdir().unwrap();
        let (socket, a, saved) = listener(dir.path()).await.unwrap();
        assert!(!saved);
        drop(socket);
        let (_, b, saved) = listener(dir.path()).await.unwrap();
        assert!(saved);
        assert_eq!(a.port, b.port);
        assert_eq!(a.token, b.token);
        assert_eq!(
            fs::metadata(dir.path().join("pairing.json"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }
    #[tokio::test]
    async fn only_an_idle_older_relay_is_replaced() {
        let ours = [0, 4, 0, 100];
        for (reply, expected) in [
            (json!({"result":status([0, 4, 0, 100], 1)}), "keep"),
            (json!({"result":status([0, 4, 1, 50], 1)}), "keep"),
            (json!({"result":status([0, 4, 0, 99], 1)}), "replace"),
            (json!({"result":status([0, 3, 9, 200], 1)}), "replace"),
            (json!({"result":status([0, 4, 0, 99], 2)}), "report"),
            (json!({"error":{"code":-32601}}), "report"),
        ] {
            let (mut client, relay) = UnixStream::pair().unwrap();
            let answer = reply.to_string() + "\n";
            tokio::spawn(async move {
                let mut relay = BufReader::new(relay);
                relay.read_line(&mut String::new()).await.unwrap();
                relay.write_all(answer.as_bytes()).await.unwrap();
            });
            let decision = match older_relay(&mut client, ours).await.unwrap() {
                None => "keep",
                Some(Usage::Idle) => "replace",
                Some(Usage::Shared) => "report",
            };
            assert_eq!(decision, expected, "{reply}");
        }
    }
    #[test]
    fn only_one_relay_owns_the_state() {
        let dir = tempfile::tempdir().unwrap();
        let first = lock(dir.path()).unwrap().unwrap();
        assert!(lock(dir.path()).unwrap().is_none());
        drop(first);
        assert!(lock(dir.path()).unwrap().is_some());
    }
}
