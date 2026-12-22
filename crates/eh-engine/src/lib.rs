//! Orchestration. The only thing a user interface may depend on.
//!
//! ─── SCOPE ──────────────────────────────────────────────────────────
//! Drives verify → download/extract → reconstruct-from-content → deploy →
//! load order → receipt, and owns resume-after-crash. Every shell — the CLI
//! today, Tauri later, a Vortex sidecar if the extension ever switches — is
//! a thin adapter over this.
//!
//! ─── NO RESOLVER, NO REPLAY ─────────────────────────────────────────
//! This build rebuilds a mod's staging from the manifest's recorded file
//! list, by content, and never evaluates a FOMOD script: the curator's
//! answers are already folded into those lists at build time. The
//! distinction the resolver crate sketches ("is this the same mod?") is
//! answered by the manifest's compareKey before staging; FOMOD replay, if
//! it is ever built, lives behind eh-fomod.
//!
//! ─── NS-4: SHELLS HOLD NO LOGIC ─────────────────────────────────────────
//! `eh-cli` and any future `eh-tauri` must contain nothing that is not
//! reachable from here. The moment a GUI grows its own install path,
//! "unification" becomes a rewrite and the project has two installers that
//! disagree. This is how most mod managers acquire their second, worse one.
//!
//! ─── SEQUENTIAL, NOT CONCURRENT ─────────────────────────────────────────
//! Installing one mod at a time is a correctness property, not a performance
//! oversight. Parallel installs lose files.
//!
//! ─── EVERY ENDING LEAVES A TRACE ────────────────────────────────────────
//! Success writes a receipt; a crash leaves a marker; a cancelled or failed
//! run records which phase it stopped in and how far it got. A run that
//! stopped at 963 of 967 mods must not present as a machine with nothing
//! installed.
//!
//! STATUS: the pipeline end to end — install, deploy, purge and verify, with
//! the curator's load order written on deploy, put back on purge, and
//! watched by verify.

#![forbid(unsafe_code)]

mod install;
mod supply;

pub use install::{install_package, InstallReport, ModFailure, NeedsUser};
pub use supply::{
    feed, feed_folder, find_mod_by_query, instance_manifest, missing, Fed, FedFolder, Wanted,
};

use eh_progress::Task;
use std::path::{Path, PathBuf};

/// Unpack one archive into a directory.
///
/// A passthrough today, and it exists so the CLI does not reach past the
/// engine into `eh-archive` (NS-4). When extraction grows the things a real
/// install needs — retry on a partial read, quarantining a mod whose archive
/// refused entries — it grows HERE, and every shell gets it for free.
pub fn unpack(
    archive: &Path,
    dest: &Path,
    task: &Task,
) -> Result<eh_archive::Extraction, eh_archive::ArchiveError> {
    eh_archive::extract(archive, dest, task)
}

// ───────────────────────────────────────────────────────────────────────────
// Manifest
// ───────────────────────────────────────────────────────────────────────────

/// Read and validate a `manifest.json` from disk.
pub fn load_manifest(path: &Path) -> Result<ehcoll::ParseOutcome, EngineError> {
    let raw = std::fs::read_to_string(path).map_err(|e| EngineError::Io(path.to_path_buf(), e))?;
    ehcoll::parse_manifest(&raw).map_err(EngineError::Manifest)
}

/// The mod a manifest knows by `compare_key`.
pub fn find_mod<'m>(
    manifest: &'m ehcoll::EhcollManifest,
    compare_key: &str,
) -> Option<&'m ehcoll::EhcollMod> {
    manifest.mods.iter().find(|m| m.compare_key == compare_key)
}

// ───────────────────────────────────────────────────────────────────────────
// Packages
// ───────────────────────────────────────────────────────────────────────────

/// The deployment planner and its types, re-exported for shells.
pub mod deploy {
    pub use eh_deploy::*;
}

/// A deployment plan, and what still stands between it and the game.
#[derive(Debug, Clone)]
pub struct DeployPreview {
    pub collection: String,
    pub game: ehcoll::SupportedGameId,
    pub game_dir: std::path::PathBuf,
    pub plan: eh_deploy::DeployPlan,
    /// Mods the plan deploys whose staging is not built from their current
    /// files yet — `eh install` first.
    pub unstaged: Vec<String>,
    /// compareKey → name, for showing people mods rather than keys.
    pub names: std::collections::HashMap<String, String>,
}

impl DeployPreview {
    /// A mod's name, or its key when the manifest has no such mod.
    pub fn name<'a>(&'a self, key: &'a str) -> &'a str {
        self.names.get(key).map(String::as_str).unwrap_or(key)
    }
}

/// Plan the deployment of the collection an instance has installed. Reads
/// nothing in the game folder and writes nothing anywhere.
pub fn deploy_preview(instance: &eh_library::Instance) -> Result<DeployPreview, EngineError> {
    let (manifest, _) = instance_manifest(instance)?;
    let plan = eh_deploy::plan(manifest.game.id, &manifest.mods, &manifest.rules)
        .map_err(EngineError::Plan)?;
    let by_key: std::collections::HashMap<&str, &ehcoll::EhcollMod> = manifest
        .mods
        .iter()
        .map(|m| (m.compare_key.as_str(), m))
        .collect();
    let unstaged = plan
        .order
        .iter()
        .filter(|k| {
            let fp = install::fingerprint(by_key[k.as_str()]);
            fp.is_none()
                || instance.staged_fingerprint(k) != fp
                || !instance.staging_dir_for(k).is_dir()
        })
        .cloned()
        .collect();
    Ok(DeployPreview {
        collection: manifest.package.name.clone(),
        game: manifest.game.id,
        game_dir: instance.config().game_dir.clone(),
        names: manifest
            .mods
            .iter()
            .map(|m| (m.compare_key.clone(), m.name.clone()))
            .collect(),
        plan,
        unstaged,
    })
}

/// Pre-flight: check the plan against the real game folder. Reads the game
/// folder; the only write is a hardlink test file, removed at once.
pub fn deploy_check(
    instance: &eh_library::Instance,
) -> Result<(DeployPreview, eh_deploy::Preflight), EngineError> {
    let preview = deploy_preview(instance)?;
    let staging_of = |k: &str| instance.staging_dir_for(k);
    // Files an earlier Event Horizon deployment placed — including one that
    // stopped halfway — are replaced, never mistaken for foreign files.
    let record = eh_deploy::Store::new(instance.dir())
        .load()
        .map_err(EngineError::Apply)?;
    let ours = eh_deploy::ours(&record, &instance.config().game_dir);
    let check = eh_deploy::preflight(
        &preview.plan,
        &eh_deploy::Layout {
            game: preview.game,
            game_dir: &instance.config().game_dir,
            staging_root: &instance.staging_root(),
            staging_of: &staging_of,
            ours: &ours,
        },
    );
    Ok((preview, check))
}

