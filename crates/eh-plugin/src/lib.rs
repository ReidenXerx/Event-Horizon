//! Bethesda plugin headers — masters and flags, and nothing more.
//!
//! ─── SCOPE, AND WHY IT IS THIS NARROW ───────────────────────────────────
//! Read the `TES4` header record of an `.esp`/`.esm`/`.esl`: the master list
//! and the record flags that carry the light/ESL bit. `esplugin` does far
//! more and is **GPL-3**, so it cannot live in this workspace (`deny.toml`);
//! pinning a recorded order needs the header and nothing else.
//!
//! ─── A PORT OF `pluginMasters.ts` / `pluginFlags.ts` ────────────────
//! Same format, same refusals. A plugin opens with a TES4 record: 4-byte
//! type, 4-byte data size, flags at offset 8, a 24-byte record header, then
//! subrecords — 4-byte type, 2-byte length, data. Masters are `MAST`
//! subrecords, NUL-terminated, in the system code page (Windows-1252 on
//! every Western install — same table `plugins.txt` needs, so it lives
//! here as [`cp1252`]).
//!
//! ─── "NEEDS NOTHING" IS THE ANSWER IT MUST NEVER GIVE BY MISTAKE ────────
//! A size field too small stops the walk early; a subrecord running past the
//! header loses the masters after it. Both used to read as "no masters" in
//! TypeScript, which passes every check. Both are refused here: no `HEDR`
//! seen, or an overrunning subrecord, means "could not read", never "none".
//!
//! Which bit means "light" depends on the game (0x200, but 0x100 on
//! Starfield). This crate returns the raw flags; the caller decides.

#![forbid(unsafe_code)]

pub mod cp1252;

use std::fs::File;
use std::io::{self, Read};
use std::path::Path;

/// Bytes of the TES4 record header before its subrecords.
const RECORD_HEADER_BYTES: usize = 24;
/// Type tag (4) + data size (2).
const SUBRECORD_HEADER_BYTES: usize = 6;
/// A real TES4 header with hundreds of masters is a few KB; the size comes
/// from the file, so a hostile one must not choose our allocation.
const MAX_HEADER_BYTES: u32 = 4 * 1024 * 1024;

/// Bit 0 of the record flags: the plugin is a master (ESM).
pub const FLAG_MASTER: u32 = 0x1;

/// What a plugin's header says.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Header {
    /// The record flags, raw.
    pub flags: u32,
    /// Masters, in the order the plugin declares them.
    pub masters: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HeaderError {
    NotFound,
    /// There, but not a Bethesda plugin we can read.
    NotAPlugin(String),
    /// There, but unreadable (permissions, I/O).
    Unreadable(String),
}

impl std::fmt::Display for HeaderError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotFound => write!(f, "not found"),
            Self::NotAPlugin(why) => write!(f, "not a readable plugin: {why}"),
            Self::Unreadable(why) => write!(f, "could not be read: {why}"),
        }
    }
}

impl std::error::Error for HeaderError {}

/// Read the masters and flags of the plugin at `path`.
pub fn read_header(path: &Path) -> Result<Header, HeaderError> {
    let mut f = File::open(path).map_err(|e| match e.kind() {
        io::ErrorKind::NotFound => HeaderError::NotFound,
        _ => HeaderError::Unreadable(e.to_string()),
    })?;
    let mut head = [0u8; RECORD_HEADER_BYTES];
    let got = read_full(&mut f, &mut head).map_err(|e| HeaderError::Unreadable(e.to_string()))?;
    if got < 12 {
        return Err(HeaderError::NotAPlugin(
            "too short to hold a TES4 header".into(),
        ));
    }
    if &head[0..4] != b"TES4" {
        return Err(HeaderError::NotAPlugin("no TES4 header".into()));
    }
    let data_size = u32::from_le_bytes([head[4], head[5], head[6], head[7]]);
    let flags = u32::from_le_bytes([head[8], head[9], head[10], head[11]]);
    if data_size > MAX_HEADER_BYTES {
        return Err(HeaderError::NotAPlugin(format!(
            "TES4 header claims {data_size} bytes, which is not a real header"
        )));
    }
    if got < RECORD_HEADER_BYTES {
        return Err(HeaderError::NotAPlugin(
            "the TES4 header is truncated".into(),
        ));
    }
    let mut data = vec![0u8; data_size as usize];
    let read = read_full(&mut f, &mut data).map_err(|e| HeaderError::Unreadable(e.to_string()))?;
    if read < data.len() {
        return Err(HeaderError::NotAPlugin(
            "the TES4 header is truncated".into(),
        ));
    }
    Ok(Header {
        flags,
        masters: masters_of(&data)?,
    })
}

fn masters_of(data: &[u8]) -> Result<Vec<String>, HeaderError> {
    let mut masters = Vec::new();
    let mut saw_hedr = false;
    let mut at = 0usize;
    while at + SUBRECORD_HEADER_BYTES <= data.len() {
        let kind = &data[at..at + 4];
        let size = u16::from_le_bytes([data[at + 4], data[at + 5]]) as usize;
        let start = at + SUBRECORD_HEADER_BYTES;
        let end = start + size;
        if end > data.len() {
            return Err(HeaderError::NotAPlugin(format!(
                "a subrecord at byte {at} of the TES4 header declares {size} bytes, which runs past the {} \
                 the header holds, so the master list could not be read in full",
                data.len()
            )));
        }
        if kind == b"HEDR" {
            saw_hedr = true;
        }
        if kind == b"MAST" {
            let raw = &data[start..end];
            let raw = raw.iter().position(|b| *b == 0).map_or(raw, |n| &raw[..n]);
            // Windows-1252, the system code page — identical to Latin-1
            // except 0x80..=0x9F, where a byte written as `’`/`€` must not
            // come back as a C1 control (see the cp1252 doc; the same
            // argument plugins.txt's reader makes for the same reason).
            let name = cp1252::decode(raw).trim().to_owned();
            if !name.is_empty() {
                masters.push(name);
            }
        }
        at = end;
    }
    if !saw_hedr {
        return Err(HeaderError::NotAPlugin(format!(
            "the TES4 header has no HEDR subrecord within the {} bytes it declares",
            data.len()
        )));
    }
    Ok(masters)
}

