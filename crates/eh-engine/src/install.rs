//! The install loop: one collection package into one instance, mod by mod.
//!
//! ─── WHAT A RUN DOES ────────────────────────────────────────────────────
//!  1. Hold the instance (one run at a time), read the package, check it is
//!     for the instance's game and modpack.
//!  2. Refuse up front if Nexus downloads are needed and the account is not
//!     Premium — before mod 1, not at mod 900. (Premium-only for now:
//!     decided 2026-10-21.)
//!  3. Unpack the package into the instance, once per package file.
//!  4. For each mod, in the curator's install order: get its bytes (Nexus
//!     download, the package's `bundled/`, or an archive the user put in the
//!     library), then rebuild its staging folder by content.
//!
//! ─── SEQUENTIAL, AND RESUMABLE ──────────────────────────────────────────
//! One mod at a time — parallel installs lose files. A mod's staging folder
//! is built under a temporary name and renamed into place, and only then is
//! its receipt written; a run that stops anywhere leaves either a finished
//! mod or nothing, and the next run continues from the first unfinished one.
//!
//! The receipt holds a fingerprint of what the mod's folder was built from.
//! A new revision of the collection can keep a mod but change its files (a
//! different FOMOD choice, say); then the fingerprint differs and the mod is
//! rebuilt rather than skipped.
//!
//! ─── WHAT STOPS A RUN, AND WHAT DOES NOT ────────────────────────────────
//! A problem with ONE mod — removed from Nexus, different bytes, an archive
//! the user has not supplied — is recorded and the run moves on, unless the
//! curator set `strictMissingMods`, in which case it stops with the report
//! so far. A problem with the ACCOUNT — rejected key, rate limit, Nexus
//! unreachable — stops the run either way: every later mod would fail the
//! same way.
//!
//! This stages mods; it does not deploy them. Deployment is a separate step.

use crate::{read_package, stage_with, EngineError};
use eh_library::{Instance, Library, PackageRef};
use eh_nexus::{Client, NexusError};
use eh_progress::{Task, Unit};
use ehcoll::{EhcollMod, ModSource};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

/// What a run did, mod by mod.
#[derive(Debug, Clone, Default)]
pub struct InstallReport {
    /// Staged by this run.
    pub staged: Vec<String>,
    /// Already staged from the same files by an earlier run.
    pub already_staged: Vec<String>,
    pub failed: Vec<ModFailure>,
    /// External mods whose archive the user has to supply.
    pub needs_user: Vec<NeedsUser>,
    /// Why the run stopped before the last mod, when it did.
    pub stopped: Option<String>,
    /// How the run BEFORE this one ended, when it did not end cleanly: the
    /// marker an interrupted run leaves behind, so an install that died at
    /// 963 of 967 mods does not present as a machine with nothing installed.
    pub resumed_from: Option<PastRun>,
}

/// The marker an install leaves in the instance as it goes, and the shape a
/// finished run leaves behind.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct RunRecord {
    format: u32,
    package: String,
    /// `installing` while the loop runs; `complete`, `stopped` or
    /// `incomplete` after it. A file still saying `installing` belongs to a
    /// run that ended by no ending at all.
    phase: String,
    total: usize,
    staged: usize,
    failed: usize,
    needs_user: usize,
}

const RUN_RECORD: &str = "last-install.json";
const RUN_RECORD_FORMAT: u32 = 1;

/// What the run before this one recorded, when it is worth telling the
/// person at the screen about.
#[derive(Debug, Clone)]
pub struct PastRun {
    pub package: String,
    pub phase: String,
    pub total: usize,
    pub staged: usize,
    pub failed: usize,
    pub needs_user: usize,
}

fn run_record_path(instance: &Instance) -> PathBuf {
    instance.dir().join(RUN_RECORD)
}