/// What deploying did.
#[derive(Debug, Clone)]
pub struct Deployed {
    pub applied: eh_deploy::Applied,
    /// What an earlier deployment placed that this plan no longer has —
    /// taken out, its backups put back.
    pub pruned: eh_deploy::Purged,
    /// Whether this run finished one that had been interrupted.
    pub resumed: bool,
    /// The load-order step. The files are what the deployment succeeded on;
    /// a load order that was not written is a note, never a failure.
    pub load_order: LoadOrderStep,
}

/// What `deploy` did about the curator's load order, after the files landed.
#[derive(Debug, Clone)]
pub enum LoadOrderStep {
    /// The curator's order is in the game's `plugins.txt`; the file that was
    /// there is kept, and `eh loadorder --restore --yes` puts it back.
    Written(Box<LoadOrderWritten>),
    /// The collection pins no plugin order, so `plugins.txt` is not ours to
    /// touch.
    NoPlugins,
    /// Not written, and why. The deployment itself still succeeded.
    Skipped(String),
}

/// (compareKey, staged path) → the curator's record of that file. The one
/// oracle for both [`verify`] and what [`deploy`] stores in the link's
/// record, so the two cannot drift.
fn curator_expectations(
    manifest: &ehcoll::EhcollManifest,
) -> std::collections::HashMap<(String, String), eh_deploy::Expected> {
    let mut expected_by: std::collections::HashMap<(String, String), eh_deploy::Expected> =
        std::collections::HashMap::new();
    for m in &manifest.mods {
        for f in m.state.staging_files.as_deref().unwrap_or_default() {
            expected_by.insert(
                (m.compare_key.clone(), f.path.clone()),
                eh_deploy::Expected {
                    size: f.size,
                    sha256: f.sha256.clone(),
                },
            );
        }
    }
    expected_by
}

/// Whether deploying now would be allowed, and by the same gate `deploy`
/// itself applies — `deploy --dry-run` answers with this, so a preview and
/// the run it previews cannot drift into disagreeing about "deployable".
pub fn deployable(preview: &DeployPreview, check: &eh_deploy::Preflight) -> bool {
    preview.plan.is_deployable() && preview.unstaged.is_empty() && check.is_clear()
}

/// Deploy the instance's collection into its game folder, as hardlinks.
/// Refuses unless every mod is staged and pre-flight is clear.
pub fn deploy(instance: &eh_library::Instance, task: &Task) -> Result<Deployed, EngineError> {
    let _lock = instance.lock().map_err(EngineError::Library)?;
    let store = eh_deploy::Store::new(instance.dir());
    let resumed = store.interrupted();
    let (preview, check) = deploy_check(instance)?;
    if !preview.unstaged.is_empty() {
        return Err(EngineError::NotStaged(preview.unstaged.len()));
    }
    let game_dir = &instance.config().game_dir;
    let backups = backups_root(instance);
    // What the curator recorded per staged file: the record takes it at
    // link time, so a later link can be proved to still hold those bytes.
    let (manifest, _) = instance_manifest(instance)?;
    let expected_by = curator_expectations(&manifest);
    let expected_sha = |k: &str, p: &str| {
        expected_by
            .get(&(k.to_owned(), p.to_owned()))
            .and_then(|e| e.sha256.clone())
    };
    let applied = eh_deploy::apply(
        &preview.plan,
        &check,
        game_dir,
        &backups,
        &store,
        &expected_sha,
        task,
    )
    .map_err(EngineError::Apply)?;
    // Then what the plan no longer has: out, with its backups put back.
    let keep: std::collections::BTreeSet<String> = check
        .placed
        .iter()
        .map(|p| {
            p.dest
                .strip_prefix(game_dir)
                .unwrap_or(&p.dest)
                .to_string_lossy()
                .replace('\\', "/")
        })
        .collect();
    let pruned = eh_deploy::prune(&store, game_dir, &backups, &keep).map_err(EngineError::Purge)?;
    // Then the load order. The files are already where the game reads them;
    // every reason not to write `plugins.txt` now is a note, not a failed
    // deployment — `eh loadorder --dry-run` says what stands in the way.
    let load_order = match write_load_order(instance) {
        Ok(w) => LoadOrderStep::Written(Box::new(w)),
        Err(EngineError::NoPluginOrder) => LoadOrderStep::NoPlugins,
        Err(e) => LoadOrderStep::Skipped(e.to_string()),
    };
    Ok(Deployed {
        applied,
        pruned,
        resumed,
        load_order,
    })
}

fn backups_root(instance: &eh_library::Instance) -> std::path::PathBuf {
    instance.staging_root().join(".eh-backups")
}

/// What purging did.
#[derive(Debug, Clone, Default)]
pub struct Purged {
    /// The deployment's files.
    pub files: eh_deploy::Purged,
    /// The user's `plugins.txt`, put back when this instance had written one.
    pub plugins_txt: Option<eh_loadorder::Restored>,
}

/// Take the whole deployment out of the game folder and put every backed-up
/// file back. Checks every backup before changing anything.
pub fn purge(instance: &eh_library::Instance) -> Result<Purged, EngineError> {
    let _lock = instance.lock().map_err(EngineError::Library)?;
    let store = eh_deploy::Store::new(instance.dir());
    if !store.has_deployment() && !eh_loadorder::has_written(&loadorder_dir(instance)) {
        return Ok(Purged::default());
    }
    // The user's plugins.txt goes back first: its restore checks the kept
    // original before changing anything, so a purge that cannot finish
    // leaves everything as it was (NS-2). A run that failed after this
    // re-runs cleanly — the restore is a no-op then.
    let plugins_txt = eh_loadorder::restore_plugins_txt(&loadorder_dir(instance))
        .map_err(EngineError::LoadOrderWrite)?;
    let mut files = eh_deploy::Purged::default();
    if store.has_deployment() {
        files = eh_deploy::purge(&store, &instance.config().game_dir, &backups_root(instance))
            .map_err(EngineError::Purge)?;
    }
    Ok(Purged { files, plugins_txt })
}

/// `eh purge --dry-run`: what [`purge`] would change, before anything is
/// allowed to change. Same checks, same rules, nothing mutated.
#[derive(Debug, Clone, Default)]
pub struct PurgePreview {
    /// The deployment's files.
    pub deploy: eh_deploy::PurgePreview,
    /// The user's `plugins.txt` this instance wrote, and what putting it
    /// back would do — `None` when it never wrote one.
    pub plugins_txt: Option<eh_loadorder::PendingRestore>,
}

pub fn purge_preview(instance: &eh_library::Instance) -> Result<PurgePreview, EngineError> {
    let _lock = instance.lock().map_err(EngineError::Library)?;
    let store = eh_deploy::Store::new(instance.dir());
    let plugins_txt = eh_loadorder::pending_restore(&loadorder_dir(instance))
        .map_err(EngineError::LoadOrderWrite)?;
    let deploy = if store.has_deployment() {
        eh_deploy::purge_preview(&store, &instance.config().game_dir, &backups_root(instance))
            .map_err(EngineError::Purge)?
    } else {
        eh_deploy::PurgePreview::default()
    };
    Ok(PurgePreview {
        deploy,
        plugins_txt,
    })
}

