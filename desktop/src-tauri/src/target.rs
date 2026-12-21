//! Where the copy goes: a folder on this computer, or one on an Allod server (`dav.rs`). Paths
//! are below the phone's own folder there, separated by `/`. See "Where it goes" in
//! spec/desktop.md.

use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::plan::{RemoteFile, time_of};

/// A file that is there: its size and time (seconds since 1970).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Entry {
    pub size: u64,
    pub mtime: i64,
}

/// What became of a file sent.
#[derive(Debug, PartialEq, Eq)]
pub enum Put {
    Done,
    /// Not taken there: Photos' upload takes photos and videos only.
    Refused,
}

/// Writes the file's bytes (from the phone) into what it is given.
pub type Fill<'a> = dyn FnMut(&mut dyn Write) -> Result<(), String> + 'a;

pub trait Target: Sync {
    /// The files in a folder (`""` for the phone's own), by name; none when it isn't there.
    fn files(&self, dir: &str) -> Result<HashMap<String, Entry>, String>;

    /// Puts `rel`, filled by `fill`, whole or not at all, with the phone's time. The one there
    /// before moves to `keep_as` first.
    fn put(
        &self,
        rel: &str,
        file: &RemoteFile,
        keep_as: Option<&str>,
        fill: &mut Fill,
    ) -> Result<Put, String>;

    /// Which of these SHA-256 the place has (a Photos library knows); None when it can't tell.
    fn known(&self, _hashes: &[String]) -> Result<Option<HashSet<String>>, String> {
        Ok(None)
    }

    /// Whether names lose the characters Windows doesn't take.
    fn windows_names(&self) -> bool {
        false
    }

    /// The phone's folder on this computer, to show it.
    fn local_folder(&self) -> Option<String> {
        None
    }
}

/// A folder on this computer.
pub struct Folder {
    root: PathBuf,
}

impl Folder {
    /// The phone's folder `phone` in `target`, which must be there (a disk not connected isn't
    /// made anew).
    pub fn open(target: &Path, phone: &str) -> Result<Self, String> {
        if !target.is_dir() {
            return Err(format!(
                "The folder {} isn't there (a disk not connected?). Choose another.",
                target.display()
            ));
        }
        Ok(Self {
            root: target.join(phone),
        })
    }

    fn path(&self, rel: &str) -> PathBuf {
        rel.split('/')
            .filter(|s| !s.is_empty())
            .fold(self.root.clone(), |p, s| p.join(s))
    }
}

fn seconds(t: SystemTime) -> i64 {
    match t.duration_since(UNIX_EPOCH) {
        Ok(d) => i64::try_from(d.as_secs()).unwrap_or(i64::MAX),
        Err(e) => -i64::try_from(e.duration().as_secs()).unwrap_or(i64::MAX),
    }
}

fn part_path(local: &Path) -> PathBuf {
    let name = local
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    local.with_file_name(format!(".{name}.part"))
}

impl Target for Folder {
    fn files(&self, dir: &str) -> Result<HashMap<String, Entry>, String> {
        let entries = match fs::read_dir(self.path(dir)) {
            Ok(e) => e,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(HashMap::new()),
            Err(e) => return Err(e.to_string()),
        };
        let mut out = HashMap::new();
        for entry in entries.flatten() {
            let Ok(m) = entry.metadata() else { continue };
            if m.is_file() {
                let mtime = m.modified().map(seconds).unwrap_or(0);
                out.insert(
                    entry.file_name().to_string_lossy().into_owned(),
                    Entry {
                        size: m.len(),
                        mtime,
                    },
                );
            }
        }
        Ok(out)
    }

    /// Into a `.part` file first, renamed into place once it is whole, so a copy cut short
    /// leaves nothing that looks done.
    fn put(
        &self,
        rel: &str,
        file: &RemoteFile,
        keep_as: Option<&str>,
        fill: &mut Fill,
    ) -> Result<Put, String> {
        let local = self.path(rel);
        let dir = local.parent().ok_or("no folder")?;
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        let part = part_path(&local);
        let result = (|| {
            let mut out = BufWriter::new(File::create(&part).map_err(|e| e.to_string())?);
            fill(&mut out)?;
            let done = out.into_inner().map_err(|e| e.error().to_string())?;
            done.sync_all().map_err(|e| e.to_string())?;
            let size = done.metadata().map_err(|e| e.to_string())?.len();
            if size != file.size {
                return Err(format!("{size} bytes came, the phone said {}", file.size));
            }
            done.set_modified(time_of(file.mtime))
                .map_err(|e| e.to_string())
        })();
        if let Err(e) = result {
            let _ = fs::remove_file(&part);
            return Err(e);
        }
        if let Some(keep_as) = keep_as {
            fs::rename(&local, self.path(keep_as)).map_err(|e| e.to_string())?;
        }
        fs::rename(&part, &local).map_err(|e| e.to_string())?;
        Ok(Put::Done)
    }

    fn windows_names(&self) -> bool {
        cfg!(windows)
    }

    fn local_folder(&self) -> Option<String> {
        Some(self.root.to_string_lossy().into_owned())
    }
}
