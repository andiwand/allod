//! What to copy: the phone's files against the copy on this computer. A file is new when the
//! copy has none by its name, the same when the size and the time match (to two seconds: FAT
//! and exFAT disks keep no finer times). Hidden files and folders (thumbnails, Android's trash)
//! are left out. A file that changed
//! under the same name (WhatsApp's `msgstore.db.crypt15`) doesn't replace the copy: the one
//! before it is kept beside it, its date added to its name. Nothing is deleted. See "Where it
//! goes" in spec/desktop.md.

use std::path::{Component, Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteFile {
    pub path: String,
    pub size: u64,
    /// Seconds since 1970.
    pub mtime: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Action {
    New,
    /// The copy there is older: moved to `keep_as` first.
    Changed {
        keep_as: PathBuf,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Item {
    pub remote: RemoteFile,
    pub local: PathBuf,
    pub action: Action,
}

/// Where a file of the phone goes below the phone's folder: its path below `storage`, kept as
/// it is (on Windows without the characters it doesn't take in names). None for a path outside
/// it, a hidden one, or one that would leave the folder.
pub fn local_path(phone_dir: &Path, storage: &str, remote: &str) -> Option<PathBuf> {
    let rest = remote.strip_prefix(storage)?.strip_prefix('/')?;
    let mut out = phone_dir.to_path_buf();
    for part in rest.split('/') {
        if part.is_empty() || part.starts_with('.') {
            return None;
        }
        let part = if cfg!(windows) {
            windows_name(part)
        } else {
            part.to_string()
        };
        if !matches!(
            Path::new(&part).components().next(),
            Some(Component::Normal(_))
        ) {
            return None;
        }
        out.push(part);
    }
    Some(out)
}

/// A name Windows takes: `: * ? " < > | \\` as `_`, no dot or space at the end.
fn windows_name(name: &str) -> String {
    let clean: String = name
        .chars()
        .map(|c| {
            if ":*?\"<>|\\".contains(c) || c.is_control() {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = clean.trim_end_matches(['.', ' ']);
    if trimmed.is_empty() {
        "_".into()
    } else {
        trimmed.into()
    }
}

pub fn time_of(mtime: i64) -> SystemTime {
    if mtime >= 0 {
        UNIX_EPOCH + Duration::from_secs(mtime.unsigned_abs())
    } else {
        UNIX_EPOCH - Duration::from_secs(mtime.unsigned_abs())
    }
}

fn seconds(t: SystemTime) -> i64 {
    match t.duration_since(UNIX_EPOCH) {
        Ok(d) => i64::try_from(d.as_secs()).unwrap_or(i64::MAX),
        Err(e) => -i64::try_from(e.duration().as_secs()).unwrap_or(i64::MAX),
    }
}

/// The day (UTC) of a time, as `2026-12-21`.
pub fn day(mtime: i64) -> String {
    // Howard Hinnant's days-to-civil.
    let z = mtime.div_euclid(86_400) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}")
}

/// The name an older copy is kept under: its date before the last extension
/// (`msgstore.db (2026-12-20).crypt15`), and a number if that is taken too.
pub fn kept_name(local: &Path, mtime: i64) -> PathBuf {
    let name = local
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => (&name[..i], &name[i..]),
        _ => (name.as_str(), ""),
    };
    let date = day(mtime);
    let mut n = 1;
    loop {
        let label = if n == 1 {
            date.clone()
        } else {
            format!("{date} {n}")
        };
        let candidate = local.with_file_name(format!("{stem} ({label}){ext}"));
        if !candidate.exists() {
            return candidate;
        }
        n += 1;
    }
}

/// What to copy of `files` into `phone_dir`.
pub fn plan(phone_dir: &Path, storage: &str, files: Vec<RemoteFile>) -> Vec<Item> {
    files
        .into_iter()
        .filter_map(|remote| {
            let local = local_path(phone_dir, storage, &remote.path)?;
            let action = match std::fs::metadata(&local) {
                Err(_) => Action::New,
                Ok(m) => {
                    let mtime = m.modified().map(seconds).unwrap_or(0);
                    if m.len() == remote.size && (mtime - remote.mtime).abs() <= 2 {
                        return None;
                    }
                    Action::Changed {
                        keep_as: kept_name(&local, mtime),
                    }
                }
            };
            Some(Item {
                remote,
                local,
                action,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{self, File};

    fn file(path: &str, size: u64, mtime: i64) -> RemoteFile {
        RemoteFile {
            path: path.into(),
            size,
            mtime,
        }
    }

    fn put(path: &Path, bytes: &[u8], mtime: i64) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
        File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(time_of(mtime))
            .unwrap();
    }

    #[test]
    fn keeps_the_phones_paths() {
        let dir = Path::new("/backup/Pixel");
        assert_eq!(
            local_path(dir, "/sdcard", "/sdcard/DCIM/Camera/a.jpg"),
            Some(PathBuf::from("/backup/Pixel/DCIM/Camera/a.jpg"))
        );
        assert_eq!(local_path(dir, "/sdcard", "/sdcard/../etc/x"), None);
        assert_eq!(local_path(dir, "/sdcard", "/data/x"), None);
        assert_eq!(local_path(dir, "/sdcard", "/sdcard/"), None);
        assert_eq!(
            local_path(dir, "/sdcard", "/sdcard/DCIM/.thumbnails/1.jpg"),
            None
        );
        assert_eq!(
            local_path(dir, "/sdcard", "/sdcard/DCIM/.trashed-1-a.jpg"),
            None
        );
        assert_eq!(local_path(dir, "/sdcardx/a.jpg", "/sdcardx/a.jpg"), None);
        assert_eq!(windows_name("a:b?.jpg. "), "a_b_.jpg");
    }

    #[test]
    fn tells_days() {
        assert_eq!(day(0), "1970-01-01");
        assert_eq!(day(1_766_275_200), "2025-12-21");
        assert_eq!(day(1_709_164_800), "2024-02-29");
        assert_eq!(day(-1), "1969-12-31");
    }

    #[test]
    fn copies_only_what_is_new() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("Pixel");
        // A disk that keeps times to two seconds (FAT, exFAT).
        put(&dir.join("DCIM/a.jpg"), b"abc", 1_002);
        let items = plan(
            &dir,
            "/sdcard",
            vec![
                file("/sdcard/DCIM/a.jpg", 3, 1_000),
                file("/sdcard/DCIM/b.jpg", 5, 2_000),
            ],
        );
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].local, dir.join("DCIM/b.jpg"));
        assert_eq!(items[0].action, Action::New);
    }

    #[test]
    fn keeps_the_copy_of_a_changed_file() {
        let tmp = tempfile::tempdir().unwrap();
        let db = tmp.path().join("Databases/msgstore.db.crypt15");
        put(&db, b"old", 1_766_188_800); // 2025-12-20
        let items = plan(
            tmp.path(),
            "/sdcard",
            vec![file(
                "/sdcard/Databases/msgstore.db.crypt15",
                9,
                1_766_275_200,
            )],
        );
        let kept = tmp
            .path()
            .join("Databases/msgstore.db (2025-12-20).crypt15");
        assert_eq!(
            items[0].action,
            Action::Changed {
                keep_as: kept.clone()
            }
        );
        put(&kept, b"older", 0);
        assert_eq!(
            kept_name(&db, 1_766_188_800),
            tmp.path()
                .join("Databases/msgstore.db (2025-12-20 2).crypt15")
        );
    }
}
