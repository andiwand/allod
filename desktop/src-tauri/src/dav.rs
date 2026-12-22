//! An Allod server as the target, over WebDAV (`/dav/`, an app password): the same layout as in
//! a folder, sent straight from the phone, nothing kept on this computer on the way. A POST
//! asks a Photos library which files it has. See "Where it goes" in spec/desktop.md.

use std::collections::{HashMap, HashSet};
use std::io::{self, Read};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use serde::{Deserialize, Serialize};
use ureq::http::{Method, Request};
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};
use ureq::{Agent, AsSendBody, SendBody};

use crate::plan::RemoteFile;
use crate::target::{Entry, Fill, Put, Target};

/// What a path segment keeps as it is in a URL.
const SEGMENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');

const PROPFIND: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/><D:getcontentlength/><D:getlastmodified/></D:prop></D:propfind>"#;

/// Where the app password is kept, as the user chose.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Keep {
    /// The system's keychain; where there is none (Linux without a keyring), a file.
    Keychain,
    /// The app's data folder, in a file only this user can read.
    File,
    /// Nowhere: gone when the app quits.
    Nowhere,
}

/// The server connected to, with the app password it got (see `connect`).
#[derive(Debug, Clone)]
pub struct Account {
    /// The WebDAV root, as `https://allod.example/dav`.
    pub url: String,
    pub user: String,
    pub password: String,
}

/// What is kept in the data folder.
#[derive(Serialize, Deserialize)]
struct Saved {
    url: String,
    user: String,
    /// Only when kept in the file; else it is in the keychain.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    password: Option<String>,
}

const ACCOUNT_FILE: &str = "server.json";
const KEYCHAIN: &str = "Allod Phone Backup";

fn keychain(saved: &Saved) -> Option<keyring::Entry> {
    keyring::Entry::new(KEYCHAIN, &format!("{}@{}", saved.user, saved.url)).ok()
}

fn saved(dir: &Path) -> Option<Saved> {
    let text = std::fs::read_to_string(dir.join(ACCOUNT_FILE)).ok()?;
    serde_json::from_str(&text).ok()
}

impl Account {
    /// The one kept, and where.
    pub fn load(dir: &Path) -> Option<(Self, Keep)> {
        let saved = saved(dir)?;
        let (password, keep) = match &saved.password {
            Some(p) => (p.clone(), Keep::File),
            None => (keychain(&saved)?.get_password().ok()?, Keep::Keychain),
        };
        let account = Self {
            url: saved.url,
            user: saved.user,
            password,
        };
        Some((account, keep))
    }

    /// Keeps it as chosen, and nowhere else any more. Answers where it is: a file when there is
    /// no keychain.
    pub fn save(&self, dir: &Path, keep: Keep) -> Result<Keep, String> {
        let before = saved(dir);
        let mut now = Saved {
            url: self.url.clone(),
            user: self.user.clone(),
            password: None,
        };
        let keep = match keep {
            Keep::Keychain
                if keychain(&now).is_some_and(|k| k.set_password(&self.password).is_ok()) =>
            {
                Keep::Keychain
            }
            Keep::Keychain | Keep::File => {
                now.password = Some(self.password.clone());
                Keep::File
            }
            Keep::Nowhere => Keep::Nowhere,
        };
        if keep == Keep::Nowhere {
            remove_file(dir)?;
        } else {
            write_file(dir, &now)?;
        }
        // The one before, unless it was just written over.
        if let Some(before) = before
            && before.password.is_none()
            && (keep != Keep::Keychain || before.url != now.url || before.user != now.user)
            && let Some(k) = keychain(&before)
        {
            let _ = k.delete_credential();
        }
        Ok(keep)
    }

    /// Forgets it here (the server keeps it until it is revoked or ends).
    pub fn forget(dir: &Path) -> Result<(), String> {
        if let Some(saved) = saved(dir)
            && saved.password.is_none()
            && let Some(k) = keychain(&saved)
        {
            let _ = k.delete_credential();
        }
        remove_file(dir)
    }
}

fn write_file(dir: &Path, saved: &Saved) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options
        .open(dir.join(ACCOUNT_FILE))
        .map_err(|e| e.to_string())?;
    let text = serde_json::to_string(saved).map_err(|e| e.to_string())?;
    std::io::Write::write_all(&mut file, text.as_bytes()).map_err(|e| e.to_string())
}

