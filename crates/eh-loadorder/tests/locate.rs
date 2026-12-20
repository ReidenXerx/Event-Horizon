//! Finding a game's per-user folders inside Wine prefixes laid out the way
//! Steam (Proton), GOG-via-Heroic and Lutris lay them out.

use eh_loadorder::{locate, plugins_txt_format, steam_prefix, LocateError, PluginsTxtFormat, Store};
use ehcoll::SupportedGameId::{self, *};
use std::fs;
use std::path::{Path, PathBuf};

fn mk(p: &Path) -> PathBuf {
    fs::create_dir_all(p).unwrap();
    p.to_path_buf()
}

/// A Steam library with `game` installed in `steamapps/common/<folder>` and
/// a Proton prefix for app `id`.
fn steam(root: &Path, folder: &str, id: &str, with_prefix: bool) -> (PathBuf, PathBuf) {
    let steamapps = mk(&root.join("steamapps"));
    let game = mk(&steamapps.join("common").join(folder));
    fs::write(
        steamapps.join(format!("appmanifest_{id}.acf")),
        format!("\"AppState\"\n{{\n\t\"appid\"\t\t\"{id}\"\n\t\"name\"\t\t\"x\"\n\t\"installdir\"\t\t\"{folder}\"\n}}\n"),
    )
    .unwrap();
    // Another game's manifest, so the right one has to be picked.
    fs::write(steamapps.join("appmanifest_1.acf"), "\"AppState\"\n{\n\t\"installdir\"\t\t\"Other Game\"\n}\n").unwrap();
    let pfx = steamapps.join("compatdata").join(id).join("pfx");
    if with_prefix {
        mk(&pfx.join("drive_c/users/steamuser/AppData/Local"));
        mk(&pfx.join("drive_c/users/Public"));
    }
    (game, pfx)
}

#[test]
fn a_steam_game_finds_its_proton_prefix_from_the_librarys_own_manifest() {
    let d = tempfile::tempdir().unwrap();
    let (game, pfx) = steam(d.path(), "Skyrim Special Edition", "489830", true);
    assert_eq!(steam_prefix(&game), Some(pfx.clone()));
    let (other, _) = steam(&d.path().join("lib2"), "Skyrim Special Edition", "489830", false);
    assert_eq!(steam_prefix(&other), None, "no prefix until Steam has made one");
}

#[test]
fn skyrim_on_steam_resolves_to_the_files_the_game_reads() {
    let d = tempfile::tempdir().unwrap();
    let (game, pfx) = steam(d.path(), "Skyrim Special Edition", "489830", true);
    let user = pfx.join("drive_c/users/steamuser");
    mk(&user.join("AppData/Local/Skyrim Special Edition"));
    mk(&user.join("Documents/My Games/Skyrim Special Edition"));
    let p = locate(Skyrimse, &game, &pfx).unwrap();
    assert_eq!(p.store, Store::Steam);
    assert_eq!(p.user_dir, user);
    assert_eq!(p.plugins_txt, user.join("AppData/Local/Skyrim Special Edition/plugins.txt"));
    assert_eq!(p.my_games, user.join("Documents/My Games/Skyrim Special Edition"));
    assert!(p.app_data_exists);
}

#[test]
fn a_game_never_run_in_the_prefix_still_gets_the_path_it_will_use() {
    let d = tempfile::tempdir().unwrap();
    let (game, pfx) = steam(d.path(), "Fallout 4", "377160", true);
    let p = locate(Fallout4, &game, &pfx).unwrap();
    assert!(!p.app_data_exists);
    assert_eq!(p.app_data, pfx.join("drive_c/users/steamuser/AppData/Local/Fallout4"));
}

/// A GOG install (Heroic) in a prefix where the Steam build also ran once.
fn gog(game: SupportedGameId, folders: &[&str]) -> (tempfile::TempDir, PathBuf, PathBuf) {
    let d = tempfile::tempdir().unwrap();
    let game_dir = mk(&d.path().join("Games/Heroic/The Game"));
    fs::write(game_dir.join("goggame-1711230643.info"), "{}").unwrap();
    let pfx = d.path().join("Prefixes/The Game");
    for f in folders {
        mk(&pfx.join("drive_c/users/steamuser/AppData/Local").join(f));
    }
    mk(&pfx.join("drive_c/users/steamuser"));
    let _ = game;
    (d, game_dir, pfx)
}