/// What `eh verify` found.
#[derive(Debug, Clone)]
pub struct VerifyReport {
    pub verified: eh_deploy::Verified,
    /// Mods whose staged files are themselves wrong: they must be staged
    /// again from their archives (see [`forget_for_restage`]).
    pub restage: Vec<String>,
    /// compareKey → name.
    pub names: std::collections::HashMap<String, String>,
    /// The load-order side, when something is deployed: what is in the
    /// game's `plugins.txt` against the curator's order. `None` when
    /// nothing is deployed, so there is nothing to have written.
    pub load_order: Option<LoadOrderVerified>,
}

/// The integrity pass (NS-4): check every planned file against the
/// curator's record — in the game folder when deployed, else in staging.
/// Reads only; writes nothing anywhere.
pub fn verify(
    instance: &eh_library::Instance,
    quick: bool,
    task: &Task,
) -> Result<VerifyReport, EngineError> {
    let (manifest, _) = instance_manifest(instance)?;
    let preview = deploy_preview(instance)?;
    let expected_by = curator_expectations(&manifest);
    let expected = |k: &str, p: &str| expected_by.get(&(k.to_owned(), p.to_owned())).cloned();
    let staging_of = |k: &str| instance.staging_dir_for(k);
    let store = eh_deploy::Store::new(instance.dir());
    let verified = if store.has_deployment() {
        let record = store.load().map_err(EngineError::Apply)?;
        let nobody = std::collections::BTreeSet::new();
        let located = eh_deploy::locate(
            &preview.plan,
            &eh_deploy::Layout {
                game: preview.game,
                game_dir: &instance.config().game_dir,
                staging_root: &instance.staging_root(),
                staging_of: &staging_of,
                ours: &nobody,
            },
        );
        eh_deploy::verify_deployment(
            &preview.plan,
            &located,
            &record,
            &instance.config().game_dir,
            &expected,
            quick,
            task,
        )
    } else {
        eh_deploy::verify_staging(&preview.plan, &staging_of, &expected, quick, task)
    };
    // Outside a deployment, any wrong or missing staged file means restage.
    let mut restage: Vec<String> = verified
        .findings
        .iter()
        .filter(|f| f.needs_restage() || !verified.deployment)
        .map(|f| f.mod_key.clone())
        .collect();
    restage.sort();
    restage.dedup();
    let load_order = if store.has_deployment() {
        Some(loadorder_state(instance)?)
    } else {
        None
    };
    Ok(VerifyReport {
        verified,
        restage,
        names: preview.names,
        load_order,
    })
}

/// Forget the staging receipts of `mods`, so the next `eh install` stages
/// them again from their archives instead of trusting what is there.
pub fn forget_for_restage(
    instance: &eh_library::Instance,
    mods: &[String],
) -> Result<usize, EngineError> {
    for k in mods {
        instance.forget_staged(k).map_err(EngineError::Library)?;
    }
    Ok(mods.len())
}

/// The load-order types, re-exported for shells.
pub mod loadorder {
    pub use eh_loadorder::*;
}

/// Where the instance's game keeps its per-user files: the prefix set on
/// the instance, else the one Steam made for the game folder.
pub fn game_paths(instance: &eh_library::Instance) -> Result<eh_loadorder::GamePaths, EngineError> {
    let c = instance.config();
    let prefix = c
        .prefix
        .clone()
        .or_else(|| eh_loadorder::steam_prefix(&c.game_dir))
        .ok_or(EngineError::Locate(eh_loadorder::LocateError::NoPrefix))?;
    eh_loadorder::locate(c.game, &c.game_dir, &prefix).map_err(EngineError::Locate)
}

/// Set the instance's Wine prefix, refusing a folder that is not one.
pub fn set_prefix(
    instance: &mut eh_library::Instance,
    prefix: &Path,
) -> Result<eh_loadorder::GamePaths, EngineError> {
    let paths = eh_loadorder::locate(instance.config().game, &instance.config().game_dir, prefix)
        .map_err(EngineError::Locate)?;
    instance
        .set_prefix(Some(prefix.to_path_buf()))
        .map_err(EngineError::Library)?;
    Ok(paths)
}

/// What `eh loadorder --dry-run` found.
#[derive(Debug, Clone)]
pub struct LoadOrderReport {
    pub game: ehcoll::SupportedGameId,
    pub collection: String,
    pub check: eh_loadorder::Check,
    /// Where `plugins.txt` is — `None` when the prefix is not known yet.
    pub plugins_txt: Option<std::path::PathBuf>,
    /// Why the prefix is not known, when it is not: the user's own plugins'
    /// state then cannot be read, and they are counted as off.
    pub prefix_problem: Option<String>,
    /// Whether the collection pins a plugin order at all. When it does not,
    /// `plugins.txt` is not ours to write and there is nothing to watch.
    pub has_order: bool,
}

fn is_plugin_name(name: &str) -> bool {
    let lower = name.to_lowercase();
    lower.ends_with(".esp") || lower.ends_with(".esm") || lower.ends_with(".esl")
}

