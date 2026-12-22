//! Stage 2 of load order: will the curator's order load, here?
//!
//! Read-only. Builds the order the GAME will use — its own plugins first,
//! then Creation Club content listed in its `.ccc` file, then the curator's
//! order, then plugins already in `Data/` that the collection does not know —
//! and checks it the way the engine will judge it.
//!
//! ─── FROM VORTEX 2.6.3 AND THE BETA, NOT FROM MEMORY ────────────────────
//! Native plugins and `.ccc` files: `gamebryo-plugin-management`'s table.
//! Light bit 0x200 (0x100 on Starfield), medium 0x400 (Starfield only), and
//! the regular-plugin limit `supportsMediumMasters ? 253 : supportsESL ? 254
//! : 255`: the beta's `pluginCapability.ts`, itself read from Vortex. Which
//! masters a user must own (base game, Creation Club): `pluginMasters.ts`.
//!
//! ─── FLAGS ARE CHECKED, NEVER WRITTEN ───────────────────────────────────
//! The beta rewrites ESL flags because it installs from archives, which lack
//! a flag the curator set afterwards. Event Horizon deploys the curator's own
//! bytes, flag included, so a mismatch here means something else is wrong —
//! and it is reported, not "fixed" by editing a plugin.

use ehcoll::{EhcollPluginEntry, SupportedGameId};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

const SKYRIM_SE_NATIVE: &[&str] = &[
    "skyrim.esm",
    "update.esm",
    "dawnguard.esm",
    "hearthfires.esm",
    "dragonborn.esm",
    "ccbgssse002-exoticarrows.esl",
    "ccbgssse003-zombies.esl",
    "ccbgssse004-ruinsedge.esl",
    "ccbgssse006-stendarshammer.esl",
    "ccbgssse007-chrysamere.esl",
    "ccbgssse010-petdwarvenarmoredmudcrab.esl",
    "ccbgssse014-spellpack01.esl",
    "ccbgssse019-staffofsheogorath.esl",
    "ccbgssse021-lordsmail.esl",
    "ccmtysse001-knightsofthenine.esl",
    "ccqdrsse001-survivalmode.esl",
    "cctwbsse001-puzzledungeon.esm",
    "cceejsse001-hstead.esl",
];

const FALLOUT_4_NATIVE: &[&str] = &[
    "fallout4.esm",
    "dlcrobot.esm",
    "dlcworkshop01.esm",
    "dlccoast.esm",
    "dlcworkshop02.esm",
    "dlcworkshop03.esm",
    "dlcnukaworld.esm",
    "dlcultrahighresolution.esm",
    "ccbgsfo4001-pipboy(black).esl",
    "ccbgsfo4002-pipboy(blue).esl",
    "ccbgsfo4003-pipboy(camo01).esl",
    "ccbgsfo4004-pipboy(camo02).esl",
    "ccbgsfo4006-pipboy(chrome).esl",
    "ccbgsfo4012-pipboy(red).esl",
    "ccbgsfo4014-pipboy(white).esl",
    "ccbgsfo4016-prey.esl",
    "ccbgsfo4017-mauler.esl",
    "ccbgsfo4018-gaussrifleprototype.esl",
    "ccbgsfo4019-chinesestealtharmor.esl",
    "ccbgsfo4020-powerarmorskin(black).esl",
    "ccbgsfo4022-powerarmorskin(camo01).esl",
    "ccbgsfo4023-powerarmorskin(camo02).esl",
    "ccbgsfo4025-powerarmorskin(chrome).esl",
    "ccbgsfo4038-horsearmor.esl",
    "ccbgsfo4039-tunnelsnakes.esl",
    "ccbgsfo4041-doommarinearmor.esl",
    "ccbgsfo4042-bfg.esl",
    "ccbgsfo4043-doomchainsaw.esl",
    "ccbgsfo4044-hellfirepowerarmor.esl",
    "ccbgsfo4046-tescan.esl",
    "ccbgsfo4096-as_enclave.esl",
    "ccbgsfo4110-ws_enclave.esl",
    "ccbgsfo4115-x02.esl",
    "ccbgsfo4116-heavyflamer.esl",
    "cceejfo4001-decorationpack.esl",
    "ccfrsfo4001-handmadeshotgun.esl",
    "ccfsvfo4001-modularmilitarybackpack.esl",
    "ccfsvfo4002-midcenturymodern.esl",
    "ccfsvfo4007-halloween.esl",
    "ccotmfo4001-remnants.esl",
    "ccsbjfo4003-grenade.esl",
];

