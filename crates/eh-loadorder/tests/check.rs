//! The load-order checks, over real plugin files with real headers.

use eh_loadorder::{
    check, is_user_owned, parse_plugins_txt, Available, Check, Finding, Input, Origin,
    PluginsTxtFormat,
};
use eh_plugin::{read_header, synthetic_plugin};
use ehcoll::{
    EhcollPluginEntry,
    SupportedGameId::{self, *},
};
use std::path::Path;

struct Data {
    dir: tempfile::TempDir,
    available: Vec<Available>,
}

impl Data {
    fn new() -> Self {
        Self {
            dir: tempfile::tempdir().unwrap(),
            available: Vec::new(),
        }
    }

    /// A plugin with these flags and masters; `ours` = the collection deploys it.
    fn plugin(&mut self, name: &str, flags: u32, masters: &[&str], ours: bool) -> &mut Self {
        let path = self.dir.path().join(name);
        std::fs::write(&path, synthetic_plugin(flags, masters)).unwrap();
        self.available.push(Available {
            name: name.into(),
            path,
            from_collection: ours,
        });
        self
    }

    fn broken(&mut self, name: &str) -> &mut Self {
        let path = self.dir.path().join(name);
        std::fs::write(&path, b"not a plugin").unwrap();
        self.available.push(Available {
            name: name.into(),
            path,
            from_collection: true,
        });
        self
    }
}

fn entry(name: &str, enabled: bool, light: Option<bool>) -> EhcollPluginEntry {
    EhcollPluginEntry {
        name: name.into(),
        enabled,
        light,
    }
}

fn run(
    game: SupportedGameId,
    d: &Data,
    order: &[EhcollPluginEntry],
    bit: Option<u32>,
    ccc: &[&str],
    current: &[(&str, bool)],
) -> Check {
    let ccc: Vec<String> = ccc.iter().map(|s| s.to_string()).collect();
    let current: Vec<(String, bool)> = current.iter().map(|(n, e)| (n.to_string(), *e)).collect();
    check(
        &Input {
            game,
            order,
            light_flag_bit: bit,
            available: &d.available,
            ccc: &ccc,
            current: &current,
        },
        &|p: &Path| read_header(p),
    )
}

fn names(c: &Check) -> Vec<(&str, bool, Origin)> {
    c.lines
        .iter()
        .map(|l| (l.name.as_str(), l.enabled, l.origin))
        .collect()
}

#[test]
fn the_game_sees_its_own_plugins_then_creation_club_then_the_collection_then_the_users() {
    let mut d = Data::new();
    d.plugin("Update.esm", 1, &["Skyrim.esm"], false)
        .plugin("Skyrim.esm", 1, &[], false)
        .plugin("ccBGSSSE001-Fish.esm", 1, &["Skyrim.esm"], false)
        .plugin("Mod.esp", 0, &["Skyrim.esm"], true)
        .plugin("Patch.esp", 0, &["Mod.esp"], true)
        .plugin("MyOwn.esp", 0, &["Skyrim.esm"], false);
    // The curator listed Skyrim.esm last: the game loads it first anyway.
    let order = [
        entry("Mod.esp", true, None),
        entry("Patch.esp", true, None),
        entry("Skyrim.esm", true, None),
    ];
    let c = run(
        Skyrimse,
        &d,
        &order,
        None,
        &["ccBGSSSE001-Fish.esm"],
        &[("MyOwn.esp", true)],
    );
    assert_eq!(
        names(&c),
        [
            ("Skyrim.esm", true, Origin::Native),
            ("Update.esm", true, Origin::Native),
            ("ccBGSSSE001-Fish.esm", true, Origin::CreationClub),
            ("Mod.esp", true, Origin::Collection),
            ("Patch.esp", true, Origin::Collection),
            ("MyOwn.esp", true, Origin::Extra),
        ]
    );
    assert!(c.findings.is_empty(), "{:?}", c.findings);
    assert!(!c.blocks());
}

#[test]
fn the_users_own_plugins_keep_the_state_their_plugins_txt_gave_them() {
    let mut d = Data::new();
    d.plugin("Skyrim.esm", 1, &[], false)
        .plugin("Off.esp", 0, &[], false)
        .plugin("Unlisted.esp", 0, &[], false);
    let c = run(Skyrimse, &d, &[], None, &[], &[("Off.esp", false)]);
    assert_eq!(
        names(&c)[1..],
        [
            ("Off.esp", false, Origin::Extra),
            ("Unlisted.esp", false, Origin::Extra)
        ]
    );
}

#[test]
fn a_curator_plugin_that_will_not_be_there_blocks_but_a_disabled_one_does_not() {
    let mut d = Data::new();
    d.plugin("Skyrim.esm", 1, &[], false);
    let order = [
        entry("Gone.esp", true, None),
        entry("WasOff.esp", false, None),
        entry("Dawnguard.esm", true, None),
    ];
    let c = run(Skyrimse, &d, &order, None, &[], &[]);
    assert_eq!(
        c.findings,
        [Finding::MissingPlugin("Gone.esp".into())],
        "a native the user lacks is not the collection's"
    );
    assert!(c.blocks());
}