/// Written with the instance lock held (this run's), so only this run
/// writes. Best-effort: the marker is how the next run talks about this
/// one, not the receipts themselves — losing it must not fail the install.
fn write_run_record(instance: &Instance, rec: &RunRecord) {
    let path = run_record_path(instance);
    let tmp = path.with_file_name(format!("{RUN_RECORD}.eh-part-{}", std::process::id()));
    let Ok(json) = serde_json::to_string_pretty(rec) else {
        return;
    };
    if fs::write(&tmp, json).is_ok() {
        let _ = fs::rename(&tmp, &path);
    } else {
        let _ = fs::remove_file(&tmp);
    }
}

fn read_run_record(instance: &Instance) -> Option<RunRecord> {
    let text = fs::read_to_string(run_record_path(instance)).ok()?;
    let rec: RunRecord = serde_json::from_str(&text).ok()?;
    (rec.format == RUN_RECORD_FORMAT).then_some(rec)
}

impl From<&InstallReport> for RunRecord {
    fn from(r: &InstallReport) -> Self {
        RunRecord {
            format: RUN_RECORD_FORMAT,
            package: String::new(),
            phase: if r.stopped.is_some() {
                "stopped".to_owned()
            } else if r.is_complete() {
                "complete".to_owned()
            } else {
                "incomplete".to_owned()
            },
            total: r.staged.len() + r.already_staged.len() + r.failed.len() + r.needs_user.len(),
            staged: r.staged.len(),
            failed: r.failed.len(),
            needs_user: r.needs_user.len(),
        }
    }
}

impl InstallReport {
    /// Every mod is staged.
    pub fn is_complete(&self) -> bool {
        self.failed.is_empty() && self.needs_user.is_empty() && self.stopped.is_none()
    }
}

#[derive(Debug, Clone)]
pub struct ModFailure {
    pub name: String,
    pub compare_key: String,
    pub why: String,
}

/// An external mod the collection does not carry and Nexus does not host.
#[derive(Debug, Clone)]
pub struct NeedsUser {
    pub name: String,
    pub compare_key: String,
    /// What the curator's file was called — a hint, never identity.
    pub expected_filename: String,
    /// The identity: the archive must hash to this. `None` when the mod is
    /// identified by its files alone and cannot be located by archive.
    pub sha256: Option<String>,
    pub instructions: Option<String>,
    pub url: Option<String>,
}

