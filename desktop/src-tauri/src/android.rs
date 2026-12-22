//! An Android phone over the adb protocol: straight over USB, or through an adb server when one
//! is running (Android Studio's), as that server then holds the phones. Only commands that list,
//! read and open an app are run: the phone is never written to (see "The phone is only read" in
//! spec/desktop.md).

use std::collections::HashMap;
use std::io::Write;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex, OnceLock};
use std::time::Duration;

use adb_client::server::{ADBServer, DeviceState};
use adb_client::server_device::ADBServerDevice;
use adb_client::usb::{ADBUSBDevice, find_all_connected_adb_devices};
use adb_client::{ADBDeviceExt, RustADBError};
use serde::Serialize;

use crate::plan::RemoteFile;

const SERVER: SocketAddrV4 = SocketAddrV4::new(Ipv4Addr::LOCALHOST, 5037);

/// The shared storage, as the phone's shell sees it.
pub const STORAGE: &str = "/sdcard";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Phone {
    pub id: String,
    /// `ready`; `unauthorized` (waiting for "Allow USB debugging"); `busy` (another program
    /// holds it); `noperm` (the system doesn't let this app use it); `offline`.
    pub state: &'static str,
    /// The model ("Pixel 9 Pro"), once the phone is ready.
    pub model: Option<String>,
}

type Device = Arc<dyn ADBDeviceExt + Send + Sync>;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

// --- The key ---------------------------------------------------------------------------------

static KEY_DIR: OnceLock<PathBuf> = OnceLock::new();

/// Where the app keeps its own key (its data folder); set once at start.
pub fn set_key_dir(dir: PathBuf) {
    let _ = KEY_DIR.set(dir);
}

/// The key this computer signs in to phones with: the Android SDK's when there is one (phones
/// that allowed it don't ask again), else the app's own, made once and kept, so "Always allow"
/// holds.
fn key_path() -> Result<PathBuf, String> {
    // Two phones signing in at once make one key.
    static MAKING: Mutex<()> = Mutex::new(());
    let _making = MAKING.lock().map_err(err)?;
    if let Some(home) = std::env::home_dir() {
        let sdk = home.join(".android").join("adbkey");
        if sdk.is_file() {
            return Ok(sdk);
        }
    }
    let dir = KEY_DIR.get().ok_or("no folder for the key")?;
    let own = dir.join("adbkey");
    if !own.is_file() {
        make_key(&own)?;
    }
    Ok(own)
}

fn make_key(path: &Path) -> Result<(), String> {
    use rsa::pkcs8::{EncodePrivateKey, LineEnding};
    let key = rsa::PrivateKey::new(&mut rand::rngs::SysRng, 2048).map_err(err)?;
    let pem = key.to_pkcs8_pem(LineEnding::LF).map_err(err)?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(err)?;
    }
    let tmp = path.with_extension("part");
    std::fs::write(&tmp, pem.as_bytes()).map_err(err)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600)).map_err(err)?;
    }
    std::fs::rename(&tmp, path).map_err(err)
}

// --- Phones over USB -------------------------------------------------------------------------

enum Usb {
    /// Signing in: the phone may be asking "Allow USB debugging?".
    Connecting,
    Ready(Arc<ADBUSBDevice>),
    /// Couldn't sign in; tried again on the next look.
    Failed(&'static str),
}

static USB: LazyLock<Mutex<HashMap<String, Usb>>> = LazyLock::new(Mutex::default);

fn usb_id(vendor: u16, product: u16) -> String {
    format!("usb-{vendor:04x}-{product:04x}")
}

fn usb_state(e: &RustADBError) -> &'static str {
    match e {
        RustADBError::DeviceBusy => "busy",
        // No rights to the device (Linux: udev rules), or no driver for it (Windows).
        RustADBError::UsbError(rusb::Error::Access | rusb::Error::NotSupported) => "noperm",
        _ => "unauthorized",
    }
}