/// Check the curator's load order against what will be in `Data/` after
/// deploying. Reads only — plugin headers come from staging for the
/// collection's plugins, so this works before anything is deployed.
pub fn loadorder_check(instance: &eh_library::Instance) -> Result<LoadOrderReport, EngineError> {
    let (manifest, _) = instance_manifest(instance)?;
    let preview = deploy_preview(instance)?;
    let game_dir = &instance.config().game_dir;
    let staging_of = |k: &str| instance.staging_dir_for(k);
    let nobody = std::collections::BTreeSet::new();
    let located = eh_deploy::locate(
        &preview.plan,
        &eh_deploy::Layout {
            game: preview.game,
            game_dir,
            staging_root: &instance.staging_root(),
            staging_of: &staging_of,
            ours: &nobody,
        },
    );
    let ignore_case = |dir: &Path, name: &str| {
        std::fs::read_dir(dir)
            .ok()
            .and_then(|it| {
                it.flatten()
                    .find(|e| e.file_name().to_string_lossy().eq_ignore_ascii_case(name))
            })
            .map(|e| e.path())
    };
    let data_dir = ignore_case(game_dir, "Data").unwrap_or_else(|| game_dir.join("Data"));

    // The collection's plugins: what it deploys to the top of Data/.
    let mut available: Vec<eh_loadorder::Available> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for p in &located.placed {
        let Some(name) = p.dest.file_name().map(|n| n.to_string_lossy().into_owned()) else {
            continue;
        };
        let in_data = p.dest.parent().is_some_and(|d| {
            d.to_string_lossy()
                .eq_ignore_ascii_case(&data_dir.to_string_lossy())
        });
        if in_data && is_plugin_name(&name) && seen.insert(name.to_lowercase()) {
            available.push(eh_loadorder::Available {
                name,
                path: p.source.clone(),
                from_collection: true,
            });
        }
    }
    // Everything else there: the game's, Creation Club, the user's — but not
    // files an earlier deployment left that this plan drops (redeploy
    // removes those).
    let record = eh_deploy::Store::new(instance.dir())
        .load()
        .map_err(EngineError::Apply)?;
    let ours = eh_deploy::ours(&record, game_dir);
    for e in std::fs::read_dir(&data_dir).into_iter().flatten().flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if e.path().is_file()
            && is_plugin_name(&name)
            && !ours.contains(&e.path())
            && seen.insert(name.to_lowercase())
        {
            available.push(eh_loadorder::Available {
                name,
                path: e.path(),
                from_collection: false,
            });
        }
    }

    let rules = eh_loadorder::rules(preview.game);
    let ccc: Vec<String> = rules
        .ccc_file
        .and_then(|f| ignore_case(game_dir, f))
        .and_then(|p| std::fs::read(p).ok())
        .map(|b| {
            eh_loadorder::parse_plugins_txt(&b, eh_loadorder::PluginsTxtFormat::Original)
                .into_iter()
                .map(|(n, _)| n)
                .collect()
        })
        .unwrap_or_default();
    let (plugins_txt, prefix_problem) = match game_paths(instance) {
        Ok(p) => (Some(p.plugins_txt), None),
        Err(e) => (None, Some(e.to_string())),
    };
    let current = plugins_txt
        .as_ref()
        .and_then(|p| std::fs::read(p).ok())
        .map(|b| {
            eh_loadorder::parse_plugins_txt(&b, eh_loadorder::plugins_txt_format(preview.game))
        })
        .unwrap_or_default();
    let check = eh_loadorder::check(
        &eh_loadorder::Input {
            game: preview.game,
            order: &manifest.plugins.order,
            light_flag_bit: manifest.plugins.light_flag_bit,
            available: &available,
            ccc: &ccc,
            current: &current,
        },
        &|p: &Path| eh_plugin::read_header(p),
    );
    Ok(LoadOrderReport {
        game: preview.game,
        collection: preview.collection,
        check,
        plugins_txt,
        prefix_problem,
        has_order: !manifest.plugins.order.is_empty(),
    })
}

/// What `eh loadorder --yes` wrote.
#[derive(Debug, Clone)]
pub struct LoadOrderWritten {
    pub report: LoadOrderReport,
    pub written: eh_loadorder::Written,
    /// Names outside ASCII — the game reads them through the prefix's code page.
    pub non_ascii: Vec<String>,
}

/// Where an instance keeps the `plugins.txt` it replaced.
fn loadorder_dir(instance: &eh_library::Instance) -> std::path::PathBuf {
    instance.dir().join("loadorder")
}

/// Write the checked load order to the game's `plugins.txt`, keeping the
/// file that was there to put back later. Refuses while anything in the
/// check blocks, and before anything is deployed.
pub fn loadorder_write(instance: &eh_library::Instance) -> Result<LoadOrderWritten, EngineError> {
    let _lock = instance.lock().map_err(EngineError::Library)?;
    write_load_order(instance)
}

/// [`loadorder_write`] for a caller that holds the instance lock.
fn write_load_order(instance: &eh_library::Instance) -> Result<LoadOrderWritten, EngineError> {
    if !eh_deploy::Store::new(instance.dir()).has_deployment() {
        return Err(EngineError::NotDeployed);
    }
    let report = loadorder_check(instance)?;
    if !report.has_order {
        return Err(EngineError::NoPluginOrder);
    }
    let paths = game_paths(instance)?;
    if report.check.blocks() {
        let n = report.check.findings.iter().filter(|f| f.blocks()).count()
            + usize::from(report.check.over_limit());
        return Err(EngineError::LoadOrderBlocked(n));
    }
    let rendered =
        eh_loadorder::render(report.game, &report.check.lines).map_err(EngineError::Render)?;
    let written = eh_loadorder::write_plugins_txt(
        &paths.plugins_txt,
        &rendered.bytes,
        &loadorder_dir(instance),
    )
    .map_err(EngineError::LoadOrderWrite)?;
    Ok(LoadOrderWritten {
        report,
        written,
        non_ascii: rendered.non_ascii,
    })
}

/// Put back the `plugins.txt` this instance replaced. `None` when it never
/// wrote one.
pub fn loadorder_restore(
    instance: &eh_library::Instance,
) -> Result<Option<eh_loadorder::Restored>, EngineError> {
    let _lock = instance.lock().map_err(EngineError::Library)?;
    eh_loadorder::restore_plugins_txt(&loadorder_dir(instance)).map_err(EngineError::LoadOrderWrite)
}

/// `eh verify`'s view of the curator's load order in the game's
/// `plugins.txt`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LoadOrderState {
    /// It holds the order the curator pinned, as `deploy` wrote it.
    AsCurator,
    /// It changed since deploying: not the order the curator pinned.
    Drifted,
    /// This instance never wrote one, or the user's own was put back.
    NotOurs,
    /// The collection pins no plugin order, so `plugins.txt` is not ours
    /// to touch and there is nothing to watch.
    NoPlugins,
    /// The order cannot be written: this many problems would break the game.
    Blocked(usize),
    /// Writing or comparing is not possible, and why — no known prefix, a
    /// name the file cannot hold, a game this build does not write yet.
    CannotWrite(String),
}

/// The state, with the check behind it when one ran.
#[derive(Debug, Clone)]
pub struct LoadOrderVerified {
    pub state: LoadOrderState,
    pub report: Option<LoadOrderReport>,
}

/// What is in the game's `plugins.txt` against the curator's order. Reads
/// only; it is what `verify` reports and what `deploy --dry-run` previews.
pub fn loadorder_state(instance: &eh_library::Instance) -> Result<LoadOrderVerified, EngineError> {
    let report = loadorder_check(instance)?;
    let state = if !report.has_order {
        LoadOrderState::NoPlugins
    } else if let Some(why) = &report.prefix_problem {
        LoadOrderState::CannotWrite(why.clone())
    } else {
        let n = report.check.findings.iter().filter(|f| f.blocks()).count()
            + usize::from(report.check.over_limit());
        if n > 0 {
            LoadOrderState::Blocked(n)
        } else {
            // The render is the write's dress rehearsal: a name the file
            // cannot hold, or a game whose order is in file times, means
            // deploy did not (could not) write it.
            match eh_loadorder::render(report.game, &report.check.lines) {
                Err(e) => LoadOrderState::CannotWrite(e.to_string()),
                Ok(_) => {
                    // What the game will read there, compared against the same
                    // lines: a reformat by another tool is not drift, while a
                    // moved plugin or a toggled one of ours is. The user's own
                    // plugins keep the state their file gives them, so those
                    // never read as drift.
                    let expected: Vec<(String, bool)> = report
                        .check
                        .lines
                        .iter()
                        .filter(|l| {
                            !matches!(
                                l.origin,
                                eh_loadorder::Origin::Native | eh_loadorder::Origin::CreationClub
                            )
                        })
                        .map(|l| (l.name.to_lowercase(), l.enabled))
                        .collect();
                    let path = report.plugins_txt.clone().ok_or_else(|| {
                        EngineError::Unexpected("the prefix is known, so plugins.txt is too".into())
                    })?;
                    let there: Vec<(String, bool)> = std::fs::read(&path)
                        .map(|bytes| {
                            eh_loadorder::parse_plugins_txt(
                                &bytes,
                                eh_loadorder::plugins_txt_format(report.game),
                            )
                            .into_iter()
                            .map(|(name, enabled)| (name.to_lowercase(), enabled))
                            .collect()
                        })
                        .unwrap_or_default();
                    if there == expected {
                        LoadOrderState::AsCurator
                    } else if !eh_loadorder::has_written(&loadorder_dir(instance)) {
                        LoadOrderState::NotOurs
                    } else {
                        LoadOrderState::Drifted
                    }
                }
            }
        }
    };
    Ok(LoadOrderVerified {
        state,
        report: Some(report),
    })
}