const STARFIELD_NATIVE: &[&str] = &[
    "starfield.esm",
    "constellation.esm",
    "oldmars.esm",
    "shatteredspace.esm",
    "blueprintships-starfield.esm",
    "blueprintships-sfbgs050.esm",
    "sfbgs003.esm",
    "sfbgs004.esm",
    "sfbgs005.esm",
    "sfbgs006.esm",
    "sfbgs007.esm",
    "sfbgs008.esm",
    "sfbgs00d.esm",
    "sfbgs047.esm",
    "sfbgs050.esm",
];

/// What a game means by its plugins.
#[derive(Debug, Clone, Copy)]
pub struct GameRules {
    /// Loaded first, by the game itself, whenever present (lowercase).
    pub native: &'static [&'static str],
    /// The Creation Club list in the game folder, whose plugins load next.
    pub ccc_file: Option<&'static str>,
    pub light_bit: Option<u32>,
    pub medium_bit: Option<u32>,
    /// How many enabled plugins that are neither light nor medium can load.
    pub regular_limit: usize,
}

pub fn rules(game: SupportedGameId) -> GameRules {
    use SupportedGameId::*;
    match game {
        Skyrimse => GameRules {
            native: SKYRIM_SE_NATIVE,
            ccc_file: Some("Skyrim.ccc"),
            light_bit: Some(0x200),
            medium_bit: None,
            regular_limit: 254,
        },
        Fallout4 => GameRules {
            native: FALLOUT_4_NATIVE,
            ccc_file: Some("Fallout4.ccc"),
            light_bit: Some(0x200),
            medium_bit: None,
            regular_limit: 254,
        },
        Starfield => GameRules {
            native: STARFIELD_NATIVE,
            ccc_file: Some("Starfield.ccc"),
            light_bit: Some(0x100),
            medium_bit: Some(0x400),
            regular_limit: 253,
        },
        Fallout3 => GameRules {
            native: &["fallout3.esm"],
            ccc_file: None,
            light_bit: None,
            medium_bit: None,
            regular_limit: 255,
        },
        Falloutnv => GameRules {
            native: &["falloutnv.esm"],
            ccc_file: None,
            light_bit: None,
            medium_bit: None,
            regular_limit: 255,
        },
    }
}

fn is_native(game: SupportedGameId, lower: &str) -> bool {
    rules(game).native.contains(&lower)
        // Vortex's `nativePluginsPatterns` for Starfield: ^sfbgs00[0-8].esm$
        || (game == SupportedGameId::Starfield
            && lower.len() == 12
            && lower.starts_with("sfbgs00")
            && matches!(lower.as_bytes()[7], b'0'..=b'8')
            && lower.ends_with(".esm"))
}

/// A master the user has to own rather than the collection ship: the base
/// game's, Creation Club content (`cc` + 2-4 letters + `sse`/`fo4` + digit,
/// as measured in `pluginMasters.ts`), and the AE resource pack.
pub fn is_user_owned(game: SupportedGameId, lower: &str) -> bool {
    if is_native(game, lower) || lower == "_resourcepack.esl" {
        return true;
    }
    // ^cc[a-z]{2,4}(sse|fo4)\d — tried per publisher length, because "fo4"
    // holds a digit: counting letters stops inside it, the mistake that once
    // matched every Skyrim name and no Fallout 4 one.
    let Some(rest) = lower.strip_prefix("cc") else {
        return false;
    };
    let b = rest.as_bytes();
    (2..=4).any(|k| {
        b.len() > k + 3
            && b[..k].iter().all(u8::is_ascii_alphabetic)
            && (&b[k..k + 3] == b"sse" || &b[k..k + 3] == b"fo4")
            && b[k + 3].is_ascii_digit()
    })
}

/// A plugin file that will be in `Data/` after deploying.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Available {
    /// As spelled on disk (or as the collection will place it).
    pub name: String,
    /// A file holding its bytes — the staged copy for a collection plugin
    /// not yet deployed, else the one in `Data/`.
    pub path: PathBuf,
    /// The collection deploys it.
    pub from_collection: bool,
}

