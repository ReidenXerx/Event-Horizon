//! `eh loadorder --dry-run` through the engine: an installed (not deployed)
//! collection, a real-shaped Skyrim folder and a prefix with a plugins.txt.

use eh_engine::library::{InstanceConfig, InstanceId, Library};
use eh_engine::loadorder::{Finding, Origin};
use eh_engine::{create_instance, deploy, install_package, loadorder_check, loadorder_restore, loadorder_write, EngineError};
use eh_plugin::synthetic_plugin;
use eh_progress::{Progress, Unit};
use serde_json::{json, Value};
use std::fs;
use std::io::Write;

const FIXTURE: &str = include_str!("../../../spec/fixtures/manifests/valid/roundtrip.json");
const KEY: &str = "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1";

fn sha(b: &[u8]) -> String {
    eh_identity::sha256_reader(b, None).unwrap().0
}

struct World {
    dir: tempfile::TempDir,
    game: std::path::PathBuf,
    local: std::path::PathBuf,
    inst: eh_engine::library::Instance,
}

/// A real-shaped Skyrim folder (its master, a Creation Club plugin, one of
/// the user's), a prefix whose plugins.txt has the user's plugin on, and an
/// installed (not deployed) collection shipping Mod.esp and Patch.esp.
fn world(patch_masters: &[&str]) -> World {
    let dir = tempfile::tempdir().unwrap();
    // The game: its own master, a Creation Club plugin it lists, one of yours.
    let game = dir.path().join("Skyrim Special Edition");
    fs::create_dir_all(game.join("Data")).unwrap();
    fs::write(game.join("SkyrimSE.exe"), b"exe").unwrap();
    fs::write(game.join("Data/Skyrim.esm"), synthetic_plugin(1, &[])).unwrap();
    fs::write(game.join("Data/ccBGSSSE001-Fish.esm"), synthetic_plugin(1, &["Skyrim.esm"])).unwrap();
    fs::write(game.join("Skyrim.ccc"), b"ccBGSSSE001-Fish.esm\r\n").unwrap();
    fs::write(game.join("Data/MyOwn.esp"), synthetic_plugin(0, &["Skyrim.esm"])).unwrap();
    // The prefix, where your plugins.txt says MyOwn.esp is on.
    let pfx = dir.path().join("pfx");
    let local = pfx.join("drive_c/users/steamuser/AppData/Local/Skyrim Special Edition");
    fs::create_dir_all(&local).unwrap();
    fs::write(local.join("plugins.txt"), b"*MyOwn.esp\r\n").unwrap();

    // The collection: Mod.esp, and Patch.esp with the masters given.
    let mod_esp = synthetic_plugin(0, &["Skyrim.esm"]);
    let patch_esp = synthetic_plugin(0, patch_masters);
    let mut m: Value = serde_json::from_str(FIXTURE).unwrap();
    m["game"]["id"] = json!("skyrimse");
    m["mods"] = json!([{
        "compareKey": format!("external:{KEY}"), "name": "The Mod", "version": "1",
        "source": { "kind": "external", "expectedFilename": "x.zip", "sha256": KEY, "bundled": true },
        "install": { "fomodSelections": [] },
        "state": { "enabled": true, "installOrder": 0, "deploymentPriority": 0, "stagingFiles": [
            { "path": "Mod.esp", "size": mod_esp.len(), "sha256": sha(&mod_esp) },
            { "path": "Patch.esp", "size": patch_esp.len(), "sha256": sha(&patch_esp) } ] }
    }]);
    m["rules"] = json!([]);
    m["loadOrder"] = json!([]);
    m["plugins"] = json!({ "order": [
        { "name": "Skyrim.esm", "enabled": true }, { "name": "Mod.esp", "enabled": true }, { "name": "Patch.esp", "enabled": true } ] });
    let pkg = dir.path().join("pack.ehcoll");
    let mut z = zip::ZipWriter::new(fs::File::create(&pkg).unwrap());
    let o = zip::write::FileOptions::<()>::default();
    for (name, body) in [
        ("manifest.json".to_owned(), m.to_string().into_bytes()),
        ("collection.json".to_owned(), b"{}".to_vec()),
        (format!("bundled/{KEY}/Mod.esp"), mod_esp.clone()),
        (format!("bundled/{KEY}/Patch.esp"), patch_esp.clone()),
    ] {
        z.start_file(name.as_str(), o).unwrap();
        z.write_all(&body).unwrap();
    }
    z.finish().unwrap();

    let lib = Library::open(dir.path().join("eh")).unwrap();
    let mut inst = create_instance(
        &lib,
        InstanceConfig::new(InstanceId::new("poc").unwrap(), ehcoll::SupportedGameId::Skyrimse, game.clone()),
    )
    .unwrap();
    eh_engine::set_prefix(&mut inst, &pfx).unwrap();
    install_package(None, &lib, &mut inst, &pkg, &Progress::silent().task("t", None, Unit::Steps)).unwrap();

    World { dir, game, local, inst }
}