/// The manifest types, re-exported so a shell needs only the engine.
pub mod manifest {
    pub use ehcoll::*;
}

/// The package reader and its types, re-exported for shells.
pub mod package {
    pub use eh_package::*;
}

/// Read and validate a `.ehcoll` package.
pub fn read_package(path: &Path) -> Result<eh_package::PackageRead, EngineError> {
    eh_package::read_package(path).map_err(EngineError::Package)
}

/// What a package holds, and how much of it this engine can install today.
#[derive(Debug, Clone)]
pub struct PackageSummary {
    pub name: String,
    pub version: String,
    pub author: String,
    pub game: ehcoll::SupportedGameId,
    pub verification_level: &'static str,
    pub mods: usize,
    /// Downloaded from Nexus.
    pub nexus: usize,
    /// Carried inside the package, loose under `bundled/`.
    pub bundled: usize,
    /// External and not bundled: the user supplies the archive.
    pub user_supplied: usize,
    /// Installed from the original archive, then corrected from `mirror/`.
    pub mirrored: usize,
    /// Mods whose every recorded file has a SHA-256: staging can be rebuilt
    /// from the archive by content, without running any installer.
    pub rebuildable: usize,
    /// Names of mods that cannot be rebuilt that way, and why.
    pub not_rebuildable: Vec<(String, &'static str)>,
    pub warnings: Vec<String>,
}

/// Summarise a package that read cleanly.
pub fn summarize_package(read: &eh_package::PackageRead) -> PackageSummary {
    let m = &read.manifest;
    let (mut nexus, mut bundled, mut user_supplied, mut mirrored, mut rebuildable) =
        (0, 0, 0, 0, 0);
    let mut not_rebuildable = Vec::new();
    for md in &m.mods {
        match &md.source {
            ehcoll::ModSource::Nexus(_) => nexus += 1,
            ehcoll::ModSource::External(e) if e.bundled => bundled += 1,
            ehcoll::ModSource::External(_) => user_supplied += 1,
        }
        if md.state.mirrored == Some(true) {
            mirrored += 1;
        }
        match &md.state.staging_files {
            None => not_rebuildable.push((md.name.clone(), "no file list recorded")),
            Some(files) if files.iter().any(|f| f.sha256.is_none()) => {
                not_rebuildable.push((md.name.clone(), "files recorded without hashes"))
            }
            Some(_) => rebuildable += 1,
        }
    }
    PackageSummary {
        name: m.package.name.clone(),
        version: m.package.version.clone(),
        author: m.package.author.clone(),
        game: m.game.id,
        verification_level: match m.package.verification_level {
            Some(ehcoll::VerificationLevel::Thorough) => "thorough",
            Some(ehcoll::VerificationLevel::Fast) => "fast",
            Some(ehcoll::VerificationLevel::None) | None => "none",
        },
        mods: m.mods.len(),
        nexus,
        bundled,
        user_supplied,
        mirrored,
        rebuildable,
        not_rebuildable,
        warnings: read.warnings.clone(),
    }
}

// ───────────────────────────────────────────────────────────────────────────
// Nexus
// ───────────────────────────────────────────────────────────────────────────

/// The Nexus client and its types, re-exported so a shell needs only the
/// engine (NS-4 in this crate's sense: shells hold no logic).
pub mod nexus {
    pub use eh_nexus::*;
}

/// Download a Nexus-sourced mod's archive into the library's shared store,
/// verified against the manifest's SHA-256. The store names files by that
/// hash, so a copy another instance — or another game — already fetched is
/// reused, and the manifest's `archiveName` (a stranger's string) never
/// becomes a path.
pub fn fetch_nexus_mod(
    client: &eh_nexus::Client,
    library: &eh_library::Library,
    source: &ehcoll::NexusModSource,
    task: &Task,
) -> Result<eh_nexus::Fetched, EngineError> {
    let file = eh_nexus::NexusFile {
        game_domain: source.game_domain.clone(),
        mod_id: source.mod_id,
        file_id: source.file_id,
    };
    let dest = library
        .archive_path(&source.sha256)
        .map_err(EngineError::Library)?;
    client
        .fetch(&file, &source.sha256, &dest, task)
        .map_err(EngineError::Nexus)
}

// ───────────────────────────────────────────────────────────────────────────
// Collections
// ───────────────────────────────────────────────────────────────────────────

/// The game a Nexus domain names, among the games manifests support. The
/// Nexus domain is not the game id: `skyrimse` is `skyrimspecialedition`.
pub fn game_of_nexus_domain(domain: &str) -> Option<ehcoll::SupportedGameId> {
    use ehcoll::SupportedGameId::*;
    match domain.to_ascii_lowercase().as_str() {
        "skyrimspecialedition" => Some(Skyrimse),
        "fallout3" => Some(Fallout3),
        "newvegas" => Some(Falloutnv),
        "fallout4" => Some(Fallout4),
        "starfield" => Some(Starfield),
        _ => None,
    }
}

/// What a collection link names, without downloading anything.
pub fn collection_info(
    client: &eh_nexus::Client,
    link: &str,
) -> Result<eh_nexus::CollectionRevision, EngineError> {
    let link = eh_nexus::parse_collection_link(link).map_err(EngineError::Link)?;
    client
        .collection_revision(&link)
        .map_err(EngineError::Nexus)
}

/// A collection's package, downloaded and read.
#[derive(Debug, Clone)]
pub struct FetchedCollection {
    pub revision: eh_nexus::CollectionRevision,
    pub path: std::path::PathBuf,
    /// Where it came from, or `None` when the stored copy was reused.
    pub via: Option<String>,
    pub bytes: u64,
    pub package: eh_package::PackageRead,
}

/// Download the package a collection link names into the library, and read
/// it. Works with a free account: only mod files need Premium.
///
/// The file counts as downloaded only once it reads as an Event Horizon
/// package — so a stored one is never half a file — and only a package for
/// the game the collection is listed under is returned.
pub fn fetch_collection(
    client: &eh_nexus::Client,
    library: &eh_library::Library,
    link: &str,
    task: &Task,
) -> Result<FetchedCollection, EngineError> {
    let revision = collection_info(client, link)?;
    let game = game_of_nexus_domain(&revision.game_domain)
        .ok_or_else(|| EngineError::UnsupportedGame(revision.game_domain.clone()))?;
    let dest = library
        .package_path(
            &revision.game_domain,
            &revision.slug,
            revision.revision_number,
        )
        .map_err(EngineError::Library)?;
    let fetched = client
        .fetch_collection(&revision, &dest, task, &|p| {
            eh_package::read_package(p)
                .map(|_| ())
                .map_err(|e| e.to_string())
        })
        .map_err(EngineError::Nexus)?;
    let package = read_package(&fetched.path)?;
    if package.manifest.game.id != game {
        return Err(EngineError::Unexpected(format!(
            "collection {} is listed for {}, but its package is for {}",
            revision.slug,
            game.as_str(),
            package.manifest.game.id.as_str()
        )));
    }
    Ok(FetchedCollection {
        revision,
        path: fetched.path,
        via: fetched.via,
        bytes: fetched.bytes,
        package,
    })
}

// ───────────────────────────────────────────────────────────────────────────
// Library and instances
// ───────────────────────────────────────────────────────────────────────────

/// The library and instance types, re-exported for shells.
pub mod library {
    pub use eh_library::*;
}

/// How many instances this build supports. The proof of concept is one game
/// with one modpack; the library itself has no limit, so raising this is the
/// whole change.
pub const MAX_INSTANCES: usize = 1;

/// Every game a manifest can name.
pub const GAMES: [ehcoll::SupportedGameId; 5] = [
    ehcoll::SupportedGameId::Skyrimse,
    ehcoll::SupportedGameId::Fallout3,
    ehcoll::SupportedGameId::Falloutnv,
    ehcoll::SupportedGameId::Fallout4,
    ehcoll::SupportedGameId::Starfield,
];

/// A game by the id manifests use (`fallout4`, `skyrimse`, …).
pub fn parse_game(s: &str) -> Option<ehcoll::SupportedGameId> {
    GAMES.into_iter().find(|g| g.as_str() == s)
}

/// The library at its default place.
pub fn open_library() -> Result<eh_library::Library, EngineError> {
    let root = eh_library::Library::default_root().map_err(EngineError::Library)?;
    eh_library::Library::open(root).map_err(EngineError::Library)
}

/// Create an instance, within this build's instance limit.
pub fn create_instance(
    library: &eh_library::Library,
    config: eh_library::InstanceConfig,
) -> Result<eh_library::Instance, EngineError> {
    let existing = library.instances().map_err(EngineError::Library)?;
    if existing.len() >= MAX_INSTANCES {
        return Err(EngineError::InstanceLimit(
            existing.into_iter().map(|i| i.id().clone()).collect(),
        ));
    }
    library
        .create_instance(config)
        .map_err(EngineError::Library)
}

/// Stage one mod of `manifest` into `instance`.
///
/// One instance is one modpack on one game: a manifest for another game is
/// refused, and so is one for another collection than the instance already
/// installs. The first manifest staged binds the instance to its collection.
pub fn stage_into_instance(
    instance: &mut eh_library::Instance,
    manifest: &ehcoll::EhcollManifest,
    m: &ehcoll::EhcollMod,
    archive: &Path,
    extra_sources: &[&Path],
    task: &Task,
) -> Result<Staged, EngineError> {
    // Staging replaces folders and receipts in the instance; two runs would
    // race them exactly like two installs would.
    let _lock = instance.lock().map_err(EngineError::Library)?;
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
    let dest = instance.staging_dir_for(&m.compare_key);
    let staged = stage_mod(m, archive, extra_sources, &instance.work_dir(), &dest, task)?;
    // Bound only once something of the modpack is actually staged: a mod
    // that failed must not tie the instance to a pack it holds nothing of.
    if instance.config().package.is_none() {
        instance
            .set_package(eh_library::PackageRef::named(
                manifest.package.id.clone(),
                manifest.package.name.clone(),
                manifest.package.version.clone(),
            ))
            .map_err(EngineError::Library)?;
    }
    Ok(staged)
}

// ───────────────────────────────────────────────────────────────────────────
// Staging, by content (eh-fomod "option A")
// ───────────────────────────────────────────────────────────────────────────

/// What staging one mod did.
#[derive(Debug, Clone)]
pub struct Staged {
    pub files: u64,
    pub bytes: u64,
    /// What the archive extraction refused for safety. Those entries are not
    /// sources; a mod that needed one ends up `Incomplete` instead.
    pub refused_entries: usize,
}

/// Rebuild one mod's staging folder in `dest` from its archive, by content.
///
/// `extra_sources` are other trees that may supply bytes — the package's
/// `mirror/` folder for a mirrored mod, a bundled mod's folder. The archive
/// is unpacked under `work`, and that copy is removed afterwards whatever
/// happens. Nothing is written to `dest` unless every recorded file has a
/// source.
pub fn stage_mod(
    m: &ehcoll::EhcollMod,
    archive: &Path,
    extra_sources: &[&Path],
    work: &Path,
    dest: &Path,
    task: &Task,
) -> Result<Staged, EngineError> {
    stage_with(
        m,
        Some(archive),
        &eh_fomod::ContentIndex::new(),
        extra_sources,
        work,
        dest,
        task,
    )
}

/// [`stage_mod`], generalised for the install loop: the archive is optional
/// (a bundled mod's files come from the package), and `base` is an index the
/// caller built once — the package's `mirror/` — instead of rehashing it for
/// every mod.
pub(crate) fn stage_with(
    m: &ehcoll::EhcollMod,
    archive: Option<&Path>,
    base: &eh_fomod::ContentIndex,
    extra_sources: &[&Path],
    work: &Path,
    dest: &Path,
    task: &Task,
) -> Result<Staged, EngineError> {
    let Some(files) = &m.state.staging_files else {
        return Err(EngineError::NoStagingRecord(m.compare_key.clone()));
    };
    let mut index = base.clone();
    let hashing = task.child("hash sources", None, eh_progress::Unit::Bytes);
    let mut refused = 0;
    // Held until staging is written: the extracted copy is a source.
    let mut _unpacked = None;
    if let Some(archive) = archive {
        std::fs::create_dir_all(work).map_err(|e| EngineError::Io(work.to_path_buf(), e))?;
        let unpacked = Unpacked::new(work).map_err(|e| EngineError::Io(work.to_path_buf(), e))?;
        let extracting = task.child("extract", None, eh_progress::Unit::Files);
        let extraction =
            eh_archive::extract(archive, &unpacked.0, &extracting).map_err(EngineError::Archive)?;
        extracting.done();
        refused = extraction.refused.len();
        index
            .add_tree(&unpacked.0, &hashing)
            .map_err(|e| EngineError::Io(unpacked.0.clone(), e))?;
        _unpacked = Some(unpacked);
    }
    for tree in extra_sources {
        index
            .add_tree(tree, &hashing)
            .map_err(|e| EngineError::Io(tree.to_path_buf(), e))?;
    }
    hashing.done();
    let plan = eh_fomod::plan(files, &index);
    if !plan.is_complete() {
        return Err(EngineError::Incomplete {
            compare_key: m.compare_key.clone(),
            missing: plan.missing.clone(),
            unhashed: plan.unhashed.clone(),
        });
    }
    let writing = task.child(
        "write staging",
        Some(plan.bytes()),
        eh_progress::Unit::Bytes,
    );
    let applied = plan
        .apply(dest, &writing)
        .map_err(EngineError::Reconstruct)?;
    writing.done();
    Ok(Staged {
        files: applied.files,
        bytes: applied.bytes,
        refused_entries: refused,
    })
}

/// A scratch directory removed on drop, success or not.
struct Unpacked(std::path::PathBuf);

impl Unpacked {
    fn new(work: &Path) -> std::io::Result<Self> {
        for n in 0u32.. {
            let dir = work.join(format!("unpack-{}-{n}", std::process::id()));
            match std::fs::create_dir(&dir) {
                Ok(()) => return Ok(Self(dir)),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(e),
            }
        }
        unreachable!("u32 exhausted")
    }
}

impl Drop for Unpacked {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[derive(Debug)]
pub enum EngineError {
    Io(std::path::PathBuf, std::io::Error),
    Manifest(ehcoll::ParseError),
    Archive(eh_archive::ArchiveError),
    Reconstruct(eh_fomod::ReconstructError),
    /// The manifest records no file list for this mod (a `none` build), so
    /// there is nothing to rebuild its staging from.
    NoStagingRecord(String),
    /// Some recorded files have no source. Nothing was written.
    Incomplete {
        compare_key: String,
        missing: Vec<eh_fomod::MissingFile>,
        unhashed: Vec<String>,
    },
    Library(eh_library::LibraryError),
    Nexus(eh_nexus::NexusError),
    Package(eh_package::PackageError),
    Plan(eh_deploy::PlanError),
    Apply(eh_deploy::ApplyError),
    Purge(eh_deploy::PurgeError),
    Locate(eh_loadorder::LocateError),
    /// Mods the plan deploys are not staged yet.
    NotStaged(usize),
    Link(eh_nexus::LinkError),
    /// The instance has not installed a package yet, so it has no mods.
    NoPackageYet(String),
    NoSuchMod(String),
    AmbiguousMod {
        query: String,
        candidates: Vec<(String, String)>,
    },
    /// The mod is not one the user supplies; the reason says where it comes from.
    NotUserSupplied(String, &'static str),
    /// The file cannot be opened as an archive.
    Damaged(std::path::PathBuf, String),
    /// A supplied archive that is not the collection's and lacks some of the
    /// curator's files.
    SuppliedDiffers {
        name: String,
        expected: Option<String>,
        actual: String,
        missing: Vec<String>,
        total: usize,
    },
    /// Nexus downloads are needed and there is no client (no key).
    NoNexusClient,
    /// Nexus downloads are needed and the account is not Premium.
    PremiumRequired(String),
    /// A Nexus game this build has no manifest support for.
    UnsupportedGame(String),
    Unexpected(String),
    /// This build supports [`MAX_INSTANCES`], and they exist.
    InstanceLimit(Vec<eh_library::InstanceId>),
    WrongGame {
        instance: eh_library::InstanceId,
        instance_game: ehcoll::SupportedGameId,
        manifest_game: ehcoll::SupportedGameId,
    },
    WrongPackage {
        instance: eh_library::InstanceId,
        installs: String,
        offered: String,
    },
    /// Nothing is deployed, so there is no load order to write yet.
    NotDeployed,
    /// The load-order check found this many problems that block.
    LoadOrderBlocked(usize),
    /// The collection pins no plugin order, so there is nothing to write.
    NoPluginOrder,
    Render(eh_loadorder::RenderError),
    LoadOrderWrite(eh_loadorder::WriteError),
}

impl std::fmt::Display for EngineError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Io(p, e) => write!(f, "{}: {e}", p.display()),
            Self::Manifest(e) => write!(f, "{e}"),
            Self::Archive(e) => write!(f, "{e}"),
            Self::Reconstruct(e) => write!(f, "{e}"),
            Self::NoStagingRecord(k) => write!(
                f,
                "{k}: the manifest records no file list for this mod, so its staging cannot be rebuilt"
            ),
            Self::Library(e) => write!(f, "{e}"),
            Self::Nexus(e) => write!(f, "{e}"),
            Self::Package(e) => write!(f, "{e}"),
            Self::Plan(e) => write!(f, "{e}"),
            Self::Apply(e) => write!(f, "{e}"),
            Self::Purge(e) => write!(f, "{e}"),
            Self::Locate(e) => write!(f, "{e}"),
            Self::NotStaged(n) => write!(f, "{n} mods are not staged yet; run `eh install` first. Nothing was changed."),
            Self::Link(e) => write!(f, "{e}"),
            Self::NoPackageYet(i) => write!(
                f,
                "instance {i} has no collection installed yet; run `eh install {i} <package or link>` first"
            ),
            Self::NoSuchMod(q) => write!(f, "no mod in the collection matches {q:?}; `eh missing` lists the ones you can supply"),
            Self::AmbiguousMod { query, candidates } => {
                write!(f, "{query:?} matches {} mods — name one exactly, or use its number from `eh missing`:", candidates.len())?;
                for (name, key) in candidates.iter().take(10) {
                    write!(f, "\n  - {name}  ({key})")?;
                }
                if candidates.len() > 10 {
                    write!(f, "\n  … and {} more", candidates.len() - 10)?;
                }
                Ok(())
            }
            Self::NotUserSupplied(name, why) => write!(f, "{name} is not one you supply: {why}"),
            Self::Damaged(p, why) => write!(
                f,
                "{} cannot be opened as an archive ({why}); it is probably an incomplete download — download it again",
                p.display()
            ),
            Self::SuppliedDiffers { name, expected, actual, missing, total } => {
                write!(
                    f,
                    "this is not the archive the collection was built from for {name} (it has sha256 {actual}{}), \
                     and it lacks {} of the {total} files the curator installed, so it was not taken. \
                     It is probably a different version — look for the one the collection names.",
                    expected.as_deref().map(|e| format!(", the collection names {e}")).unwrap_or_default(),
                    missing.len()
                )?;
                for p in missing.iter().take(10) {
                    write!(f, "\n  - missing {p}")?;
                }
                if missing.len() > 10 {
                    write!(f, "\n  … and {} more", missing.len() - 10)?;
                }
                Ok(())
            }
            Self::NoNexusClient => write!(
                f,
                "this collection downloads mods from Nexus, and no Nexus API key is set (see `eh nexus whoami`)"
            ),
            Self::PremiumRequired(name) => write!(
                f,
                "this collection downloads mods from Nexus, and {name}'s account is not Premium. Nexus gives \
                 mod managers direct download links for Premium accounts only, and Event Horizon \
                 requires Premium for now."
            ),
            Self::UnsupportedGame(d) => write!(f, "Event Horizon does not support the Nexus game {d:?}"),
            Self::Unexpected(m) => write!(f, "{m}"),
            Self::InstanceLimit(ids) => write!(
                f,
                "this version supports {MAX_INSTANCES} instance(s), and {} exist: {}",
                ids.len(),
                ids.iter().map(|i| i.as_str()).collect::<Vec<_>>().join(", ")
            ),
            Self::WrongGame { instance, instance_game, manifest_game } => write!(
                f,
                "instance {instance} is for {}, but this collection is for {}",
                instance_game.as_str(),
                manifest_game.as_str()
            ),
            Self::NotDeployed => {
                write!(f, "nothing is deployed yet; run `eh deploy --yes` first. Nothing was written.")
            }
            Self::LoadOrderBlocked(n) => write!(
                f,
                "the load order has {n} problem(s) that would break the game; `eh loadorder --dry-run` lists them. \
                 Nothing was written."
            ),
            Self::NoPluginOrder => {
                write!(f, "this collection pins no plugin order, so there is nothing to write to plugins.txt")
            }
            Self::Render(e) => write!(f, "{e}. Nothing was written."),
            Self::LoadOrderWrite(e) => write!(f, "{e}"),
            Self::WrongPackage { instance, installs, offered } => write!(
                f,
                "instance {instance} installs {installs:?}; {offered:?} is a different collection \
                 and needs its own instance"
            ),
            Self::Incomplete { compare_key, missing, unhashed } => {
                write!(
                    f,
                    "{compare_key}: cannot reproduce the curator's staging — {} file(s) have no source, \
                     {} have no recorded hash. Nothing was written.",
                    missing.len(),
                    unhashed.len()
                )?;
                for m in missing.iter().take(10) {
                    write!(f, "\n  - no source for {} (sha256 {})", m.path, m.sha256)?;
                }
                if missing.len() > 10 {
                    write!(f, "\n  … and {} more", missing.len() - 10)?;
                }
                Ok(())
            }
        }
    }
}

