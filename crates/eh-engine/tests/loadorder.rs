//! `eh loadorder --dry-run` through the engine: an installed (not deployed)
//! collection, a real-shaped Skyrim folder and a prefix with a plugins.txt.

use eh_engine::library::{InstanceConfig, InstanceId, Library};
use eh_engine::loadorder::{Finding, Origin, RestoreAction};
use eh_engine::{
    create_instance, deploy, install_package, loadorder_check, loadorder_restore, loadorder_write,
    purge, verify, EngineError, LoadOrderState, LoadOrderStep,
};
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
    world_built(true, &standard_order(), patch_masters)
}

fn standard_order() -> Value {
    json!([
        { "name": "Skyrim.esm", "enabled": true },
        { "name": "Mod.esp", "enabled": true },
        { "name": "Patch.esp", "enabled": true }
    ])
}

/// [`world`], with the prefix left unset (the load order then cannot be
/// written, though the files still deploy) and the pinned order replaced.
fn world_built(prefix: bool, plugins_order: &Value, patch_masters: &[&str]) -> World {
    let dir = tempfile::tempdir().unwrap();
    // The game: its own master, a Creation Club plugin it lists, one of yours.
    let game = dir.path().join("Skyrim Special Edition");
    fs::create_dir_all(game.join("Data")).unwrap();
    fs::write(game.join("SkyrimSE.exe"), b"exe").unwrap();
    fs::write(game.join("Data/Skyrim.esm"), synthetic_plugin(1, &[])).unwrap();
    fs::write(
        game.join("Data/ccBGSSSE001-Fish.esm"),
        synthetic_plugin(1, &["Skyrim.esm"]),
    )
    .unwrap();
    fs::write(game.join("Skyrim.ccc"), b"ccBGSSSE001-Fish.esm\r\n").unwrap();
    fs::write(
        game.join("Data/MyOwn.esp"),
        synthetic_plugin(0, &["Skyrim.esm"]),
    )
    .unwrap();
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
    m["plugins"] = json!({ "order": plugins_order });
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
        InstanceConfig::new(
            InstanceId::new("poc").unwrap(),
            ehcoll::SupportedGameId::Skyrimse,
            game.clone(),
        ),
    )
    .unwrap();
    if prefix {
        eh_engine::set_prefix(&mut inst, &pfx).unwrap();
    }
    install_package(None, &lib, &mut inst, &pkg, &step_task()).unwrap();

    World {
        dir,
        game,
        local,
        inst,
    }
}

fn step_task() -> eh_progress::Task {
    Progress::silent().task("t", None, Unit::Steps)
}

#[test]
fn the_load_order_is_checked_before_deploying_from_staging_and_the_game_folder() {
    let World {
        dir: _dir,
        game,
        local,
        inst,
    } = world(&["Mod.esp", "RaceCompatibility.esm"]);
    let r = loadorder_check(&inst).unwrap();
    let lines: Vec<(&str, bool, Origin)> = r
        .check
        .lines
        .iter()
        .map(|l| (l.name.as_str(), l.enabled, l.origin))
        .collect();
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
        [Finding::MissingMaster {
            plugin: "Patch.esp".into(),
            master: "RaceCompatibility.esm".into(),
            user_owned: false
        }]
    );
    assert!(r.check.blocks());
    assert_eq!(
        r.plugins_txt.as_deref(),
        Some(local.join("plugins.txt").as_path())
    );
    assert!(
        !game.join("Data/Mod.esp").exists(),
        "nothing deployed: headers came from staging"
    );
}

#[test]
fn deploy_writes_the_curators_order_and_keeps_the_users_own() {
    let World {
        dir: _dir,
        game,
        local,
        inst,
    } = world(&["Mod.esp"]);
    let theirs = fs::read(local.join("plugins.txt")).unwrap();
    assert!(matches!(
        loadorder_write(&inst),
        Err(EngineError::NotDeployed)
    ));
    assert_eq!(
        fs::read(local.join("plugins.txt")).unwrap(),
        theirs,
        "nothing written before deploying"
    );

    let d = deploy(&inst, &step_task()).unwrap();
    let LoadOrderStep::Written(w) = &d.load_order else {
        panic!("expected the curator's order written: {:?}", d.load_order)
    };
    assert!(w.written.kept_original);
    // Natives and Creation Club are the game's to load; ours, then the user's.
    assert_eq!(
        fs::read(local.join("plugins.txt")).unwrap(),
        b"# Written by Event Horizon\r\n*Mod.esp\r\n*Patch.esp\r\n*MyOwn.esp\r\n".to_vec()
    );
    // Redeploying finds the order already there.
    let d = deploy(&inst, &step_task()).unwrap();
    let LoadOrderStep::Written(w) = &d.load_order else {
        panic!("expected the curator's order written: {:?}", d.load_order)
    };
    assert!(w.written.unchanged);

    // The deployment stays; it is only the user's plugins.txt that goes back.
    let r = loadorder_restore(&inst).unwrap().unwrap();
    assert_eq!(r.action, RestoreAction::PutBack);
    assert_eq!(fs::read(local.join("plugins.txt")).unwrap(), theirs);
    assert!(loadorder_restore(&inst).unwrap().is_none());
    assert!(
        game.join("Data/Mod.esp").exists(),
        "the load order is put back, the deployment is not touched"
    );
}