fn remove_file(dir: &Path) -> Result<(), String> {
    match std::fs::remove_file(dir.join(ACCOUNT_FILE)) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    }
}

/// What the server answered when the app asked to connect.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Asked {
    /// Shown here and in the browser, to tell the two are the same.
    pub code: String,
    /// To fetch the answer with; never shown.
    pub secret: String,
    /// The page where the user allows it.
    pub page: String,
}

/// Where the user stands with an app that asked.
#[derive(Debug)]
pub enum Answer {
    Waiting,
    Denied,
    Approved(Account),
}

/// The site of a WebDAV root (`https://allod.example/dav` → `https://allod.example`).
fn site(dav: &str) -> &str {
    dav.strip_suffix("/dav").unwrap_or(dav)
}

/// Connecting through the browser: the server gives a code, the user allows it in Allod, and
/// the app gets an app password of its own, which ends 90 days after its last use. The app
/// never sees the account password. See "Connecting an app" in spec/files.md.
pub fn connect(typed: &str) -> Result<Asked, String> {
    let dav = dav_url(typed);
    let host = gethostname::gethostname().to_string_lossy().into_owned();
    let host = host.trim_end_matches(".local");
    let name = if host.is_empty() {
        "Phone backup".to_string()
    } else {
        format!("Phone backup on {host}")
    };
    let (status, text) = post_json(
        &format!("{}/api/connect", site(&dav)),
        &serde_json::json!({ "name": name }),
    )?;
    if status != 200 {
        return Err(if status == 404 {
            format!(
                "{} is no Allod server, or one too old for connecting.",
                site(&dav)
            )
        } else {
            answer(status, &text)
        });
    }
    let mut asked: Asked = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    asked.page = format!("{}{}", site(&dav), asked.page);
    Ok(asked)
}

/// The user's answer to `connect` so far.
pub fn answer_of(typed: &str, secret: &str) -> Result<Answer, String> {
    #[derive(Deserialize)]
    struct Got {
        state: String,
        username: Option<String>,
        password: Option<String>,
    }
    let dav = dav_url(typed);
    let (status, text) = post_json(
        &format!("{}/api/connect-answer", site(&dav)),
        &serde_json::json!({ "secret": secret }),
    )?;
    if status == 404 {
        return Err("The code ran out (codes last ten minutes). Connect again.".into());
    }
    if status != 200 {
        return Err(answer(status, &text));
    }
    let got: Got = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    Ok(match (got.state.as_str(), got.username, got.password) {
        ("approved", Some(user), Some(password)) => Answer::Approved(Account {
            url: dav,
            user,
            password,
        }),
        ("denied", ..) => Answer::Denied,
        _ => Answer::Waiting,
    })
}

fn post_json(url: &str, body: &serde_json::Value) -> Result<(u16, String), String> {
    let request = Request::builder()
        .method(Method::POST)
        .uri(url)
        .header("content-type", "application/json")
        // Allod's API wants it on what isn't a GET.
        .header("x-allod", "1")
        .body(body.to_string())
        .map_err(|e| e.to_string())?;
    let mut response = agent()
        .run(request)
        .map_err(|e| format!("The server can't be reached: {e}"))?;
    let text = response.body_mut().read_to_string().unwrap_or_default();
    Ok((response.status().as_u16(), text))
}

/// The address as typed (`allod.example`, `http://nas:8080/`) as its WebDAV root.
pub fn dav_url(typed: &str) -> String {
    let typed = typed.trim().trim_end_matches('/');
    let url = if typed.contains("://") {
        typed.to_string()
    } else {
        format!("https://{typed}")
    };
    if url.ends_with("/dav") {
        url
    } else {
        format!("{url}/dav")
    }
}

/// A folder found on the server.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Found {
    pub name: String,
    pub dir: bool,
    pub size: u64,
    pub mtime: i64,
}

pub struct Server {
    agent: Agent,
    base: String,
    /// The path part of `base`, in segments: hrefs start with it.
    base_depth: usize,
    auth: String,
    /// The folder chosen, then the phone's folder in it.
    chosen: Vec<String>,
    phone: String,
    /// Folders known to be there.
    made: Mutex<HashSet<Vec<String>>>,
}