/// Signs in to a phone in the background: it may wait for the user to allow this computer.
fn connect_usb(id: String, vendor: u16, product: u16) {
    std::thread::spawn(move || {
        let entry = match key_path() {
            Err(_) => Usb::Failed("unauthorized"),
            Ok(key) => match ADBUSBDevice::new_with_custom_private_key(vendor, product, key) {
                Ok(device) => Usb::Ready(Arc::new(device)),
                Err(e) => Usb::Failed(usb_state(&e)),
            },
        };
        if let Ok(mut usb) = USB.lock() {
            usb.insert(id, entry);
        }
    });
}

fn usb_phones() -> Result<Vec<Phone>, String> {
    let found = find_all_connected_adb_devices().map_err(err)?;
    let mut usb = USB.lock().map_err(err)?;
    let ids: Vec<String> = found
        .iter()
        .map(|d| usb_id(d.vendor_id, d.product_id))
        .collect();
    // Unplugged: forgotten, so a phone plugged in again signs in again. Its name too: another
    // phone may have the same id (every Samsung has).
    usb.retain(|id, _| ids.contains(id));
    MODELS
        .lock()
        .map_err(err)?
        .retain(|id, _| !id.starts_with("usb-") || ids.contains(id));
    let mut out: Vec<Phone> = Vec::new();
    for (info, id) in found.iter().zip(ids) {
        // Two with the same id at once: only the first can be reached.
        if out.iter().any(|p| p.id == id) {
            continue;
        }
        let state = match usb.get(&id) {
            Some(Usb::Ready(_)) => "ready",
            Some(Usb::Connecting) => "unauthorized",
            // New, or failed last time: (again) in the background.
            last => {
                let state = match last {
                    Some(Usb::Failed(state)) => *state,
                    _ => "unauthorized",
                };
                usb.insert(id.clone(), Usb::Connecting);
                connect_usb(id.clone(), info.vendor_id, info.product_id);
                state
            }
        };
        out.push(Phone {
            id,
            state,
            model: None,
        });
    }
    drop(usb);
    for phone in &mut out {
        if phone.state == "ready" {
            phone.model = model(&phone.id);
        }
    }
    Ok(out)
}

// --- Phones through an adb server ------------------------------------------------------------

fn server_running() -> bool {
    TcpStream::connect_timeout(&SocketAddr::V4(SERVER), Duration::from_millis(150)).is_ok()
}

fn state_name(state: &DeviceState) -> &'static str {
    match state {
        DeviceState::Device => "ready",
        DeviceState::Unauthorized | DeviceState::Authorizing => "unauthorized",
        DeviceState::NoPerm => "noperm",
        _ => "offline",
    }
}

