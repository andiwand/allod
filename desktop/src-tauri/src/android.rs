//! An Android phone over the adb protocol. For now through an adb server on this computer: the
//! one Android Studio runs, or one started from the Android SDK. Only commands that list, read
//! and open an app are run: the phone is never written to (see "The phone is only read" in
//! spec/desktop.md).

use std::collections::HashMap;
use std::io::Write;
use std::net::{Ipv4Addr, SocketAddrV4};
use std::path::PathBuf;
use std::sync::{LazyLock, Mutex};

use adb_client::ADBDeviceExt;
use adb_client::server::{ADBServer, DeviceState};
use adb_client::server_device::ADBServerDevice;
use serde::Serialize;

use crate::plan::RemoteFile;

const SERVER: SocketAddrV4 = SocketAddrV4::new(Ipv4Addr::LOCALHOST, 5037);

/// The shared storage, as the phone's shell sees it.
pub const STORAGE: &str = "/sdcard";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Phone {
    pub id: String,
    /// `ready`, `unauthorized` (waiting for "Allow USB debugging"), `noperm` or `offline`.
    pub state: &'static str,
    /// The model ("Pixel 9 Pro"), once the phone is ready.
    pub model: Option<String>,
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// The `adb` of an Android SDK on this computer, to start a server with when none runs.
fn find_adb() -> Option<String> {
    let exe = if cfg!(windows) { "adb.exe" } else { "adb" };
    let mut roots: Vec<PathBuf> = ["ANDROID_HOME", "ANDROID_SDK_ROOT"]
        .iter()
        .filter_map(|v| std::env::var_os(v).map(PathBuf::from))
        .collect();
    if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
        let home = PathBuf::from(home);
        roots.push(home.join("Library/Android/sdk"));
        roots.push(home.join("Android/Sdk"));
        roots.push(home.join("AppData/Local/Android/Sdk"));
    }
    roots
        .into_iter()
        .map(|r| r.join("platform-tools").join(exe))
        .find(|p| p.is_file())
        .map(|p| p.to_string_lossy().into_owned())
}

fn server() -> ADBServer {
    ADBServer::new_from_path(SERVER, find_adb())
}

fn device(id: &str) -> ADBServerDevice {
    ADBServerDevice::new(id.to_string(), Some(SERVER))
}

fn state_name(state: &DeviceState) -> &'static str {
    match state {
        DeviceState::Device => "ready",
        DeviceState::Unauthorized | DeviceState::Authorizing => "unauthorized",
        DeviceState::NoPerm => "noperm",
        _ => "offline",
    }
}

/// A path as one argument to the phone's shell.
pub fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// Runs a command in the phone's shell; its output.
fn shell(id: &str, command: &str) -> Result<String, String> {
    let mut out = Vec::new();
    device(id)
        .shell_command(command, Some(&mut out), None)
        .map_err(err)?;
    Ok(String::from_utf8_lossy(&out).into_owned())
}

/// Models already asked for, so a phone isn't asked every time the list is looked at.
static MODELS: LazyLock<Mutex<HashMap<String, String>>> = LazyLock::new(Mutex::default);

fn model(id: &str) -> Option<String> {
    if let Some(m) = MODELS.lock().ok()?.get(id) {
        return Some(m.clone());
    }
    let m = shell(id, "getprop ro.product.model")
        .ok()?
        .trim()
        .to_string();
    if m.is_empty() {
        return None;
    }
    MODELS.lock().ok()?.insert(id.to_string(), m.clone());
    Some(m)
}

/// The phones the adb server sees.
pub fn phones() -> Result<Vec<Phone>, String> {
    let list = server().devices().map_err(err)?;
    Ok(list
        .into_iter()
        .map(|d| {
            let state = state_name(&d.state);
            let model = (state == "ready").then(|| model(&d.identifier)).flatten();
            Phone {
                id: d.identifier,
                state,
                model,
            }
        })
        .collect())
}

/// Size and time of a file or folder on the phone; None if it isn't there.
pub fn stat(id: &str, path: &str) -> Result<Option<RemoteFile>, String> {
    let out = shell(id, &format!("stat -c '%s %Y' {} 2>/dev/null", quote(path)))?;
    let mut parts = out.split_whitespace();
    match (
        parts.next().and_then(|s| s.parse().ok()),
        parts.next().and_then(|s| s.parse().ok()),
    ) {
        (Some(size), Some(mtime)) => Ok(Some(RemoteFile {
            path: path.to_string(),
            size,
            mtime,
        })),
        _ => Ok(None),
    }
}

