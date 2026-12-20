//! Stage 1 of load order: where the game keeps its per-user files.
//!
//! On Linux the game runs in a Wine prefix, and `plugins.txt` lives there —
//! `<prefix>/drive_c/users/<user>/AppData/Local/<game>/plugins.txt` — not in
//! the game folder. The game's INIs are beside it, in
//! `<user>/Documents/My Games/<game>/`.
//!
//! ─── READ FROM VORTEX 2.6.3 ─────────────────────────────────────────────
//! `gamebryo-plugin-management` holds the per-game table: the AppData folder
//! (`appDataPath`), the `plugins.txt` style (`pluginTXTFormat`) and the
//! plugins the game loads itself (`nativePlugins`), plus per-STORE overrides —
//! the Microsoft Store, GOG and Epic builds of Skyrim SE use their own
//! folders, and so do the Store and Epic builds of Fallout 4 (its GOG build
//! does not). `local-gamesettings` holds the same for `My Games`.
//!
//! ─── FINDING A STEAM PREFIX WITHOUT HARDCODED IDS ───────────────────────
//! Proton keeps a game's prefix at `steamapps/compatdata/<appid>/pfx`. The
//! app id is read from the library's own `appmanifest_<appid>.acf`, whose
//! `installdir` names the game's folder — the way Steam itself knows. Nothing
//! here needs to know an id in advance.
//!
//! ─── A WRONG GUESS WRITES THE ORDER WHERE NO GAME READS IT ──────────────
//! So nothing is guessed: two users in a prefix that both have the game's
//! folder, or several store variants of it, are reported as ambiguous.

use ehcoll::SupportedGameId;
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};

/// Which shop's build of the game this is: it decides folder names.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Store {
    Steam,
    Gog,
    Epic,
    Xbox,
    Unknown,
}

/// How `plugins.txt` is written (Vortex's `pluginTXTFormat`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PluginsTxtFormat {
    /// Skyrim SE, Fallout 4, Starfield: every plugin listed, `*` marks the
    /// active ones, the order of the lines is the load order.
    Asterisk,
    /// Fallout 3 and New Vegas: only active plugins are listed, and the load
    /// order is the plugins' file modification times.
    Original,
}

pub fn plugins_txt_format(game: SupportedGameId) -> PluginsTxtFormat {
    match game {
        SupportedGameId::Fallout3 | SupportedGameId::Falloutnv => PluginsTxtFormat::Original,
        _ => PluginsTxtFormat::Asterisk,
    }
}

/// The game's folder under `AppData/Local`, for this store's build.
pub fn app_data_folder(game: SupportedGameId, store: Store) -> &'static str {
    use SupportedGameId::*;
    match (game, store) {
        (Skyrimse, Store::Xbox) => "Skyrim Special Edition MS",
        (Skyrimse, Store::Gog) => "Skyrim Special Edition GOG",
        (Skyrimse, Store::Epic) => "Skyrim Special Edition EPIC",
        (Skyrimse, _) => "Skyrim Special Edition",
        (Fallout4, Store::Xbox) => "Fallout4 MS",
        (Fallout4, Store::Epic) => "Fallout4 EPIC",
        (Fallout4, _) => "Fallout4",
        (Fallout3, _) => "Fallout3",
        (Falloutnv, _) => "FalloutNV",
        (Starfield, _) => "Starfield",
    }
}

/// The game's folder under `Documents/My Games`, for this store's build.
pub fn my_games_folder(game: SupportedGameId, store: Store) -> &'static str {
    // local-gamesettings mirrors the AppData table for every game here.
    app_data_folder(game, store)
}

/// Every store variant of the AppData folder, to tell "the game has run
/// here" from "it ran here as another build".
fn variants(game: SupportedGameId) -> Vec<&'static str> {
    let mut v: Vec<&str> =
        [Store::Steam, Store::Gog, Store::Epic, Store::Xbox].iter().map(|s| app_data_folder(game, *s)).collect();
    v.sort();
    v.dedup();
    v
}