/// Install `package_path` into `instance`. `client` is needed only when a
/// mod must be downloaded from Nexus.
pub fn install_package(
    client: Option<&Client>,
    library: &Library,
    instance: &mut Instance,
    package_path: &Path,
    task: &Task,
) -> Result<InstallReport, EngineError> {
    let _lock = instance.lock().map_err(EngineError::Library)?;

    let package = read_package(package_path)?;
    let manifest = &package.manifest;
    if manifest.game.id != instance.config().game {
        return Err(EngineError::WrongGame {
            instance: instance.id().clone(),
            instance_game: instance.config().game,
            manifest_game: manifest.game.id,
        });
    }
    if let Some(p) = &instance.config().package {
        if p.id != manifest.package.id {
            return Err(EngineError::WrongPackage {
                instance: instance.id().clone(),
                installs: p.name.clone(),
                offered: manifest.package.name.clone(),
            });
        }
    }

    let mut mods: Vec<&EhcollMod> = manifest.mods.iter().collect();
    mods.sort_by_key(|m| m.state.install_order);

    require_premium_if_needed(client, library, instance, &mods)?;

    let (package_dir, package_sha) = unpack_package(instance, package_path, task)?;
    // Bound to this package — a newer revision of the same collection keeps
    // the binding current — with the file and its unpacked folder recorded,
    // so `eh install <instance>` and `eh feed` work without being handed it.
    instance
        .set_package(PackageRef {
            id: manifest.package.id.clone(),
            name: manifest.package.name.clone(),
            version: manifest.package.version.clone(),
            file: Some(
                fs::canonicalize(package_path).unwrap_or_else(|_| package_path.to_path_buf()),
            ),
            sha256: Some(package_sha),
        })
        .map_err(EngineError::Library)?;
    let mirror = package_dir.join("mirror");
    let mut mirror_index = eh_fomod::ContentIndex::new();
    if mirror.is_dir() {
        let hashing = task.child("hash package mirror files", None, Unit::Bytes);
        mirror_index
            .add_tree(&mirror, &hashing)
            .map_err(|e| EngineError::Io(mirror.clone(), e))?;
        hashing.done();
    }

    let strict = manifest.package.strict_missing_mods;
    let total_mods = mods.len();
    // How the run before this one ended. `installing` on the marker means it
    // ended by no ending at all — killed, powered off mid-run — which is
    // exactly the ending worth naming before this one takes over.
    let resumed_from = read_run_record(instance)
        .filter(|r| r.phase == "installing")
        .map(|r| PastRun {
            package: r.package,
            phase: r.phase,
            total: r.total,
            staged: r.staged,
            failed: r.failed,
            needs_user: r.needs_user,
        });
    write_run_record(
        instance,
        &RunRecord {
            format: RUN_RECORD_FORMAT,
            package: manifest.package.name.clone(),
            phase: "installing".to_owned(),
            total: mods.len(),
            staged: 0,
            failed: 0,
            needs_user: 0,
        },
    );
    let run = task.child(
        format!("install {}", manifest.package.name),
        Some(mods.len() as u64),
        Unit::Mods,
    );
    let mut report = InstallReport {
        resumed_from,
        ..InstallReport::default()
    };
    for m in mods {
        let step = run.child(&m.name, None, Unit::Steps);
        match install_one(
            client,
            library,
            instance,
            &package_dir,
            &mirror_index,
            m,
            &step,
        ) {
            Ok(Outcome::Staged) => {
                step.done();
                report.staged.push(m.name.clone());
            }
            Ok(Outcome::Already) => {
                step.skipped("already staged");
                report.already_staged.push(m.name.clone());
            }
            Ok(Outcome::NeedsUser(n)) => {
                step.skipped("needs the archive from you");
                report.needs_user.push(n);
                if strict {
                    report.stopped = Some(format!(
                        "{} is not available and the collection requires every mod (strictMissingMods)",
                        m.name
                    ));
                    break;
                }
            }
            Err(Failure::Mod(why)) => {
                step.failed(why.clone());
                report.failed.push(ModFailure {
                    name: m.name.clone(),
                    compare_key: m.compare_key.clone(),
                    why,
                });
                if strict {
                    report.stopped = Some(format!(
                        "{} failed and the collection requires every mod (strictMissingMods)",
                        m.name
                    ));
                    break;
                }
            }
            Err(Failure::Run(e)) => {
                step.failed(e.to_string());
                report.stopped = Some(format!("stopped at {}: {e}", m.name));
                break;
            }
        }
        run.advance(1);
        // The marker keeps pace with the loop: a run killed between mods has
        // its dying breath recorded as where it got to, with what it was.
        write_run_record(
            instance,
            &RunRecord {
                format: RUN_RECORD_FORMAT,
                package: manifest.package.name.clone(),
                phase: "installing".to_owned(),
                total: total_mods,
                staged: report.staged.len(),
                failed: report.failed.len(),
                needs_user: report.needs_user.len(),
            },
        );
    }
    let _ = fs::remove_dir(instance.work_dir());
    if report.is_complete() {
        run.done();
    } else {
        run.failed("not every mod is staged");
    }
    let mut final_record = RunRecord::from(&report);
    final_record.package = manifest.package.name.clone();
    write_run_record(instance, &final_record);
    Ok(report)
}

enum Outcome {
    Staged,
    Already,
    NeedsUser(NeedsUser),
}

enum Failure {
    /// This mod failed; the run can go on.
    Mod(String),
    /// Every later mod would fail the same way.
    Run(EngineError),
}

