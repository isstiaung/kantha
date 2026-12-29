//! Saved statement passwords, kept in the operating system's own password store: the Keychain on macOS,
//! Credential Manager on Windows, the Secret Service (GNOME Keyring, KWallet) on Linux.
//!
//! A Linux desktop may have no Secret Service, or one that was never set up: it has no default keyring, and then every call
//! to it fails. Only there, and only while App lock is on, they are kept in one small file of the app's own, encrypted
//! under a key drawn from the lock's data key (src/vault.rs), so unlocking the app unlocks them. With no store and no lock
//! nothing is saved. "There is none" is what the message bus and the store themselves say (`Store::there`). A store that is
//! there but is locked, refuses or fails is an error, said as one, and never a reason to put anything in the file. When a
//! store appears later, what the file holds is put in it, read back, and only then is the file removed; until that works
//! the file's passwords are still read, and why they could not be moved goes with them.
//!
//! A store may ask the person something in a window of its own and wait for as long as they take. So every call runs on a
//! thread of its own, away from the ones that answer the rest of the app, and another call for passwords that finds one
//! waiting says so after a moment (`turn`).
//!
//! The webview cannot name an entry. The entries are fixed here: service = the app identifier, account =
//! `statement-passwords`, then `statement-passwords-2`, `-3` and so on up to `MAX_SLOTS`. It can only read them all,
//! replace them all or delete them all.
//!
//! Why more than one entry: Windows Credential Manager holds at most 2,560 bytes in one credential, and text is stored
//! there as UTF-16, so about 1,280 characters. The TypeScript side (`src/core/importers/savedPasswords.ts`) owns the
//! format and hands over one text per saved password; they are packed here, in order, as JSON lists that each fit one
//! entry. Every entry is a whole JSON list on its own, so a write cut short never leaves half a password. macOS and
//! Linux have no such limit and always use the first entry alone (one Keychain item, so one permission question).
//!
//! Nothing here is written to SQLite, a backup, a log or an error message: every error is a fixed sentence, a fixed code
//! (`passwords:<code>`, worded by src/platform/passwords.ts) or the store's own status text, never a value.

#[cfg(any(test, target_os = "linux"))]
use std::sync::mpsc;
use std::sync::{Mutex, MutexGuard, TryLockError};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use tauri::Manager;
use zeroize::Zeroizing;

use crate::vault::{NotSaved, SavedFile, Vault};

/// The app identifier (tauri.conf.json), so the system's password manager lists the entries under the app's own name.
#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
const SERVICE: &str = "me.isstiaung.kantha";
#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
const ACCOUNT: &str = "statement-passwords";

/// The most entries ever used. On Windows about seven passwords fit one entry.
const MAX_SLOTS: usize = 16;

/// How much text one entry may hold, in UTF-16 units. Windows: under its 1,280, with room to spare.
#[cfg(target_os = "windows")]
const SLOT_BUDGET: usize = 1200;
#[cfg(not(target_os = "windows"))]
const SLOT_BUDGET: usize = usize::MAX;

/// One caller at a time: Windows does not promise to apply calls on one credential in the order they were made.
static LOCK: Mutex<()> = Mutex::new(());
/// How long a call waits for the one before it. On Linux far more than a keyring takes, unless it is asking the person
/// something, and the app offers to go on without it. Elsewhere a call waits its turn, however long.
const TURN: Duration = Duration::from_secs(if cfg!(target_os = "linux") { 2 } else { 24 * 60 * 60 });

/// The numbered entries, wherever they are kept.
trait Slots {
    /// The text of entry `i`, or `None` when there is none.
    fn get(&self, i: usize) -> Result<Option<String>, String>;
    fn set(&self, i: usize, text: &str) -> Result<(), String>;
    /// Not an error when there is none.
    fn delete(&self, i: usize) -> Result<(), String>;
}

/// The system's password store: its entries, and whether this computer has one at all.
trait Store: Slots {
    /// False only when it is certain that there is none, or none that was ever set up. A store that is there and cannot be used is true, and what is
    /// wrong with it is said when it is used; not being able to tell is an error.
    fn there(&self) -> Result<bool, String>;
}

/// The texts of the entries in order, up to the first that is not there. Empty when nothing was ever saved.
fn read_all(slots: &(impl Slots + ?Sized)) -> Result<Vec<Zeroizing<String>>, String> {
    let mut out = Vec::new();
    for i in 0..MAX_SLOTS {
        match slots.get(i)? {
            Some(text) => out.push(Zeroizing::new(text)),
            None => break,
        }
    }
    Ok(out)
}

/// The entries as one JSON list. Written in one piece, so no half of it is left behind in memory.
fn list_of(entries: &[&str]) -> Zeroizing<String> {
    let mut out = Zeroizing::new(String::with_capacity(2 + entries.iter().map(|e| e.len() + 1).sum::<usize>()));
    out.push('[');
    for (i, e) in entries.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(e);
    }
    out.push(']');
    out
}

/// `entries` (each one saved password as JSON text) as JSON lists that each fit one entry, in order.
fn pack(entries: &[Zeroizing<String>], budget: usize) -> Result<Vec<Zeroizing<String>>, String> {
    let len = |s: &str| s.encode_utf16().count();
    let mut packed: Vec<Zeroizing<String>> = Vec::new();
    let mut current: Vec<&str> = Vec::new();
    let mut used: usize = 2; // the brackets
    for e in entries {
        let need = len(e);
        if need.saturating_add(2) > budget {
            return Err("One password and its label are too long to save on this computer".into());
        }
        let with_comma = need + usize::from(!current.is_empty());
        if used.saturating_add(with_comma) > budget {
            packed.push(list_of(&current));
            current.clear();
            used = 2;
        }
        used += need + usize::from(!current.is_empty());
        current.push(e);
    }
    if !current.is_empty() {
        packed.push(list_of(&current));
    }
    if packed.len() > MAX_SLOTS {
        return Err("Too many passwords to save on this computer; remove one you no longer use".into());
    }
    Ok(packed)
}

/// Replace what is saved: the new entries are written first, then any left over from a longer list are removed, last one
/// first, so the entries in use are always the first ones with no gap.
fn write_all(slots: &(impl Slots + ?Sized), entries: &[Zeroizing<String>], budget: usize) -> Result<(), String> {
    let packed = pack(entries, budget)?;
    for (i, text) in packed.iter().enumerate() {
        slots.set(i, text)?;
    }
    let mut end = packed.len();
    while end < MAX_SLOTS && slots.get(end)?.is_some() {
        end += 1;
    }
    for i in (packed.len()..end).rev() {
        slots.delete(i)?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Which of the two places, and moving from the file to the store
// ---------------------------------------------------------------------------

/// Where saved passwords are kept on this computer now.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Place {
    /// The system's password store.
    System,
    /// The app's own encrypted file: the system has no store, and App lock is on.
    App,
    /// The system has no store and App lock is off: nothing can be saved.
    Nowhere,
}

/// What `statement_passwords_get` answers. It has no `Debug`: the entries are passwords.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Saved {
    place: Place,
    /// Each a JSON list of saved passwords, in order. Empty when nothing was saved.
    entries: Vec<Zeroizing<String>>,
    /// The app's own file is there as well and cannot be opened, so what it holds could not be moved to the store.
    unopened: bool,
    /// The entries are the file's, though the system has a store: why they could not be moved there. Nothing new is saved
    /// until they can.
    unmoved: Option<String>,
}