impl std::error::Error for EngineError {}

// ───────────────────────────────────────────────────────────────────────────
// What a collection instructs beyond the files and the plugin order
// ───────────────────────────────────────────────────────────────────────────

/// One external dependency's files, checked at their destination.
#[derive(Debug, Clone)]
pub struct ExtraState {
    pub name: String,
    /// Every file the curator recorded by hash.
    pub total: usize,
    /// Present, with the recorded bytes.
    pub checked: usize,
    /// Rel-paths missing, or present with different bytes.
    pub missing: Vec<String>,
    /// What the user has to do, in the curator's words (the manifest makes
    /// it mandatory).
    pub instructions: String,
    pub url: Option<String>,
}

impl ExtraState {
    pub fn satisfied(&self) -> bool {
        self.missing.is_empty()
    }
}

/// What a manifest instructs that this build does not apply: Vortex
/// extensions it requires (this build runs outside Vortex), external
/// dependencies (checked at their destination, never installed), INI
/// tweaks, the game INI, the Vortex load order outside `plugins.txt`, and
/// LOOT userlist rules. The install refuses on the first two, so nothing
/// installs half-instructed; the rest is disclosed, so the user knows what
/// the manifest said and what will happen.
#[derive(Debug, Clone, Default)]
pub struct Unapplied {
    pub extensions: Vec<(String, Option<String>)>,
    pub dependencies: Vec<ExtraState>,
    pub ini_tweaks: usize,
    pub game_ini: usize,
    pub load_order: usize,
    pub userlist: usize,
}