fn agent() -> Agent {
    let tls = TlsConfig::builder()
        .provider(TlsProvider::Rustls)
        // The system's certificates: also a home server's own, once the system trusts it.
        .root_certs(RootCerts::PlatformVerifier)
        .build();
    Agent::config_builder()
        .http_status_as_error(false)
        .allow_non_standard_methods(true)
        .timeout_connect(Some(Duration::from_secs(15)))
        .tls_config(tls)
        .build()
        .into()
}

fn segments(path: &str) -> Vec<String> {
    path.split('/')
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect()
}

impl Server {
    pub fn new(account: &Account) -> Self {
        let path_part = account
            .url
            .split_once("://")
            .and_then(|(_, rest)| rest.split_once('/'))
            .map_or("", |(_, p)| p);
        Self {
            agent: agent(),
            base: account.url.trim_end_matches('/').to_string(),
            base_depth: segments(path_part).len(),
            auth: format!(
                "Basic {}",
                base64::engine::general_purpose::STANDARD
                    .encode(format!("{}:{}", account.user, account.password))
            ),
            chosen: Vec::new(),
            phone: String::new(),
            made: Mutex::default(),
        }
    }

    /// The phone's folder `phone` in the folder `path` (as `/My files/Backups`), which must be
    /// there.
    pub fn open(account: &Account, path: &str, phone: &str) -> Result<Self, String> {
        let mut server = Self::new(account);
        server.chosen = segments(path);
        if server.chosen.is_empty() || server.list(&server.chosen, false)?.is_none() {
            return Err(format!(
                "The folder {path} isn't on the server (any more). Choose another."
            ));
        }
        server.phone = phone.to_string();
        // Made now: a folder only to look at says so before anything is copied.
        server.ensure_dir(&server.below(""))?;
        Ok(server)
    }

    fn url(&self, segs: &[String], dir: bool) -> String {
        let mut url = self.base.clone();
        for s in segs {
            url.push('/');
            url.extend(utf8_percent_encode(s, SEGMENT));
        }
        if dir {
            url.push('/');
        }
        url
    }

    /// Below the phone's folder.
    fn below(&self, rel: &str) -> Vec<String> {
        let mut segs = self.chosen.clone();
        segs.push(self.phone.clone());
        segs.extend(segments(rel));
        segs
    }

    fn call(
        &self,
        method: &str,
        url: &str,
        headers: &[(&str, String)],
        body: impl AsSendBody,
    ) -> Result<(u16, String), String> {
        let mut request = Request::builder()
            .method(Method::from_bytes(method.as_bytes()).map_err(|e| e.to_string())?)
            .uri(url)
            .header("authorization", &self.auth);
        for (name, value) in headers {
            request = request.header(*name, value);
        }
        let request = request.body(body).map_err(|e| e.to_string())?;
        let mut response = self
            .agent
            .run(request)
            .map_err(|e| format!("The server can't be reached: {e}"))?;
        let status = response.status().as_u16();
        let text = response
            .body_mut()
            .with_config()
            .limit(256 << 20)
            .read_to_string();
        let text = match text {
            Ok(text) => text,
            // A listing cut short isn't an empty folder: everything would be sent over what is there.
            Err(e) if matches!(status, 200 | 207) => {
                return Err(format!("The server's answer was cut short: {e}"));
            }
            Err(_) => String::new(),
        };
        if status == 401 {
            return Err(
                "The server didn't take the app's password (revoked, or unused for 90 days). \
                 Connect again."
                    .into(),
            );
        }
        Ok((status, text))
    }

    /// What is in a folder (with `children`), or the folder itself; None when it isn't there.
    pub fn list(&self, segs: &[String], children: bool) -> Result<Option<Vec<Found>>, String> {
        let depth = if children { "1" } else { "0" };
        let (status, text) = self.call(
            "PROPFIND",
            &self.url(segs, true),
            &[
                ("depth", depth.into()),
                ("content-type", "application/xml; charset=utf-8".into()),
            ],
            PROPFIND,
        )?;
        match status {
            207 => {}
            404 | 409 => return Ok(None),
            _ => return Err(answer(status, &text)),
        }
        let own = self.base_depth + segs.len();
        Ok(Some(
            parse_multistatus(&text)
                .into_iter()
                .filter(|(depth, _)| !children || *depth > own)
                .map(|(_, f)| f)
                .collect(),
        ))
    }

