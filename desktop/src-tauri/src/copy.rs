//! Copies what the plan says from the phone: each file into a `.part` file first, renamed into
//! place once it is whole, with the phone's time, so a copy cut short leaves nothing that looks
//! done.

use std::fs::{self, File};
use std::io::{self, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;

use crate::plan::{Action, Item, time_of};

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub files: usize,
    pub files_total: usize,
    pub bytes: u64,
    pub bytes_total: u64,
    /// The phone's path of the file being copied.
    pub current: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub copied: usize,
    pub kept: usize,
    pub bytes: u64,
    pub cancelled: bool,
    /// The phone's folder on this computer.
    pub folder: Option<String>,
    /// Files that couldn't be copied, with why.
    pub failed: Vec<(String, String)>,
}

/// Counts what goes through it, and reports it now and then.
struct Counting<'a, W: Write> {
    inner: W,
    cancel: &'a AtomicBool,
    progress: &'a mut Progress,
    report: &'a mut dyn FnMut(&Progress),
    since: u64,
}

impl<W: Write> Write for Counting<'_, W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        // "Stop" ends a large file too, not only the next one.
        if self.cancel.load(Ordering::Relaxed) {
            // Not Interrupted: write_all tries that again.
            return Err(io::Error::other("stopped"));
        }
        let n = self.inner.write(buf)?;
        self.progress.bytes += n as u64;
        self.since += n as u64;
        if self.since >= 4 << 20 {
            self.since = 0;
            (self.report)(self.progress);
        }
        Ok(n)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

fn part_path(local: &Path) -> PathBuf {
    let name = local
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    local.with_file_name(format!(".{name}.part"))
}

/// Copies `items` with `pull(phone path, into)`, until done or `cancel` is set.
pub fn run(
    items: &[Item],
    pull: &dyn Fn(&str, &mut dyn Write) -> Result<(), String>,
    cancel: &AtomicBool,
    report: &mut dyn FnMut(&Progress),
) -> Summary {
    let mut progress = Progress {
        files_total: items.len(),
        bytes_total: items.iter().map(|i| i.remote.size).sum(),
        ..Progress::default()
    };
    let mut summary = Summary::default();
    for item in items {
        if cancel.load(Ordering::Relaxed) {
            summary.cancelled = true;
            break;
        }
        progress.current = Some(item.remote.path.clone());
        report(&progress);
        let before = progress.bytes;
        match copy_one(item, pull, cancel, &mut progress, report) {
            Ok(kept) => {
                summary.copied += 1;
                summary.kept += usize::from(kept);
                summary.bytes += item.remote.size;
            }
            Err(_) if cancel.load(Ordering::Relaxed) => {
                summary.cancelled = true;
                break;
            }
            Err(e) => summary.failed.push((item.remote.path.clone(), e)),
        }
        // Counted by what is planned, so the bar ends full also when a file was cut short.
        progress.bytes = before + item.remote.size;
        progress.files += 1;
    }
    progress.current = None;
    report(&progress);
    summary
}

fn copy_one(
    item: &Item,
    pull: &dyn Fn(&str, &mut dyn Write) -> Result<(), String>,
    cancel: &AtomicBool,
    progress: &mut Progress,
    report: &mut dyn FnMut(&Progress),
) -> Result<bool, String> {
    let dir = item.local.parent().ok_or("no folder")?;
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let part = part_path(&item.local);
    let result = (|| {
        let file = File::create(&part).map_err(|e| e.to_string())?;
        let mut out = Counting {
            inner: BufWriter::new(file),
            cancel,
            progress,
            report,
            since: 0,
        };
        pull(&item.remote.path, &mut out)?;
        let file = out.inner.into_inner().map_err(|e| e.error().to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
        let size = file.metadata().map_err(|e| e.to_string())?.len();
        if size != item.remote.size {
            return Err(format!(
                "{size} bytes came, the phone said {}",
                item.remote.size
            ));
        }
        file.set_modified(time_of(item.remote.mtime))
            .map_err(|e| e.to_string())
    })();
    if let Err(e) = result {
        let _ = fs::remove_file(&part);
        return Err(e);
    }
    let kept = if let Action::Changed { keep_as } = &item.action {
        fs::rename(&item.local, keep_as).map_err(|e| e.to_string())?;
        true
    } else {
        false
    };
    fs::rename(&part, &item.local).map_err(|e| e.to_string())?;
    Ok(kept)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plan::{RemoteFile, plan};

    #[test]
    fn copies_and_keeps_the_older_copy() {
        let tmp = tempfile::tempdir().unwrap();
        let db = tmp.path().join("WhatsApp/msgstore.db.crypt15");
        fs::create_dir_all(db.parent().unwrap()).unwrap();
        fs::write(&db, b"old").unwrap();
        let files = vec![
            RemoteFile {
                path: "/sdcard/WhatsApp/msgstore.db.crypt15".into(),
                size: 3,
                mtime: 1_766_275_200,
            },
            RemoteFile {
                path: "/sdcard/DCIM/a b.jpg".into(),
                size: 5,
                mtime: 1_766_275_200,
            },
        ];
        let items = plan(tmp.path(), "/sdcard", files);
        let pull = |path: &str, out: &mut dyn Write| -> Result<(), String> {
            let bytes: &[u8] = if path.ends_with("crypt15") {
                b"new"
            } else {
                b"photo"
            };
            out.write_all(bytes).map_err(|e| e.to_string())
        };
        let mut reports = 0;
        let summary = run(&items, &pull, &AtomicBool::new(false), &mut |_| {
            reports += 1
        });
        assert_eq!((summary.copied, summary.kept), (2, 1));
        assert!(summary.failed.is_empty());
        assert_eq!(fs::read(&db).unwrap(), b"new");
        assert_eq!(fs::read(tmp.path().join("DCIM/a b.jpg")).unwrap(), b"photo");
        assert!(reports >= 3);
        // Done again, nothing is new.
        let again = plan(
            tmp.path(),
            "/sdcard",
            items.iter().map(|i| i.remote.clone()).collect(),
        );
        assert!(again.is_empty());
    }

    #[test]
    fn stops_inside_a_file() {
        let tmp = tempfile::tempdir().unwrap();
        let items = plan(
            tmp.path(),
            "/sdcard",
            vec![RemoteFile {
                path: "/sdcard/big.mp4".into(),
                size: 10,
                mtime: 0,
            }],
        );
        let cancel = AtomicBool::new(false);
        let pull = |_: &str, out: &mut dyn Write| {
            out.write_all(b"abc").map_err(|e| e.to_string())?;
            cancel.store(true, Ordering::Relaxed);
            out.write_all(b"defghij").map_err(|e| e.to_string())
        };
        let summary = run(&items, &pull, &cancel, &mut |_| {});
        assert!(summary.cancelled);
        assert!(summary.failed.is_empty());
        assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 0);
    }

    #[test]
    fn a_short_file_leaves_nothing() {
        let tmp = tempfile::tempdir().unwrap();
        let items = plan(
            tmp.path(),
            "/sdcard",
            vec![RemoteFile {
                path: "/sdcard/a.jpg".into(),
                size: 10,
                mtime: 0,
            }],
        );
        let pull = |_: &str, out: &mut dyn Write| out.write_all(b"abc").map_err(|e| e.to_string());
        let summary = run(&items, &pull, &AtomicBool::new(false), &mut |_| {});
        assert_eq!(summary.failed.len(), 1);
        assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 0);
    }
}
