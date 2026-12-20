//! What `eh install` stops to say: the manifest's instructions beyond the
//! files and the plugin order, checked against a real game folder.

use eh_engine::library::{InstanceConfig, InstanceId, Library};
use eh_engine::{create_instance, install_package, unapplied};
use eh_progress::{Progress, Unit};
use serde_json::{json, Value};
use std::fs;
use std::io::Write;

const FIXTURE: &str = include_str!("../../../spec/fixtures/manifests/valid/roundtrip.json");

fn sha(b: &[u8]) -> String {
    eh_identity::sha256_reader(b, None).unwrap().0
}

/// An installed collection (its external dependency is recorded but present
/// nowhere), and the game folder it points at.
fn world(with_ext_in_game: Option<&[u8]>) -> (tempfile::TempDir, eh_engine::library::Instance) {
    let dir = tempfile::tempdir().unwrap();
    let game = dir.path().join("Fallout 4");
    fs::create_dir_all(game.join("Data/Scripts")).unwrap();
    fs::write(game.join("Fallout4.exe"), b"exe").unwrap();
    if let Some(bytes) = with_ext_in_game {
        fs::write(game.join("f4se_loader.exe"), bytes).unwrap();
    }

    let mut m: Value = serde_json::from_str(FIXTURE).unwrap();
    m["externalDependencies"][0]["files"][0]["sha256"] = json!(sha(b"loader"));
    m["vortex"]["requiredExtensions"] =
        json!([{ "id": "some-loot-extension", "minVersion": "1.0" }]);
    m["gameIni"]["files"] = json!([]);
    let key = "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1";
    m["mods"] = json!([{
        "compareKey": format!("external:{key}"), "name": "The Mod", "version": "1",
        "source": { "kind": "external", "expectedFilename": "x.zip", "sha256": key, "bundled": true },
        "install": { "fomodSelections": [] },
        "state": { "enabled": true, "installOrder": 0, "deploymentPriority": 0, "stagingFiles": [
            { "path": "a.txt", "size": 3, "sha256": sha(b"abc") }] }
    }]);
    let pkg = dir.path().join("pack.ehcoll");
    let mut z = zip::ZipWriter::new(fs::File::create(&pkg).unwrap());
    let o = zip::write::FileOptions::<()>::default();
    z.start_file("manifest.json", o).unwrap();
    z.write_all(m.to_string().as_bytes()).unwrap();
    z.start_file("collection.json", o).unwrap();
    z.write_all(b"{}").unwrap();
    z.start_file(format!("bundled/{key}/a.txt"), o).unwrap();
    z.write_all(b"abc").unwrap();
    z.finish().unwrap();

    let lib = Library::open(dir.path().join("eh")).unwrap();
    let mut inst = create_instance(
        &lib,
        InstanceConfig::new(
            InstanceId::new("poc").unwrap(),
            ehcoll::SupportedGameId::Fallout4,
            game.clone(),
        ),
    )
    .unwrap();
    install_package(
        None,
        &lib,
        &mut inst,
        &pkg,
        &Progress::silent().task("t", None, Unit::Steps),
    )
    .unwrap();
    (dir, inst)
}

fn manifest_of(inst: &eh_engine::library::Instance) -> (Value, ehcoll::EhcollManifest) {
    let (manifest, manifest_dir) = eh_engine::instance_manifest(inst).unwrap();
    let raw = fs::read_to_string(manifest_dir.join("manifest.json")).unwrap();
    (serde_json::from_str(&raw).unwrap(), manifest)
}

#[test]
fn every_instruction_the_build_does_not_apply_is_named() {
    let (_d, inst) = world(None);
    let (mut v, _) = manifest_of(&inst);
    v["vortex"]["requiredExtensions"] = json!([]);
    let raw = serde_json::to_string(&v).unwrap();
    let manifest = ehcoll::parse_manifest(&raw).unwrap().manifest;
    let u = unapplied(&manifest, &inst).unwrap();
    // Nothing required, and no INI tweaks (the fixture carries none): only
    // the dependency to install by hand and the two order snapshots.
    assert!(u.extensions.is_empty(), "{u:?}");
    assert_eq!(u.ini_tweaks, 0);
    assert_eq!(u.load_order, 2);
    assert_eq!(u.userlist, 3, "two plugin rules and one group");
    assert_eq!(u.game_ini, 0, "stripped");
    assert_eq!(u.dependencies.len(), 1);
    let d = &u.dependencies[0];
    assert_eq!(d.name, "Fallout 4 Script Extender");
    assert_eq!((d.total, d.checked), (1, 0));
    assert_eq!(d.missing, ["f4se_loader.exe"]);
    assert_eq!(
        d.instructions,
        "Download the build matching your game version."
    );
    assert_eq!(d.url.as_deref(), Some("https://f4se.silverlock.org/"));
    assert!(u.blocks(), "the dependency is not there");
}