impl Unapplied {
    /// Whether anything here would stop the install.
    pub fn blocks(&self) -> bool {
        !self.extensions.is_empty() || self.dependencies.iter().any(|d| !d.satisfied())
    }

    /// Whether the manifest instructs nothing beyond files and the plugin
    /// order — the common collection, for which there is nothing to say.
    pub fn is_empty(&self) -> bool {
        self.extensions.is_empty()
            && self.dependencies.is_empty()
            && self.ini_tweaks == 0
            && self.game_ini == 0
            && self.load_order == 0
            && self.userlist == 0
    }
}

/// Where a dependency's `rel_path` lands in the instance's game folder: the
/// destination tokens, resolved the way the game sees its own folders.
fn extra_base(game_dir: &Path, destination: ehcoll::ExternalDependencyDestination) -> PathBuf {
    let data = game_dir
        .read_dir()
        .into_iter()
        .flatten()
        .flatten()
        .find(|e| e.file_name().to_string_lossy().eq_ignore_ascii_case("Data"))
        .map(|e| e.path());
    match destination {
        ehcoll::ExternalDependencyDestination::GameDir => game_dir.to_path_buf(),
        ehcoll::ExternalDependencyDestination::DataDir => {
            data.unwrap_or_else(|| game_dir.join("Data"))
        }
        ehcoll::ExternalDependencyDestination::Scripts => data
            .as_ref()
            .and_then(|d| {
                d.read_dir()
                    .into_iter()
                    .flatten()
                    .flatten()
                    .find(|e| {
                        e.file_name()
                            .to_string_lossy()
                            .eq_ignore_ascii_case("Scripts")
                    })
                    .map(|e| e.path())
            })
            .unwrap_or_else(|| {
                data.unwrap_or_else(|| game_dir.join("Data"))
                    .join("Scripts")
            }),
    }
}