fn install_one(
    client: Option<&Client>,
    library: &Library,
    instance: &Instance,
    package_dir: &Path,
    mirror_index: &eh_fomod::ContentIndex,
    m: &EhcollMod,
    step: &Task,
) -> Result<Outcome, Failure> {
    let Some(fingerprint) = fingerprint(m) else {
        return Err(Failure::Mod(
            EngineError::NoStagingRecord(m.compare_key.clone()).to_string(),
        ));
    };
    let dest = instance.staging_dir_for(&m.compare_key);
    if instance.staged_fingerprint(&m.compare_key).as_deref() == Some(fingerprint.as_str())
        && dest.is_dir()
    {
        return Ok(Outcome::Already);
    }

    let mut archive: Option<PathBuf> = None;
    let mut extra: Vec<PathBuf> = Vec::new();
    match &m.source {
        ModSource::Nexus(src) => {
            let client = client.ok_or(Failure::Run(EngineError::NoNexusClient))?;
            let fetching = step.child("download", None, Unit::Bytes);
            match crate::fetch_nexus_mod(client, library, src, &fetching) {
                Ok(f) => {
                    fetching.done();
                    archive = Some(f.path);
                }
                Err(EngineError::Nexus(e)) => {
                    fetching.failed(e.to_string());
                    return Err(match e {
                        NexusError::InvalidKey(_)
                        | NexusError::NotPremium(_)
                        | NexusError::RateLimited(_)
                        | NexusError::Transport(_) => Failure::Run(EngineError::Nexus(e)),
                        // The API itself is sick: every remaining mod would
                        // burn the same failing call. Stop the run and say so
                        // once (an account-problem principle, applied to the
                        // service being down).
                        NexusError::Http { status, .. } if status >= 500 => {
                            Failure::Run(EngineError::Nexus(e))
                        }
                        NexusError::Unexpected(_) | NexusError::Io(_) => {
                            Failure::Run(EngineError::Nexus(e))
                        }
                        other => Failure::Mod(other.to_string()),
                    });
                }
                Err(e) => return Err(Failure::Mod(e.to_string())),
            }
        }
        ModSource::External(src) if src.bundled => {
            let sha = src.sha256.as_deref().unwrap_or_default();
            extra.push(package_dir.join("bundled").join(sha));
        }
        ModSource::External(src) => {
            // The collection's own archive, by its hash; else one the user
            // supplied that `eh feed` proved holds every staged file.
            let supplied = src
                .sha256
                .as_deref()
                .and_then(|sha| supplied_archive(library, sha))
                .or_else(|| {
                    instance
                        .supplied_sha(&m.compare_key)
                        .and_then(|sha| supplied_archive(library, &sha))
                });
            match supplied {
                Some(path) => archive = Some(path),
                None => {
                    return Ok(Outcome::NeedsUser(NeedsUser {
                        name: m.name.clone(),
                        compare_key: m.compare_key.clone(),
                        expected_filename: src.expected_filename.clone(),
                        sha256: src.sha256.clone(),
                        instructions: src.instructions.clone(),
                        url: src.url.clone(),
                    }))
                }
            }
        }
    }

    // Rebuild under a temporary name; the old folder (if any) and its receipt
    // go first, so a crash leaves no receipt naming a folder it does not
    // describe. Both live inside this instance's staging: ours to replace.
    instance
        .forget_staged(&m.compare_key)
        .map_err(|e| Failure::Mod(e.to_string()))?;
    let part = part_dir(&dest);
    for stale in [&part, &dest] {
        if stale.exists() {
            fs::remove_dir_all(stale)
                .map_err(|e| Failure::Mod(format!("{}: {e}", stale.display())))?;
        }
    }
    let extra_refs: Vec<&Path> = extra.iter().map(PathBuf::as_path).collect();
    stage_with(
        m,
        archive.as_deref(),
        mirror_index,
        &extra_refs,
        &instance.work_dir(),
        &part,
        step,
    )
    .map_err(|e| {
        let _ = fs::remove_dir_all(&part);
        Failure::Mod(e.to_string())
    })?;
    fs::rename(&part, &dest).map_err(|e| Failure::Mod(format!("{}: {e}", dest.display())))?;
    instance
        .record_staged(&m.compare_key, &fingerprint)
        .map_err(|e| Failure::Mod(e.to_string()))?;
    Ok(Outcome::Staged)
}