#[test]
fn masters_must_be_there_enabled_and_earlier() {
    let mut d = Data::new();
    d.plugin("Skyrim.esm", 1, &[], false)
        .plugin("Base.esm", 1, &["Skyrim.esm"], true)
        .plugin("Late.esp", 0, &["Base.esm", "Later.esm"], true)
        .plugin("Later.esm", 1, &[], true)
        .plugin("NeedsOff.esp", 0, &["Off.esm"], true)
        .plugin("Off.esm", 1, &[], true)
        .plugin("NeedsGone.esp", 0, &["RaceCompatibility.esm"], true);
    let order = [
        entry("Base.esm", true, None),
        entry("Late.esp", true, None),
        entry("Later.esm", true, None),
        entry("Off.esm", false, None),
        entry("NeedsOff.esp", true, None),
        entry("NeedsGone.esp", true, None),
    ];
    let c = run(Skyrimse, &d, &order, None, &[], &[]);
    assert_eq!(
        c.findings,
        [
            Finding::MasterAfter {
                plugin: "Late.esp".into(),
                master: "Later.esm".into()
            },
            Finding::MasterDisabled {
                plugin: "NeedsOff.esp".into(),
                master: "Off.esm".into()
            },
            Finding::MissingMaster {
                plugin: "NeedsGone.esp".into(),
                master: "RaceCompatibility.esm".into(),
                user_owned: false
            },
        ]
    );
    assert!(c.findings.iter().all(Finding::blocks));
}

#[test]
fn a_creation_club_master_the_user_lacks_is_theirs_to_own_not_a_broken_collection() {
    let mut d = Data::new();
    d.plugin("Fallout4.esm", 1, &[], false).plugin(
        "Backpack.esp",
        0,
        &["ccFSVFO4001-ModularMilitaryBackpack.esl"],
        true,
    );
    let c = run(
        Fallout4,
        &d,
        &[entry("Backpack.esp", true, None)],
        None,
        &[],
        &[],
    );
    let f = &c.findings[0];
    assert!(
        matches!(
            f,
            Finding::MissingMaster {
                user_owned: true,
                ..
            }
        ),
        "{f:?}"
    );
    assert!(!c.blocks(), "reported, not blocking");
}

#[test]
fn creation_club_names_are_recognised_for_both_games_and_nothing_else() {
    for n in [
        "ccbgssse001-fish.esm",
        "ccqdrsse001-survivalmode.esl",
        "ccbgsfo4001-pipboy(black).esl",
        "ccfsvfo4001-modularmilitarybackpack.esl",
        "_resourcepack.esl",
        "skyrim.esm",
    ] {
        let game = if n.contains("fo4") {
            Fallout4
        } else {
            Skyrimse
        };
        assert!(is_user_owned(game, n), "{n}");
    }
    for n in [
        "ccmymod.esp",
        "cc-patch.esp",
        "ccabsse.esp",
        "ccabcdefsse001-x.esl",
        "mod.esp",
    ] {
        assert!(!is_user_owned(Skyrimse, n), "{n}");
    }
}

#[test]
fn esl_flags_are_compared_only_when_recorded_from_this_games_bit() {
    let mut d = Data::new();
    d.plugin("Skyrim.esm", 1, &[], false)
        .plugin("Flagged.esp", 0x200, &[], true)
        .plugin("Plain.esp", 0, &[], true);
    let order = [
        entry("Flagged.esp", true, Some(false)),
        entry("Plain.esp", true, Some(false)),
    ];
    let c = run(Skyrimse, &d, &order, None, &[], &[]);
    assert_eq!(
        c.findings,
        [Finding::FlagMismatch {
            plugin: "Flagged.esp".into(),
            recorded: false,
            actual: true
        }]
    );
    assert!(!c.blocks());

    // A Starfield package without the bit recorded used 0x200, which is not
    // light on Starfield: its values cannot be compared.
    let mut s = Data::new();
    s.plugin("Starfield.esm", 1, &[], false)
        .plugin("X.esm", 0x100 | 1, &[], true);
    let c = run(
        Starfield,
        &s,
        &[entry("X.esm", true, Some(false))],
        None,
        &[],
        &[],
    );
    assert!(c.findings.is_empty());
    assert!(c.flags_unchecked.as_deref().unwrap_or("").contains("0x200"));
    let c = run(
        Starfield,
        &s,
        &[entry("X.esm", true, Some(false))],
        Some(0x100),
        &[],
        &[],
    );
    assert_eq!(c.findings.len(), 1, "with the right bit it is compared");
    let c = run(Falloutnv, &Data::new(), &[], None, &[], &[]);
    assert!(c.flags_unchecked.is_some(), "no light plugins at all");
}

