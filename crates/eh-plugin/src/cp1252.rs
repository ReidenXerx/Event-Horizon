//! Windows-1252, the encoding the game's text fields and `plugins.txt` are
//! read and written in.
//!
//! libloadorder (what LOOT and Mod Organizer use) reads and writes the file
//! as Windows-1252 and refuses a name it cannot encode. Vortex writes Latin-1,
//! which agrees everywhere except 0x80–0x9F: `’` is 0x92 in Windows-1252 and
//! does not exist in Latin-1. Reading as Latin-1 would turn a name written
//! by either tool into a different name, so both directions live here — for
//! `plugins.txt` (eh-loadorder re-exports this) and for a plugin's MAST
//! names (this crate's TES4 reader), which the game writes in the system
//! code page.
//!
//! The five bytes Windows-1252 leaves undefined (0x81, 0x8D, 0x8F, 0x90,
//! 0x9D) decode to the C1 control of the same value, as the WHATWG table
//! does — every byte decodes, so nothing is lost before it is checked.

/// 0x80..=0x9F.
const HIGH: [char; 32] = [
    '\u{20AC}', '\u{0081}', '\u{201A}', '\u{0192}', '\u{201E}', '\u{2026}', '\u{2020}',
    '\u{2021}', //
    '\u{02C6}', '\u{2030}', '\u{0160}', '\u{2039}', '\u{0152}', '\u{008D}', '\u{017D}',
    '\u{008F}', //
    '\u{0090}', '\u{2018}', '\u{2019}', '\u{201C}', '\u{201D}', '\u{2022}', '\u{2013}',
    '\u{2014}', //
    '\u{02DC}', '\u{2122}', '\u{0161}', '\u{203A}', '\u{0153}', '\u{009D}', '\u{017E}', '\u{0178}',
];

pub fn decode(bytes: &[u8]) -> String {
    bytes
        .iter()
        .map(|&b| match b {
            0x80..=0x9F => HIGH[(b - 0x80) as usize],
            _ => b as char,
        })
        .collect()
}

/// Encode `s`, or name the first character Windows-1252 has no byte for.
pub fn encode(s: &str) -> Result<Vec<u8>, char> {
    s.chars()
        .map(|c| match c as u32 {
            0..=0x7F | 0xA0..=0xFF => Ok(c as u8),
            _ => HIGH
                .iter()
                .position(|&h| h == c)
                .map(|i| 0x80 + i as u8)
                .ok_or(c),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_byte_round_trips() {
        let all: Vec<u8> = (0..=255).collect();
        assert_eq!(encode(&decode(&all)).unwrap(), all);
    }

    #[test]
    fn the_range_where_latin1_differs_is_decoded_as_windows_1252() {
        assert_eq!(decode(b"Mod\x92s \x80.esp"), "Mod\u{2019}s \u{20AC}.esp");
        assert_eq!(encode("Caf\u{E9}\u{2019}.esp").unwrap(), b"Caf\xE9\x92.esp");
        assert_eq!(
            encode("\u{0416}.esp"),
            Err('\u{0416}'),
            "Cyrillic has no Windows-1252 byte"
        );
    }
}