    /// The folders in a folder (`/` for the places), for choosing one.
    pub fn folders(&self, path: &str) -> Result<Vec<String>, String> {
        let found = self
            .list(&segments(path), true)?
            .ok_or("That folder isn't there any more.")?;
        let mut names: Vec<String> = found
            .into_iter()
            .filter(|f| f.dir)
            .map(|f| f.name)
            .collect();
        names.sort_by_key(|n| n.to_lowercase());
        Ok(names)
    }

    /// Why an upload to `url` broke off with `broken`: asked with an empty one on a condition that
    /// never holds, so it writes nothing.
    fn why_broken_off(&self, url: &str, broken: String) -> Result<Put, String> {
        match self.call("PUT", url, &[("if-match", "\"asking\"".into())], ()) {
            Ok((415, _)) => Ok(Put::Refused),
            // It would take it, but for its size (or the connection was lost for a moment).
            Ok((412, _)) => Err(format!("{broken} (Is there room for it on the server?)")),
            Ok((status, text)) if status >= 400 => Err(answer(status, &text)),
            _ => Err(broken),
        }
    }

    fn ensure_dir(&self, segs: &[String]) -> Result<(), String> {
        for n in self.chosen.len() + 1..=segs.len() {
            let dir = &segs[..n];
            if self.made.lock().unwrap().contains(dir) {
                continue;
            }
            let (status, text) = self.call("MKCOL", &self.url(dir, true), &[], ())?;
            // 405: it is there already.
            if !matches!(status, 201 | 405) {
                return Err(answer(status, &text));
            }
            self.made.lock().unwrap().insert(dir.to_vec());
        }
        Ok(())
    }
}

fn answer(status: u16, text: &str) -> String {
    match status {
        507 => "The server is full (the quota is used up).".into(),
        _ => format!("The server answered {status}: {}", text.trim()),
    }
}

/// Reads exactly `left` bytes; less is an error, so a file cut short never ends as if whole.
struct Exact<R> {
    inner: R,
    left: u64,
    /// Set when less or more came.
    wrong: Arc<AtomicBool>,
}

impl<R: Read> Read for Exact<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.inner.read(buf)?;
        if n == 0 && self.left > 0 {
            self.wrong.store(true, Ordering::Relaxed);
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "cut short"));
        }
        self.left = self.left.checked_sub(n as u64).ok_or_else(|| {
            self.wrong.store(true, Ordering::Relaxed);
            io::Error::other("more came than the phone said")
        })?;
        Ok(n)
    }
}

impl Target for Server {
    fn files(&self, dir: &str) -> Result<HashMap<String, Entry>, String> {
        Ok(self
            .list(&self.below(dir), true)?
            .unwrap_or_default()
            .into_iter()
            .filter(|f| !f.dir)
            .map(|f| {
                (
                    f.name,
                    Entry {
                        size: f.size,
                        mtime: f.mtime,
                    },
                )
            })
            .collect())
    }

    fn put(
        &self,
        rel: &str,
        file: &RemoteFile,
        keep_as: Option<&str>,
        fill: &mut Fill,
    ) -> Result<Put, String> {
        let segs = self.below(rel);
        self.ensure_dir(&segs[..segs.len() - 1])?;
        let url = self.url(&segs, false);
        if let Some(keep_as) = keep_as {
            let (status, text) = self.call(
                "MOVE",
                &url,
                &[
                    ("destination", self.url(&self.below(keep_as), false)),
                    ("overwrite", "F".into()),
                ],
                (),
            )?;
            if !matches!(status, 201 | 204 | 404) {
                return Err(answer(status, &text));
            }
        }
        // Straight from the phone into the request.
        let (reader, mut writer) = io::pipe().map_err(|e| e.to_string())?;
        let phones_fault = Arc::new(AtomicBool::new(false));
        let headers = [
            ("content-length", file.size.to_string()),
            ("content-type", "application/octet-stream".into()),
            ("x-oc-mtime", file.mtime.to_string()),
        ];
        let (filled, sent) = std::thread::scope(|scope| {
            let sending = scope.spawn(|| {
                let body = SendBody::from_owned_reader(Exact {
                    inner: reader,
                    left: file.size,
                    wrong: phones_fault.clone(),
                });
                self.call("PUT", &url, &headers, body)
            });
            let filled = fill(&mut writer);
            drop(writer);
            (
                filled,
                sending
                    .join()
                    .unwrap_or_else(|_| Err("the upload failed".into())),
            )
        });
        match (filled, sent) {
            (_, Ok((415, _))) => Ok(Put::Refused),
            (Ok(()), Ok((201 | 204, _))) => Ok(Put::Done),
            // The server's reason (full, only to look at) rather than the broken pipe it caused.
            (_, Ok((status, text))) if !matches!(status, 201 | 204) => Err(answer(status, &text)),
            // The phone gave all it should, the server broke off: it refuses a file early, and
            // closes before its reason is read.
            (_, Err(e)) if !phones_fault.load(Ordering::Relaxed) => self.why_broken_off(&url, e),
            (Err(e), _) | (Ok(()), Err(e)) => Err(e),
            (Ok(()), Ok(_)) => unreachable!(),
        }
    }