#[test]
fn the_regular_plugin_budget_counts_light_and_medium_apart() {
    let mut d = Data::new();
    d.plugin("Starfield.esm", 1, &[], false)
        .plugin("Light.esm", 0x100 | 1, &[], true)
        .plugin("Ext.esl", 0, &[], true)
        .plugin("Medium.esm", 0x400 | 1, &[], true)
        .plugin("Regular.esm", 1, &[], true);
    let order: Vec<_> = ["Light.esm", "Ext.esl", "Medium.esm", "Regular.esm"]
        .iter()
        .map(|n| entry(n, true, None))
        .collect();
    let c = run(Starfield, &d, &order, Some(0x100), &[], &[]);
    assert_eq!((c.regular, c.light, c.medium, c.limit), (2, 2, 1, 253));
}

#[test]
fn one_plugin_over_the_limit_blocks() {
    let mut d = Data::new();
    d.plugin("Skyrim.esm", 1, &[], false);
    let mut order = Vec::new();
    for i in 0..254 {
        let n = format!("P{i:03}.esp");
        d.plugin(&n, 0, &[], true);
        order.push(entry(&n, true, None));
    }
    let c = run(Skyrimse, &d, &order, None, &[], &[]);
    assert_eq!(
        (c.regular, c.limit),
        (255, 254),
        "254 plus the game's own master"
    );
    assert!(c.over_limit() && c.blocks());
}

#[test]
fn an_unreadable_plugin_is_named_and_counted_against_the_budget() {
    let mut d = Data::new();
    d.plugin("Skyrim.esm", 1, &[], false).broken("Broken.esp");
    let c = run(
        Skyrimse,
        &d,
        &[entry("Broken.esp", true, None)],
        None,
        &[],
        &[],
    );
    assert!(
        matches!(&c.findings[..], [Finding::Unreadable { plugin, .. }] if plugin == "Broken.esp")
    );
    assert_eq!(c.regular, 2);
}

#[test]
fn a_collection_plugin_its_order_does_not_list_stays_off() {
    let mut d = Data::new();
    d.plugin("Skyrim.esm", 1, &[], false)
        .plugin("Extra.esp", 0, &[], true);
    let c = run(Skyrimse, &d, &[], None, &[], &[("Extra.esp", true)]);
    assert_eq!(c.findings, [Finding::NotInOrder("Extra.esp".into())]);
    assert_eq!(names(&c)[1], ("Extra.esp", false, Origin::Collection));
}

#[test]
fn plugins_txt_is_read_in_either_format_byte_for_byte() {
    let text = b"# This file is used by Skyrim\r\n*Skyrim.esm\r\nOff.esp\r\n\r\n*Caf\xe9.esp\r\n";
    assert_eq!(
        parse_plugins_txt(text, PluginsTxtFormat::Asterisk),
        [
            ("Skyrim.esm".to_string(), true),
            ("Off.esp".into(), false),
            ("Café.esp".into(), true)
        ]
    );
    assert_eq!(
        parse_plugins_txt(b"FalloutNV.esm\nMod.esp\n", PluginsTxtFormat::Original),
        [
            ("FalloutNV.esm".to_string(), true),
            ("Mod.esp".into(), true)
        ]
    );
}

#[test]
fn extras_keep_the_order_the_users_file_spells() {
    // Two of yours, with the file listing Zed before Abc: the order is the
    // file's, not the alphabet's — the file is the user's (NS-2), and the
    // game will read it in that order.
    let mut d = Data::new();
    d.plugin("Skyrim.esm", 1, &[], false);
    d.plugin("Mod.esp", 0, &["Skyrim.esm"], true);
    d.plugin("Abc.esp", 0, &["Skyrim.esm"], false);
    d.plugin("Zed.esp", 0, &["Skyrim.esm"], false);
    d.plugin("Unlisted.esp", 0, &["Skyrim.esm"], false);
    let c = run(
        Skyrimse,
        &d,
        &[
            entry("Skyrim.esm", true, None),
            entry("Mod.esp", true, None),
        ],
        None,
        &[],
        &[("Zed.esp", true), ("Abc.esp", true)],
    );
    let extras: Vec<&str> = c
        .lines
        .iter()
        .filter(|l| l.origin == Origin::Extra)
        .map(|l| l.name.as_str())
        .collect();
    assert_eq!(
        extras,
        ["Zed.esp", "Abc.esp", "Unlisted.esp"],
        "the file's order, then the unlisted one"
    );
    assert!(c.findings.is_empty(), "{:?}\n", c.findings);

    // No file yet (no prefix found): the order falls back to alphabetical,
    // which is what the first write spells.
    let c = run(
        Skyrimse,
        &d,
        &[
            entry("Skyrim.esm", true, None),
            entry("Mod.esp", true, None),
        ],
        None,
        &[],
        &[],
    );
    let extras: Vec<&str> = c
        .lines
        .iter()
        .filter(|l| l.origin == Origin::Extra)
        .map(|l| l.name.as_str())
        .collect();
    assert_eq!(extras, ["Abc.esp", "Unlisted.esp", "Zed.esp"]);
}