/// The first folder called `name` in the shared storage (a few levels deep).
pub fn find_dir(id: &str, name: &str) -> Result<Option<String>, String> {
    let out = shell(
        id,
        &format!(
            "find {STORAGE}/ -maxdepth 4 -type d -name {} 2>/dev/null",
            quote(name)
        ),
    )?;
    Ok(out
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(|l| l.replace("//", "/")))
}

/// Every file below `root`, with its size and time. Through the shell's `stat`, as the sync
/// protocol's listing gives sizes of only 32 bits (videos are larger).
pub fn list_files(id: &str, root: &str) -> Result<Vec<RemoteFile>, String> {
    let out = shell(
        id,
        &format!(
            "find {} -type f -exec stat -c '%s %Y %n' {{}} + 2>/dev/null",
            quote(root)
        ),
    )?;
    Ok(parse_listing(&out))
}

/// Lines of `<size> <time> <path>`; the path may hold spaces.
pub fn parse_listing(out: &str) -> Vec<RemoteFile> {
    out.lines()
        .filter_map(|line| {
            let mut parts = line.splitn(3, ' ');
            Some(RemoteFile {
                size: parts.next()?.parse().ok()?,
                mtime: parts.next()?.parse().ok()?,
                path: parts.next()?.to_string(),
            })
        })
        .collect()
}

/// Opens an app on the phone, as its icon would.
pub fn open_app(id: &str, package: &str) -> Result<(), String> {
    shell(
        id,
        &format!(
            "monkey -p {} -c android.intent.category.LAUNCHER 1",
            quote(package)
        ),
    )?;
    Ok(())
}

/// Copies a file from the phone into `out`.
pub fn pull(id: &str, path: &str, out: &mut dyn Write) -> Result<(), String> {
    device(id).pull(path, out).map_err(err)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Against an emulator with test files on it (see "Development" in AGENTS.md):
    /// `ALLOD_TEST_PHONE=emulator-5554 cargo test -- --ignored`. Never a real phone.
    #[test]
    #[ignore = "needs an emulator"]
    fn reads_an_emulator() {
        let id = std::env::var("ALLOD_TEST_PHONE").expect("ALLOD_TEST_PHONE");
        assert!(id.starts_with("emulator-"), "only an emulator");
        let all = phones().unwrap();
        let me = all
            .iter()
            .find(|p| p.id == id)
            .expect("the emulator is there");
        assert_eq!(me.state, "ready");
        assert!(me.model.is_some());

        let wa = "/sdcard/Android/media/com.whatsapp/WhatsApp";
        let db = stat(&id, &format!("{wa}/Databases/msgstore.db.crypt15")).unwrap();
        assert_eq!(db.map(|f| f.size), Some(1234));
        assert_eq!(stat(&id, "/sdcard/nothing-here").unwrap(), None);
        assert_eq!(
            find_dir(&id, "SignalBackups").unwrap().as_deref(),
            Some("/sdcard/SignalBackups")
        );

        let files = list_files(&id, "/sdcard/DCIM").unwrap();
        assert!(
            files
                .iter()
                .any(|f| f.path == "/sdcard/DCIM/Camera/my photo.jpg")
        );

        let tmp = tempfile::tempdir().unwrap();
        let items = crate::plan::plan(tmp.path(), STORAGE, files.clone());
        let pull = |path: &str, out: &mut dyn Write| pull(&id, path, out);
        let summary = crate::copy::run(
            &items,
            &pull,
            &std::sync::atomic::AtomicBool::new(false),
            &mut |_| {},
        );
        assert!(summary.failed.is_empty(), "{:?}", summary.failed);
        assert_eq!(
            std::fs::read(tmp.path().join("DCIM/Camera/my photo.jpg")).unwrap(),
            b"hi\n"
        );
        assert!(crate::plan::plan(tmp.path(), STORAGE, files).is_empty());
    }

    #[test]
    fn quotes_for_the_shell() {
        assert_eq!(quote("/sdcard/DCIM"), "'/sdcard/DCIM'");
        assert_eq!(quote("Ben's"), "'Ben'\\''s'");
    }

    #[test]
    fn reads_a_listing() {
        let files = parse_listing(
            "12 1766300000 /sdcard/DCIM/a.jpg\n5000000000 1766300001 /sdcard/DCIM/my video.mp4\nbad\n",
        );
        assert_eq!(files.len(), 2);
        assert_eq!(files[1].size, 5_000_000_000);
        assert_eq!(files[1].path, "/sdcard/DCIM/my video.mp4");
    }
}
