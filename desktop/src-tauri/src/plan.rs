//! What to copy: the phone's files against what is at the target. A file is new when there is
//! none by its name, the same when the size and the time match (to two seconds: FAT and exFAT
//! disks keep no finer times). Hidden files and folders (thumbnails, Android's trash) are left
//! out. A file that changed under the same name (WhatsApp's `msgstore.db.crypt15`) doesn't
//! replace the copy: the one before it is kept beside it, its date added to its name. Nothing is
//! deleted. See "Where it goes" in spec/desktop.md.

use std::collections::HashMap;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::target::{Entry, Target};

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
        keep_as: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Item {
    pub remote: RemoteFile,
    /// Below the phone's folder at the target, `/` between folders.
    pub rel: String,
    pub action: Action,
}

/// Where a file of the phone goes below the phone's folder: its path below `storage`, kept as
/// it is (with `windows`, without the characters Windows doesn't take in names). None for a
/// path outside it, a hidden one, or one that would leave the folder.
pub fn rel_path(storage: &str, remote: &str, windows: bool) -> Option<String> {
    let rest = remote.strip_prefix(storage)?.strip_prefix('/')?;
    let mut parts = Vec::new();
    for part in rest.split('/') {
        if part.is_empty() || part.starts_with('.') {
            return None;
        }
        let part = if windows {
            windows_name(part)
        } else {
            part.to_string()
        };
        if part == ".." {
            return None;
        }
        parts.push(part);
    }
    Some(parts.join("/"))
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
pub fn kept_name(rel: &str, mtime: i64, taken: impl Fn(&str) -> bool) -> String {
    let (dir, name) = rel.rsplit_once('/').map_or(("", rel), |(d, n)| (d, n));
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => (&name[..i], &name[i..]),
        _ => (name, ""),
    };
    let date = day(mtime);
    let mut n = 1;
    loop {
        let label = if n == 1 {
            date.clone()
        } else {
            format!("{date} {n}")
        };
        let candidate = format!("{stem} ({label}){ext}");
        if !taken(&candidate) {
            return if dir.is_empty() {
                candidate
            } else {
                format!("{dir}/{candidate}")
            };
        }
        n += 1;
    }
}

/// What to copy of `files` to `target`: each folder there is looked at once.
pub fn plan(
    target: &dyn Target,
    storage: &str,
    files: Vec<RemoteFile>,
) -> Result<Vec<Item>, String> {
    let mut there: HashMap<String, HashMap<String, Entry>> = HashMap::new();
    let mut items = Vec::new();
    for remote in files {
        let Some(rel) = rel_path(storage, &remote.path, target.windows_names()) else {
            continue;
        };
        let (dir, name) = rel.rsplit_once('/').unwrap_or(("", &rel));
        if !there.contains_key(dir) {
            there.insert(dir.to_string(), target.files(dir)?);
        }
        let files = &there[dir];
        let action = match files.get(name) {
            None => Action::New,
            Some(e) if e.size == remote.size && (e.mtime - remote.mtime).abs() <= 2 => continue,
            Some(e) => Action::Changed {
                keep_as: kept_name(&rel, e.mtime, |n| files.contains_key(n)),
            },
        };
        items.push(Item {
            remote,
            rel,
            action,
        });
    }
    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::target::Folder;
    use std::fs::{self, File};
    use std::path::Path;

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
        let rel = |p| rel_path("/sdcard", p, false);
        assert_eq!(
            rel("/sdcard/DCIM/Camera/a.jpg").as_deref(),
            Some("DCIM/Camera/a.jpg")
        );
        assert_eq!(rel("/sdcard/../etc/x"), None);
        assert_eq!(rel("/data/x"), None);
        assert_eq!(rel("/sdcard/"), None);
        assert_eq!(rel("/sdcard/DCIM/.thumbnails/1.jpg"), None);
        assert_eq!(rel("/sdcard/DCIM/.trashed-1-a.jpg"), None);
        assert_eq!(rel_path("/sdcard", "/sdcardx/a.jpg", false), None);
        assert_eq!(
            rel_path("/sdcard", "/sdcard/a:b/c?.jpg", true).as_deref(),
            Some("a_b/c_.jpg")
        );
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
        // A disk that keeps times to two seconds (FAT, exFAT).
        put(&tmp.path().join("Pixel/DCIM/a.jpg"), b"abc", 1_002);
        let target = Folder::open(tmp.path(), "Pixel").unwrap();
        let items = plan(
            &target,
            "/sdcard",
            vec![
                file("/sdcard/DCIM/a.jpg", 3, 1_000),
                file("/sdcard/DCIM/b.jpg", 5, 2_000),
            ],
        )
        .unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].rel, "DCIM/b.jpg");
        assert_eq!(items[0].action, Action::New);
    }

    #[test]
    fn keeps_the_copy_of_a_changed_file() {
        let tmp = tempfile::tempdir().unwrap();
        put(
            &tmp.path().join("P/Databases/msgstore.db.crypt15"),
            b"old",
            1_766_188_800, // 2025-12-20
        );
        let target = Folder::open(tmp.path(), "P").unwrap();
        let items = plan(
            &target,
            "/sdcard",
            vec![file(
                "/sdcard/Databases/msgstore.db.crypt15",
                9,
                1_766_275_200,
            )],
        )
        .unwrap();
        assert_eq!(
            items[0].action,
            Action::Changed {
                keep_as: "Databases/msgstore.db (2025-12-20).crypt15".into()
            }
        );
        assert_eq!(
            kept_name("Databases/msgstore.db.crypt15", 1_766_188_800, |n| {
                n == "msgstore.db (2025-12-20).crypt15"
            }),
            "Databases/msgstore.db (2025-12-20 2).crypt15"
        );
    }
}
