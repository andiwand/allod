//! Allod's phone backup: the commands the guides use. See spec/desktop.md.

mod android;
mod copy;
mod dav;
mod known;
mod plan;
mod target;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{Manager, State};

use crate::copy::{Progress, Summary};
use crate::dav::{Account, Keep, Server};
use crate::plan::RemoteFile;
use crate::target::{Folder, Target};

/// The app's own folder: the server signed in to, the hashes worked out.
static DATA: OnceLock<PathBuf> = OnceLock::new();

fn data_dir() -> Result<&'static Path, String> {
    DATA.get()
        .map(PathBuf::as_path)
        .ok_or_else(|| "the app has no folder of its own".into())
}

/// The server connected to, read once: each look into the keychain may ask the user for their
/// password. Locked while reading, so two commands at once ask once.
#[derive(Default)]
struct Connected(Mutex<Option<(Account, Keep)>>);

static CONNECTED: LazyLock<Connected> = LazyLock::new(Connected::default);

impl Connected {
    fn get(
        &self,
        load: impl FnOnce() -> Option<(Account, Keep)>,
    ) -> Result<Option<(Account, Keep)>, String> {
        let mut kept = self.0.lock().map_err(|e| e.to_string())?;
        if kept.is_none() {
            *kept = load();
        }
        Ok(kept.clone())
    }

    fn set(&self, account: Option<(Account, Keep)>) -> Result<(), String> {
        *self.0.lock().map_err(|e| e.to_string())? = account;
        Ok(())
    }
}

fn account() -> Result<Option<(Account, Keep)>, String> {
    let dir = data_dir()?;
    CONNECTED.get(|| Account::load(dir))
}

/// Set by "Stop" in the window; the copy stops, also inside a file.
#[derive(Default)]
struct Copying {
    cancel: Arc<AtomicBool>,
}

/// Runs blocking work (the adb protocol, files) off the main thread.
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn phones() -> Result<Vec<android::Phone>, String> {
    blocking(android::phones).await
}

#[tauri::command]
async fn phone_stat(id: String, path: String) -> Result<Option<RemoteFile>, String> {
    blocking(move || android::stat(&id, &path)).await
}

#[tauri::command]
async fn phone_find_dir(id: String, name: String) -> Result<Option<String>, String> {
    blocking(move || android::find_dir(&id, &name)).await
}

#[tauri::command]
async fn phone_open_app(id: String, package: String) -> Result<(), String> {
    blocking(move || android::open_app(&id, &package)).await
}

/// A phone's name as a folder name: without what file systems don't take.
fn folder_name(name: &str) -> String {
    let clean: String = name
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '-',
            c if c.is_control() => '-',
            c => c,
        })
        .collect();
    let clean = clean.trim().trim_matches('.').trim();
    if clean.is_empty() {
        "Phone".into()
    } else {
        clean.into()
    }
}

/// Where the copy goes, as the window says: a folder here, or one on the server.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Where {
    Folder(String),
    Server(String),
}

/// The server signed in to, as the window shows it.
#[derive(Debug, Serialize)]
struct ServerInfo {
    url: String,
    user: String,
    keep: Keep,
}

impl From<(Account, Keep)> for ServerInfo {
    fn from((a, keep): (Account, Keep)) -> Self {
        Self {
            url: a.url,
            user: a.user,
            keep,
        }
    }
}

#[tauri::command]
async fn server_account() -> Result<Option<ServerInfo>, String> {
    // The keychain may ask the user first: not on the main thread, the window would hang.
    blocking(|| Ok(account()?.map(ServerInfo::from))).await
}

/// Asks the server to connect this app: the page to allow it on, and the code it shows.
#[tauri::command]
async fn server_connect(url: String) -> Result<dav::Asked, String> {
    blocking(move || dav::connect(&url)).await
}

/// Whether the user allowed it yet: `waiting`, `denied` or `connected` (then kept as chosen).
#[tauri::command]
async fn server_connect_answer(
    url: String,
    secret: String,
    keep: Keep,
) -> Result<&'static str, String> {
    blocking(move || {
        Ok(match dav::answer_of(&url, &secret)? {
            dav::Answer::Waiting => "waiting",
            dav::Answer::Denied => "denied",
            dav::Answer::Approved(account) => {
                let keep = account.save(data_dir()?, keep)?;
                CONNECTED.set(Some((account, keep)))?;
                "connected"
            }
        })
    })
    .await
}

