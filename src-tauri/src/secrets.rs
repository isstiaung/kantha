//! Saved statement passwords, kept in the operating system's own password store and nowhere else:
//! the Keychain on macOS, Credential Manager on Windows, the Secret Service (GNOME Keyring, KWallet) on Linux.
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
//! Nothing here is written to SQLite, a backup, a log or an error message: every error is a fixed sentence or the
//! store's own status text, never a value.

use std::sync::Mutex;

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

/// The numbered entries, wherever they are kept.
trait Slots {
    /// The text of entry `i`, or `None` when there is none.
    fn get(&self, i: usize) -> Result<Option<String>, String>;
    fn set(&self, i: usize, text: &str) -> Result<(), String>;
    /// Not an error when there is none.
    fn delete(&self, i: usize) -> Result<(), String>;
}

/// The texts of the entries in order, up to the first that is not there. Empty when nothing was ever saved.
fn read_all(slots: &dyn Slots) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    for i in 0..MAX_SLOTS {
        match slots.get(i)? {
            Some(text) => out.push(text),
            None => break,
        }
    }
    Ok(out)
}

/// `entries` (each one saved password as JSON text) as JSON lists that each fit one entry, in order.
fn pack(entries: &[String], budget: usize) -> Result<Vec<String>, String> {
    let len = |s: &str| s.encode_utf16().count();
    let mut packed: Vec<String> = Vec::new();
    let mut current: Vec<&str> = Vec::new();
    let mut used: usize = 2; // the brackets
    for e in entries {
        let need = len(e);
        if need.saturating_add(2) > budget {
            return Err("One password and its label are too long to save on this computer".into());
        }
        let with_comma = need + usize::from(!current.is_empty());
        if used.saturating_add(with_comma) > budget {
            packed.push(format!("[{}]", current.join(",")));
            current.clear();
            used = 2;
        }
        used += need + usize::from(!current.is_empty());
        current.push(e);
    }
    if !current.is_empty() {
        packed.push(format!("[{}]", current.join(",")));
    }
    if packed.len() > MAX_SLOTS {
        return Err("Too many passwords to save on this computer; remove one you no longer use".into());
    }
    Ok(packed)
}

/// Replace what is saved: the new entries are written first, then any left over from a longer list are removed, last one
/// first, so the entries in use are always the first ones with no gap.
fn write_all(slots: &dyn Slots, entries: &[String], budget: usize) -> Result<(), String> {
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

#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
mod os {
    use super::Slots;
    use keyring::{Entry, Error};

    #[cfg(target_os = "macos")]
    const STORE: &str = "The Keychain";
    #[cfg(target_os = "windows")]
    const STORE: &str = "Windows Credential Manager";
    #[cfg(target_os = "linux")]
    const STORE: &str = "The system keyring (Secret Service)";

    /// The entries of one service in the system's store; the account of entry `i` is fixed by `i` alone.
    pub struct Store {
        pub service: &'static str,
        pub account: &'static str,
    }

    impl Store {
        fn entry(&self, i: usize) -> Result<Entry, String> {
            let account = if i == 0 { self.account.to_string() } else { format!("{}-{}", self.account, i + 1) };
            Entry::new(self.service, &account).map_err(say)
        }
    }

    /// What went wrong, in words that never hold a stored value (`BadEncoding` and `Ambiguous` carry data, so they are
    /// not printed).
    fn say(e: Error) -> String {
        match e {
            Error::NoStorageAccess(why) => format!("{STORE} could not be opened: {why}"),
            Error::PlatformFailure(why) => format!("{STORE} could not be used: {why}"),
            Error::NoEntry => format!("{STORE} holds nothing for this app"),
            Error::BadEncoding(_) => format!("{STORE} holds something for this app that is not text"),
            Error::TooLong(_, _) => "Too long to save on this computer".into(),
            Error::Invalid(what, why) => format!("{STORE} did not accept the {what}: {why}"),
            Error::Ambiguous(_) => format!("{STORE} holds more than one entry of the same name for this app"),
            _ => format!("{STORE} could not be used"),
        }
    }

    impl Slots for Store {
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

    pub fn store() -> Result<Store, String> {
        Ok(Store { service: super::SERVICE, account: super::ACCOUNT })
    }
}

/// A system with no password store this app knows (a phone, a BSD): nothing can be saved, and the app says so.
#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
mod os {
    use super::Slots;

    pub struct Store;

    impl Slots for Store {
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

    pub fn store() -> Result<Store, String> {
        Err("Passwords cannot be saved on this kind of device yet".into())
    }
}

fn locked() -> std::sync::MutexGuard<'static, ()> {
    LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// What is saved: the text of each entry in order, each a JSON list of saved passwords. Empty when nothing was saved.
#[tauri::command]
pub async fn statement_passwords_get() -> Result<Vec<String>, String> {
    let _one = locked();
    read_all(&os::store()?)
}

/// Replace what is saved. `entries`: one JSON text per saved password, in order.
#[tauri::command]
pub async fn statement_passwords_set(entries: Vec<String>) -> Result<(), String> {
    let _one = locked();
    write_all(&os::store()?, &entries, SLOT_BUDGET)
}

/// Forget everything saved; not an error when there is nothing.
#[tauri::command]
pub async fn statement_passwords_delete() -> Result<(), String> {
    let _one = locked();
    write_all(&os::store()?, &[], SLOT_BUDGET)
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

    fn entries(n: usize) -> Vec<String> {
        (0..n).map(|i| format!(r#"{{"id":"id-{i}","label":"Label {i}","password":"synthetic-{i}"}}"#)).collect()
    }

    /// The entries back out of what is stored, in order.
    fn unpacked(texts: &[String]) -> Vec<String> {
        texts
            .iter()
            .flat_map(|t| serde_json::from_str::<Vec<serde_json::Value>>(t).expect("each entry is a JSON list"))
            .map(|v| v.to_string())
            .collect()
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
        let wide = format!(r#"{{"password":"{}"}}"#, "\u{1F511}".repeat(320));
        let packed = pack(&[wide.clone(), wide.clone()], 1200).unwrap();
        assert_eq!(packed.len(), 2);
        assert!(packed.iter().all(|t| t.encode_utf16().count() <= 1200));
    }

    #[test]
    fn what_cannot_fit_is_refused_in_words_that_do_not_repeat_it() {
        let long = format!(r#"{{"password":"{}"}}"#, "x".repeat(1300));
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

    /// The real store of this computer, under a name of its own (never the app's), with made-up text; it removes what
    /// it wrote. Run by hand: `cargo test real_store -- --ignored`.
    #[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
    #[test]
    #[ignore = "writes to and removes from this computer's password store"]
    fn real_store_round_trip() {
        let store = os::Store { service: "me.isstiaung.kantha.selftest", account: "statement-passwords" };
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
