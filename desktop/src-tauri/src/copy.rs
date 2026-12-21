//! Copies what the plan says from the phone to the target, counting as it goes; "Stop" ends it,
//! also inside a file.

use std::io::{self, Write};
use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;

use crate::plan::{Action, Item};
use crate::target::{Put, Target};

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    /// "listing", "hashing" (asking the server what it has) or "copying".
    pub stage: &'static str,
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
    /// Left out: the server has them already (a Photos library, by their hash).
    pub known: usize,
    /// Not taken by the target (Photos' upload takes photos and videos only).
    pub refused: usize,
    pub cancelled: bool,
    /// The phone's folder on this computer.
    pub folder: Option<String>,
    /// Files that couldn't be copied, with why.
    pub failed: Vec<(String, String)>,
}

/// Counts what goes through it, and reports it now and then.
struct Counting<'a, W: Write + ?Sized> {
    inner: &'a mut W,
    cancel: &'a AtomicBool,
    progress: &'a mut Progress,
    report: &'a mut dyn FnMut(&Progress),
    since: u64,
}

impl<W: Write + ?Sized> Write for Counting<'_, W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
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

/// Copies `items` with `pull(phone path, into)`, until done or `cancel` is set.
pub fn run(
    items: &[Item],
    target: &dyn Target,
    pull: &dyn Fn(&str, &mut dyn Write) -> Result<(), String>,
    cancel: &AtomicBool,
    report: &mut dyn FnMut(&Progress),
) -> Summary {
    let mut progress = Progress {
        stage: "copying",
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
        let keep_as = match &item.action {
            Action::Changed { keep_as } => Some(keep_as.as_str()),
            Action::New => None,
        };
        let put = target.put(&item.rel, &item.remote, keep_as, &mut |out| {
            let mut counting = Counting {
                inner: out,
                cancel,
                progress: &mut progress,
                report: &mut *report,
                since: 0,
            };
            pull(&item.remote.path, &mut counting)
        });
        match put {
            Ok(Put::Done) => {
                summary.copied += 1;
                summary.kept += usize::from(keep_as.is_some());
                summary.bytes += item.remote.size;
            }
            Ok(Put::Refused) => summary.refused += 1,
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plan::{RemoteFile, plan};
    use crate::target::Folder;
    use std::fs;

    fn remote(path: &str, size: u64) -> RemoteFile {
        RemoteFile {
            path: path.into(),
            size,
            mtime: 1_766_275_200,
        }
    }

    #[test]
    fn copies_and_keeps_the_older_copy() {
        let tmp = tempfile::tempdir().unwrap();
        let db = tmp.path().join("P/WhatsApp/msgstore.db.crypt15");
        fs::create_dir_all(db.parent().unwrap()).unwrap();
        fs::write(&db, b"old").unwrap();
        let target = Folder::open(tmp.path(), "P").unwrap();
        let files = vec![
            remote("/sdcard/WhatsApp/msgstore.db.crypt15", 3),
            remote("/sdcard/DCIM/a b.jpg", 5),
        ];
        let items = plan(&target, "/sdcard", files).unwrap();
        let pull = |path: &str, out: &mut dyn Write| -> Result<(), String> {
            let bytes: &[u8] = if path.ends_with("crypt15") {
                b"new"
            } else {
                b"photo"
            };
            out.write_all(bytes).map_err(|e| e.to_string())
        };
        let mut reports = 0;
        let summary = run(&items, &target, &pull, &AtomicBool::new(false), &mut |_| {
            reports += 1
        });
        assert_eq!((summary.copied, summary.kept), (2, 1));
        assert!(summary.failed.is_empty());
        assert_eq!(fs::read(&db).unwrap(), b"new");
        assert_eq!(
            fs::read(tmp.path().join("P/DCIM/a b.jpg")).unwrap(),
            b"photo"
        );
        assert!(reports >= 3);
        // Done again, nothing is new.
        let again = plan(
            &target,
            "/sdcard",
            items.iter().map(|i| i.remote.clone()).collect(),
        )
        .unwrap();
        assert!(again.is_empty());
    }

    #[test]
    fn stops_inside_a_file() {
        let tmp = tempfile::tempdir().unwrap();
        let target = Folder::open(tmp.path(), "P").unwrap();
        let items = plan(&target, "/sdcard", vec![remote("/sdcard/big.mp4", 10)]).unwrap();
        let cancel = AtomicBool::new(false);
        let pull = |_: &str, out: &mut dyn Write| {
            out.write_all(b"abc").map_err(|e| e.to_string())?;
            cancel.store(true, Ordering::Relaxed);
            out.write_all(b"defghij").map_err(|e| e.to_string())
        };
        let summary = run(&items, &target, &pull, &cancel, &mut |_| {});
        assert!(summary.cancelled);
        assert!(summary.failed.is_empty());
        assert_eq!(fs::read_dir(tmp.path().join("P")).unwrap().count(), 0);
    }

    #[test]
    fn a_short_file_leaves_nothing() {
        let tmp = tempfile::tempdir().unwrap();
        let target = Folder::open(tmp.path(), "P").unwrap();
        let items = plan(&target, "/sdcard", vec![remote("/sdcard/a.jpg", 10)]).unwrap();
        let pull = |_: &str, out: &mut dyn Write| out.write_all(b"abc").map_err(|e| e.to_string());
        let summary = run(&items, &target, &pull, &AtomicBool::new(false), &mut |_| {});
        assert_eq!(summary.failed.len(), 1);
        assert_eq!(fs::read_dir(tmp.path().join("P")).unwrap().count(), 0);
    }
}