const NOWHERE: &str = "passwords:nowhere";
const LOCKED: &str = "passwords:locked";
const UNOPENED: &str = "passwords:unopened";
const DISK: &str = "passwords:disk";
const WAITING: &str = "passwords:waiting";

fn not_saved(why: NotSaved) -> String {
    match why {
        NotSaved::NoLock => NOWHERE,
        NotSaved::Locked => LOCKED,
        NotSaved::Unopened => UNOPENED,
        NotSaved::Disk => DISK,
    }
    .to_string()
}

/// The entries of the stored lists, each as its own text. A part that is no list holds none, as the pages read it too.
fn split(texts: &[Zeroizing<String>]) -> Vec<Zeroizing<String>> {
    texts
        .iter()
        .filter_map(|text| serde_json::from_str::<Vec<&RawValue>>(text).ok())
        .flatten()
        .map(|raw| Zeroizing::new(raw.get().to_owned()))
        .collect()
}

/// Whether two entries are of the same password, whatever each is called. They are compared as written: every entry is
/// written by the same code.
fn same_password(a: &str, b: &str) -> bool {
    #[derive(Deserialize)]
    struct Entry<'a> {
        #[serde(borrow)]
        password: &'a RawValue,
    }
    match (serde_json::from_str::<Entry>(a), serde_json::from_str::<Entry>(b)) {
        (Ok(a), Ok(b)) => a.password.get() == b.password.get(),
        _ => a == b,
    }
}

fn holds(list: &[Zeroizing<String>], entry: &str) -> bool {
    list.iter().any(|e| same_password(e, entry))
}

/// Put `wanted` in the store in place of what the app's file holds (`filed`), keep what the store has of its own, read it
/// all back, and only then remove the file. Cut short anywhere, the file is still there and the next call does it again.
/// Answers with what the store holds then.
fn move_to_store(
    store: &dyn Store,
    lock: &Vault,
    wanted: &[Zeroizing<String>],
    filed: &[Zeroizing<String>],
) -> Result<Vec<Zeroizing<String>>, String> {
    let mut all = wanted.to_vec();
    all.extend(split(&read_all(store)?).into_iter().filter(|e| !holds(wanted, e) && !holds(filed, e)));
    write_all(store, &all, SLOT_BUDGET)?;
    let stored = read_all(store)?;
    let back = split(&stored);
    if back.len() != all.len() || !back.iter().zip(&all).all(|(a, b)| a == b) {
        return Err("The system's password store did not keep what was saved in it".into());
    }
    // a file that will not go is moved again, to the same end, by the next call
    let _ = lock.passwords_write(None);
    Ok(stored)
}

fn get(store: &dyn Store, lock: &Vault) -> Result<Saved, String> {
    let there = store.there();
    if there != Ok(false) {
        let file = if lock.has_passwords_file() { lock.passwords_read() } else { SavedFile::Absent };
        return match file {
            SavedFile::Open(text) => {
                let filed = split(std::slice::from_ref(&text));
                match there.and_then(|_| move_to_store(store, lock, &filed, &filed)) {
                    Ok(entries) => Ok(Saved { place: Place::System, entries, unopened: false, unmoved: None }),
                    // what the app can open itself still opens statements
                    Err(why) => Ok(Saved { place: Place::App, entries: vec![text], unopened: false, unmoved: Some(why) }),
                }
            }
            // while locked it waits for the unlock
            SavedFile::Unopened | SavedFile::Locked | SavedFile::NoLock | SavedFile::Absent => {
                there?;
                let unopened = matches!(file, SavedFile::Unopened);
                Ok(Saved { place: Place::System, entries: read_all(store)?, unopened, unmoved: None })
            }
        };
    }
    let (place, entries) = match lock.passwords_read() {
        SavedFile::Open(text) => (Place::App, vec![text]),
        SavedFile::Absent => (Place::App, Vec::new()),
        SavedFile::NoLock => (Place::Nowhere, Vec::new()),
        SavedFile::Locked => return Err(LOCKED.into()),
        SavedFile::Unopened => return Err(UNOPENED.into()),
    };
    Ok(Saved { place, entries, unopened: false, unmoved: None })
}

/// Replace what is saved, wherever that is, and say where.
fn set(store: &dyn Store, lock: &Vault, entries: &[Zeroizing<String>]) -> Result<Place, String> {
    if store.there()? {
        // a store that appeared since the list was read: the list is the file's, changed
        if lock.has_passwords_file()
            && let SavedFile::Open(text) = lock.passwords_read()
        {
            move_to_store(store, lock, entries, &split(&[text]))?;
        } else {
            write_all(store, entries, SLOT_BUDGET)?;
        }
        return Ok(Place::System);
    }
    let text = pack(entries, usize::MAX)?;
    match lock.passwords_write(text.first().map(|t| t.as_str())) {
        Ok(()) => Ok(Place::App),
        Err(NotSaved::NoLock) if entries.is_empty() => Ok(Place::Nowhere),
        Err(why) => Err(not_saved(why)),
    }
}

/// The next turn at the passwords, or `passwords:waiting` when the call before is still at it after `wait`: the store is
/// asking the person something.
fn turn(lock: &Mutex<()>, wait: Duration) -> Result<MutexGuard<'_, ()>, String> {
    let until = Instant::now() + wait;
    loop {
        match lock.try_lock() {
            Ok(turn) => return Ok(turn),
            Err(TryLockError::Poisoned(poisoned)) => return Ok(poisoned.into_inner()),
            Err(TryLockError::WouldBlock) if Instant::now() < until => std::thread::sleep(Duration::from_millis(20)),
            Err(TryLockError::WouldBlock) => return Err(WAITING.into()),
        }
    }
}

/// A question that may never be answered, asked on a thread of its own and waited for only so long. While one is still
/// out, the next to ask waits for that one: a silent bus is left with one waiting thread, not one more at every try.
#[cfg(any(test, target_os = "linux"))]
struct Limited<T>(Mutex<Option<mpsc::Receiver<T>>>);