/// Which store's build is installed, from what each leaves in the folder.
pub fn detect_store(game_dir: &Path) -> Store {
    let names: Vec<String> = fs::read_dir(game_dir)
        .map(|it| it.flatten().map(|e| e.file_name().to_string_lossy().to_lowercase()).collect())
        .unwrap_or_default();
    let has = |f: &dyn Fn(&str) -> bool| names.iter().any(|n| f(n));
    if has(&|n| n.starts_with("goggame-") && n.ends_with(".info")) {
        Store::Gog
    } else if has(&|n| n == ".egstore") {
        Store::Epic
    } else if has(&|n| n == "microsoftgame.config" || n == "appxmanifest.xml") {
        Store::Xbox
    } else if game_dir.to_string_lossy().to_lowercase().contains("/steamapps/common/") {
        Store::Steam
    } else {
        Store::Unknown
    }
}

/// The Proton prefix Steam made for the game installed in `game_dir`, if the
/// game is in a Steam library and Steam has made one.
pub fn steam_prefix(game_dir: &Path) -> Option<PathBuf> {
    let common = game_dir.parent()?;
    let steamapps = common.parent()?;
    if !common.file_name()?.to_string_lossy().eq_ignore_ascii_case("common") {
        return None;
    }
    let installdir = game_dir.file_name()?.to_string_lossy().into_owned();
    for entry in fs::read_dir(steamapps).ok()?.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(id) = name.strip_prefix("appmanifest_").and_then(|r| r.strip_suffix(".acf")) else { continue };
        let Ok(text) = fs::read_to_string(entry.path()) else { continue };
        if acf_value(&text, "installdir").is_some_and(|d| d.eq_ignore_ascii_case(&installdir)) {
            let pfx = steamapps.join("compatdata").join(id).join("pfx");
            return pfx.join("drive_c").is_dir().then_some(pfx);
        }
    }
    None
}

/// A top-level `"key"  "value"` from Steam's VDF text.
fn acf_value(text: &str, key: &str) -> Option<String> {
    text.lines().find_map(|line| {
        let parts: Vec<&str> = line.split('"').collect();
        // `\t"key"\t\t"value"` splits into ["\t", key, "\t\t", value, ""].
        (parts.len() >= 5 && parts[1].eq_ignore_ascii_case(key)).then(|| parts[3].to_owned())
    })
}

/// Where a game keeps its per-user files inside a prefix.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GamePaths {
    pub prefix: PathBuf,
    pub store: Store,
    /// `drive_c/users/<user>`.
    pub user_dir: PathBuf,
    /// `AppData/Local/<game>` — where `plugins.txt` lives.
    pub app_data: PathBuf,
    pub plugins_txt: PathBuf,
    /// `Documents/My Games/<game>` — where the INIs live.
    pub my_games: PathBuf,
    /// The AppData folder exists: the game has run in this prefix.
    pub app_data_exists: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LocateError {
    /// No prefix was given and none could be found.
    NoPrefix,
    /// The path is not a Wine prefix (it has no `drive_c`).
    NotAPrefix(PathBuf),
    /// The prefix has no user folder to use.
    NoUser(PathBuf),
    /// Several users in the prefix have the game's folder.
    AmbiguousUser(Vec<PathBuf>),
    /// Several store builds of the game have run in this prefix, and the
    /// game folder does not say which one this is.
    AmbiguousBuild(Vec<PathBuf>),
}

impl fmt::Display for LocateError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let list = |v: &[PathBuf]| v.iter().map(|p| p.display().to_string()).collect::<Vec<_>>().join(", ");
        match self {
            Self::NoPrefix => write!(
                f,
                "no Wine prefix is set for this instance and none was found. Steam's is found by itself; for \
                 Heroic, Lutris or Bottles give the prefix folder (the one holding drive_c) with \
                 `eh instance set-prefix <name> <path>`"
            ),
            Self::NotAPrefix(p) => write!(f, "{} is not a Wine prefix: it has no drive_c folder", p.display()),
            Self::NoUser(p) => write!(f, "{} has no user folder in drive_c/users", p.display()),
            Self::AmbiguousUser(v) => write!(f, "several users in the prefix have the game's folder: {}", list(v)),
            Self::AmbiguousBuild(v) => write!(
                f,
                "this prefix has folders for more than one store's build of the game ({}), and the game folder \
                 does not say which build it is",
                list(v)
            ),
        }
    }
}

impl std::error::Error for LocateError {}