#[test]
fn purge_puts_the_users_own_plugins_txt_back() {
    let World {
        dir: _dir,
        game,
        local,
        inst,
    } = world(&["Mod.esp"]);
    let theirs = fs::read(local.join("plugins.txt")).unwrap();
    deploy(&inst, &step_task()).unwrap();

    let p = purge(&inst).unwrap();
    assert_eq!(
        (p.files.removed, p.files.restored),
        (2, 0),
        "Mod.esp and Patch.esp come out; nothing was backed up"
    );
    let r = p.plugins_txt.expect("the user's plugins.txt goes back");
    assert_eq!(r.action, RestoreAction::PutBack);
    assert_eq!(fs::read(local.join("plugins.txt")).unwrap(), theirs);
    assert!(!game.join("Data/Mod.esp").exists());

    // Purging again is quiet.
    let p = purge(&inst).unwrap();
    assert_eq!(p.files.removed, 0);
    assert!(
        p.plugins_txt.is_none(),
        "nothing of ours is left to put back"
    );
}

#[test]
fn a_load_order_that_would_break_the_game_deploys_but_is_not_written() {
    let World {
        dir: _dir,
        game,
        local,
        inst,
        ..
    } = world(&["Mod.esp", "RaceCompatibility.esm"]);
    let theirs = fs::read(local.join("plugins.txt")).unwrap();

    let d = deploy(&inst, &step_task()).unwrap();
    assert!(
        game.join("Data/Mod.esp").exists(),
        "the files land; it is only the order that is refused"
    );
    let LoadOrderStep::Skipped(why) = &d.load_order else {
        panic!("expected the order skipped: {:?}", d.load_order)
    };
    assert!(why.contains("1 problem(s)"), "{why}");
    assert_eq!(
        fs::read(local.join("plugins.txt")).unwrap(),
        theirs,
        "nothing was written"
    );
    // The manual write says the same.
    assert!(matches!(
        loadorder_write(&inst),
        Err(EngineError::LoadOrderBlocked(1))
    ));
    assert_eq!(fs::read(local.join("plugins.txt")).unwrap(), theirs);
    assert!(
        loadorder_restore(&inst).unwrap().is_none(),
        "nothing was kept because nothing was written"
    );
    let p = purge(&inst).unwrap();
    assert!(
        p.plugins_txt.is_none(),
        "no plugins.txt of ours to put back"
    );
}

#[test]
fn deploy_without_a_known_prefix_deploys_the_files_only() {
    let World {
        dir: _dir,
        game,
        local,
        inst,
    } = world_built(false, &standard_order(), &["Mod.esp"]);
    let theirs = fs::read(local.join("plugins.txt")).unwrap();

    let d = deploy(&inst, &step_task()).unwrap();
    assert!(game.join("Data/Mod.esp").exists());
    let LoadOrderStep::Skipped(why) = &d.load_order else {
        panic!("expected the order skipped: {:?}", d.load_order)
    };
    assert!(why.contains("no Wine prefix"), "{why}");
    assert_eq!(fs::read(local.join("plugins.txt")).unwrap(), theirs);
}

#[test]
fn a_collection_that_pins_no_plugin_order_leaves_plugins_txt_alone() {
    let World {
        dir: _dir,
        game,
        local,
        inst,
    } = world_built(true, &json!([]), &["Mod.esp"]);
    let theirs = fs::read(local.join("plugins.txt")).unwrap();

    let d = deploy(&inst, &step_task()).unwrap();
    assert!(game.join("Data/Mod.esp").exists(), "the files deploy");
    assert!(
        matches!(&d.load_order, LoadOrderStep::NoPlugins),
        "{:?}",
        d.load_order
    );
    assert_eq!(fs::read(local.join("plugins.txt")).unwrap(), theirs);
    assert!(matches!(
        loadorder_write(&inst),
        Err(EngineError::NoPluginOrder)
    ));
    assert_eq!(fs::read(local.join("plugins.txt")).unwrap(), theirs);
}

#[test]
fn verify_reports_what_is_in_plugins_txt_against_the_curators_order() {
    let World {
        dir: _dir,
        local,
        inst,
        ..
    } = world(&["Mod.esp"]);
    // Nothing deployed: nothing to have written.
    assert!(verify(&inst, false, &step_task())
        .unwrap()
        .load_order
        .is_none());
    deploy(&inst, &step_task()).unwrap();
    let state = || {
        verify(&inst, false, &step_task())
            .unwrap()
            .load_order
            .expect("deployed: the load order is checked")
            .state
    };
    assert_eq!(state(), LoadOrderState::AsCurator);

    // A sort puts the user's first: drifted.
    fs::write(
        local.join("plugins.txt"),
        b"*MyOwn.esp\r\n*Mod.esp\r\n*Patch.esp\r\n",
    )
    .unwrap();
    assert_eq!(state(), LoadOrderState::Drifted);
    // Re-applying puts it right.
    loadorder_write(&inst).unwrap();
    assert_eq!(state(), LoadOrderState::AsCurator);
    // The user's own file put back: not ours any more.
    loadorder_restore(&inst).unwrap().unwrap();
    assert_eq!(state(), LoadOrderState::NotOurs);
}

#[test]
fn verify_says_when_the_curators_order_would_break_the_game() {
    let World {
        dir: _dir, inst, ..
    } = world(&["Mod.esp", "RaceCompatibility.esm"]);
    deploy(&inst, &step_task()).unwrap();
    let r = verify(&inst, false, &step_task()).unwrap();
    assert_eq!(
        r.load_order.expect("deployed").state,
        LoadOrderState::Blocked(1)
    );
}