#[cfg(any(test, target_os = "linux"))]
impl<T: Send + 'static> Limited<T> {
    const fn new() -> Self {
        Self(Mutex::new(None))
    }

    /// None: no answer in time.
    fn ask(&self, question: impl FnOnce() -> T + Send + 'static, wait: Duration) -> Option<T> {
        let mut out = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let answer = match out.take() {
            Some(answer) if matches!(answer.try_recv(), Err(mpsc::TryRecvError::Empty)) => answer,
            // none is out, or the last one was answered after nobody waited for it any more: that answer is old
            _ => {
                let (tell, answer) = mpsc::channel();
                std::thread::spawn(move || {
                    let _ = tell.send(question());
                });
                answer
            }
        };
        match answer.recv_timeout(wait) {
            Ok(said) => Some(said),
            Err(mpsc::RecvTimeoutError::Timeout) => {
                *out = Some(answer);
                None
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => None,
        }
    }
}

/// Whether a connection to the session bus failed because there is no session bus, by the name of the error libdbus
/// gives: no address and no way to start one (`NotSupported`; `Spawn.ExecFailed` when `dbus-launch` is missing or
/// fails), an address with nothing at it (`FileNotFound`), or a socket nobody listens on (`NoServer`). Anything else
/// (refused, timed out, cut off) is a bus that is there.
#[cfg(any(test, target_os = "linux"))]
fn no_session_bus(error_name: Option<&str>) -> bool {
    matches!(
        error_name.and_then(|n| n.strip_prefix("org.freedesktop.DBus.Error.")),
        Some("NotSupported" | "Spawn.ExecFailed" | "FileNotFound" | "NoServer")
    )
}

#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
mod os {
    use super::{Slots, Store};
    use keyring::{Entry, Error};

    #[cfg(target_os = "macos")]
    const NAME: &str = "The Keychain";
    #[cfg(target_os = "windows")]
    const NAME: &str = "Windows Credential Manager";
    #[cfg(target_os = "linux")]
    const NAME: &str = "The system keyring (Secret Service)";

    /// The entries of one service in the system's store; the account of entry `i` is fixed by `i` alone.
    pub struct Keyring {
        pub service: &'static str,
        pub account: &'static str,
    }

    impl Keyring {
        fn entry(&self, i: usize) -> Result<Entry, String> {
            let account = if i == 0 { self.account.to_string() } else { format!("{}-{}", self.account, i + 1) };
            Entry::new(self.service, &account).map_err(say)
        }
    }

    /// What went wrong, in words that never hold a stored value (`BadEncoding` and `Ambiguous` carry data, so they are
    /// not printed).
    fn say(e: Error) -> String {
        match e {
            Error::NoStorageAccess(why) => format!("{NAME} could not be opened: {why}"),
            Error::PlatformFailure(why) => format!("{NAME} could not be used: {why}"),
            Error::NoEntry => format!("{NAME} holds nothing for this app"),
            Error::BadEncoding(_) => format!("{NAME} holds something for this app that is not text"),
            Error::TooLong(_, _) => "Too long to save on this computer".into(),
            Error::Invalid(what, why) => format!("{NAME} did not accept the {what}: {why}"),
            Error::Ambiguous(_) => format!("{NAME} holds more than one entry of the same name for this app"),
            _ => format!("{NAME} could not be used"),
        }
    }

    impl Slots for Keyring {
        fn get(&self, i: usize) -> Result<Option<String>, String> {
            match self.entry(i)?.get_password() {
                Ok(text) => Ok(Some(text)),
                Err(Error::NoEntry) => Ok(None),
                Err(e) => Err(say(e)),
            }
        }

        fn set(&self, i: usize, text: &str) -> Result<(), String> {
            self.entry(i)?.set_password(text).map_err(say)
        }

        fn delete(&self, i: usize) -> Result<(), String> {
            match self.entry(i)?.delete_credential() {
                Ok(()) | Err(Error::NoEntry) => Ok(()),
                Err(e) => Err(say(e)),
            }
        }
    }

    /// macOS and Windows always have theirs.
    #[cfg(not(target_os = "linux"))]
    impl Store for Keyring {
        fn there(&self) -> Result<bool, String> {
            Ok(true)
        }
    }

    /// Linux may have none, or one that was never set up. The errors of the keyring crate cannot tell: it gives no bus, no
    /// store and a store that failed all as `PlatformFailure`. So the bus is asked whether a store runs or can be started,
    /// and then the store whether it has a default keyring, by the very call the crate makes before it saves anything. With
    /// no default keyring the crate can save nothing and makes none. One that is locked has its place on the bus, so it is
    /// there. No question reaches the person here.
    #[cfg(target_os = "linux")]
    fn ask() -> Result<bool, String> {
        use dbus::blocking::Connection;
        use std::time::Duration;
        const SECRETS: &str = "org.freedesktop.secrets";
        const BUS: &str = "org.freedesktop.DBus";
        let failed = |e: dbus::Error| format!("{NAME} could not be used: {e}");
        let bus = match Connection::new_session() {
            Ok(bus) => bus,
            Err(e) if super::no_session_bus(e.name()) => return Ok(false),
            Err(e) => return Err(failed(e)),
        };
        let names = bus.with_proxy(BUS, "/org/freedesktop/DBus", Duration::from_secs(2));
        let (running,): (bool,) = names.method_call(BUS, "NameHasOwner", (SECRETS,)).map_err(failed)?;
        if !running {
            let (startable,): (Vec<String>,) = names.method_call(BUS, "ListActivatableNames", ()).map_err(failed)?;
            if !startable.iter().any(|name| name == SECRETS) {
                return Ok(false);
            }
        }
        // the first call may have to start it
        let secrets = bus.with_proxy(SECRETS, "/org/freedesktop/secrets", Duration::from_secs(5));
        let (keyring,): (dbus::Path<'static>,) =
            secrets.method_call("org.freedesktop.Secret.Service", "ReadAlias", ("default",)).map_err(failed)?;
        Ok(&*keyring != "/")
    }

    /// Connecting to a bus that never answers has no limit of its own, so the whole question has one.
    #[cfg(target_os = "linux")]
    impl Store for Keyring {
        fn there(&self) -> Result<bool, String> {
            static ASKED: super::Limited<Result<bool, String>> = super::Limited::new();
            ASKED.ask(ask, std::time::Duration::from_secs(10)).unwrap_or_else(|| Err(format!("{NAME} did not answer")))
        }
    }

    pub fn store() -> Keyring {
        Keyring { service: super::SERVICE, account: super::ACCOUNT }
    }
}

/// A system with no password store this app knows (a phone, a BSD): nothing can be saved, and the app says so.
#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
mod os {
    use super::{Slots, Store};

    pub struct Keyring;

    impl Slots for Keyring {
        fn get(&self, _i: usize) -> Result<Option<String>, String> {
            Ok(None)
        }
        fn set(&self, _i: usize, _text: &str) -> Result<(), String> {
            Ok(())
        }
        fn delete(&self, _i: usize) -> Result<(), String> {
            Ok(())
        }
    }