    fn known(&self, hashes: &[String]) -> Result<Option<HashSet<String>>, String> {
        #[derive(Deserialize)]
        struct Known {
            known: Vec<String>,
        }
        let body = serde_json::json!({ "sha256": hashes }).to_string();
        let (status, text) = self.call(
            "POST",
            &self.url(&self.chosen, true),
            &[("content-type", "application/json".into())],
            body.as_str(),
        )?;
        match status {
            200 => serde_json::from_str::<Known>(&text)
                .map(|k| Some(k.known.into_iter().collect()))
                .map_err(|e| e.to_string()),
            // A place that keeps no hashes (not a Photos library).
            404 | 405 => Ok(None),
            _ => Err(answer(status, &text)),
        }
    }
}

/// The text of each element named `local` (with any prefix) in `xml`.
fn elements<'a>(xml: &'a str, local: &str) -> Vec<&'a str> {
    let mut out = Vec::new();
    let mut rest = xml;
    while let Some(start) = rest.find('<') {
        rest = &rest[start + 1..];
        let Some(end) = rest.find('>') else { break };
        let tag = &rest[..end];
        rest = &rest[end + 1..];
        let name = tag.split_whitespace().next().unwrap_or("");
        let matches = name.rsplit(':').next() == Some(local) && !tag.ends_with('/');
        if matches && !name.starts_with('/') {
            let close = format!("</{name}>");
            if let Some(stop) = rest.find(&close) {
                out.push(&rest[..stop]);
                rest = &rest[stop + close.len()..];
            }
        }
    }
    out
}