#[tauri::command]
async fn server_sign_out() -> Result<(), String> {
    blocking(|| {
        CONNECTED.set(None)?;
        Account::forget(data_dir()?)
    })
    .await
}

/// Keeps the password somewhere else from now on.
#[tauri::command]
async fn server_keep(keep: Keep) -> Result<ServerInfo, String> {
    blocking(move || {
        let (account, _) = account()?.ok_or("Sign in to the server first.")?;
        let keep = account.save(data_dir()?, keep)?;
        CONNECTED.set(Some((account.clone(), keep)))?;
        Ok((account, keep).into())
    })
    .await
}

/// The folders in a folder on the server (`/` for its places).
#[tauri::command]
async fn server_folders(path: String) -> Result<Vec<String>, String> {
    blocking(move || {
        let (account, _) = account()?.ok_or("Sign in to the server first.")?;
        Server::new(&account).folders(&path)
    })
    .await
}

/// Copies what is new below `paths` on the phone into the phone's folder at `target`.
#[tauri::command]
async fn backup(
    id: String,
    paths: Vec<String>,
    target: Where,
    phone: String,
    copying: State<'_, Copying>,
    on_progress: Channel<Progress>,
) -> Result<Summary, String> {
    copying.cancel.store(false, Ordering::Relaxed);
    let cancel = copying.cancel.clone();
    blocking(move || {
        let name = folder_name(&phone);
        let target: Box<dyn Target> = match target {
            Where::Folder(dir) => Box::new(Folder::open(Path::new(&dir), &name)?),
            Where::Server(dir) => {
                let (account, _) = account()?.ok_or("Sign in to the server first.")?;
                Box::new(Server::open(&account, &dir, &name)?)
            }
        };
        let send = |p: Progress| {
            let _ = on_progress.send(p);
        };
        send(Progress {
            stage: "listing",
            ..Progress::default()
        });
        let mut files = Vec::new();
        for path in &paths {
            files.extend(android::list_files(&id, path)?);
        }
        let items = plan::plan(&*target, android::STORAGE, files)?;
        let mut cache = known::Hashes::load(data_dir()?);
        let hash = |paths: &[String]| android::sha256(&id, paths);
        let (items, known) = known::leave_out_known(
            items,
            &*target,
            &name,
            &mut cache,
            &hash,
            &cancel,
            &mut |files, files_total| {
                send(Progress {
                    stage: "hashing",
                    files,
                    files_total,
                    ..Progress::default()
                })
            },
        )?;
        let pull = |path: &str, out: &mut dyn std::io::Write| android::pull(&id, path, out);
        let mut summary = copy::run(&items, &*target, &pull, &cancel, &mut |p| send(p.clone()));
        summary.known = known;
        summary.folder = target.local_folder();
        Ok(summary)
    })
    .await
}

#[tauri::command]
fn cancel_backup(copying: State<'_, Copying>) {
    copying.cancel.store(true, Ordering::Relaxed);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            // The key phones are signed in to with, when the Android SDK has none.
            if let Ok(dir) = app.path().app_data_dir() {
                android::set_key_dir(dir.clone());
                let _ = DATA.set(dir);
            }
            Ok(())
        })
        .manage(Copying::default())
        .invoke_handler(tauri::generate_handler![
            phones,
            phone_stat,
            phone_find_dir,
            phone_open_app,
            backup,
            cancel_backup,
            server_account,
            server_connect,
            server_connect_answer,
            server_sign_out,
            server_keep,
            server_folders
        ])
        .run(tauri::generate_context!())
        .expect("the app failed to start");
}

#[cfg(test)]
mod tests {
    use super::{Account, Connected, Keep, folder_name};

    #[test]
    fn looks_into_the_keychain_once() {
        let account = Account {
            url: "https://h/dav".into(),
            user: "a".into(),
            password: "b".into(),
        };
        let connected = Connected::default();
        assert!(connected.get(|| None).unwrap().is_none());
        assert!(
            connected
                .get(|| Some((account, Keep::Keychain)))
                .unwrap()
                .is_some()
        );
        let again = connected.get(|| panic!("asked again")).unwrap();
        assert_eq!(again.unwrap().0.user, "a");
        connected.set(None).unwrap();
        assert!(connected.get(|| None).unwrap().is_none());
    }

    #[test]
    fn names_folders() {
        assert_eq!(folder_name("Pixel 9 Pro"), "Pixel 9 Pro");
        assert_eq!(folder_name("a/b:c"), "a-b-c");
        assert_eq!(folder_name(" .. "), "Phone");
    }
}