fn server_phones() -> Result<Vec<Phone>, String> {
    let list = ADBServer::new(SERVER).devices().map_err(err)?;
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

// --- Both ------------------------------------------------------------------------------------

fn device(id: &str) -> Result<Device, String> {
    if id.starts_with("usb-") {
        match USB.lock().map_err(err)?.get(id) {
            Some(Usb::Ready(d)) => Ok(d.clone()),
            _ => Err("the phone isn't connected".into()),
        }
    } else {
        Ok(Arc::new(ADBServerDevice::new(id.to_string(), Some(SERVER))))
    }
}

/// Whether the connection itself is gone. Other errors are of one command or file (not readable,
/// no room where it goes, not taken by the server): the next one goes over the same connection.
fn lost(e: &RustADBError) -> bool {
    use std::io::ErrorKind::{ConnectionAborted, NotConnected};
    match e {
        RustADBError::IOError(e) => matches!(e.kind(), ConnectionAborted | NotConnected),
        RustADBError::UsbError(_) | RustADBError::PoisonError => true,
        _ => false,
    }
}

/// A phone that stopped answering over USB is forgotten, and signed in to again.
fn forget_lost(id: &str, e: &RustADBError) {
    if !id.starts_with("usb-") || !lost(e) {
        return;
    }
    if let Ok(mut usb) = USB.lock() {
        usb.remove(id);
    }
    if let Ok(mut models) = MODELS.lock() {
        models.remove(id);
    }
}

/// The phones connected: through the adb server if one runs, else straight over USB.
pub fn phones() -> Result<Vec<Phone>, String> {
    if server_running() {
        server_phones()
    } else {
        usb_phones()
    }
}

/// A path as one argument to the phone's shell.
pub fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// Runs a command in the phone's shell; its output.
fn shell(id: &str, command: &str) -> Result<String, String> {
    let mut out = Vec::new();
    let result = device(id)?.shell_command(command, Some(&mut out), None);
    if let Err(e) = result {
        forget_lost(id, &e);
        return Err(err(e));
    }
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

/// The SHA-256 of files on the phone, worked out there (only the hashes come): by path.
pub fn sha256(id: &str, paths: &[String]) -> Result<HashMap<String, String>, String> {
    let quoted: Vec<String> = paths.iter().map(|p| quote(p)).collect();
    let out = shell(
        id,
        &format!("sha256sum {} 2>/dev/null; true", quoted.join(" ")),
    )?;
    Ok(parse_sums(&out))
}

/// `sha256sum`'s lines: the hash, two spaces, the path.
pub fn parse_sums(out: &str) -> HashMap<String, String> {
    out.lines()
        .filter_map(|line| {
            let (hash, path) = line.trim_end_matches('\r').split_once("  ")?;
            (hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()))
                .then(|| (path.to_string(), hash.to_ascii_lowercase()))
        })
        .collect()
}

/// Copies a file from the phone into `out`.
pub fn pull(id: &str, path: &str, out: &mut dyn Write) -> Result<(), String> {
    device(id)?.pull(path, out).map_err(|e| {
        forget_lost(id, &e);
        err(e)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Against an emulator with test files on it (see "Development" in AGENTS.md):
    /// `ALLOD_TEST_PHONE=emulator-5554 cargo test -- --ignored`. Never a real phone.
    /// Signs in with a key of its own over the protocol a phone on USB speaks (an emulator takes
    /// it on TCP: its port + 1, `ALLOD_TEST_ADB_PORT`).
    #[test]
    #[ignore = "needs an emulator"]
    fn signs_in_with_its_own_key() {
        let port: u16 = std::env::var("ALLOD_TEST_ADB_PORT")
            .expect("ALLOD_TEST_ADB_PORT")
            .parse()
            .unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let key = tmp.path().join("adbkey");
        make_key(&key).unwrap();
        assert!(
            std::fs::read_to_string(&key)
                .unwrap()
                .starts_with("-----BEGIN PRIVATE KEY-----")
        );
        let device = adb_client::tcp::ADBTcpDevice::new_with_custom_private_key(
            SocketAddr::from(([127, 0, 0, 1], port)),
            &key,
        )
        .unwrap();
        let mut out = Vec::new();
        device
            .shell_command("getprop ro.product.model", Some(&mut out), None)
            .unwrap();
        assert!(!String::from_utf8_lossy(&out).trim().is_empty());
        let mut photo = Vec::new();
        device
            .pull("/sdcard/DCIM/Camera/my photo.jpg", &mut photo)
            .unwrap();
        assert_eq!(photo, b"hi\n");
    }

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

        let sums = sha256(&id, &["/sdcard/DCIM/Camera/my photo.jpg".into()]).unwrap();
        // "hi\n"
        assert_eq!(
            sums["/sdcard/DCIM/Camera/my photo.jpg"],
            "98ea6e4f216f2fb4b69fff9b3a44842c38686ca685f3f55dc48c5d3fb1107be4"
        );

        let tmp = tempfile::tempdir().unwrap();
        let folder = crate::target::Folder::open(tmp.path(), "P").unwrap();
        copies_twice(&id, &folder, &files);
        assert_eq!(
            std::fs::read(tmp.path().join("P/DCIM/Camera/my photo.jpg")).unwrap(),
            b"hi\n"
        );
    }

    /// Copies `files` to `target`; the second time nothing is new.
    fn copies_twice(id: &str, target: &dyn crate::target::Target, files: &[RemoteFile]) {
        let items = crate::plan::plan(target, STORAGE, files.to_vec()).unwrap();
        assert!(!items.is_empty());
        let pull = |path: &str, out: &mut dyn Write| pull(id, path, out);
        let never = std::sync::atomic::AtomicBool::new(false);
        let summary = crate::copy::run(&items, target, &pull, &never, &mut |_| {});
        assert!(summary.failed.is_empty(), "{:?}", summary.failed);
        assert_eq!(summary.copied, items.len());
        assert!(
            crate::plan::plan(target, STORAGE, files.to_vec())
                .unwrap()
                .is_empty()
        );
    }

    /// Against an Allod server too: `ALLOD_TEST_DAV="<url> <user> <app password> <folder>"`, and
    /// `ALLOD_TEST_DAV_KNOWN`: how many files the server should have already.
    #[test]
    #[ignore = "needs an emulator and an Allod server"]
    fn sends_an_emulator_to_a_server() {
        use crate::known::{Hashes, leave_out_known};
        let id = std::env::var("ALLOD_TEST_PHONE").expect("ALLOD_TEST_PHONE");
        assert!(id.starts_with("emulator-"));
        let dav = std::env::var("ALLOD_TEST_DAV").expect("ALLOD_TEST_DAV");
        let [url, user, password, folder] = dav.splitn(4, ' ').collect::<Vec<_>>()[..] else {
            panic!("ALLOD_TEST_DAV: <url> <user> <app password> <folder>");
        };
        let account = crate::dav::Account {
            url: crate::dav::dav_url(url),
            user: user.into(),
            password: password.into(),
        };
        let server = crate::dav::Server::open(&account, folder, "Emulator").unwrap();
        let files = list_files(&id, "/sdcard/DCIM").unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let never = std::sync::atomic::AtomicBool::new(false);
        let hash = |paths: &[String]| sha256(&id, paths);
        let to_send = || {
            let items = crate::plan::plan(&server, STORAGE, files.clone()).unwrap();
            let mut cache = Hashes::load(tmp.path());
            leave_out_known(
                items,
                &server,
                "E",
                &mut cache,
                &hash,
                &never,
                &mut |_, _| {},
            )
            .unwrap()
        };
        let (items, known) = to_send();
        if let Ok(n) = std::env::var("ALLOD_TEST_DAV_KNOWN") {
            assert_eq!(known, n.parse::<usize>().unwrap());
        }
        let pull = |path: &str, out: &mut dyn Write| pull(&id, path, out);
        let summary = crate::copy::run(&items, &server, &pull, &never, &mut |_| {});
        assert!(summary.failed.is_empty(), "{:?}", summary.failed);
        assert_eq!(summary.copied + summary.refused, items.len());
        assert!(to_send().0.is_empty());
    }

    #[test]
    fn tells_a_lost_phone_from_a_failed_file() {
        use std::io::{Error, ErrorKind};
        assert!(lost(&RustADBError::UsbError(rusb::Error::NoDevice)));
        assert!(lost(&RustADBError::IOError(Error::from(
            ErrorKind::ConnectionAborted
        ))));
        // The upload was refused, the disk is full, "Stop"; the phone can't read the file.
        for kind in [
            ErrorKind::BrokenPipe,
            ErrorKind::StorageFull,
            ErrorKind::Other,
        ] {
            assert!(!lost(&RustADBError::IOError(Error::from(kind))));
        }
        assert!(!lost(&RustADBError::ADBRequestFailed(
            "Permission denied".into()
        )));
    }

    #[test]
    fn quotes_for_the_shell() {
        assert_eq!(quote("/sdcard/DCIM"), "'/sdcard/DCIM'");
        assert_eq!(quote("Ben's"), "'Ben'\\''s'");
    }

    #[test]
    fn reads_sums() {
        let sums = parse_sums(&format!("{}  /sdcard/a b.jpg\r\nnope\n", "AB".repeat(32)));
        assert_eq!(sums.len(), 1);
        assert_eq!(sums["/sdcard/a b.jpg"], "ab".repeat(32));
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