/// XML's entities (amp, lt, …) back to their characters.
fn unescape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(i) = rest.find('&') {
        out.push_str(&rest[..i]);
        rest = &rest[i..];
        let Some(end) = rest.find(';') else { break };
        let name = &rest[1..end];
        let c = match name {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            _ => name
                .strip_prefix("#x")
                .and_then(|h| u32::from_str_radix(h, 16).ok())
                .or_else(|| name.strip_prefix('#').and_then(|d| d.parse().ok()))
                .and_then(char::from_u32),
        };
        match c {
            Some(c) => {
                out.push(c);
                rest = &rest[end + 1..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// The entries of a PROPFIND answer, each with how many segments its href has.
fn parse_multistatus(xml: &str) -> Vec<(usize, Found)> {
    elements(xml, "response")
        .into_iter()
        .filter_map(|r| {
            let href = unescape(elements(r, "href").first()?.trim());
            let href = percent_decode_str(&href).decode_utf8_lossy().into_owned();
            let path = href.split_once("://").map_or(href.as_str(), |(_, rest)| {
                rest.find('/').map_or("", |i| &rest[i..])
            });
            let segs = segments(path);
            let field = |name| elements(r, name).first().map(|t| unescape(t.trim()));
            Some((
                segs.len(),
                Found {
                    name: segs.last()?.clone(),
                    dir: field("resourcetype").is_some_and(|t| t.contains("collection")),
                    size: field("getcontentlength")
                        .and_then(|s| s.parse().ok())
                        .unwrap_or(0),
                    mtime: field("getlastmodified")
                        .and_then(|s| http_time(&s))
                        .unwrap_or(0),
                },
            ))
        })
        .collect()
}

/// An HTTP date (`Sun, 21 Dec 2025 10:00:00 GMT`) in seconds since 1970.
fn http_time(s: &str) -> Option<i64> {
    let parts: Vec<&str> = s.split_whitespace().collect();
    let [_, day, month, year, time, ..] = parts.as_slice() else {
        return None;
    };
    let months = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let m = i64::try_from(months.iter().position(|x| x == month)? + 1).ok()?;
    let (d, y): (i64, i64) = (day.parse().ok()?, year.parse().ok()?);
    let hms: Vec<i64> = time.split(':').filter_map(|x| x.parse().ok()).collect();
    let [h, mi, sec] = hms.as_slice() else {
        return None;
    };
    // Howard Hinnant's days-from-civil.
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * 86_400 + h * 3_600 + mi * 60 + sec)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_dates() {
        assert_eq!(http_time("Thu, 01 Jan 1970 00:00:00 GMT"), Some(0));
        assert_eq!(
            http_time("Sun, 21 Dec 2025 00:00:01 GMT"),
            Some(1_766_275_201)
        );
        assert_eq!(
            http_time("Thu, 29 Feb 2024 00:00:00 GMT"),
            Some(1_709_164_800)
        );
        assert_eq!(http_time("nonsense"), None);
    }

    #[test]
    fn reads_a_listing() {
        let xml = r#"<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">
<D:response><D:href>/dav/My%20files/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
<D:response><D:href>/dav/My%20files/a%20%26%20b.jpg</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>12</D:getcontentlength><D:getlastmodified>Thu, 01 Jan 1970 00:00:10 GMT</D:getlastmodified></D:prop></D:propstat></D:response>
<d:response><d:href>http://x/dav/My%20files/Sub/</d:href><d:propstat><d:prop><d:resourcetype><d:collection /></d:resourcetype></d:prop></d:propstat></d:response>
</D:multistatus>"#;
        let found = parse_multistatus(xml);
        assert_eq!(found.len(), 3);
        assert_eq!(found[0].0, 2);
        assert_eq!(
            found[1],
            (
                3,
                Found {
                    name: "a & b.jpg".into(),
                    dir: false,
                    size: 12,
                    mtime: 10
                }
            )
        );
        assert!(found[2].1.dir);
        assert_eq!(found[2].1.name, "Sub");
        assert_eq!(unescape("a & &#x41;&#66; &bogus"), "a & AB &bogus");
    }

    /// `ALLOD_TEST_DAV="<url> <user> <app password> <folder>"`, as in android.rs.
    #[test]
    #[ignore = "needs an Allod server"]
    fn a_file_cut_short_is_not_kept() {
        let dav = std::env::var("ALLOD_TEST_DAV").expect("ALLOD_TEST_DAV");
        let [url, user, password, folder] = dav.splitn(4, ' ').collect::<Vec<_>>()[..] else {
            panic!("ALLOD_TEST_DAV: <url> <user> <app password> <folder>");
        };
        let account = Account {
            url: dav_url(url),
            user: user.into(),
            password: password.into(),
        };
        let server = Server::open(&account, folder, "Cut").unwrap();
        let file = RemoteFile {
            path: "/sdcard/cut.bin".into(),
            size: 1 << 20,
            mtime: 0,
        };
        let put = server.put("cut.bin", &file, None, &mut |out| {
            out.write_all(&[7; 1000]).map_err(|e| e.to_string())?;
            Err("stopped".into())
        });
        assert_eq!(put, Err("stopped".into()));
        // Larger than what waits in pipes and sockets: "Photos upload" refuses it early.
        let refused = Server::open(&account, "/Photos upload", "Cut")
            .unwrap()
            .put(
                "notes.bin",
                &RemoteFile {
                    size: 32 << 20,
                    ..file.clone()
                },
                None,
                &mut |out| out.write_all(&vec![7; 32 << 20]).map_err(|e| e.to_string()),
            );
        assert_eq!(refused, Ok(Put::Refused));
        let whole = server.put("whole.bin", &file, None, &mut |out| {
            out.write_all(&vec![7; 1 << 20]).map_err(|e| e.to_string())
        });
        assert_eq!(whole, Ok(Put::Done));
        // Changed: the one before is kept under another name.
        let again = server.put(
            "whole.bin",
            &file,
            Some("whole (1970-01-01).bin"),
            &mut |out| out.write_all(&vec![8; 1 << 20]).map_err(|e| e.to_string()),
        );
        assert_eq!(again, Ok(Put::Done));
        let files = server.files("").unwrap();
        assert!(!files.contains_key("cut.bin"));
        assert_eq!(files["whole.bin"].size, 1 << 20);
        assert!(files.contains_key("whole (1970-01-01).bin"));
    }

    /// `ALLOD_TEST_CONNECT="<site> <session cookie>"`: a local server, signed in as in a browser.
    /// Keeps the password in the keychain for a moment, as the app does.
    #[test]
    #[ignore = "needs an Allod server"]
    fn connects_through_the_browser() {
        let env = std::env::var("ALLOD_TEST_CONNECT").expect("ALLOD_TEST_CONNECT");
        let (address, cookie) = env.split_once(' ').unwrap();
        let asked = connect(address).unwrap();
        assert!(
            asked
                .page
                .ends_with(&format!("/connect?code={}", asked.code))
        );
        assert!(matches!(
            answer_of(address, &asked.secret),
            Ok(Answer::Waiting)
        ));
        // Allowed in the browser.
        let allow = Request::builder()
            .method(Method::POST)
            .uri(format!(
                "{}/api/connect/{}",
                site(&dav_url(address)),
                asked.code
            ))
            .header("cookie", cookie)
            .header("x-allod", "1")
            .header("content-type", "application/json")
            .body(r#"{"approve":true}"#)
            .unwrap();
        assert_eq!(agent().run(allow).unwrap().status().as_u16(), 200);
        let Ok(Answer::Approved(account)) = answer_of(address, &asked.secret) else {
            panic!("not approved");
        };
        let tmp = tempfile::tempdir().unwrap();
        let keep = account.save(tmp.path(), Keep::Keychain).unwrap();
        eprintln!("kept: {keep:?}");
        let (loaded, _) = Account::load(tmp.path()).unwrap();
        assert_eq!(loaded.password, account.password);
        assert!(
            Server::new(&loaded)
                .folders("/")
                .unwrap()
                .contains(&"My files".to_string())
        );
        Account::forget(tmp.path()).unwrap();
        assert!(
            keychain(&Saved {
                url: account.url,
                user: account.user,
                password: None,
            })
            .unwrap()
            .get_password()
            .is_err()
        );
    }

    /// Without the keychain: a test must not make the system ask.
    #[test]
    fn keeps_the_password_where_the_user_wants() {
        let tmp = tempfile::tempdir().unwrap();
        let account = Account {
            url: "https://h/dav".into(),
            user: "a".into(),
            password: "secret".into(),
        };
        assert_eq!(account.save(tmp.path(), Keep::File), Ok(Keep::File));
        let (loaded, keep) = Account::load(tmp.path()).unwrap();
        assert_eq!((loaded.password.as_str(), keep), ("secret", Keep::File));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let file = std::fs::metadata(tmp.path().join(ACCOUNT_FILE)).unwrap();
            assert_eq!(file.permissions().mode() & 0o777, 0o600);
        }
        // Chosen anew: nothing stays behind.
        assert_eq!(account.save(tmp.path(), Keep::Nowhere), Ok(Keep::Nowhere));
        assert!(Account::load(tmp.path()).is_none());
        assert_eq!(std::fs::read_dir(tmp.path()).unwrap().count(), 0);
        assert_eq!(Account::forget(tmp.path()), Ok(()));
    }

    #[test]
    fn makes_urls() {
        assert_eq!(dav_url(" allod.example/ "), "https://allod.example/dav");
        assert_eq!(dav_url("http://nas:8080/dav"), "http://nas:8080/dav");
        assert_eq!(site(&dav_url("nas:8080/allod")), "https://nas:8080/allod");
        let s = Server::new(&Account {
            url: "https://h/x/dav".into(),
            user: "a".into(),
            password: "b".into(),
        });
        assert_eq!(s.base_depth, 2);
        assert_eq!(
            s.url(&["My files".into(), "a#b?".into()], true),
            "https://h/x/dav/My%20files/a%23b%3F/"
        );
    }
}
