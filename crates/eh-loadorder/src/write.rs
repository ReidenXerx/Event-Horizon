//! Writing `plugins.txt`, and putting the user's own back.
//!
//! ─── THE FORMAT (checked against libloadorder and Vortex 2.6.3) ─────────
//! One plugin per line, `*` before the active ones, the order of the lines is
//! the load order. Plugins the game loads by itself — its own masters and
//! everything its `.ccc` file lists — are left out: libloadorder skips them
//! (`loads_early`), and the game places them before anything the file says.
//! Windows-1252, a name it cannot encode refused (libloadorder's
//! `strict_encode`). CRLF and a `#` comment first line, as Vortex writes it;
//! both readers skip `#` lines.
//!
//! ─── THE USER'S FILE IS THEIRS (NS-2) ───────────────────────────────────
//! The first write copies the file that was there into the instance, and
//! [`restore_plugins_txt`] puts it back. A file that changed since we wrote
//! it — the game, another tool, the user — is never overwritten unseen: it is
//! set aside next to the original first, and reported. Set-aside copies are
//! never deleted by us.
//!
//! The record of what was written is saved BEFORE the file is replaced, so a
//! run cut off at any point still knows what the original was.

use crate::{Line, Origin, PluginsTxtFormat};
use ehcoll::SupportedGameId;
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

const HEADER: &[u8] = b"# Written by Event Horizon\r\n";
const RECORD: &str = "record.json";
const ORIGINAL: &str = "original.txt";
const RECORD_FORMAT: u32 = 1;

/// A rendered `plugins.txt`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rendered {
    pub bytes: Vec<u8>,
    /// Names outside ASCII. The game reads the file through the system code
    /// page; under Wine that follows the Linux locale, so on a non-Western
    /// one these may not match the file on disk.
    pub non_ascii: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RenderError {
    /// Fallout 3 / New Vegas keep the order in file times, not supported yet.
    TimestampFormat(SupportedGameId),
    /// A name the file cannot hold so that it reads back as the same name.
    Unwritable { plugin: String, why: String },
}

impl std::fmt::Display for RenderError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::TimestampFormat(g) => write!(
                f,
                "{g:?} keeps its load order in plugin file times, which this version does not write yet"
            ),
            Self::Unwritable { plugin, why } => write!(f, "{plugin:?} cannot be written to plugins.txt: {why}"),
        }
    }
}

impl std::error::Error for RenderError {}