#[test]
fn a_required_vortex_extension_refuses_the_install_concept() {
    let (_d, inst) = world(None);
    let (_, manifest) = manifest_of(&inst);
    assert_eq!(
        manifest.vortex.required_extensions[0].id,
        "some-loot-extension"
    );
    let u = unapplied(&manifest, &inst).unwrap();
    assert_eq!(
        u.extensions,
        [("some-loot-extension".to_owned(), Some("1.0".to_owned()))]
    );
    assert!(u.blocks());
}

#[test]
fn a_dependency_whose_file_is_there_with_the_right_bytes_is_said_so() {
    let (_d, inst) = world(Some(b"loader"));
    let (mut v, _) = manifest_of(&inst);
    v["vortex"]["requiredExtensions"] = json!([]);
    let manifest = ehcoll::parse_manifest(&serde_json::to_string(&v).unwrap())
        .unwrap()
        .manifest;
    let u = unapplied(&manifest, &inst).unwrap();
    let d = &u.dependencies[0];
    assert!(
        !u.blocks(),
        "all its files are verified: no reason to stop — {u:?}"
    );
    assert!(d.satisfied());
    assert_eq!((d.checked, d.total), (1, 1));
    assert!(d.missing.is_empty(), "{:?}", d.missing);
}

#[test]
fn differently_sized_files_at_the_destination_do_not_pass() {
    let (_d, inst) = world(Some(b"load"));
    let (_, manifest) = manifest_of(&inst);
    assert_eq!(
        u_dependencies_missing(&manifest, &inst),
        ["f4se_loader.exe (different bytes)"]
    );
    assert!(u_blocks(&manifest, &inst));
}

fn u_dependencies_missing(
    manifest: &ehcoll::EhcollManifest,
    inst: &eh_engine::library::Instance,
) -> Vec<String> {
    unapplied(manifest, inst)
        .unwrap()
        .dependencies
        .into_iter()
        .flat_map(|d| d.missing)
        .collect()
}

fn u_blocks(manifest: &ehcoll::EhcollManifest, inst: &eh_engine::library::Instance) -> bool {
    unapplied(manifest, inst).unwrap().blocks()
}

#[test]
fn a_collection_that_instructs_nothing_beyond_files_and_order_says_nothing() {
    let (_d, inst) = world(None);
    let (mut v, _) = manifest_of(&inst);
    // Nothing installed by hand, nothing declared for other installers: the
    // honest silence.
    v["externalDependencies"] = json!([]);
    v["vortex"]["requiredExtensions"] = json!([]);
    v["loadOrder"] = json!([]);
    v["userlist"] = json!({ "plugins": [], "groups": [] });
    let manifest = ehcoll::parse_manifest(&serde_json::to_string(&v).unwrap())
        .unwrap()
        .manifest;
    let u = unapplied(&manifest, &inst).unwrap();
    assert!(u.is_empty(), "{u:?}");
    assert!(!u.blocks());
}

#[test]
fn a_dependency_in_data_and_scripts_is_looked_for_there() {
    // The `<dataDir>` and `<scripts>` tokens resolve at the game's real
    // folders, found by their spelling case-insensitively.
    let dir = tempfile::tempdir().unwrap();
    let game = dir.path().join("Fallout 4");
    fs::create_dir_all(game.join("data/SCRIPTS")).unwrap();
    fs::write(game.join("Fallout4.exe"), b"exe").unwrap();
    fs::write(game.join("data/DataFile.dat"), b"dat").unwrap();
    fs::write(game.join("data/SCRIPTS/BindMe.pas"), b"bind").unwrap();
    fs::write(game.join("data/SCRIPTS/broken.pas"), b"wrong").unwrap();

    let mut m: Value = serde_json::from_str(FIXTURE).unwrap();
    m["externalDependencies"] = json!([
        { "id": "d", "name": "Data thing", "category": "", "version": "1", "destination": "<dataDir>",
          "files": [{ "relPath": "DataFile.dat", "sha256": sha(b"dat") }],
          "instructions": "place in Data" },
        { "id": "s", "name": "Scripts thing", "category": "", "version": "1", "destination": "<scripts>",
          "files": [
            { "relPath": "BindMe.pas", "sha256": sha(b"bind") },
            { "relPath": "Broken.pas", "sha256": sha(b"right") }],
          "instructions": "place in Scripts" }
    ]);
    m["vortex"]["requiredExtensions"] = json!([]);
    m["mods"] = json!([]);
    let manifest = ehcoll::parse_manifest(&serde_json::to_string(&m).unwrap())
        .unwrap()
        .manifest;

    let lib = Library::open(dir.path().join("eh")).unwrap();
    let inst = create_instance(
        &lib,
        InstanceConfig::new(
            InstanceId::new("poc").unwrap(),
            ehcoll::SupportedGameId::Fallout4,
            game,
        ),
    )
    .unwrap();
    let u = unapplied(&manifest, &inst).unwrap();
    assert!(u.dependencies[0].satisfied(), "{:?}", u.dependencies);
    let s = &u.dependencies[1];
    assert_eq!((s.checked, s.total), (1, 2));
    assert_eq!(s.missing, ["Broken.pas"]);
    assert!(u.blocks());
}