fn read_full(f: &mut File, buf: &mut [u8]) -> io::Result<usize> {
    let mut filled = 0;
    while filled < buf.len() {
        match f.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(filled)
}

/// Build a plugin file's bytes — for tests here and in crates that test
/// against plugins. Not a writer for real use.
pub fn synthetic_plugin(flags: u32, masters: &[&str]) -> Vec<u8> {
    let mut data = Vec::new();
    let mut sub = |kind: &[u8; 4], body: &[u8]| {
        data.extend_from_slice(kind);
        data.extend_from_slice(&(body.len() as u16).to_le_bytes());
        data.extend_from_slice(body);
    };
    sub(b"HEDR", &[0u8; 12]);
    for m in masters {
        let mut body = m.as_bytes().to_vec();
        body.push(0);
        sub(b"MAST", &body);
        sub(b"DATA", &[0u8; 8]);
    }
    let mut out = Vec::new();
    out.extend_from_slice(b"TES4");
    out.extend_from_slice(&(data.len() as u32).to_le_bytes());
    out.extend_from_slice(&flags.to_le_bytes());
    out.extend_from_slice(&[0u8; 12]);
    out.extend_from_slice(&data);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(bytes: &[u8]) -> (tempfile::TempDir, std::path::PathBuf) {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("x.esp");
        std::fs::write(&p, bytes).unwrap();
        (d, p)
    }

    #[test]
    fn masters_and_flags_are_read_in_declared_order() {
        let (_d, p) = write(&synthetic_plugin(
            0x201,
            &["Skyrim.esm", "Update.esm", "SkyUI_SE.esp"],
        ));
        let h = read_header(&p).unwrap();
        assert_eq!(h.flags, 0x201);
        assert_eq!(h.masters, ["Skyrim.esm", "Update.esm", "SkyUI_SE.esp"]);
    }

    #[test]
    fn a_latin1_master_name_is_read_as_latin1() {
        let mut bytes = synthetic_plugin(0, &["Caf\u{0}"]);
        // Patch the byte after "Caf" from NUL to 0xE9 (é in Latin-1), keeping a NUL after it.
        let at = bytes.windows(3).position(|w| w == b"Caf").unwrap() + 3;
        bytes[at] = 0xE9;
        bytes.insert(at + 1, 0);
        // Fix the sizes the insert changed: MAST length and TES4 data size.
        let mast = bytes.windows(4).position(|w| w == b"MAST").unwrap();
        let len = u16::from_le_bytes([bytes[mast + 4], bytes[mast + 5]]) + 1;
        bytes[mast + 4..mast + 6].copy_from_slice(&len.to_le_bytes());
        let size = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]) + 1;
        bytes[4..8].copy_from_slice(&size.to_le_bytes());
        let (_d, p) = write(&bytes);
        assert_eq!(read_header(&p).unwrap().masters, ["Café"]);
    }

    #[test]
    fn a_windows_1252_master_name_keeps_its_marks() {
        // 0x92 is `’` in Windows-1252 (and a C1 control in Latin-1): the
        // byte xEdit writes for an apostrophe in a mod name.
        let mut bytes = synthetic_plugin(0, &["Modes"]);
        let at = bytes.windows(3).position(|w| w == b"Mod").unwrap() + 3;
        bytes[at] = 0x92;
        let (_d, p) = write(&bytes);
        assert_eq!(read_header(&p).unwrap().masters, ["Mod\u{2019}s"]);
    }

    #[test]
    fn a_header_that_cannot_be_trusted_is_never_read_as_needing_nothing() {
        // dataSize too small: the walk would stop before HEDR.
        let mut small = synthetic_plugin(0, &["Skyrim.esm"]);
        small[4..8].copy_from_slice(&0u32.to_le_bytes());
        let (_d, p) = write(&small);
        assert!(
            matches!(read_header(&p), Err(HeaderError::NotAPlugin(why)) if why.contains("HEDR"))
        );

        // A MAST whose length runs past the header.
        let mut over = synthetic_plugin(0, &["Skyrim.esm", "Update.esm"]);
        let mast = over.windows(4).rposition(|w| w == b"MAST").unwrap();
        over[mast + 4..mast + 6].copy_from_slice(&5000u16.to_le_bytes());
        let (_d2, p2) = write(&over);
        assert!(
            matches!(read_header(&p2), Err(HeaderError::NotAPlugin(why)) if why.contains("runs past"))
        );
    }

    #[test]
    fn what_is_not_a_plugin_says_so() {
        let (_d, p) = write(b"PK\x03\x04 a zip");
        assert!(matches!(read_header(&p), Err(HeaderError::NotAPlugin(_))));
        let mut huge = synthetic_plugin(0, &[]);
        huge[4..8].copy_from_slice(&u32::MAX.to_le_bytes());
        let (_d2, p2) = write(&huge);
        assert!(
            matches!(read_header(&p2), Err(HeaderError::NotAPlugin(why)) if why.contains("not a real header"))
        );
        assert_eq!(
            read_header(Path::new("/nonexistent/x.esp")),
            Err(HeaderError::NotFound)
        );
    }
}