/// Render the lines of a [`crate::Check`] as the game's `plugins.txt`.
pub fn render(game: SupportedGameId, lines: &[Line]) -> Result<Rendered, RenderError> {
    if crate::plugins_txt_format(game) == PluginsTxtFormat::Original {
        return Err(RenderError::TimestampFormat(game));
    }
    let mut bytes = HEADER.to_vec();
    let mut non_ascii = Vec::new();
    for line in lines {
        if matches!(line.origin, Origin::Native | Origin::CreationClub) {
            continue;
        }
        let name = &line.name;
        let unwritable = |why: String| RenderError::Unwritable {
            plugin: name.clone(),
            why,
        };
        if let Some(c) = name.chars().find(|c| c.is_control()) {
            return Err(unwritable(format!(
                "it holds the control character U+{:04X}",
                c as u32
            )));
        }
        if name.trim() != name {
            return Err(unwritable(
                "it begins or ends with whitespace, which readers trim".into(),
            ));
        }
        if name.starts_with('#') || name.starts_with('*') {
            return Err(unwritable(format!(
                "a line starting with {:?} means something else",
                &name[..1]
            )));
        }
        let encoded = crate::cp1252::encode(name).map_err(|c| {
            unwritable(format!("U+{:04X} {c:?} has no Windows-1252 byte", c as u32))
        })?;
        if !name.is_ascii() {
            non_ascii.push(name.clone());
        }
        if line.enabled {
            bytes.push(b'*');
        }
        bytes.extend_from_slice(&encoded);
        bytes.extend_from_slice(b"\r\n");
    }
    Ok(Rendered { bytes, non_ascii })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Record {
    format: u32,
    /// The `plugins.txt` this instance writes.
    path: PathBuf,
    /// The file that was there before, kept as `original.txt`; `None` when
    /// there was none.
    original: Option<Kept>,
    /// SHA-256 of every file we wrote there, latest last.
    written: Vec<String>,
    /// Folders made for it, parents first.
    created_dirs: Vec<PathBuf>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Kept {
    sha256: String,
    size: u64,
}

#[derive(Debug)]
pub enum WriteError {
    Io(PathBuf, io::Error),
    /// The record of an earlier write cannot be read.
    Record(PathBuf, String),
    /// This instance already wrote a `plugins.txt` somewhere else (the prefix
    /// changed); that one has to be put back first.
    Elsewhere {
        recorded: PathBuf,
        now: PathBuf,
    },
    /// The kept original is gone or not what was kept. Nothing was changed.
    OriginalMissing(PathBuf),
    OriginalDamaged(PathBuf),
}

impl std::fmt::Display for WriteError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Io(p, e) => write!(f, "{}: {e}", p.display()),
            Self::Record(p, why) => write!(f, "{}: {why}", p.display()),
            Self::Elsewhere { recorded, now } => write!(
                f,
                "this instance wrote {} earlier, and plugins.txt is now {}; put the first one back before writing here",
                recorded.display(),
                now.display()
            ),
            Self::OriginalMissing(p) => {
                write!(f, "the kept original plugins.txt is missing at {}. Nothing was changed.", p.display())
            }
            Self::OriginalDamaged(p) => write!(
                f,
                "the kept original plugins.txt at {} is not the file that was kept. Nothing was changed.",
                p.display()
            ),
        }
    }
}

impl std::error::Error for WriteError {}

/// What a write did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Written {
    pub path: PathBuf,
    /// The file there already had these bytes.
    pub unchanged: bool,
    /// This write kept the file that was there (the first write).
    pub kept_original: bool,
    /// A file someone else changed, moved aside before writing.
    pub set_aside: Option<PathBuf>,
}

/// What putting the original back did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Restored {
    pub path: PathBuf,
    pub action: RestoreAction,
    /// A file someone else changed, moved aside rather than replaced.
    pub set_aside: Option<PathBuf>,
    /// Every set-aside copy still in the instance, for the user to look at.
    pub kept_aside: Vec<PathBuf>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RestoreAction {
    /// The original is back.
    PutBack,
    /// There was no file before, and ours is gone.
    Removed,
    /// What is there is already the original.
    AlreadyOriginal,
}

/// True when this instance has a written `plugins.txt` to put back.
pub fn has_written(state_dir: &Path) -> bool {
    state_dir.join(RECORD).exists()
}

/// Write `bytes` to `path`, keeping what was there on the first write.
pub fn write_plugins_txt(
    path: &Path,
    bytes: &[u8],
    state_dir: &Path,
) -> Result<Written, WriteError> {
    let record_path = state_dir.join(RECORD);
    let current = read_opt(path)?;
    let new_sha = sha(bytes);
    let mut kept_original = false;
    let mut set_aside = None;
    let mut record = match load(&record_path)? {
        Some(r) if r.path != path => {
            return Err(WriteError::Elsewhere {
                recorded: r.path,
                now: path.to_owned(),
            })
        }
        Some(r) => {
            if let Some(c) = &current {
                let s = sha(c);
                let is_original = r.original.as_ref().is_some_and(|k| k.sha256 == s);
                if s != new_sha && !is_original && !r.written.contains(&s) {
                    set_aside = Some(set_aside_copy(state_dir, c)?);
                }
            }
            r
        }
        None => {
            fs::create_dir_all(state_dir).map_err(|e| WriteError::Io(state_dir.to_owned(), e))?;
            let original = match &current {
                Some(c) => {
                    write_atomic(&state_dir.join(ORIGINAL), c)?;
                    kept_original = true;
                    Some(Kept {
                        sha256: sha(c),
                        size: c.len() as u64,
                    })
                }
                None => None,
            };
            let mut created_dirs = Vec::new();
            let mut dir = path.parent();
            while let Some(d) = dir.filter(|d| !d.as_os_str().is_empty() && !d.exists()) {
                created_dirs.insert(0, d.to_owned());
                dir = d.parent();
            }
            Record {
                format: RECORD_FORMAT,
                path: path.to_owned(),
                original,
                written: Vec::new(),
                created_dirs,
            }
        }
    };
    let unchanged = current.as_deref().is_some_and(|c| c == bytes);
    record.written.retain(|s| *s != new_sha);
    record.written.push(new_sha);
    save(&record_path, &record)?;
    if !unchanged {
        for d in &record.created_dirs {
            match fs::create_dir(d) {
                Ok(()) => {}
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
                Err(e) => return Err(WriteError::Io(d.clone(), e)),
            }
        }
        write_atomic(path, bytes)?;
    }
    Ok(Written {
        path: path.to_owned(),
        unchanged,
        kept_original,
        set_aside,
    })
}

