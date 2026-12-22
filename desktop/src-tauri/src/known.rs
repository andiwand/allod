//! Files the server has already, wherever it keeps them: a Photos library knows a photo by the
//! SHA-256 of its bytes, also once it was renamed and filed by date. The phone works out the
//! hashes itself (nothing is sent for that); they are kept here by phone, path, size and time,
//! so a next run asks the phone only about what is new. See "Where it goes" in spec/desktop.md.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use crate::plan::{Action, Item, RemoteFile};
use crate::target::Target;

/// Hashes worked out before: a cache, made anew when lost.
pub struct Hashes {
    path: PathBuf,
    map: HashMap<String, String>,
}

impl Hashes {
    pub fn load(dir: &Path) -> Self {
        let path = dir.join("hashes.json");
        let map = std::fs::read_to_string(&path)
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default();
        Self { path, map }
    }

    pub fn save(&self) {
        if let Ok(text) = serde_json::to_string(&self.map) {
            let _ = std::fs::write(&self.path, text);
        }
    }

    fn key(phone: &str, f: &RemoteFile) -> String {
        format!("{phone}\n{}\n{}\n{}", f.path, f.size, f.mtime)
    }
}

/// Works out the SHA-256 of files on the phone: by path.
pub type Hasher<'a> = dyn Fn(&[String]) -> Result<HashMap<String, String>, String> + 'a;

/// How many paths go in one command to the phone: commands are kept short.
const COMMAND: usize = 8_000;
/// How many bytes the phone hashes in one command: "Stop" waits for it.
const BYTES: u64 = 2 << 30;
/// How many hashes go in one question to the server.
const QUESTION: usize = 5_000;

/// Leaves out the new files the target has already. Answers what is left, and how many were
/// left out. When the target can't tell, everything stays.
pub fn leave_out_known(
    items: Vec<Item>,
    target: &dyn Target,
    phone: &str,
    cache: &mut Hashes,
    hash: &Hasher,
    cancel: &AtomicBool,
    report: &mut dyn FnMut(usize, usize),
) -> Result<(Vec<Item>, usize), String> {
    if target.known(&[])?.is_none() {
        return Ok((items, 0));
    }
    let new: Vec<&RemoteFile> = items
        .iter()
        .filter(|i| i.action == Action::New)
        .map(|i| &i.remote)
        .collect();
    let missing: Vec<&RemoteFile> = new
        .iter()
        .filter(|f| !cache.map.contains_key(&Hashes::key(phone, f)))
        .copied()
        .collect();
    let mut done = 0;
    let mut batch: Vec<&RemoteFile> = Vec::new();
    let mut length = 0;
    let mut bytes = 0;
    for (i, f) in missing.iter().enumerate() {
        batch.push(f);
        length += f.path.len() + 3;
        bytes += f.size;
        if length < COMMAND && bytes < BYTES && i + 1 < missing.len() {
            continue;
        }
        if cancel.load(Ordering::Relaxed) {
            break;
        }
        let paths: Vec<String> = batch.iter().map(|f| f.path.clone()).collect();
        // Those worked out so far are kept when the phone is unplugged: they take a while.
        let sums = hash(&paths).inspect_err(|_| cache.save())?;
        for f in &batch {
            if let Some(sum) = sums.get(&f.path) {
                cache.map.insert(Hashes::key(phone, f), sum.clone());
            }
        }
        done += batch.len();
        report(done, missing.len());
        batch.clear();
        length = 0;
        bytes = 0;
    }
    cache.save();
    let mut known = HashSet::new();
    let asked: Vec<String> = new
        .iter()
        .filter_map(|f| cache.map.get(&Hashes::key(phone, f)).cloned())
        .collect();
    for chunk in asked.chunks(QUESTION) {
        known.extend(target.known(chunk)?.unwrap_or_default());
    }
    let before = items.len();
    let left: Vec<Item> = items
        .into_iter()
        .filter(|i| {
            i.action != Action::New
                || cache
                    .map
                    .get(&Hashes::key(phone, &i.remote))
                    .is_none_or(|h| !known.contains(h))
        })
        .collect();
    let out = before - left.len();
    Ok((left, out))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::target::{Entry, Fill, Put};
    use std::cell::Cell;

    struct Library(HashSet<String>);

    impl Target for Library {
        fn files(&self, _: &str) -> Result<HashMap<String, Entry>, String> {
            Ok(HashMap::new())
        }
        fn put(
            &self,
            _: &str,
            _: &RemoteFile,
            _: Option<&str>,
            _: &mut Fill,
        ) -> Result<Put, String> {
            Ok(Put::Done)
        }
        fn known(&self, hashes: &[String]) -> Result<Option<HashSet<String>>, String> {
            Ok(Some(
                hashes
                    .iter()
                    .filter(|h| self.0.contains(*h))
                    .cloned()
                    .collect(),
            ))
        }
    }

    fn item(path: &str) -> Item {
        Item {
            remote: RemoteFile {
                path: path.into(),
                size: 1,
                mtime: 0,
            },
            rel: path.trim_start_matches("/sdcard/").into(),
            action: Action::New,
        }
    }

    #[test]
    fn leaves_out_what_the_library_has_and_asks_the_phone_once() {
        let tmp = tempfile::tempdir().unwrap();
        let mut cache = Hashes::load(tmp.path());
        let library = Library(["h-a".to_string()].into());
        let asked = Cell::new(0);
        let hash = |paths: &[String]| {
            asked.set(asked.get() + paths.len());
            Ok(paths
                .iter()
                .map(|p| (p.clone(), format!("h-{}", &p[p.len() - 1..])))
                .collect())
        };
        let items = vec![item("/sdcard/a"), item("/sdcard/b")];
        let never = AtomicBool::new(false);
        let (left, out) = leave_out_known(
            items.clone(),
            &library,
            "P",
            &mut cache,
            &hash,
            &never,
            &mut |_, _| {},
        )
        .unwrap();
        assert_eq!((left.len(), out), (1, 1));
        assert_eq!(left[0].rel, "b");
        // Asked again: the phone isn't, the cache knows.
        let mut cache = Hashes::load(tmp.path());
        leave_out_known(
            items,
            &library,
            "P",
            &mut cache,
            &hash,
            &never,
            &mut |_, _| {},
        )
        .unwrap();
        assert_eq!(asked.get(), 2);
    }
}