#[test]
fn the_gog_build_uses_its_own_folder_even_when_the_steam_one_exists() {
    let (_d, game, pfx) = gog(Skyrimse, &["Skyrim Special Edition", "Skyrim Special Edition GOG"]);
    let p = locate(Skyrimse, &game, &pfx).unwrap();
    assert_eq!(p.store, Store::Gog);
    assert!(p.app_data.ends_with("Skyrim Special Edition GOG"));
}

#[test]
fn a_known_build_never_borrows_another_builds_folder() {
    // Only the Steam folder exists, but this is the GOG build: write where
    // the GOG build reads, not where it would be ignored.
    let (_d, game, pfx) = gog(Skyrimse, &["Skyrim Special Edition"]);
    let p = locate(Skyrimse, &game, &pfx).unwrap();
    assert!(p.app_data.ends_with("Skyrim Special Edition GOG"));
    assert!(!p.app_data_exists);
}

#[test]
fn fallout_4_on_gog_has_no_folder_of_its_own() {
    let (_d, game, pfx) = gog(Fallout4, &["Fallout4"]);
    let p = locate(Fallout4, &game, &pfx).unwrap();
    assert!(p.app_data.ends_with("Fallout4") && p.app_data_exists);
}

#[test]
fn an_unknown_build_with_one_folder_uses_it_and_with_several_is_ambiguous() {
    let d = tempfile::tempdir().unwrap();
    let game = mk(&d.path().join("somewhere/Skyrim"));
    let pfx = d.path().join("pfx");
    mk(&pfx.join("drive_c/users/steamuser/AppData/Local/Skyrim Special Edition EPIC"));
    assert!(locate(Skyrimse, &game, &pfx).unwrap().app_data.ends_with("Skyrim Special Edition EPIC"));
    mk(&pfx.join("drive_c/users/steamuser/AppData/Local/Skyrim Special Edition"));
    assert!(matches!(locate(Skyrimse, &game, &pfx), Err(LocateError::AmbiguousBuild(v)) if v.len() == 2));
}

#[test]
fn a_lutris_prefix_with_one_named_user_and_old_style_folders_works() {
    let d = tempfile::tempdir().unwrap();
    let game = mk(&d.path().join("games/fnv"));
    let pfx = d.path().join("wine");
    // Plain Wine: the user is named after the Linux account, folders in
    // whatever case the game chose, and "My Documents" in older prefixes.
    let user = mk(&pfx.join("drive_c/users/bluuuk"));
    mk(&user.join("AppData/Local/falloutnv"));
    mk(&user.join("My Documents/My Games/FalloutNV"));
    let p = locate(Falloutnv, &game, &pfx).unwrap();
    assert_eq!(p.app_data, user.join("AppData/Local/falloutnv"), "matched ignoring case, as Wine does");
    assert_eq!(p.my_games, user.join("My Documents/My Games/FalloutNV"));
    assert_eq!(plugins_txt_format(Falloutnv), PluginsTxtFormat::Original);
    assert_eq!(plugins_txt_format(Skyrimse), PluginsTxtFormat::Asterisk);
}

#[test]
fn two_users_with_the_game_are_never_guessed_between() {
    let d = tempfile::tempdir().unwrap();
    let game = mk(&d.path().join("g"));
    let pfx = d.path().join("pfx");
    mk(&pfx.join("drive_c/users/steamuser/AppData/Local/Starfield"));
    mk(&pfx.join("drive_c/users/bluuuk/AppData/Local/Starfield"));
    assert!(matches!(locate(Starfield, &game, &pfx), Err(LocateError::AmbiguousUser(v)) if v.len() == 2));
}

#[test]
fn a_folder_that_is_not_a_prefix_is_named() {
    let d = tempfile::tempdir().unwrap();
    assert!(matches!(locate(Skyrimse, d.path(), d.path()), Err(LocateError::NotAPrefix(_))));
}

#[test]
fn a_user_folder_linked_to_steamuser_is_the_same_user() {
    // What Proton and umu do: users/<linux name> -> steamuser.
    let d = tempfile::tempdir().unwrap();
    let game = mk(&d.path().join("g"));
    let pfx = d.path().join("pfx");
    mk(&pfx.join("drive_c/users/steamuser/AppData/Local/Fallout4"));
    std::os::unix::fs::symlink("steamuser", pfx.join("drive_c/users/bluuuk")).unwrap();
    let p = locate(Fallout4, &game, &pfx).unwrap();
    assert_eq!(p.user_dir, pfx.join("drive_c/users/steamuser"), "the real folder, not the link");
}