/// The disclosure, computed against the instance's game folder. Reads only.
pub fn unapplied(
    manifest: &ehcoll::EhcollManifest,
    instance: &eh_library::Instance,
) -> Result<Unapplied, EngineError> {
    let game_dir = instance.config().game_dir.clone();
    let mut dependencies = Vec::new();
    for d in &manifest.external_dependencies {
        let base = extra_base(&game_dir, d.destination);
        let mut missing = Vec::new();
        let mut checked = 0usize;
        for f in &d.files {
            let at = base.join(&f.rel_path);
            match eh_identity::sha256_file(&at, None) {
                Ok((got, _)) if got == f.sha256 => checked += 1,
                Ok(_) => missing.push(format!("{} (different bytes)", f.rel_path)),
                Err(_) => missing.push(f.rel_path.clone()),
            }
        }
        dependencies.push(ExtraState {
            name: d.name.clone(),
            total: d.files.len(),
            checked,
            missing,
            instructions: d.instructions.clone(),
            url: d.instructions_url.clone(),
        });
    }
    Ok(Unapplied {
        extensions: manifest
            .vortex
            .required_extensions
            .iter()
            .map(|e| (e.id.clone(), e.min_version.clone()))
            .collect(),
        dependencies,
        ini_tweaks: manifest.ini_tweaks.len(),
        game_ini: manifest.game_ini.as_ref().map_or(0, |g| g.files.len()),
        load_order: manifest.load_order.len(),
        userlist: manifest.userlist.plugins.len() + manifest.userlist.groups.len(),
    })
}
