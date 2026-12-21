//! Allod's phone backup: the commands the guides use. See spec/desktop.md.

mod android;
mod copy;
mod plan;

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use tauri::ipc::Channel;
use tauri::{Manager, State};

use crate::copy::{Progress, Summary};
use crate::plan::RemoteFile;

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

/// Copies what is new below `paths` on the phone into `target`/`phone`/.
#[tauri::command]
async fn backup(
    id: String,
    paths: Vec<String>,
    target: String,
    phone: String,
    copying: State<'_, Copying>,
    on_progress: Channel<Progress>,
) -> Result<Summary, String> {
    copying.cancel.store(false, Ordering::Relaxed);
    let target = PathBuf::from(target);
    // A disk that isn't connected: its path is not made anew.
    if !target.is_dir() {
        return Err(format!(
            "The folder {} isn't there (a disk not connected?). Choose another.",
            target.display()
        ));
    }
    let phone_dir = target.join(folder_name(&phone));
    let folder = phone_dir.to_string_lossy().into_owned();
    let lister = id.clone();
    let items = blocking(move || {
        let mut files = Vec::new();
        for path in &paths {
            files.extend(android::list_files(&lister, path)?);
        }
        Ok(plan::plan(&phone_dir, android::STORAGE, files))
    })
    .await?;
    let cancel = copying.cancel.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let pull = |path: &str, out: &mut dyn std::io::Write| android::pull(&id, path, out);
        let mut summary = copy::run(&items, &pull, &cancel, &mut |p| {
            let _ = on_progress.send(p.clone());
        });
        summary.folder = Some(folder);
        summary
    })
    .await
    .map_err(|e| e.to_string())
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
                android::set_key_dir(dir);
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
            cancel_backup
        ])
        .run(tauri::generate_context!())
        .expect("the app failed to start");
}

#[cfg(test)]
mod tests {
    use super::folder_name;

    #[test]
    fn names_folders() {
        assert_eq!(folder_name("Pixel 9 Pro"), "Pixel 9 Pro");
        assert_eq!(folder_name("a/b:c"), "a-b-c");
        assert_eq!(folder_name(" .. "), "Phone");
    }
}
