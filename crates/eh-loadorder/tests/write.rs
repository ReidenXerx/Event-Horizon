//! Writing `plugins.txt`: the format, the refusals, and the user's file put
//! back byte for byte whatever happened in between.

use ehcoll::SupportedGameId;
use eh_loadorder::{
    parse_plugins_txt, render, restore_plugins_txt, write_plugins_txt, Line, Origin, PluginsTxtFormat, RenderError,
    RestoreAction, WriteError,
};
use std::fs;

fn line(name: &str, enabled: bool, origin: Origin) -> Line {
    Line { name: name.into(), enabled, origin }
}

fn order() -> Vec<Line> {
    vec![
        line("Skyrim.esm", true, Origin::Native),
        line("ccBGSSSE001-Fish.esm", true, Origin::CreationClub),
        line("Mod.esp", true, Origin::Collection),
        line("Unlisted.esp", false, Origin::Collection),
        line("Caf\u{e9}\u{2019}s.esp", true, Origin::Extra),
        line("Off.esp", false, Origin::Extra),
    ]
}

#[test]
fn the_game_loads_its_own_and_creation_club_plugins_so_the_file_lists_only_the_rest() {
    let r = render(SupportedGameId::Skyrimse, &order()).unwrap();
    assert_eq!(
        r.bytes,
        b"# Written by Event Horizon\r\n*Mod.esp\r\nUnlisted.esp\r\n*Caf\xE9\x92s.esp\r\nOff.esp\r\n".to_vec()
    );
    assert_eq!(r.non_ascii, ["Caf\u{e9}\u{2019}s.esp"]);
    // What we write reads back as what we meant.
    assert_eq!(
        parse_plugins_txt(&r.bytes, PluginsTxtFormat::Asterisk),
        [
            ("Mod.esp".to_owned(), true),
            ("Unlisted.esp".to_owned(), false),
            ("Caf\u{e9}\u{2019}s.esp".to_owned(), true),
            ("Off.esp".to_owned(), false)
        ]
    );
}

#[test]
fn a_name_that_would_read_back_as_another_name_is_refused() {
    for (name, why) in [
        ("\u{0416}.esp", "Windows-1252"),
        ("Bad\tName.esp", "control"),
        ("#Hash.esp", "something else"),
        ("*Star.esp", "something else"),
        (" Space.esp", "whitespace"),
    ] {
        let lines = [line(name, true, Origin::Extra)];
        match render(SupportedGameId::Skyrimse, &lines) {
            Err(RenderError::Unwritable { plugin, why: w }) => {
                assert_eq!(plugin, name);
                assert!(w.contains(why), "{name}: {w}");
            }
            other => panic!("{name}: {other:?}"),
        }
    }
    // A native plugin is never written, so its name is never checked.
    assert!(render(SupportedGameId::Skyrimse, &[line("\u{0416}.esm", true, Origin::Native)]).is_ok());
    assert_eq!(
        render(SupportedGameId::Falloutnv, &order()),
        Err(RenderError::TimestampFormat(SupportedGameId::Falloutnv))
    );
}

#[test]
fn the_users_file_is_kept_and_put_back_byte_for_byte_under_its_own_spelling() {
    let d = tempfile::tempdir().unwrap();
    let local = d.path().join("Local/Skyrim Special Edition");
    fs::create_dir_all(&local).unwrap();
    let path = local.join("Plugins.txt");
    let theirs = b"*MyOwn.esp\nOther.esp\n".to_vec();
    fs::write(&path, &theirs).unwrap();
    let state = d.path().join("inst/loadorder");

    let w = write_plugins_txt(&path, b"ours 1", &state).unwrap();
    assert!(w.kept_original && !w.unchanged && w.set_aside.is_none());
    assert_eq!(fs::read(&path).unwrap(), b"ours 1");
    let names: Vec<_> = fs::read_dir(&local).unwrap().map(|e| e.unwrap().file_name()).collect();
    assert_eq!(names, ["Plugins.txt"], "written in place: no second spelling, no temp file left");

    // A second write of ours keeps the first original, not our own file.
    let w = write_plugins_txt(&path, b"ours 2", &state).unwrap();
    assert!(!w.kept_original && w.set_aside.is_none());
    let w = write_plugins_txt(&path, b"ours 2", &state).unwrap();
    assert!(w.unchanged);

    let r = restore_plugins_txt(&state).unwrap().unwrap();
    assert_eq!(r.action, RestoreAction::PutBack);
    assert!(r.set_aside.is_none() && r.kept_aside.is_empty());
    assert_eq!(fs::read(&path).unwrap(), theirs);
    assert!(!state.exists(), "nothing left in the instance");
    assert!(restore_plugins_txt(&state).unwrap().is_none(), "a second restore has nothing to do");
}

#[test]
fn a_file_someone_else_changed_is_set_aside_never_overwritten_unseen() {
    let d = tempfile::tempdir().unwrap();
    let path = d.path().join("plugins.txt");
    fs::write(&path, b"original").unwrap();
    let state = d.path().join("state");
    write_plugins_txt(&path, b"ours", &state).unwrap();

    // The game (or the user) rewrites it; our next write keeps their version.
    fs::write(&path, b"game's edit").unwrap();
    let w = write_plugins_txt(&path, b"ours again", &state).unwrap();
    let aside = w.set_aside.expect("set aside");
    assert_eq!(fs::read(&aside).unwrap(), b"game's edit");

    // Changed again before purge: set aside again, original still restored.
    fs::write(&path, b"second edit").unwrap();
    let r = restore_plugins_txt(&state).unwrap().unwrap();
    assert_eq!(r.action, RestoreAction::PutBack);
    assert_eq!(fs::read(r.set_aside.as_ref().unwrap()).unwrap(), b"second edit");
    assert_eq!(r.kept_aside.len(), 2, "set-aside copies are never deleted");
    assert_eq!(fs::read(&path).unwrap(), b"original");
    assert!(state.exists(), "kept for the user to look at");
}