    impl Store for Keyring {
        fn there(&self) -> Result<bool, String> {
            Err("Passwords cannot be saved on this kind of device yet".into())
        }
    }

    pub fn store() -> Keyring {
        Keyring
    }
}

/// Run `work` when it is its turn, on a thread that may wait for the person without holding up the rest of the app.
async fn in_turn<T: Send + 'static>(
    app: tauri::AppHandle,
    work: impl FnOnce(&Vault) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let lock = app.state::<Vault>();
        if lock.is_second_copy() {
            return Err(LOCKED.into());
        }
        let _one = turn(&LOCK, TURN)?;
        work(&lock)
    })
    .await
    .unwrap_or_else(|_| Err("The system's password store could not be used".into()))
}

/// What is saved, and where.
#[tauri::command]
pub async fn statement_passwords_get(app: tauri::AppHandle) -> Result<Saved, String> {
    in_turn(app, |lock| get(&os::store(), lock)).await
}

/// Replace what is saved. `entries`: one JSON text per saved password, in order. Answers where they are.
#[tauri::command]
pub async fn statement_passwords_set(app: tauri::AppHandle, entries: Vec<Zeroizing<String>>) -> Result<Place, String> {
    in_turn(app, move |lock| set(&os::store(), lock, &entries)).await
}

/// Forget everything saved; not an error when there is nothing. A file that cannot be opened stays (the next one).
#[tauri::command]
pub async fn statement_passwords_delete(app: tauri::AppHandle) -> Result<Place, String> {
    in_turn(app, |lock| set(&os::store(), lock, &[])).await
}