#[test]
fn the_load_order_is_checked_before_deploying_from_staging_and_the_game_folder() {
    let World { dir: _dir, game, local, inst } = world(&["Mod.esp", "RaceCompatibility.esm"]);
    let r = loadorder_check(&inst).unwrap();
    let lines: Vec<(&str, bool, Origin)> = r.check.lines.iter().map(|l| (l.name.as_str(), l.enabled, l.origin)).collect();
    assert_eq!(
        lines,
        [
            ("Skyrim.esm", true, Origin::Native),
            ("ccBGSSSE001-Fish.esm", true, Origin::CreationClub),
            ("Mod.esp", true, Origin::Collection),
            ("Patch.esp", true, Origin::Collection),
            ("MyOwn.esp", true, Origin::Extra),
        ]
    );
    assert_eq!(
        r.check.findings,
        [Finding::MissingMaster { plugin: "Patch.esp".into(), master: "RaceCompatibility.esm".into(), user_owned: false }]
    );
    assert!(r.check.blocks());
    assert_eq!(r.plugins_txt.as_deref(), Some(local.join("plugins.txt").as_path()));
    assert!(!game.join("Data/Mod.esp").exists(), "nothing deployed: headers came from staging");
}

#[test]
fn plugins_txt_is_written_after_deploying_and_the_users_own_comes_back() {
    let World { dir: _dir, game, local, inst } = world(&["Mod.esp"]);
    let theirs = fs::read(local.join("plugins.txt")).unwrap();
    assert!(matches!(loadorder_write(&inst), Err(EngineError::NotDeployed)));
    assert_eq!(fs::read(local.join("plugins.txt")).unwrap(), theirs, "nothing written before deploying");

    deploy(&inst, &Progress::silent().task("t", None, Unit::Steps)).unwrap();
    let w = loadorder_write(&inst).unwrap();
    assert!(w.written.kept_original);
    // Natives and Creation Club are the game's to load; ours, then the user's.
    assert_eq!(
        fs::read(local.join("plugins.txt")).unwrap(),
        b"# Written by Event Horizon\r\n*Mod.esp\r\n*Patch.esp\r\n*MyOwn.esp\r\n".to_vec()
    );
    // Writing again reads back what it wrote: same file, the user's plugin still on.
    assert!(loadorder_write(&inst).unwrap().written.unchanged);

    let r = loadorder_restore(&inst).unwrap().unwrap();
    assert_eq!(r.action, eh_engine::loadorder::RestoreAction::PutBack);
    assert_eq!(fs::read(local.join("plugins.txt")).unwrap(), theirs);
    assert!(loadorder_restore(&inst).unwrap().is_none());
    assert!(game.join("Data/Mod.esp").exists(), "the load order is put back, the deployment is not touched");
}

#[test]
fn a_load_order_that_would_break_the_game_is_not_written() {
    let World { dir: _dir, local, inst, .. } = world(&["Mod.esp", "RaceCompatibility.esm"]);
    let theirs = fs::read(local.join("plugins.txt")).unwrap();
    deploy(&inst, &Progress::silent().task("t", None, Unit::Steps)).unwrap();
    assert!(matches!(loadorder_write(&inst), Err(EngineError::LoadOrderBlocked(1))));
    assert_eq!(fs::read(local.join("plugins.txt")).unwrap(), theirs);
    assert!(loadorder_restore(&inst).unwrap().is_none(), "nothing was kept because nothing was written");
}