/// What putting the original back would do if it ran now, seen without
/// changing anything. The same kept-original check [`restore_plugins_txt`]
/// refuses on, so a preview cannot promise what the run would not do.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingRestore {
    pub path: PathBuf,
    pub would: RestoreAction,
    /// Why the restore would refuse instead: the kept original is missing,
    /// unreadable, or no longer the file that was kept. Nothing would move.
    pub blocked: Option<String>,
}

/// [`pending_restore`] for a shell: the read-only half of
/// [`restore_plugins_txt`].
pub fn pending_restore(state_dir: &Path) -> Result<Option<PendingRestore>, WriteError> {
    let Some(record) = load(&state_dir.join(RECORD))? else {
        return Ok(None);
    };
    let original_path = state_dir.join(ORIGINAL);
    let mut blocked = None;
    let mut original = None;
    if let Some(kept) = &record.original {
        match fs::read(&original_path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                blocked = Some(WriteError::OriginalMissing(original_path.clone()).to_string())
            }
            Err(e) => blocked = Some(WriteError::Io(original_path.clone(), e).to_string()),
            Ok(bytes) => {
                if bytes.len() as u64 != kept.size || sha(&bytes) != kept.sha256 {
                    blocked = Some(WriteError::OriginalDamaged(original_path.clone()).to_string());
                } else {
                    original = Some(bytes);
                }
            }
        }
    }
    let current = read_opt(&record.path)?;
    let would = match (&original, &current) {
        (Some(o), Some(c)) if o == c => RestoreAction::AlreadyOriginal,
        (Some(_), _) => RestoreAction::PutBack,
        _ => RestoreAction::Removed,
    };
    Ok(Some(PendingRestore {
        path: record.path,
        would,
        blocked,
    }))
}