/// Where `game`, installed in `game_dir`, keeps its files inside `prefix`.
pub fn locate(game: SupportedGameId, game_dir: &Path, prefix: &Path) -> Result<GamePaths, LocateError> {
    if !prefix.join("drive_c").is_dir() {
        return Err(LocateError::NotAPrefix(prefix.to_path_buf()));
    }
    let users_root = prefix.join("drive_c").join("users");
    // Proton and umu link `users/<linux name>` to `users/steamuser`: one
    // folder under two names, so one user. The real folder is kept, not the
    // link, and links are listed after real folders so the real one wins.
    let mut entries: Vec<PathBuf> = fs::read_dir(&users_root)
        .map(|it| {
            it.flatten()
                .filter(|e| e.path().is_dir())
                .filter(|e| !e.file_name().to_string_lossy().eq_ignore_ascii_case("public"))
                .map(|e| e.path())
                .collect()
        })
        .unwrap_or_default();
    entries.sort_by_key(|p| (fs::symlink_metadata(p).map(|m| m.file_type().is_symlink()).unwrap_or(false), p.clone()));
    let mut seen = std::collections::BTreeSet::new();
    let users: Vec<PathBuf> =
        entries.into_iter().filter(|p| seen.insert(fs::canonicalize(p).unwrap_or_else(|_| p.clone()))).collect();
    let store = detect_store(game_dir);
    let local_of = |u: &Path| child_ignoring_case(&u.join("AppData"), "Local").unwrap_or_else(|| u.join("AppData/Local"));

    // The user whose AppData has any build of this game; else Proton's own
    // `steamuser`; else the only user there is.
    let with_game: Vec<&PathBuf> =
        users.iter().filter(|u| variants(game).iter().any(|v| child_ignoring_case(&local_of(u), v).is_some())).collect();
    let user = match with_game.as_slice() {
        [one] => (*one).clone(),
        [] => users
            .iter()
            .find(|u| u.file_name().is_some_and(|n| n == "steamuser"))
            .or(if users.len() == 1 { users.first() } else { None })
            .cloned()
            .ok_or_else(|| LocateError::NoUser(prefix.to_path_buf()))?,
        many => {
            let mut v: Vec<PathBuf> = many.iter().map(|p| (*p).clone()).collect();
            v.sort();
            return Err(LocateError::AmbiguousUser(v));
        }
    };

    let local = local_of(&user);
    let present: Vec<PathBuf> = variants(game).iter().filter_map(|v| child_ignoring_case(&local, v)).collect();
    let wanted = app_data_folder(game, store);
    // A known build uses its own folder, even before the game has made it: a
    // Steam game's order written into a GOG build's folder is never read.
    // Only when the build is unknown does the one folder that exists decide.
    let app_data = if store != Store::Unknown {
        child_ignoring_case(&local, wanted).unwrap_or_else(|| local.join(wanted))
    } else {
        match present.as_slice() {
            [one] => one.clone(),
            [] => local.join(wanted),
            many => return Err(LocateError::AmbiguousBuild(many.to_vec())),
        }
    };
    let documents = child_ignoring_case(&user, "Documents")
        .or_else(|| child_ignoring_case(&user, "My Documents"))
        .unwrap_or_else(|| user.join("Documents"));
    let my_games_root = child_ignoring_case(&documents, "My Games").unwrap_or_else(|| documents.join("My Games"));
    let my_games_name = app_data.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let my_games = child_ignoring_case(&my_games_root, &my_games_name).unwrap_or_else(|| my_games_root.join(&my_games_name));
    let plugins_txt = child_ignoring_case(&app_data, "plugins.txt").unwrap_or_else(|| app_data.join("plugins.txt"));
    Ok(GamePaths {
        prefix: prefix.to_path_buf(),
        store,
        user_dir: user,
        app_data_exists: app_data.is_dir(),
        app_data,
        plugins_txt,
        my_games,
    })
}

/// `dir/name`, matched without regard to case, as Wine matches it.
fn child_ignoring_case(dir: &Path, name: &str) -> Option<PathBuf> {
    fs::read_dir(dir).ok()?.flatten().find(|e| e.file_name().to_string_lossy().eq_ignore_ascii_case(name)).map(|e| e.path())
}