/// Where a line of the load order comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Origin {
    /// The game loads it itself.
    Native,
    /// Listed in the game's `.ccc` file.
    CreationClub,
    /// The curator's order.
    Collection,
    /// In `Data/` but unknown to the collection: the user's own.
    Extra,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Line {
    pub name: String,
    pub enabled: bool,
    pub origin: Origin,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Finding {
    /// An enabled plugin of the curator's order that will not be there.
    MissingPlugin(String),
    /// A plugin needs a master that will not be there. `user_owned`: base
    /// game or Creation Club — the user's to own, not the collection's.
    MissingMaster {
        plugin: String,
        master: String,
        user_owned: bool,
    },
    /// A plugin loads before a master it needs.
    MasterAfter { plugin: String, master: String },
    /// A plugin needs a master that is there but not enabled.
    MasterDisabled { plugin: String, master: String },
    /// The deployed plugin's ESL flag differs from the curator's record.
    FlagMismatch {
        plugin: String,
        recorded: bool,
        actual: bool,
    },
    /// The collection deploys a plugin its order does not list (it stays off).
    NotInOrder(String),
    /// A plugin's header could not be read: its masters and flags are unknown.
    Unreadable { plugin: String, why: String },
}

impl Finding {
    /// The game would not start, or would not load what the curator tested.
    pub fn blocks(&self) -> bool {
        match self {
            Finding::MissingPlugin(_)
            | Finding::MasterAfter { .. }
            | Finding::MasterDisabled { .. } => true,
            Finding::MissingMaster { user_owned, .. } => !user_owned,
            _ => false,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct Check {
    /// The load order the game will see, natives first, extras last.
    pub lines: Vec<Line>,
    pub findings: Vec<Finding>,
    pub regular: usize,
    pub light: usize,
    pub medium: usize,
    pub limit: usize,
    /// Why ESL flags were not compared, when they were not.
    pub flags_unchecked: Option<String>,
}

impl Check {
    pub fn over_limit(&self) -> bool {
        self.regular > self.limit
    }

    pub fn blocks(&self) -> bool {
        self.over_limit() || self.findings.iter().any(Finding::blocks)
    }
}

pub struct Input<'a> {
    pub game: SupportedGameId,
    /// The manifest's `plugins.order`.
    pub order: &'a [EhcollPluginEntry],
    /// The manifest's `plugins.lightFlagBit` (absent = 0x200, per the format).
    pub light_flag_bit: Option<u32>,
    pub available: &'a [Available],
    /// Plugin names from the game's `.ccc` file, in order.
    pub ccc: &'a [String],
    /// The `plugins.txt` there now, as (name, enabled), when there is one —
    /// it decides the state of the user's own plugins.
    pub current: &'a [(String, bool)],
}

/// Check the curator's order against what will be in `Data/`.
pub fn check(
    input: &Input,
    read: &dyn Fn(&std::path::Path) -> Result<eh_plugin::Header, eh_plugin::HeaderError>,
) -> Check {
    let r = rules(input.game);
    let mut out = Check {
        limit: r.regular_limit,
        ..Check::default()
    };
    let available: HashMap<String, &Available> = input
        .available
        .iter()
        .map(|a| (a.name.to_lowercase(), a))
        .collect();
    let current: HashMap<String, bool> = input
        .current
        .iter()
        .map(|(n, e)| (n.to_lowercase(), *e))
        .collect();
    let mut placed: HashSet<String> = HashSet::new();

    // 1. What the game loads by itself, in its own order, when present.
    for n in r.native {
        if let Some(a) = available.get(*n) {
            push(&mut out, &mut placed, &a.name, true, Origin::Native);
        }
    }
    if input.game == SupportedGameId::Starfield {
        let mut pattern: Vec<&&Available> = available
            .iter()
            .filter(|(k, _)| is_native(input.game, k))
            .map(|(_, a)| a)
            .collect();
        pattern.sort_by_key(|a| a.name.to_lowercase());
        for a in pattern {
            push(&mut out, &mut placed, &a.name, true, Origin::Native);
        }
    }
    // 2. Creation Club content the game lists, in the list's order.
    for n in input.ccc {
        if let Some(a) = available.get(&n.to_lowercase()) {
            push(&mut out, &mut placed, &a.name, true, Origin::CreationClub);
        }
    }
    // 3. The curator's order.
    for e in input.order {
        let lower = e.name.to_lowercase();
        if placed.contains(&lower) {
            continue;
        }
        if !available.contains_key(&lower) {
            if e.enabled && !is_native(input.game, &lower) {
                out.findings.push(Finding::MissingPlugin(e.name.clone()));
            }
            continue;
        }
        push(
            &mut out,
            &mut placed,
            &e.name,
            e.enabled,
            Origin::Collection,
        );
    }
    // 4. Everything else in Data/: the collection's own unlisted plugins
    //    stay off; the user's keep the state their plugins.txt gave them,
    //    and the order of it too. The file is the user's (NS-2), the game
    //    reads the order it spells, and sorting it would make the written
    //    order a fact about Event Horizon rather than about the user's
    //    setup, with invented master-order findings to match.
    let mut rest: Vec<&Available> = input
        .available
        .iter()
        .filter(|a| !placed.contains(&a.name.to_lowercase()))
        .collect();
    let in_file = |name: &str| {
        input
            .current
            .iter()
            .position(|(n, _)| n.to_lowercase() == name.to_lowercase())
    };
    rest.sort_by_key(|a| {
        (
            in_file(&a.name).unwrap_or(usize::MAX),
            a.name.to_lowercase(),
        )
    });
    for a in rest {
        if a.from_collection {
            out.findings.push(Finding::NotInOrder(a.name.clone()));
            push(&mut out, &mut placed, &a.name, false, Origin::Collection);
        } else {
            let on = current
                .get(&a.name.to_lowercase())
                .copied()
                .unwrap_or(false);
            push(&mut out, &mut placed, &a.name, on, Origin::Extra);
        }
    }

    // Read every header once.
    let headers: HashMap<String, Result<eh_plugin::Header, eh_plugin::HeaderError>> = out
        .lines
        .iter()
        .map(|l| {
            (
                l.name.to_lowercase(),
                read(&available[&l.name.to_lowercase()].path),
            )
        })
        .collect();

    // Flags: only when the recorded values mean what this game means.
    let recorded_bit = input.light_flag_bit.unwrap_or(0x200);
    match r.light_bit {
        None => out.flags_unchecked = Some("this game has no light plugins".into()),
        Some(bit) if bit != recorded_bit => {
            out.flags_unchecked = Some(format!(
                "the collection recorded its flags from bit {recorded_bit:#x}, and this game's light bit is {bit:#x}"
            ))
        }
        Some(bit) => {
            for e in input.order {
                let (Some(recorded), Some(Ok(h))) = (e.light, headers.get(&e.name.to_lowercase())) else { continue };
                let actual = h.flags & bit != 0;
                if actual != recorded {
                    out.findings.push(Finding::FlagMismatch { plugin: e.name.clone(), recorded, actual });
                }
            }
        }
    }

    // Masters, and the budget, over what will actually be enabled.
    let position: HashMap<String, usize> = out
        .lines
        .iter()
        .enumerate()
        .map(|(i, l)| (l.name.to_lowercase(), i))
        .collect();
    let enabled: HashMap<String, bool> = out
        .lines
        .iter()
        .map(|l| (l.name.to_lowercase(), l.enabled))
        .collect();
    for (i, line) in out.lines.iter().enumerate() {
        if !line.enabled {
            continue;
        }
        match &headers[&line.name.to_lowercase()] {
            Err(e) => {
                out.findings.push(Finding::Unreadable {
                    plugin: line.name.clone(),
                    why: e.to_string(),
                });
                out.regular += 1; // unknown counts against the budget: the safe side
            }
            Ok(h) => {
                let is_esl = line.name.to_lowercase().ends_with(".esl") && r.light_bit.is_some();
                if r.light_bit.is_some_and(|b| h.flags & b != 0) || is_esl {
                    out.light += 1;
                } else if r.medium_bit.is_some_and(|b| h.flags & b != 0) {
                    out.medium += 1;
                } else {
                    out.regular += 1;
                }
                for m in &h.masters {
                    let lower = m.to_lowercase();
                    match position.get(&lower) {
                        None => out.findings.push(Finding::MissingMaster {
                            plugin: line.name.clone(),
                            master: m.clone(),
                            user_owned: is_user_owned(input.game, &lower),
                        }),
                        Some(&p) if p > i => out.findings.push(Finding::MasterAfter {
                            plugin: line.name.clone(),
                            master: m.clone(),
                        }),
                        Some(_) if !enabled[&lower] => out.findings.push(Finding::MasterDisabled {
                            plugin: line.name.clone(),
                            master: m.clone(),
                        }),
                        Some(_) => {}
                    }
                }
            }
        }
    }
    out
}

/// Add a line to the order unless that plugin already has one.
fn push(out: &mut Check, placed: &mut HashSet<String>, name: &str, enabled: bool, origin: Origin) {
    if placed.insert(name.to_lowercase()) {
        out.lines.push(Line {
            name: name.to_owned(),
            enabled,
            origin,
        });
    }
}

/// Read a `plugins.txt` in the game's format, as (name, enabled). Comments
/// and blank lines are skipped. Read as Windows-1252, as libloadorder reads
/// it and as [`crate::render`] writes it; every byte decodes.
pub fn parse_plugins_txt(bytes: &[u8], format: crate::PluginsTxtFormat) -> Vec<(String, bool)> {
    let text = crate::cp1252::decode(bytes);
    text.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .map(|l| match format {
            crate::PluginsTxtFormat::Asterisk => match l.strip_prefix('*') {
                Some(n) => (n.to_owned(), true),
                None => (l.to_owned(), false),
            },
            // Every listed plugin is active; order lives in file times.
            crate::PluginsTxtFormat::Original => (l.to_owned(), true),
        })
        .collect()
}