/// Put back the `plugins.txt` that was there before the first write.
/// `None` when this instance never wrote one. Running it twice is harmless.
pub fn restore_plugins_txt(state_dir: &Path) -> Result<Option<Restored>, WriteError> {
    let record_path = state_dir.join(RECORD);
    let Some(record) = load(&record_path)? else {
        return Ok(None);
    };
    let path = &record.path;
    // The kept original is checked before anything changes.
    let original_path = state_dir.join(ORIGINAL);
    let original = match &record.original {
        Some(k) => {
            let bytes = match fs::read(&original_path) {
                Ok(b) => b,
                Err(e) if e.kind() == io::ErrorKind::NotFound => {
                    return Err(WriteError::OriginalMissing(original_path))
                }
                Err(e) => return Err(WriteError::Io(original_path, e)),
            };
            if bytes.len() as u64 != k.size || sha(&bytes) != k.sha256 {
                return Err(WriteError::OriginalDamaged(original_path));
            }
            Some(bytes)
        }
        None => None,
    };
    let current = read_opt(path)?;
    let mut set_aside = None;
    let action = match (&current, &original) {
        (Some(c), Some(o)) if c == o => RestoreAction::AlreadyOriginal,
        (None, None) => RestoreAction::Removed,
        _ => {
            if let Some(c) = &current {
                if !record.written.contains(&sha(c)) {
                    set_aside = Some(set_aside_copy(state_dir, c)?);
                }
            }
            match &original {
                Some(o) => {
                    write_atomic(path, o)?;
                    RestoreAction::PutBack
                }
                None => {
                    match fs::remove_file(path) {
                        Ok(()) => {}
                        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                        Err(e) => return Err(WriteError::Io(path.clone(), e)),
                    }
                    RestoreAction::Removed
                }
            }
        }
    };
    for d in record.created_dirs.iter().rev() {
        // Only if empty: anything else in it is not ours to remove.
        let _ = fs::remove_dir(d);
    }
    for gone in [&original_path, &record_path] {
        match fs::remove_file(gone) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(WriteError::Io(gone.clone(), e)),
        }
    }
    let kept_aside = aside_copies(state_dir);
    if kept_aside.is_empty() {
        let _ = fs::remove_dir(state_dir);
    }
    Ok(Some(Restored {
        path: path.clone(),
        action,
        set_aside,
        kept_aside,
    }))
}

fn load(record_path: &Path) -> Result<Option<Record>, WriteError> {
    let text = match fs::read_to_string(record_path) {
        Ok(t) => t,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(WriteError::Io(record_path.to_owned(), e)),
    };
    let r: Record = serde_json::from_str(&text)
        .map_err(|e| WriteError::Record(record_path.to_owned(), e.to_string()))?;
    if r.format != RECORD_FORMAT {
        return Err(WriteError::Record(
            record_path.to_owned(),
            format!("format {} is not one this version reads", r.format),
        ));
    }
    Ok(Some(r))
}

fn save(record_path: &Path, record: &Record) -> Result<(), WriteError> {
    let text = serde_json::to_string_pretty(record).expect("record serialises") + "\n";
    write_atomic(record_path, text.as_bytes())
}

fn read_opt(path: &Path) -> Result<Option<Vec<u8>>, WriteError> {
    match fs::read(path) {
        Ok(b) => Ok(Some(b)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(WriteError::Io(path.to_owned(), e)),
    }
}

/// Write beside the target, flush, then rename over it: the file is either
/// the old one or the new one, never half of each.
fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), WriteError> {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let tmp = path.with_file_name(format!(".{name}.eh-tmp"));
    let io = |p: &Path| {
        let p = p.to_owned();
        move |e| WriteError::Io(p, e)
    };
    let mut f = File::create(&tmp).map_err(io(&tmp))?;
    f.write_all(bytes).map_err(io(&tmp))?;
    f.sync_all().map_err(io(&tmp))?;
    drop(f);
    fs::rename(&tmp, path).map_err(io(path))
}

fn set_aside_copy(state_dir: &Path, bytes: &[u8]) -> Result<PathBuf, WriteError> {
    fs::create_dir_all(state_dir).map_err(|e| WriteError::Io(state_dir.to_owned(), e))?;
    let mut n = 1;
    loop {
        let p = state_dir.join(format!("changed-{n}.txt"));
        match fs::OpenOptions::new().write(true).create_new(true).open(&p) {
            Ok(mut f) => {
                f.write_all(bytes)
                    .and_then(|()| f.sync_all())
                    .map_err(|e| WriteError::Io(p.clone(), e))?;
                return Ok(p);
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => n += 1,
            Err(e) => return Err(WriteError::Io(p, e)),
        }
    }
}

fn aside_copies(state_dir: &Path) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = fs::read_dir(state_dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .is_some_and(|n| n.to_string_lossy().starts_with("changed-"))
        })
        .collect();
    v.sort();
    v
}

fn sha(bytes: &[u8]) -> String {
    eh_identity::sha256_reader(bytes, None)
        .expect("reading memory cannot fail")
        .0
}