#[test]
fn where_there_was_no_file_ours_is_removed_with_the_folders_made_for_it() {
    let d = tempfile::tempdir().unwrap();
    let local = d.path().join("AppData/Local");
    fs::create_dir_all(&local).unwrap();
    let path = local.join("Skyrim Special Edition/plugins.txt");
    let state = d.path().join("state");

    let w = write_plugins_txt(&path, b"ours", &state).unwrap();
    assert!(!w.kept_original);
    assert_eq!(fs::read(&path).unwrap(), b"ours");
    let r = restore_plugins_txt(&state).unwrap().unwrap();
    assert_eq!(r.action, RestoreAction::Removed);
    assert!(!path.parent().unwrap().exists(), "the folder made for it is gone");
    assert!(local.exists(), "the folder that was there stays");
}

#[test]
fn a_folder_made_for_the_file_stays_when_something_else_moved_in() {
    let d = tempfile::tempdir().unwrap();
    let game = d.path().join("Skyrim Special Edition");
    let path = game.join("plugins.txt");
    let state = d.path().join("state");
    write_plugins_txt(&path, b"ours", &state).unwrap();
    fs::write(game.join("SkyrimPrefs.ini"), b"the game's").unwrap();
    restore_plugins_txt(&state).unwrap().unwrap();
    assert!(!path.exists());
    assert_eq!(fs::read(game.join("SkyrimPrefs.ini")).unwrap(), b"the game's");
}

#[test]
fn a_damaged_or_missing_original_stops_the_restore_before_anything_changes() {
    let d = tempfile::tempdir().unwrap();
    let path = d.path().join("plugins.txt");
    fs::write(&path, b"original").unwrap();
    let state = d.path().join("state");
    write_plugins_txt(&path, b"ours", &state).unwrap();

    fs::write(state.join("original.txt"), b"origina!").unwrap();
    assert!(matches!(restore_plugins_txt(&state), Err(WriteError::OriginalDamaged(_))));
    assert_eq!(fs::read(&path).unwrap(), b"ours");

    fs::remove_file(state.join("original.txt")).unwrap();
    assert!(matches!(restore_plugins_txt(&state), Err(WriteError::OriginalMissing(_))));
    assert_eq!(fs::read(&path).unwrap(), b"ours");
    assert!(state.join("record.json").exists(), "the record survives to try again");
}

#[test]
fn a_run_cut_off_before_the_file_was_replaced_restores_cleanly() {
    let d = tempfile::tempdir().unwrap();
    let path = d.path().join("plugins.txt");
    fs::write(&path, b"original").unwrap();
    let state = d.path().join("state");
    write_plugins_txt(&path, b"ours", &state).unwrap();
    // As if the rename never happened: the record exists, the file is theirs.
    fs::write(&path, b"original").unwrap();
    let r = restore_plugins_txt(&state).unwrap().unwrap();
    assert_eq!(r.action, RestoreAction::AlreadyOriginal);
    assert!(r.set_aside.is_none());
    assert_eq!(fs::read(&path).unwrap(), b"original");
}

#[test]
fn a_new_prefix_waits_until_the_old_one_has_its_file_back() {
    let d = tempfile::tempdir().unwrap();
    let state = d.path().join("state");
    write_plugins_txt(&d.path().join("a.txt"), b"ours", &state).unwrap();
    let b = d.path().join("b.txt");
    assert!(matches!(write_plugins_txt(&b, b"ours", &state), Err(WriteError::Elsewhere { .. })));
    assert!(!b.exists());
}

#[test]
fn pending_restore_sees_what_restoring_would_do_without_doing_it() {
    use eh_loadorder::pending_restore;
    let d = tempfile::tempdir().unwrap();
    let state = d.path().join("loadorder");
    let game = d.path().join("plugins dir");
    fs::create_dir_all(&game).unwrap();
    let at = game.join("plugins.txt");
    fs::write(&at, b"*Mine.esp\r\n").unwrap();

    fs::create_dir_all(&state).unwrap();
    let rendered = render(SupportedGameId::Skyrimse, &order()).unwrap();
    write_plugins_txt(&at, &rendered.bytes, &state).unwrap();
    let p = pending_restore(&state).unwrap().expect("a write exists");
    assert_eq!(p.path, at);
    assert_eq!(p.would, RestoreAction::PutBack);
    assert!(p.blocked.is_none());
    assert_eq!(fs::read(&at).unwrap(), rendered.bytes, "previewing moved nothing");

    // Kept in place on disk: what restore will act on is unchanged.
    fs::write(&at, b"*Mine.esp\r\n*Another.esp\r\n").unwrap();
    let p = pending_restore(&state).unwrap().unwrap();
    assert_eq!(p.would, RestoreAction::PutBack);

    // A kept original lost or damaged is refused by the run too.
    let original = fs::read(state.join("original.txt")).unwrap();
    fs::remove_file(state.join("original.txt")).unwrap();
    let p = pending_restore(&state).unwrap().unwrap();
    assert!(p.blocked.as_deref().unwrap().contains("missing"), "{}", p.blocked.unwrap());
    fs::write(state.join("original.txt"), b"someone else entirely").unwrap();
    let p = pending_restore(&state).unwrap().unwrap();
    assert!(p.blocked.as_deref().unwrap().contains("not the file"), "{}", p.blocked.unwrap());
    drop(original);
}
