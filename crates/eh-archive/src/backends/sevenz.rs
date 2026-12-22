use crate::format::Format;
use crate::writer::Writer;
use crate::{ArchiveError, Budget, Extraction};
use eh_progress::Task;
use sevenz_rust2::{ArchiveReader, Password};
use std::fs::File;
use std::path::Path;

fn failed(e: impl std::fmt::Display) -> ArchiveError {
    ArchiveError::Backend {
        format: Format::SevenZip,
        why: e.to_string(),
    }
}

pub(crate) fn extract(
    archive: &Path,
    dest: &Path,
    task: &Task,
    budget: Budget,
) -> Result<Extraction, ArchiveError> {
    // An encrypted 7z is a real thing in this ecosystem, but a password is a
    // question for a human, not something this layer can invent.
    let mut reader = ArchiveReader::open(archive, Password::new("")).map_err(failed)?;
    let entries = reader.archive().files.len();
    if entries > budget.entries {
        return Err(ArchiveError::TooManyEntries {
            entries,
            limit: budget.entries,
        });
    }
    // Declared sizes first: a bomb is refused before a byte is written, on
    // the numbers the container itself claims.
    let declared: u64 = reader.archive().files.iter().map(|f| f.size).sum();
    if declared > budget.bytes {
        return Err(ArchiveError::UnpackedTooLarge {
            so_far: Some(declared),
            limit: budget.bytes,
        });
    }
    task.set_total(entries as u64);

    let mut writer = Writer::new(dest, Format::SevenZip, budget);
    // The callback cannot return our error type, so an I/O failure or a
    // budget hit is carried out rather than swallowed: stop the walk, then
    // report it properly.
    let mut stopped: Option<ArchiveError> = None;

    let walked = reader.for_each_entries(|entry, stream| {
        let raw = entry.name.clone();
        if let Some(path) = writer.resolve(&raw) {
            let result: Result<(), ArchiveError> = if entry.is_directory {
                writer.make_dir(&path).map_err(ArchiveError::from)
            } else {
                (|| -> Result<(), ArchiveError> {
                    writer.prepare_parent(&path).map_err(ArchiveError::from)?;
                    let mut out = File::create(&path).map_err(ArchiveError::from)?;
                    let written = std::io::copy(stream, &mut out).map_err(ArchiveError::from)?;
                    writer.wrote_file(written)
                })()
            };
            if let Err(e) = result {
                stopped = Some(e);
                return Ok(false); // stop walking
            }
        }
        task.advance(1);
        Ok(true)
    });

    if let Some(e) = stopped {
        return Err(e);
    }
    walked.map_err(failed)?;
    Ok(writer.finish())
}