/// Before anything is downloaded: does this run need Nexus, and can it?
fn require_premium_if_needed(
    client: Option<&Client>,
    library: &Library,
    instance: &Instance,
    mods: &[&EhcollMod],
) -> Result<(), EngineError> {
    let needs_download = mods.iter().any(|m| {
        let ModSource::Nexus(src) = &m.source else {
            return false;
        };
        let staged = fingerprint(m).is_some_and(|fp| {
            instance.staged_fingerprint(&m.compare_key).as_deref() == Some(fp.as_str())
        });
        // Presence is not proof: a stored archive with the right NAME and
        // wrong bytes would sail past the gate and fail mid-run (NS-1: a
        // cache hit proves the bytes, or it is not a hit).
        let stored = supplied_archive(library, &src.sha256).is_some();
        !staged && !stored
    });
    if !needs_download {
        return Ok(());
    }
    let client = client.ok_or(EngineError::NoNexusClient)?;
    let account = client.validate().map_err(EngineError::Nexus)?;
    if !account.is_premium {
        return Err(EngineError::PremiumRequired(account.name));
    }
    Ok(())
}

/// The archive for an external mod, if the user has put it in the library's
/// downloads under its hash and its bytes match.
pub(crate) fn supplied_archive(library: &Library, sha256: &str) -> Option<PathBuf> {
    let path = library.archive_path(sha256).ok()?;
    let (got, _) = eh_identity::sha256_file(&path, None).ok()?;
    (got == sha256).then_some(path)
}

/// Unpack the package into the instance, once per package FILE: the folder
/// is named by the file's SHA-256, built under a temporary name and renamed
/// into place, so an existing folder is always a complete unpacking.
fn unpack_package(
    instance: &Instance,
    package_path: &Path,
    task: &Task,
) -> Result<(PathBuf, String), EngineError> {
    let hashing = task.child("check package", None, Unit::Bytes);
    let (sha, _) = eh_identity::sha256_file(package_path, Some(&hashing))
        .map_err(|e| EngineError::Io(package_path.to_path_buf(), e))?;
    hashing.done();
    let root = instance.package_dir();
    let dir = root.join(&sha);
    if dir.is_dir() {
        return Ok((dir, sha));
    }
    let part = part_dir(&dir);
    if part.exists() {
        fs::remove_dir_all(&part).map_err(|e| EngineError::Io(part.clone(), e))?;
    }
    let unpacking = task.child("unpack package", None, Unit::Files);
    let extraction =
        eh_archive::extract(package_path, &part, &unpacking).map_err(EngineError::Archive)?;
    if !extraction.refused.is_empty() {
        let _ = fs::remove_dir_all(&part);
        return Err(EngineError::Unexpected(format!(
            "the package has {} entries that would write outside its folder; it was changed after it \
             was built. Download it again.",
            extraction.refused.len()
        )));
    }
    unpacking.done();
    fs::rename(&part, &dir).map_err(|e| EngineError::Io(dir.clone(), e))?;
    Ok((dir, sha))
}

pub(crate) fn part_dir(dir: &Path) -> PathBuf {
    let name = dir
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    dir.with_file_name(format!(".eh-part-{name}"))
}

/// What a mod's staging folder is built from: its source identity and its
/// recorded files. Same fingerprint, same folder.
pub(crate) fn fingerprint(m: &EhcollMod) -> Option<String> {
    let files = m.state.staging_files.as_ref()?;
    let mut lines: Vec<String> = files
        .iter()
        .map(|f| {
            format!(
                "{}\t{}\t{}",
                f.path,
                f.size,
                f.sha256.as_deref().unwrap_or("-")
            )
        })
        .collect();
    lines.sort();
    let source = match &m.source {
        ModSource::Nexus(s) => format!("nexus\t{}", s.sha256),
        ModSource::External(s) => format!(
            "external\t{}\t{}",
            s.sha256.as_deref().unwrap_or("-"),
            s.bundled
        ),
    };
    let text = format!("{}\n{source}\n{}", m.compare_key, lines.join("\n"));
    eh_identity::sha256_reader(text.as_bytes(), None)
        .ok()
        .map(|(h, _)| h)
}