/// Remove the app's own file when it cannot be opened, once the person has said so. It touches nothing else, and so waits
/// for no store.
#[tauri::command]
pub async fn statement_passwords_forget_unopened(lock: tauri::State<'_, Vault>) -> Result<(), String> {
    lock.passwords_forget_unopened().map_err(not_saved)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::BTreeMap;

    #[derive(Default)]
    struct Mem(RefCell<BTreeMap<usize, String>>);

    impl Slots for Mem {
        fn get(&self, i: usize) -> Result<Option<String>, String> {
            Ok(self.0.borrow().get(&i).cloned())
        }
        fn set(&self, i: usize, text: &str) -> Result<(), String> {
            self.0.borrow_mut().insert(i, text.to_string());
            Ok(())
        }
        fn delete(&self, i: usize) -> Result<(), String> {
            self.0.borrow_mut().remove(&i);
            Ok(())
        }
    }

    fn entry(i: usize) -> Zeroizing<String> {
        Zeroizing::new(format!(r#"{{"id":"id-{i}","label":"Label {i}","password":"synthetic-{i}"}}"#))
    }

    fn entries(n: usize) -> Vec<Zeroizing<String>> {
        (0..n).map(entry).collect()
    }

    /// The entries back out of what is stored, in order.
    fn unpacked(texts: &[Zeroizing<String>]) -> Vec<Zeroizing<String>> {
        assert!(texts.iter().all(|t| serde_json::from_str::<Vec<serde_json::Value>>(t).is_ok()), "each entry is a JSON list");
        split(texts)
    }

    #[test]
    fn with_no_limit_everything_is_one_entry() {
        let mem = Mem::default();
        write_all(&mem, &entries(40), usize::MAX).unwrap();
        let stored = read_all(&mem).unwrap();
        assert_eq!(stored.len(), 1);
        assert_eq!(unpacked(&stored), entries(40));
    }

    #[test]
    fn within_the_windows_limit_each_entry_is_a_whole_list_and_the_order_is_kept() {
        let mem = Mem::default();
        write_all(&mem, &entries(40), 1200).unwrap();
        let stored = read_all(&mem).unwrap();
        assert!(stored.len() > 1);
        assert!(stored.iter().all(|t| t.encode_utf16().count() <= 1200));
        assert_eq!(unpacked(&stored), entries(40));
    }

    #[test]
    fn a_shorter_list_leaves_nothing_of_the_longer_one() {
        let mem = Mem::default();
        write_all(&mem, &entries(40), 1200).unwrap();
        write_all(&mem, &entries(3), 1200).unwrap();
        assert_eq!(unpacked(&read_all(&mem).unwrap()), entries(3));
        assert_eq!(mem.0.borrow().len(), 1);
        write_all(&mem, &[], 1200).unwrap();
        assert!(read_all(&mem).unwrap().is_empty());
        assert!(mem.0.borrow().is_empty());
    }

    #[test]
    fn text_is_measured_as_windows_stores_it() {
        // a character outside the basic plane is two UTF-16 units: 320 of them are 640, so two such entries count as
        // 1,300 and need an entry each, though they are under 700 characters together
        let wide = Zeroizing::new(format!(r#"{{"password":"{}"}}"#, "\u{1F511}".repeat(320)));
        let packed = pack(&[wide.clone(), wide.clone()], 1200).unwrap();
        assert_eq!(packed.len(), 2);
        assert!(packed.iter().all(|t| t.encode_utf16().count() <= 1200));
    }

    #[test]
    fn what_cannot_fit_is_refused_in_words_that_do_not_repeat_it() {
        let long = Zeroizing::new(format!(r#"{{"password":"{}"}}"#, "x".repeat(1300)));
        let err = pack(&[long], 1200).unwrap_err();
        assert!(!err.contains("xxx"));
        let err = pack(&entries(400), 1200).unwrap_err();
        assert!(err.starts_with("Too many passwords"));
        assert!(!err.contains("synthetic"));
        // and nothing is written when it is refused
        let mem = Mem::default();
        write_all(&mem, &entries(2), 1200).unwrap();
        assert!(write_all(&mem, &entries(400), 1200).is_err());
        assert_eq!(unpacked(&read_all(&mem).unwrap()), entries(2));
    }

    // -- The app's own file, where the system has no store ------------------------------------------------------------

    use crate::db::Db;
    use crate::vault::{KdfCost, NoTouch, Platform, start_with};
    use std::cell::{Cell, RefCell as Shared};
    use std::fs;
    use std::panic::{AssertUnwindSafe, catch_unwind};
    use std::path::{Path, PathBuf};

    const PASSWORD: &str = "correct horse battery";
    const OTHER: &str = "another password 42";
    const FILE: &str = "statement-passwords.sealed";

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
            let dir = std::env::temp_dir().join(format!("kantha-secrets-test-{tag}-{}-{nanos}", std::process::id()));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn file(&self) -> PathBuf {
            self.0.join(FILE)
        }
        fn bytes(&self) -> Vec<u8> {
            fs::read(self.file()).unwrap()
        }
        fn names(&self) -> Vec<String> {
            let mut names: Vec<String> =
                fs::read_dir(&self.0).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
            names.sort();
            names
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    struct NoTouchId;

    impl Platform for NoTouchId {
        fn touch_available(&self) -> bool {
            false
        }
        fn touch_prompt(&self, _reason: &str) -> Result<(), NoTouch> {
            Err(NoTouch::Unavailable)
        }
        fn key_get(&self, _key_id: &str) -> Result<Option<Zeroizing<Vec<u8>>>, String> {
            Ok(None)
        }
        fn key_set(&self, _key_id: &str, _key: &[u8]) -> Result<(), String> {
            Ok(())
        }
        fn key_delete(&self, _key_id: &str) -> Result<(), String> {
            Ok(())
        }
    }

    fn app(dir: &Path) -> (Vault, Db) {
        start_with(dir, Box::new(NoTouchId), KdfCost { m: 64, t: 1, p: 1 }).unwrap()
    }

    /// The app with App lock on, and open.
    fn locked_app(dir: &Path) -> (Vault, Db) {
        let (vault, db) = app(dir);
        db.execute("CREATE TABLE IF NOT EXISTS t (v TEXT)", &[]).unwrap();
        vault.set_password(&db, PASSWORD).unwrap();
        (vault, db)
    }

    /// A system: with a store or without one, and a store that refuses, or forgets what it was given.
    struct System {
        there: Shared<Result<bool, String>>,
        mem: Mem,
        refuses: Cell<bool>,
        forgets: Cell<bool>,
    }

    impl System {
        fn with(there: Result<bool, String>) -> Self {
            Self { there: Shared::new(there), mem: Mem::default(), refuses: Cell::new(false), forgets: Cell::new(false) }
        }
        fn none() -> Self {
            Self::with(Ok(false))
        }
        fn store() -> Self {
            Self::with(Ok(true))
        }
        fn appears(&self) {
            *self.there.borrow_mut() = Ok(true);
        }
        fn held(&self) -> Vec<Zeroizing<String>> {
            split(&read_all(&self.mem).unwrap())
        }
        fn may(&self) -> Result<(), String> {
            if self.refuses.get() { Err("The keyring is locked".into()) } else { Ok(()) }
        }
    }

    impl Slots for System {
        fn get(&self, i: usize) -> Result<Option<String>, String> {
            assert_ne!(*self.there.borrow(), Ok(false), "a store that is not there is not called");
            self.may()?;
            self.mem.get(i)
        }
        fn set(&self, i: usize, text: &str) -> Result<(), String> {
            assert_ne!(*self.there.borrow(), Ok(false), "a store that is not there is not called");
            self.may()?;
            if self.forgets.get() { Ok(()) } else { self.mem.set(i, text) }
        }
        fn delete(&self, i: usize) -> Result<(), String> {
            self.may()?;
            self.mem.delete(i)
        }
    }

    impl Store for System {
        fn there(&self) -> Result<bool, String> {
            self.there.borrow().clone()
        }
    }

    /// Where they are and what they are.
    fn saved(system: &System, vault: &Vault) -> Result<(Place, Vec<Zeroizing<String>>), String> {
        get(system, vault).map(|s| (s.place, split(&s.entries)))
    }

    fn problem(system: &System, vault: &Vault) -> String {
        saved(system, vault).expect_err("should not be readable")
    }

    #[test]
    fn a_system_with_a_store_uses_it_whatever_the_lock_and_makes_no_file() {
        let tmp = TempDir::new("store");
        let system = System::store();
        let (vault, db) = app(&tmp.0);
        assert_eq!(set(&system, &vault, &entries(2)), Ok(Place::System));
        vault.set_password(&db, PASSWORD).unwrap();
        assert_eq!(saved(&system, &vault), Ok((Place::System, entries(2))));
        assert_eq!(set(&system, &vault, &entries(3)), Ok(Place::System));
        vault.lock(&db).unwrap();
        assert_eq!(saved(&system, &vault), Ok((Place::System, entries(3))));
        assert!(!tmp.file().exists());
        assert!(!vault.status().passwords_file);
        // and what is done to the lock, or to all the data from the lock screen, does nothing to the store
        vault.reset(&db).unwrap();
        assert_eq!(system.held(), entries(3));
    }

    #[test]
    fn with_no_store_and_no_lock_nothing_can_be_saved() {
        let tmp = TempDir::new("nowhere");
        let system = System::none();
        let (vault, _db) = app(&tmp.0);
        assert_eq!(saved(&system, &vault), Ok((Place::Nowhere, vec![])));
        let before = tmp.names();
        assert_eq!(set(&system, &vault, &entries(1)), Err(NOWHERE.to_string()));
        assert_eq!(set(&system, &vault, &[]), Ok(Place::Nowhere));
        assert_eq!(tmp.names(), before);
    }

    #[test]
    fn with_no_store_the_lock_keeps_them_in_a_file_that_opens_only_while_unlocked() {
        let tmp = TempDir::new("file");
        let system = System::none();
        let (vault, db) = locked_app(&tmp.0);
        assert_eq!(saved(&system, &vault), Ok((Place::App, vec![])));
        assert_eq!(set(&system, &vault, &entries(3)), Ok(Place::App));
        assert_eq!(saved(&system, &vault), Ok((Place::App, entries(3))));
        assert!(vault.status().passwords_file);

        // encrypted, for this user alone, whole, and under another nonce each time
        let first = tmp.bytes();
        assert_eq!(&first[..4], b"KSP1");
        assert!(!String::from_utf8_lossy(&first).contains("synthetic"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            // a half left by an earlier write, open to all, does not pass that on
            let half = tmp.0.join(format!("{FILE}.tmp"));
            fs::write(&half, b"half").unwrap();
            fs::set_permissions(&half, fs::Permissions::from_mode(0o644)).unwrap();
            assert_eq!(set(&system, &vault, &entries(3)), Ok(Place::App));
            assert_eq!(fs::metadata(tmp.file()).unwrap().permissions().mode() & 0o777, 0o600);
        }
        assert_eq!(set(&system, &vault, &entries(3)), Ok(Place::App));
        let again = tmp.bytes();
        assert_ne!(first[4..28], again[4..28]);
        assert_ne!(first[28..], again[28..]);
        assert!(!tmp.0.join(format!("{FILE}.tmp")).exists());

        // locked, in this run and the next: not read, not written, not removed
        vault.lock(&db).unwrap();
        for (vault, _db) in [(vault, db), app(&tmp.0)] {
            assert_eq!(problem(&system, &vault), LOCKED);
            assert_eq!(set(&system, &vault, &entries(1)), Err(LOCKED.to_string()));
            assert_eq!(set(&system, &vault, &[]), Err(LOCKED.to_string()));
            assert_eq!(vault.passwords_forget_unopened(), Err(NotSaved::Locked));
            assert_eq!(tmp.bytes(), again);
        }
        let (vault, db) = app(&tmp.0);
        assert!(vault.unlock(&db, "wrong password").is_err());
        assert_eq!(problem(&system, &vault), LOCKED);
        vault.unlock(&db, PASSWORD).unwrap();
        assert_eq!(saved(&system, &vault), Ok((Place::App, entries(3))));

        // the last one removed takes the file with it
        assert_eq!(set(&system, &vault, &[]), Ok(Place::App));
        assert!(!tmp.file().exists());
        assert!(!vault.status().passwords_file);
    }

    #[test]
    fn a_store_that_is_there_and_does_not_work_is_an_error_and_never_the_file() {
        let tmp = TempDir::new("refuses");
        let (vault, _db) = locked_app(&tmp.0);
        let refusing = System::store();
        refusing.refuses.set(true);
        let unsure = System::with(Err("The bus did not answer".into()));
        for (system, says) in [(&refusing, "The keyring is locked"), (&unsure, "The bus did not answer")] {
            assert_eq!(problem(system, &vault), says);
            assert_eq!(set(system, &vault, &entries(1)), Err(says.to_string()));
            assert_eq!(set(system, &vault, &[]), Err(says.to_string()));
            assert!(!tmp.file().exists());
        }
    }

    #[test]
    fn what_the_file_holds_still_opens_statements_when_the_store_beside_it_does_not_work() {
        let tmp = TempDir::new("unmoved");
        let (vault, db) = locked_app(&tmp.0);
        set(&System::none(), &vault, &entries(3)).unwrap();
        let before = tmp.bytes();
        let refusing = System::store();
        refusing.refuses.set(true);
        let forgetful = System::store();
        forgetful.forgets.set(true);
        let unsure = System::with(Err("The bus did not answer".into()));
        for (system, says) in [
            (&refusing, "The keyring is locked"),
            (&forgetful, "The system's password store did not keep what was saved in it"),
            (&unsure, "The bus did not answer"),
        ] {
            let answer = get(system, &vault).ok().unwrap();
            assert_eq!((answer.place, split(&answer.entries)), (Place::App, entries(3)));
            assert_eq!(answer.unmoved.as_deref(), Some(says));
            // but nothing new goes in the file
            assert_eq!(set(system, &vault, &entries(1)), Err(says.to_string()));
            assert_eq!(tmp.bytes(), before);
        }
        // locked, the file is no help, and the store's own trouble is what is said
        vault.lock(&db).unwrap();
        assert_eq!(problem(&refusing, &vault), "The keyring is locked");
        vault.unlock(&db, PASSWORD).unwrap();
        // and it moves as soon as the store works
        refusing.refuses.set(false);
        let answer = get(&refusing, &vault).ok().unwrap();
        assert_eq!((answer.place, split(&answer.entries), answer.unmoved), (Place::System, entries(3), None));
        assert!(!tmp.file().exists());
        assert_eq!(refusing.held(), entries(3));
    }

    #[test]
    fn a_call_that_finds_another_waiting_says_so_and_does_not_wait_with_it() {
        let lock = Mutex::new(());
        let held = turn(&lock, Duration::ZERO).unwrap();
        let from = Instant::now();
        assert_eq!(turn(&lock, Duration::from_millis(60)).err().as_deref(), Some(WAITING));
        assert!(from.elapsed() >= Duration::from_millis(60) && from.elapsed() < Duration::from_secs(5));
        // one that ends in time lets the next go on
        std::thread::scope(|s| {
            let next = s.spawn(|| turn(&lock, Duration::from_secs(20)).is_ok());
            std::thread::sleep(Duration::from_millis(50));
            drop(held);
            assert!(next.join().unwrap());
        });
        assert!(turn(&lock, Duration::ZERO).is_ok());
    }

    #[test]
    fn a_question_that_is_never_answered_is_given_up_and_leaves_one_thread_however_often_it_is_asked() {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicUsize, Ordering};
        let asked = Arc::new(AtomicUsize::new(0));
        let limited: Limited<usize> = Limited::new();
        let (answer, waits) = mpsc::channel::<()>();
        let waits = Arc::new(Mutex::new(waits));
        let question = || {
            let (asked, waits) = (asked.clone(), waits.clone());
            move || {
                let n = asked.fetch_add(1, Ordering::SeqCst) + 1;
                if n == 1 {
                    let _ = waits.lock().unwrap().recv();
                }
                n
            }
        };
        for _ in 0..3 {
            assert_eq!(limited.ask(question(), Duration::from_millis(30)), None);
        }
        // a busy computer may take its time to start the one thread
        let until = Instant::now() + Duration::from_secs(20);
        while asked.load(Ordering::SeqCst) == 0 && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(asked.load(Ordering::SeqCst), 1);
        // answered at last while somebody waits (the turn is taken for as long as they do): that is the answer
        std::thread::scope(|s| {
            s.spawn(|| {
                while limited.0.try_lock().is_ok() {
                    std::thread::sleep(Duration::from_millis(5));
                }
                std::thread::sleep(Duration::from_millis(100));
                answer.send(()).unwrap();
            });
            assert_eq!(limited.ask(question(), Duration::from_secs(20)), Some(1));
        });
        assert_eq!(limited.ask(question(), Duration::from_secs(20)), Some(2));
    }

    #[test]
    fn changing_the_password_leaves_the_file_as_it_is_and_it_still_opens() {
        let tmp = TempDir::new("change");
        let system = System::none();
        let (vault, db) = locked_app(&tmp.0);
        set(&system, &vault, &entries(2)).unwrap();
        let before = tmp.bytes();
        vault.change_password(PASSWORD, OTHER).unwrap();
        assert_eq!(tmp.bytes(), before);
        assert_eq!(saved(&system, &vault), Ok((Place::App, entries(2))));
        drop((vault, db));
        let (vault, db) = app(&tmp.0);
        vault.unlock(&db, OTHER).unwrap();
        assert_eq!(saved(&system, &vault), Ok((Place::App, entries(2))));
    }

    #[test]
    fn turning_the_lock_off_removes_the_file_and_a_removal_that_fails_does_not() {
        let tmp = TempDir::new("off");
        let system = System::none();
        let (vault, db) = locked_app(&tmp.0);
        set(&system, &vault, &entries(2)).unwrap();
        assert!(vault.remove_password(&db, "wrong password").is_err());
        assert_eq!(saved(&system, &vault), Ok((Place::App, entries(2))));
        vault.remove_password(&db, PASSWORD).unwrap();
        assert!(!tmp.file().exists());
        assert_eq!(saved(&system, &vault), Ok((Place::Nowhere, vec![])));
        // a new lock starts with none
        vault.set_password(&db, PASSWORD).unwrap();
        assert_eq!(saved(&system, &vault), Ok((Place::App, vec![])));
    }

    #[test]
    fn a_removal_of_the_lock_cut_short_keeps_the_file_exactly_when_it_keeps_the_lock() {
        for (at, kept) in [("remove:journal", true), ("remove:swapped", false)] {
            let tmp = TempDir::new("off-crash");
            let system = System::none();
            let (vault, db) = locked_app(&tmp.0);
            set(&system, &vault, &entries(2)).unwrap();
            *vault.crash_at.lock().unwrap() = Some(at);
            assert!(catch_unwind(AssertUnwindSafe(|| vault.remove_password(&db, PASSWORD))).is_err());
            drop((vault, db));
            let (vault, db) = app(&tmp.0);
            assert_eq!(tmp.file().exists(), kept, "{at}");
            if kept {
                vault.unlock(&db, PASSWORD).unwrap();
                assert_eq!(saved(&system, &vault), Ok((Place::App, entries(2))));
            } else {
                assert_eq!(saved(&system, &vault), Ok((Place::Nowhere, vec![])));
            }
        }
    }

    #[test]
    fn deleting_everything_from_the_lock_screen_removes_the_file_also_when_cut_short() {
        for crash in [false, true] {
            let tmp = TempDir::new("reset");
            let (vault, db) = locked_app(&tmp.0);
            set(&System::none(), &vault, &entries(2)).unwrap();
            fs::write(tmp.0.join(format!("{FILE}.tmp")), b"half").unwrap();
            vault.lock(&db).unwrap();
            if crash {
                *vault.crash_at.lock().unwrap() = Some("reset:journal");
                assert!(catch_unwind(AssertUnwindSafe(|| vault.reset(&db))).is_err());
                drop((vault, db));
                app(&tmp.0);
            } else {
                vault.reset(&db).unwrap();
            }
            assert!(tmp.names().iter().all(|n| !n.starts_with("statement-passwords")), "{:?}", tmp.names());
        }
    }

    /// `f` on a file that is there and does not open: it says so, is not written over, and goes only when told to.
    fn stays_until_forgotten(tmp: &TempDir, vault: &Vault) {
        let system = System::none();
        let before = tmp.bytes();
        assert_eq!(problem(&system, vault), UNOPENED);
        assert_eq!(set(&system, vault, &entries(1)), Err(UNOPENED.to_string()));
        assert_eq!(set(&system, vault, &[]), Err(UNOPENED.to_string()));
        assert_eq!(tmp.bytes(), before);
        // with a store beside it the store works, and the file is said to be there and left alone
        let store = System::store();
        assert_eq!(set(&store, vault, &entries(4)), Ok(Place::System));
        let answer = get(&store, vault).ok().unwrap();
        assert_eq!((answer.place, answer.unopened, split(&answer.entries)), (Place::System, true, entries(4)));
        assert_eq!(tmp.bytes(), before);

        vault.passwords_forget_unopened().unwrap();
        assert!(!tmp.file().exists());
        assert_eq!(store.held(), entries(4));
        assert_eq!(set(&system, vault, &entries(1)), Ok(Place::App));
        assert_eq!(saved(&system, vault), Ok((Place::App, entries(1))));
        // one that opens is not forgotten this way
        vault.passwords_forget_unopened().unwrap();
        assert_eq!(saved(&system, vault), Ok((Place::App, entries(1))));
    }

    #[test]
    fn a_damaged_file_or_one_of_another_kind_is_never_written_over() {
        let tmp = TempDir::new("damaged");
        let (vault, _db) = locked_app(&tmp.0);
        set(&System::none(), &vault, &entries(2)).unwrap();
        let good = tmp.bytes();
        let flipped = |i: usize| {
            let mut bytes = good.clone();
            bytes[i] ^= 1;
            bytes
        };
        // a kept statement copy of this very lock, dressed as this file
        let copy = tmp.0.join("imports/a.pdf");
        vault.write_file(&copy.to_string_lossy(), b"[]").unwrap();
        let mut dressed = fs::read(&copy).unwrap();
        dressed[..4].copy_from_slice(b"KSP1");
        let bad = [
            vec![],
            b"KSP1".to_vec(),
            good[..good.len() - 1].to_vec(),
            [good.clone(), vec![0]].concat(),
            flipped(3), // the version
            flipped(10), // the nonce
            flipped(30), // the text
            flipped(good.len() - 1), // the tag
            b"[{\"password\":\"synthetic-plain\"}]".to_vec(),
            dressed,
        ];
        for bytes in bad {
            fs::write(tmp.file(), &bytes).unwrap();
            stays_until_forgotten(&tmp, &vault);
        }
    }

    #[test]
    fn a_restore_that_brings_another_lock_leaves_the_old_file_unopened_until_the_old_lock_is_back() {
        let tmp = TempDir::new("restore");
        let system = System::none();
        let (vault, db) = locked_app(&tmp.0);
        set(&system, &vault, &entries(2)).unwrap();
        // the app's own backup, and one of another app; both kept outside the app's folder
        let elsewhere = TempDir::new("restore-other");
        let own = elsewhere.0.join("own.sqlite");
        db.backup(&own).unwrap();
        let own_lock = fs::read_to_string(tmp.0.join("vault.json")).unwrap();
        let (_theirs, theirs_db) = {
            let (vault, db) = app(&elsewhere.0);
            db.execute("CREATE TABLE theirs (v TEXT)", &[]).unwrap();
            vault.set_password(&db, OTHER).unwrap();
            (vault, db)
        };
        let theirs = elsewhere.0.join("theirs.sqlite");
        theirs_db.backup(&theirs).unwrap();
        let their_lock = fs::read_to_string(elsewhere.0.join("vault.json")).unwrap();

        // under the same lock nothing changes
        vault.restore(&db, &own).unwrap();
        assert_eq!(saved(&system, &vault), Ok((Place::App, entries(2))));

        let before = tmp.bytes();
        vault.adopt(&their_lock, OTHER).unwrap();
        vault.restore(&db, &theirs).unwrap();
        assert_eq!(tmp.bytes(), before);
        assert_eq!(problem(&system, &vault), UNOPENED);
        assert!(vault.status().passwords_file);
        // also after a lock and an unlock with the new password
        vault.lock(&db).unwrap();
        vault.unlock(&db, OTHER).unwrap();
        assert_eq!(problem(&system, &vault), UNOPENED);

        // the first lock brought back opens it again: nothing was lost
        vault.adopt(&own_lock, PASSWORD).unwrap();
        vault.restore(&db, &own).unwrap();
        assert_eq!(saved(&system, &vault), Ok((Place::App, entries(2))));

        vault.adopt(&their_lock, OTHER).unwrap();
        vault.restore(&db, &theirs).unwrap();
        stays_until_forgotten(&tmp, &vault);
    }

    #[test]
    fn no_backup_or_unlocked_copy_of_the_data_holds_the_file_or_what_is_in_it() {
        let tmp = TempDir::new("backup");
        let (vault, db) = locked_app(&tmp.0);
        set(&System::none(), &vault, &entries(2)).unwrap();
        db.backup(&tmp.0.join("backups/tmp-1.sqlite")).unwrap();
        vault.export_plain(&db, &tmp.0.join("backups/tmp-unlocked-1.sqlite")).unwrap();
        vault.write_file(&tmp.0.join("imports/a.csv").to_string_lossy(), b"a,b").unwrap();
        // everything a backup is made of: the data file's copies, the kept statements and the lock's own file
        let sealed = tmp.bytes();
        let mut parts = vec![tmp.0.join("vault.json")];
        for folder in ["backups", "imports"] {
            parts.extend(fs::read_dir(tmp.0.join(folder)).unwrap().map(|e| e.unwrap().path()));
        }
        assert_eq!(parts.len(), 4, "{parts:?}");
        for part in parts {
            let bytes = fs::read(&part).unwrap();
            assert!(!bytes.windows(9).any(|w| w == b"synthetic"), "{part:?}");
            assert!(!bytes.windows(24).any(|w| w == &sealed[4..28]), "{part:?}");
        }
    }

    #[test]
    fn a_store_that_appears_later_takes_them_over_and_the_file_goes_only_then() {
        let tmp = TempDir::new("moves");
        let system = System::none();
        let (vault, db) = locked_app(&tmp.0);
        set(&system, &vault, &entries(3)).unwrap();
        let before = tmp.bytes();
        // it already holds one of the three under another name, and one of its own
        let renamed = Zeroizing::new(r#"{"id":"x","label":"Renamed","password":"synthetic-1"}"#.to_string());
        let own = entry(9);
        write_all(&system.mem, &[renamed, own.clone()], usize::MAX).unwrap();
        system.appears();

        // locked: the store answers and the file waits
        vault.lock(&db).unwrap();
        assert_eq!(saved(&system, &vault).unwrap().0, Place::System);
        assert_eq!(tmp.bytes(), before);
        vault.unlock(&db, PASSWORD).unwrap();

        // a store that refuses, or does not keep what it is given: the file stays
        system.refuses.set(true);
        assert_eq!(saved(&system, &vault), Ok((Place::App, entries(3))));
        system.refuses.set(false);
        system.forgets.set(true);
        assert_eq!(saved(&system, &vault), Ok((Place::App, entries(3))));
        assert_eq!(tmp.bytes(), before);
        system.forgets.set(false);

        let all: Vec<_> = entries(3).into_iter().chain([own]).collect();
        assert_eq!(saved(&system, &vault), Ok((Place::System, all.clone())));
        assert!(!tmp.file().exists());
        assert_eq!(system.held(), all);
        // done twice (a crash before the file went) it comes to the same
        fs::write(tmp.file(), &before).unwrap();
        assert_eq!(saved(&system, &vault), Ok((Place::System, all)));
        assert!(!tmp.file().exists());
    }

    #[test]
    fn a_change_made_as_a_store_appears_keeps_the_change_and_what_the_store_had() {
        let tmp = TempDir::new("moves-set");
        let system = System::none();
        let (vault, _db) = locked_app(&tmp.0);
        set(&system, &vault, &entries(3)).unwrap();
        write_all(&system.mem, &[entry(2), entry(9)], usize::MAX).unwrap();
        system.appears();
        // the list as the page had it, less the third and with a new one
        let changed = [entry(5), entry(0), entry(1)];
        assert_eq!(set(&system, &vault, &changed), Ok(Place::System));
        assert_eq!(system.held(), [entry(5), entry(0), entry(1), entry(9)]);
        assert!(!tmp.file().exists());
    }

    #[test]
    fn no_error_holds_a_password_or_a_path() {
        for why in [NotSaved::NoLock, NotSaved::Locked, NotSaved::Unopened, NotSaved::Disk] {
            let code = not_saved(why);
            assert!(code.strip_prefix("passwords:").is_some_and(|c| c.bytes().all(|b| b.is_ascii_lowercase())), "{code}");
        }
        // a folder in the file's place: it can be neither read nor written over
        let tmp = TempDir::new("disk");
        let (vault, _db) = locked_app(&tmp.0);
        fs::create_dir(tmp.file()).unwrap();
        assert_eq!(set(&System::none(), &vault, &entries(1)), Err(UNOPENED.to_string()));
    }

    #[test]
    fn only_a_missing_bus_is_no_bus() {
        let error = |name: &str| format!("org.freedesktop.DBus.Error.{name}");
        for none in ["NotSupported", "Spawn.ExecFailed", "FileNotFound", "NoServer"] {
            assert!(no_session_bus(Some(&error(none))), "{none}");
        }
        for there in ["AccessDenied", "AuthFailed", "Timeout", "NoReply", "Disconnected", "LimitsExceeded", "NoMemory", "BadAddress", "Failed"] {
            assert!(!no_session_bus(Some(&error(there))), "{there}");
        }
        assert!(!no_session_bus(Some("FileNotFound")));
        assert!(!no_session_bus(None));
    }

    /// Run where there is no Secret Service: with no session bus, on a bus that knows of none, and with one that was never
    /// set up (check.yml).
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "needs a session without a Secret Service"]
    fn no_store_here() {
        assert_eq!(os::store().there(), Ok(false));
    }

    /// Run with a keyring that was set up and is locked (check.yml): it is there, and with nothing saved it reads as empty.
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "needs a session with a locked keyring"]
    fn a_locked_keyring_is_there() {
        assert_eq!(os::store().there(), Ok(true));
        assert_eq!(read_all(&os::Keyring { service: "me.isstiaung.kantha.selftest", account: "nothing" }), Ok(vec![]));
    }

    /// Run on a session bus that takes a connection and never says a word (check.yml).
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "needs a session bus that never answers"]
    fn a_silent_bus_is_an_error_and_not_a_wait() {
        let from = Instant::now();
        for _ in 0..2 {
            assert!(os::store().there().unwrap_err().ends_with("did not answer"));
        }
        assert!(from.elapsed() < Duration::from_secs(40));
    }

    /// The real store of this computer, under a name of its own (never the app's), with made-up text; it removes what
    /// it wrote. Run by hand: `cargo test real_store -- --ignored`.
    #[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
    #[test]
    #[ignore = "writes to and removes from this computer's password store"]
    fn real_store_round_trip() {
        let store = os::Keyring { service: "me.isstiaung.kantha.selftest", account: "statement-passwords" };
        assert_eq!(store.there(), Ok(true));
        write_all(&store, &[], 300).unwrap();
        assert!(read_all(&store).unwrap().is_empty());
        write_all(&store, &entries(12), 300).unwrap();
        let stored = read_all(&store).unwrap();
        assert!(stored.len() > 1);
        assert_eq!(unpacked(&stored), entries(12));
        write_all(&store, &entries(2), 300).unwrap();
        assert_eq!(unpacked(&read_all(&store).unwrap()), entries(2));
        write_all(&store, &[], 300).unwrap();
        assert!(read_all(&store).unwrap().is_empty());
    }
}
