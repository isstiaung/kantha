//! App lock: a password that the app's data cannot be opened without, and encryption of that data on disk.
//!
//! # What is protected, and with which key
//!
//! Everything in the app data directory: the database `finance.sqlite`, the kept copies of imported statements under
//! `imports/`, and the database snapshots under `backups/`. The statements folder the user imports from is never touched.
//!
//! * The **data key** is 32 random bytes, made once when a password is first set. It never leaves this process, is never
//!   written anywhere as it is, and is wiped from memory on lock.
//! * The database is SQLCipher, opened with a raw key (no key stretching of SQLCipher's own): HKDF-SHA256 of the data
//!   key, no salt, info `db`.
//! * Each kept copy is a file of its own: `PFV1` (4 bytes), a 24-byte random nonce, then XChaCha20-Poly1305 ciphertext
//!   with its tag (the magic is the associated data). The key is HKDF-SHA256 of the data key, info `files`. A file
//!   without the magic is plain and is read as it is, so a half-converted folder still reads.
//! * Saved statement passwords, only where the system has no password store of its own (src/secrets.rs chooses):
//!   `statement-passwords.sealed`, one file beside the database. `KSP1` (4 bytes), a 24-byte nonce drawn afresh at every
//!   write, then XChaCha20-Poly1305 ciphertext with its tag; the associated data names the kind of file and its version. The
//!   key is HKDF-SHA256 of the data key, info `statement-passwords`. It opens only while unlocked, goes when the password is
//!   removed or everything is deleted from the lock screen, and is in no backup. A restore that brings another lock leaves
//!   it as it is, though the new lock cannot open it: it is never written over, only removed when the person says so.
//! * The **password** is stretched with Argon2id (64 MiB, 3 passes, 1 lane, a 16-byte random salt) into a key that wraps
//!   the data key with XChaCha20-Poly1305. The wrap, the salt and the cost are `vault.json`, with a second copy
//!   `vault.json.bak`. Changing the password rewraps the data key and touches nothing else.
//! * There is no recovery key. Without the password the data key cannot be had, and the data is gone.
//!
//! A wrong password and a damaged wrap are one answer, `vault:wrong_password`, after the same work (the whole Argon2
//! run, then one failed open), and neither writes anything to disk. No password, key or piece of either is ever put in
//! an error, a log line or a `Debug` text: the types that hold them have no `Debug` that prints them, and the one SQL
//! statement that carries a key (`PRAGMA key`) never has its error text passed on.
//!
//! # States
//!
//! `none` (no password; everything as before), `locked` (a password is set, the data key is not in memory, the database
//! is closed) and `unlocked`. The app always starts `locked` when a password is set. While locked every `db_*` command
//! answers `vault:locked` and the file commands refuse. A fourth condition, what is on disk being no state this app
//! leaves, is reported as `locked` with a `problem` text in `vault_status`, and `vault_unlock` answers `vault:corrupt`
//! with the same text; nothing is deleted, and `vault_reset` is the way out.
//!
//! # One copy at a time
//!
//! Two running copies of the app would each write over what the other did, and one could go on with a key the other has
//! discarded. So before anything of the data is read, a copy takes the system's own exclusive lock on `open.lock` in the
//! data directory and keeps it for as long as it runs. The system lets go of it when the process ends, however it ends, so
//! a crash leaves nothing behind; the empty file itself stays and means nothing. Nothing the app does removes it, not a
//! restore and not a delete of all data: a second copy would then make and lock another file of the same name. A copy that
//! does not get the lock is in the state `elsewhere`: it has read and changed nothing, every command answers
//! `vault:already_open`, and all it can do is close itself.
//!
//! # Changes that take several steps, and a crash in the middle of one
//!
//! The rule for every one of them: the old file is never removed or overwritten until its replacement is whole, on
//! disk, reopened fresh and proved equal (`copy_database`: same schema, and for every table the same rows with the same
//! row numbers, by a digest over every value). The one step that changes the database is a rename, which is atomic. A
//! small journal file, `vault.op.json`, written before that step, says which change was under way, so that the next
//! start can tell the two sides of it apart without a key. `recover` runs at every start, before anything is opened:
//!
//! Setting a password (`set_password`): journal `set` -> `vault.json` (+ `.bak`) -> rename the encrypted copy
//! `finance.sqlite.vault-tmp` over `finance.sqlite` -> journal removed -> kept copies encrypted one by one.
//!  1. no `vault.json`, plain database, a leftover `finance.sqlite.vault-tmp` (and perhaps the journal): the copy was
//!     never used and its key was never saved. The copy and the journal are removed. State `none`, nothing lost.
//!  2. journal `set`, `vault.json`, plain database: the password was written but the database was not swapped. The
//!     plain database is whole; `vault.json`, its copy, the encrypted copy and the journal are removed. State `none`.
//!  3. `vault.json`, encrypted database (journal or not): the swap happened. State `locked`. Kept copies not yet
//!     encrypted read as they are, and the next unlock encrypts them.
//!
//! Removing the password (`remove_password`): plain copy `finance.sqlite.vault-tmp` proved -> kept copies and
//! snapshots back to plain -> journal `remove` -> rename over `finance.sqlite` -> the file of saved statement passwords
//! removed -> `vault.json` (+ `.bak`) removed -> journal removed.
//!  4. `vault.json`, encrypted database, a leftover plain `finance.sqlite.vault-tmp` (journal or not): the swap did not
//!     happen. The plain copy and the journal are removed. State `locked`; the next unlock encrypts the kept copies again.
//!  5. journal `remove`, `vault.json`, plain database: the swap happened, and everything was plain before it. The
//!     removal is finished: `vault.json`, its copy, the journal and the file of saved statement passwords are removed.
//!     State `none`.
//!
//! Restoring a backup that is locked with another password (`restore` after `adopt`): the backup's database staged as
//! `finance.sqlite.restore-tmp` -> journal `adopt` (the backup's `vault.json`, the staged file's first 16 bytes, which
//! are its salt, and the data key in use until now wrapped under the backup's) -> rename over `finance.sqlite` -> `vault.json`
//! (+ `.bak`) written from the journal -> journal removed. Nothing is written when `adopt` is called: it checks the
//! password and holds the backup's lock in memory for the restore that follows, and it is dropped if that restore
//! fails or never comes (lock, delete all data, another `adopt`, the app closing).
//!  6. journal `adopt`, and `finance.sqlite` is not the file the journal names: not swapped. The journal and the staged
//!     file are removed; the old database and the old `vault.json` (or none) stand.
//!  7. journal `adopt`, and `finance.sqlite` is the file the journal names: swapped. `vault.json` and its copy are
//!     written from the journal, Touch ID is turned off, the journal is removed. State `locked` with the backup's password.
//!     What the old data key encrypted (the pre-restore snapshot, kept copies still there) still opens: the old key
//!     travels in `vault.json` wrapped under the new one, until an unlock has encrypted all of it again under the new one.
//!
//! Deleting all data (`reset`): journal `reset` -> everything removed -> journal removed.
//!  8. journal `reset`: the delete is finished. State `none`, empty.
//!
//! Other things a start can find:
//!  9. a leftover `finance.sqlite.restore-tmp` (a restore cut short before its swap), `*.vault-tmp` under `imports/` or
//!     `backups/` (a file being rewritten; the rename never happened, so the file itself is whole), `*.tmp` halves of
//!     `vault.json`, its copy or the journal: removed.
//! 10. `vault.json` missing or unreadable, `vault.json.bak` good: `vault.json` is written again from the copy. The
//!     other way round too.
//! 11. `vault.json`, no database file: state `locked`; unlocking makes a new, empty, encrypted database.
//! 12. `vault.json` beside a plain database with no journal that explains it; an encrypted database (or a file that is
//!     no database) with no `vault.json`; a `vault.json` and copy that are both unreadable, or of a version this build
//!     does not know; a journal that cannot be read: `vault:corrupt`, saying which. Nothing is removed.
//!
//! # Touch ID (macOS only)
//!
//! A convenience, not a second lock: the data key is kept in the login keychain (service
//! `me.isstiaung.kantha.vault`, account = the vault's key id) and this app hands it to itself only after
//! `LAContext.evaluatePolicy(deviceOwnerAuthenticationWithBiometrics)` succeeds. That is a gate inside the app, not one
//! the hardware enforces: the build is ad-hoc signed, so it cannot use the data-protection keychain and cannot tie the
//! item to a fingerprint. Anything that can read the login keychain as this user can read the item. Off by default, and
//! any change of data key (a restore that brings another lock, removing the password, deleting all data) deletes the item.
//!
//! # Building
//!
//! On Apple systems SQLCipher uses CommonCrypto, which the system has, as long as no OpenSSL is pointed at through the
//! `OPENSSL_DIR` / `OPENSSL_LIB_DIR` / `OPENSSL_INCLUDE_DIR` environment variables (then the build would link that
//! OpenSSL instead). Everywhere else OpenSSL is built from source and linked in (Cargo.toml).

use std::{
    borrow::Cow,
    collections::BTreeMap,
    fs,
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    sync::{Mutex, MutexGuard},
};

use argon2::{Algorithm, Argon2, Params, Version};
use base64::{Engine as _, engine::general_purpose::STANDARD as B64};
use chacha20poly1305::{
    KeyInit, XChaCha20Poly1305, XNonce,
    aead::{Aead, Payload},
};
use hkdf::Hkdf;
use rusqlite::{Connection, types::ValueRef};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::State;
use zeroize::Zeroizing;

use crate::db::{self, DB_FILE_NAME, Db, DbKey, RESTORE_SUFFIX, Shut, with_suffix};

const VAULT_FILE: &str = "vault.json";
const VAULT_BAK: &str = "vault.json.bak";
const JOURNAL_FILE: &str = "vault.op.json";
const TOUCH_ID_FILE: &str = "vault.touchid";
/// Locked by the copy of the app that has the data open. Never removed.
const OPEN_FILE: &str = "open.lock";
/// How long a starting copy waits for one that is just closing.
const CLOSING: std::time::Duration = std::time::Duration::from_secs(2);
const PASSWORDS_FILE: &str = "statement-passwords.sealed";
const IMPORTS_DIR: &str = "imports";
const BACKUPS_DIR: &str = "backups";
/// The suffix of a file being written, to be renamed over the file it replaces.
const TMP_SUFFIX: &str = ".vault-tmp";
/// The first bytes of an encrypted kept copy.
const MAGIC: &[u8; 4] = b"PFV1";
/// The first bytes of the file of saved statement passwords; the last one is its version.
const PASSWORDS_MAGIC: &[u8; 4] = b"KSP1";
/// What that file is and its version, bound to its ciphertext: no other thing this app encrypts can stand in for it.
const PASSWORDS_AAD: &[u8] = b"kantha statement passwords v1";
const NONCE_LEN: usize = 24;
const MIN_PASSWORD_CHARS: usize = 8;
/// Snapshots of the database taken before a restore: the safety net, kept (the other files in `backups/` are scratch).
const PRE_RESTORE_PREFIX: &str = "pre-restore-";
/// The most `vault.json` text taken from outside (a backup's): the real thing is a few hundred bytes.
const MAX_VAULT_TEXT: usize = 64 * 1024;

type Secret = Zeroizing<[u8; 32]>;

// ---------------------------------------------------------------------------
// Errors: `vault:<code>` or `vault:<code>: <detail>`. A detail never holds a password or a key.
// ---------------------------------------------------------------------------

fn code(code: &str) -> String {
    format!("vault:{code}")
}

fn detail(code: &str, what: impl std::fmt::Display) -> String {
    format!("vault:{code}: {what}")
}

fn io(what: impl std::fmt::Display) -> String {
    detail("io", what)
}

fn corrupt(what: impl std::fmt::Display) -> String {
    detail("corrupt", what)
}

/// An error from the database layer, under the `vault:io` code unless it already has one.
fn coded(e: String) -> String {
    if e.starts_with("vault:") { e } else { io(e) }
}

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

fn random<const N: usize>() -> Result<[u8; N], String> {
    let mut out = [0u8; N];
    getrandom::fill(&mut out).map_err(|_| io("the system gave no random bytes"))?;
    Ok(out)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// A key for one purpose, drawn from the data key: HKDF-SHA256, no salt, `info` names the purpose.
fn subkey(dek: &Secret, info: &[u8]) -> Secret {
    let mut out = Zeroizing::new([0u8; 32]);
    // 32 bytes is always a length HKDF-SHA256 gives, so this cannot fail
    let _ = Hkdf::<Sha256>::new(None, dek.as_slice()).expand(info, out.as_mut_slice());
    out
}

fn db_key(dek: &Secret) -> DbKey {
    DbKey::new(subkey(dek, b"db"))
}

/// Encrypt `plain` under `key`: a fresh random nonce and the ciphertext with its tag.
fn seal(key: &Secret, aad: &[u8], plain: &[u8]) -> Result<([u8; NONCE_LEN], Vec<u8>), String> {
    let nonce = random::<NONCE_LEN>()?;
    let cipher = XChaCha20Poly1305::new(key.as_slice().into());
    let ct = cipher
        .encrypt(XNonce::from_slice(&nonce), Payload { msg: plain, aad })
        .map_err(|_| io("could not encrypt"))?;
    Ok((nonce, ct))
}

/// The plain text, or None for any reason it does not open (wrong key, wrong length, changed bytes): the caller is
/// never told which.
fn unseal(key: &Secret, nonce: &[u8], aad: &[u8], ct: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
    if nonce.len() != NONCE_LEN {
        return None;
    }
    let cipher = XChaCha20Poly1305::new(key.as_slice().into());
    cipher
        .decrypt(XNonce::from_slice(nonce), Payload { msg: ct, aad })
        .ok()
        .map(Zeroizing::new)
}

/// What Argon2id is asked to spend. `m` is in KiB.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct KdfCost {
    pub m: u32,
    pub t: u32,
    pub p: u32,
}

/// 64 MiB, 3 passes, 1 lane.
pub(crate) const REAL_COST: KdfCost = KdfCost { m: 65536, t: 3, p: 1 };

/// The bounds a `vault.json` (the app's own or a backup's) must keep its cost within: under them the stretching is too
/// cheap to mean anything, over them a made-up file could ask for all the memory there is.
#[cfg(not(test))]
const MIN_M: u32 = 8 * 1024;
#[cfg(test)]
const MIN_M: u32 = 8;
const MAX_M: u32 = 1024 * 1024;
const MAX_T: u32 = 64;
const MAX_P: u32 = 16;

/// The key a password gives: Argon2id over the password's bytes as typed.
fn stretch(password: &str, salt: &[u8], cost: KdfCost) -> Result<Secret, String> {
    let params = Params::new(cost.m, cost.t, cost.p, Some(32))
        .map_err(|_| corrupt("vault.json asks for a key stretching this build cannot do"))?;
    let mut out = Zeroizing::new([0u8; 32]);
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(password.as_bytes(), salt, out.as_mut_slice())
        .map_err(|_| io("the password could not be stretched (not enough memory?)"))?;
    Ok(out)
}

fn check_strength(password: &str) -> Result<(), String> {
    if password.chars().count() < MIN_PASSWORD_CHARS {
        return Err(code("weak_password"));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// vault.json
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct VaultFile {
    version: u32,
    key_id: String,
    kdf: Kdf,
    wrap: Wrap,
    /// Data keys of locks this one took over (a restore that brought its own lock), each wrapped under this vault's
    /// data key, kept until everything they encrypted has been encrypted again under this one. Usually absent.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    legacy: Vec<LegacyKey>,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq)]
struct Kdf {
    alg: String,
    m: u32,
    t: u32,
    p: u32,
    salt: String,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq)]
struct Wrap {
    nonce: String,
    ct: String,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct LegacyKey {
    key_id: String,
    nonce: String,
    ct: String,
}

/// Why a `vault.json` text is not one.
enum Unreadable {
    Damaged,
    /// Written by a build that knows a later layout.
    Version(u64),
}

fn wrap_aad(key_id: &str) -> Vec<u8> {
    format!("kantha vault v1 wrap {key_id}").into_bytes()
}

fn legacy_aad(key_id: &str) -> Vec<u8> {
    format!("kantha vault v1 legacy {key_id}").into_bytes()
}

fn valid_key_id(id: &str) -> bool {
    (1..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

impl VaultFile {
    /// A new lock: a new data key, wrapped under `password`.
    fn create(password: &str, cost: KdfCost) -> Result<(Self, Secret), String> {
        let dek: Secret = Zeroizing::new(random::<32>()?);
        let key_id = hex(&random::<8>()?);
        let file = Self::wrapping(&dek, key_id, Vec::new(), password, cost)?;
        Ok((file, dek))
    }

    /// `dek` wrapped under `password` with a fresh salt.
    fn wrapping(dek: &Secret, key_id: String, legacy: Vec<LegacyKey>, password: &str, cost: KdfCost) -> Result<Self, String> {
        let salt = random::<16>()?;
        let kek = stretch(password, &salt, cost)?;
        let (nonce, ct) = seal(&kek, &wrap_aad(&key_id), dek.as_slice())?;
        Ok(Self {
            version: 1,
            key_id,
            kdf: Kdf { alg: "argon2id".into(), m: cost.m, t: cost.t, p: cost.p, salt: B64.encode(salt) },
            wrap: Wrap { nonce: B64.encode(nonce), ct: B64.encode(ct) },
            legacy,
        })
    }

    fn parse(text: &str) -> Result<Self, Unreadable> {
        let value: serde_json::Value = serde_json::from_str(text).map_err(|_| Unreadable::Damaged)?;
        match value.get("version").and_then(serde_json::Value::as_u64) {
            Some(1) => {}
            Some(other) => return Err(Unreadable::Version(other)),
            None => return Err(Unreadable::Damaged),
        }
        let file: Self = serde_json::from_value(value).map_err(|_| Unreadable::Damaged)?;
        let salt_len = B64.decode(&file.kdf.salt).map(|s| s.len()).unwrap_or(0);
        // The wrap itself is not looked at here: a wrap that was damaged must read as a wrong password, after the
        // same work, not as a different kind of failure.
        let sound = file.kdf.alg == "argon2id"
            && valid_key_id(&file.key_id)
            && (MIN_M..=MAX_M).contains(&file.kdf.m)
            && (1..=MAX_T).contains(&file.kdf.t)
            && (1..=MAX_P).contains(&file.kdf.p)
            && (8..=64).contains(&salt_len)
            && file.wrap.nonce.len() <= 256
            && file.wrap.ct.len() <= 1024
            && file.legacy.len() <= 16
            && file.legacy.iter().all(|l| valid_key_id(&l.key_id));
        if sound { Ok(file) } else { Err(Unreadable::Damaged) }
    }

    fn text(&self) -> String {
        // a struct of strings and numbers always serialises
        serde_json::to_string_pretty(self).unwrap_or_default()
    }

    /// The data key, given the password. A wrong password and a wrap that was damaged are the same answer, after the
    /// same work: the whole stretching, then one open that fails.
    fn unwrap_dek(&self, password: &str) -> Result<Secret, String> {
        let wrong = || code("wrong_password");
        let cost = KdfCost { m: self.kdf.m, t: self.kdf.t, p: self.kdf.p };
        let salt = B64.decode(&self.kdf.salt).unwrap_or_default();
        let kek = stretch(password, &salt, cost)?;
        let nonce = B64.decode(&self.wrap.nonce).unwrap_or_default();
        let ct = B64.decode(&self.wrap.ct).unwrap_or_default();
        let plain = unseal(&kek, &nonce, &wrap_aad(&self.key_id), &ct).ok_or_else(wrong)?;
        let bytes: [u8; 32] = plain.as_slice().try_into().map_err(|_| wrong())?;
        Ok(Zeroizing::new(bytes))
    }

    /// The same lock under another password: the data key, the key id and the legacy keys stay.
    fn rewrapped(&self, dek: &Secret, password: &str, cost: KdfCost) -> Result<Self, String> {
        Self::wrapping(dek, self.key_id.clone(), self.legacy.clone(), password, cost)
    }

    /// The legacy keys this file carries that `dek` opens.
    fn legacy_keys(&self, dek: &Secret) -> Vec<Legacy> {
        let wrapper = subkey(dek, b"legacy");
        self.legacy
            .iter()
            .filter_map(|l| {
                let nonce = B64.decode(&l.nonce).ok()?;
                let ct = B64.decode(&l.ct).ok()?;
                let plain = unseal(&wrapper, &nonce, &legacy_aad(&l.key_id), &ct)?;
                let bytes: [u8; 32] = plain.as_slice().try_into().ok()?;
                Some(Legacy::new(l.key_id.clone(), Zeroizing::new(bytes)))
            })
            .collect()
    }

    /// Add `old` (another lock's data key) wrapped under this vault's `dek`.
    fn add_legacy(&mut self, dek: &Secret, key_id: &str, old: &Secret) -> Result<(), String> {
        let wrapper = subkey(dek, b"legacy");
        let (nonce, ct) = seal(&wrapper, &legacy_aad(key_id), old.as_slice())?;
        self.legacy.retain(|l| l.key_id != key_id);
        self.legacy.push(LegacyKey { key_id: key_id.to_string(), nonce: B64.encode(nonce), ct: B64.encode(ct) });
        Ok(())
    }
}

/// A data key this vault can still open things with, though it is not its own.
struct Legacy {
    key_id: String,
    dek: Secret,
    files: Secret,
}

impl Legacy {
    fn new(key_id: String, dek: Secret) -> Self {
        let files = subkey(&dek, b"files");
        Self { key_id, dek, files }
    }
}

/// The keys in memory while unlocked. Everything here is wiped when dropped.
struct Keys {
    dek: Secret,
    files: Secret,
    legacy: Vec<Legacy>,
}

impl Keys {
    fn of(file: &VaultFile, dek: Secret) -> Self {
        let files = subkey(&dek, b"files");
        let legacy = file.legacy_keys(&dek);
        Self { dek, files, legacy }
    }

    fn db(&self) -> DbKey {
        db_key(&self.dek)
    }

    /// A short value that only the data key gives, kept beside the Touch ID setting to tell a stale keychain item.
    fn check(&self) -> String {
        B64.encode(&subkey(&self.dek, b"check")[..16])
    }

    /// The kept copy `stored` in the clear, and which key it was under. None: it has the magic but none of the keys
    /// opens it.
    fn open_file<'a>(&self, stored: &'a [u8]) -> Option<(Cow<'a, [u8]>, Under)> {
        if !is_sealed(stored) {
            return Some((Cow::Borrowed(stored), Under::Nothing));
        }
        let (nonce, ct) = stored[MAGIC.len()..].split_at(NONCE_LEN);
        if let Some(plain) = unseal(&self.files, nonce, MAGIC, ct) {
            return Some((Cow::Owned(plain.to_vec()), Under::Own));
        }
        self.legacy
            .iter()
            .find_map(|l| unseal(&l.files, nonce, MAGIC, ct))
            .map(|plain| (Cow::Owned(plain.to_vec()), Under::Legacy))
    }

    /// `plain` as a kept copy is stored: magic, nonce, ciphertext.
    fn seal_file(&self, plain: &[u8]) -> Result<Vec<u8>, String> {
        let (nonce, ct) = seal(&self.files, MAGIC, plain)?;
        let mut out = Vec::with_capacity(MAGIC.len() + NONCE_LEN + ct.len());
        out.extend_from_slice(MAGIC);
        out.extend_from_slice(&nonce);
        out.extend_from_slice(&ct);
        Ok(out)
    }
}

/// The key of the file of saved statement passwords. Drawn when it is needed, never kept.
fn passwords_key(keys: &Keys) -> Secret {
    subkey(&keys.dek, b"statement-passwords")
}

/// What the app's own file of saved statement passwords says (src/secrets.rs).
pub(crate) enum SavedFile {
    /// No password is set, so there is no key to keep such a file under.
    NoLock,
    Locked,
    /// No such file: nothing was saved in it.
    Absent,
    /// There is one, and it cannot be read or does not open with this lock's key. Which of the two is never told apart.
    Unopened,
    Open(Zeroizing<String>),
}

/// Why the file was not written. No text of the system's or of the file goes with it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum NotSaved {
    NoLock,
    Locked,
    /// The file that is there cannot be opened, and is not written over.
    Unopened,
    /// The system would not write or remove it.
    Disk,
}

/// Which key a kept copy was stored under.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Under {
    Nothing,
    Own,
    Legacy,
}

/// Whether `stored` has the shape of an encrypted kept copy: the magic, a nonce, at least a tag.
fn is_sealed(stored: &[u8]) -> bool {
    stored.len() >= MAGIC.len() + NONCE_LEN + 16 && stored.starts_with(MAGIC)
}

// ---------------------------------------------------------------------------
// Files on disk
// ---------------------------------------------------------------------------

/// Write `bytes` to `path` so that the file is either the old one or the new one, never a mix: a temp file beside it,
/// on disk, then renamed over it. `private`: readable by the user alone, where the system has such a thing.
fn write_atomic(path: &Path, tmp_suffix: &str, bytes: &[u8], private: bool) -> Result<(), String> {
    let tmp = with_suffix(path, tmp_suffix);
    let written = (|| -> std::io::Result<()> {
        let mut options = fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        if private {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        #[cfg(not(unix))]
        let _ = private;
        let mut file = options.open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp, path)
    })();
    if let Err(e) = written {
        let _ = fs::remove_file(&tmp);
        return Err(io(format!("cannot write {}: {e}", path.display())));
    }
    db::sync_parent(path);
    Ok(())
}

/// Remove a file; one that is not there is fine.
fn remove(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(io(format!("cannot remove {}: {e}", path.display()))),
    }
}

/// What the first bytes of a database file say.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Header {
    /// No file, or an empty one (which SQLite takes for a new database).
    Absent,
    /// `SQLite format 3`: a plain database.
    Plain,
    /// Anything else: an encrypted database, whose first bytes are random, or a file that is no database. Without a
    /// key the two cannot be told apart.
    Other,
}

fn db_header(path: &Path) -> Header {
    let Ok(mut file) = fs::File::open(path) else {
        return Header::Absent;
    };
    let mut head = [0u8; 16];
    let mut got = 0;
    while got < head.len() {
        match file.read(&mut head[got..]) {
            Ok(0) => break,
            Ok(n) => got += n,
            Err(_) => return Header::Other,
        }
    }
    match got {
        0 => Header::Absent,
        16 if &head == b"SQLite format 3\0" => Header::Plain,
        _ => Header::Other,
    }
}

/// The first 16 bytes of a database file, as hex: enough to tell which of two database files is in place. In an
/// encrypted database they are its salt, random bytes chosen when the file was made that stay the same for as long as
/// the file lives, whatever is written to it afterwards (the rest of the first page changes with use, so it cannot
/// serve). In a plain one they are `SQLite format 3`. None for a file shorter than that.
fn db_mark(path: &Path) -> Option<String> {
    let mut file = fs::File::open(path).ok()?;
    let mut head = [0u8; 16];
    file.read_exact(&mut head).ok()?;
    Some(hex(&head))
}

/// Every regular file under `root`, at any depth. Links are not followed and not listed. A missing folder has none.
fn files_under(root: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut todo = vec![root.to_path_buf()];
    while let Some(dir) = todo.pop() {
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_dir() {
                todo.push(entry.path());
            } else if kind.is_file() {
                out.push(entry.path());
            }
        }
    }
    out.sort();
    out
}

/// The database snapshots in `backups/`: its `*.sqlite` files (not in folders under it).
fn snapshots(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Ok(entries) = fs::read_dir(dir.join(BACKUPS_DIR)) {
        for entry in entries.flatten() {
            let path = entry.path();
            let is_file = entry.file_type().map(|k| k.is_file()).unwrap_or(false);
            if is_file && path.extension().is_some_and(|e| e == "sqlite") {
                out.push(path);
            }
        }
    }
    out.sort();
    out
}

fn file_name(path: &Path) -> String {
    path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

fn has_magic(path: &Path) -> std::io::Result<bool> {
    let mut head = [0u8; 4];
    let mut file = fs::File::open(path)?;
    match file.read_exact(&mut head) {
        Ok(()) => Ok(&head == MAGIC),
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => Ok(false),
        Err(e) => Err(e),
    }
}

fn write_vault_files(dir: &Path, file: &VaultFile) -> Result<(), String> {
    let text = file.text();
    write_atomic(&dir.join(VAULT_FILE), ".tmp", text.as_bytes(), true)?;
    write_atomic(&dir.join(VAULT_BAK), ".tmp", text.as_bytes(), true)
}

/// Remove `vault.json` and its copy. The copy goes first, so that what is left at any moment still reads as a vault.
fn remove_vault_files(dir: &Path) -> Result<(), String> {
    remove(&dir.join(VAULT_BAK))?;
    remove(&dir.join(VAULT_FILE))?;
    db::sync_parent(&dir.join(VAULT_FILE));
    Ok(())
}

/// The change under way (see the top of the file). Written before the step that cannot be taken back, removed after
/// the last one.
#[derive(Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum Journal {
    #[serde(rename_all = "camelCase")]
    Set { key_id: String },
    #[serde(rename_all = "camelCase")]
    Remove { key_id: String },
    #[serde(rename_all = "camelCase")]
    Adopt { vault: VaultFile, db_mark: String },
    Reset,
}

fn write_journal(dir: &Path, journal: &Journal) -> Result<(), String> {
    let text = serde_json::to_string(journal).map_err(|_| io("cannot write the journal"))?;
    write_atomic(&dir.join(JOURNAL_FILE), ".tmp", text.as_bytes(), true)
}

fn remove_journal(dir: &Path) -> Result<(), String> {
    remove(&dir.join(JOURNAL_FILE))?;
    db::sync_parent(&dir.join(JOURNAL_FILE));
    Ok(())
}

/// The Touch ID setting: which vault's key the keychain holds, and a value to tell a stale item by.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TouchIdMark {
    key_id: String,
    check: String,
}

fn read_touch_id_mark(dir: &Path) -> Option<TouchIdMark> {
    serde_json::from_str(&fs::read_to_string(dir.join(TOUCH_ID_FILE)).ok()?).ok()
}

// ---------------------------------------------------------------------------
// Start-up: what is on disk, and the end of any change that was cut short
// ---------------------------------------------------------------------------

enum Phase {
    None,
    Locked(VaultFile),
    Unlocked(VaultFile, Keys),
    /// What is on disk is no state this app leaves. The text says what was found.
    Corrupt(String),
    /// Another copy of the app has the data open. Nothing of it was read here.
    Elsewhere,
}

/// What came of asking to be the one copy that has this data open.
enum Alone {
    /// It is: the file is locked until it is closed, at the latest when the process ends.
    Yes(fs::File),
    /// Another copy has it.
    No,
    /// The file cannot be made, or the disk it is on has no such locks. The app goes on: refusing to open here would keep
    /// a person out of their data for good.
    Unknown,
}

fn be_alone(dir: &Path, wait: std::time::Duration) -> Alone {
    let mut options = fs::OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let Ok(file) = options.open(dir.join(OPEN_FILE)) else {
        return Alone::Unknown;
    };
    let until = std::time::Instant::now() + wait;
    loop {
        match file.try_lock() {
            Ok(()) => return Alone::Yes(file),
            Err(fs::TryLockError::WouldBlock) if std::time::Instant::now() < until => {
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            Err(fs::TryLockError::WouldBlock) => return Alone::No,
            Err(fs::TryLockError::Error(_)) => return Alone::Unknown,
        }
    }
}

/// `vault.json`, from itself or from its copy, and whether one of the two needs writing again from the other.
fn load_vault_files(dir: &Path) -> Result<Option<(VaultFile, bool)>, String> {
    enum Found {
        Missing,
        Good(VaultFile),
        Bad,
        Version(u64),
    }
    let read = |name: &str| match fs::read_to_string(dir.join(name)) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Found::Missing,
        Err(_) => Found::Bad,
        Ok(text) => match VaultFile::parse(&text) {
            Ok(file) => Found::Good(file),
            Err(Unreadable::Damaged) => Found::Bad,
            Err(Unreadable::Version(v)) => Found::Version(v),
        },
    };
    match (read(VAULT_FILE), read(VAULT_BAK)) {
        (Found::Version(v), _) | (Found::Missing | Found::Bad, Found::Version(v)) => Err(format!(
            "vault.json is of version {v}, which this build of the app does not know; a newer build wrote it"
        )),
        (Found::Good(main), Found::Good(bak)) => {
            let same = main == bak;
            Ok(Some((main, !same)))
        }
        (Found::Good(main), _) => Ok(Some((main, true))),
        (_, Found::Good(bak)) => Ok(Some((bak, true))),
        (Found::Missing, Found::Missing) => Ok(None),
        (Found::Missing, Found::Bad) => Err("vault.json is missing and its copy vault.json.bak cannot be read".into()),
        (Found::Bad, Found::Missing) => Err("vault.json cannot be read and there is no copy of it (vault.json.bak)".into()),
        (Found::Bad, Found::Bad) => Err("vault.json and its copy vault.json.bak cannot be read".into()),
    }
}

fn read_journal(dir: &Path) -> Result<Option<Journal>, String> {
    match fs::read_to_string(dir.join(JOURNAL_FILE)) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("{JOURNAL_FILE} cannot be read: {e}")),
        Ok(text) => serde_json::from_str(&text)
            .map(Some)
            .map_err(|_| format!("{JOURNAL_FILE} (the note of a change that was under way) cannot be read")),
    }
}

/// Delete the database, every kept copy, every snapshot and the lock itself. The journal goes last, so that a delete
/// cut short is finished by the next start.
fn wipe(dir: &Path, platform: &dyn Platform) -> Result<(), String> {
    if let Ok(Some((file, _))) = load_vault_files(dir) {
        let _ = platform.key_delete(&file.key_id);
    }
    if let Some(mark) = read_touch_id_mark(dir) {
        let _ = platform.key_delete(&mark.key_id);
    }
    let live = dir.join(DB_FILE_NAME);
    for suffix in ["", "-wal", "-shm", "-journal", TMP_SUFFIX, RESTORE_SUFFIX] {
        remove(&with_suffix(&live, suffix))?;
    }
    for folder in [IMPORTS_DIR, BACKUPS_DIR] {
        let Ok(entries) = fs::read_dir(dir.join(folder)) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            let is_dir = entry.file_type().map(|k| k.is_dir()).unwrap_or(false);
            let gone = if is_dir { fs::remove_dir_all(&path) } else { fs::remove_file(&path) };
            gone.map_err(|e| io(format!("cannot remove {}: {e}", path.display())))?;
        }
    }
    remove_passwords(dir)?;
    remove_vault_files(dir)?;
    remove(&dir.join(TOUCH_ID_FILE))?;
    remove_journal(dir)
}

/// Remove the file of saved statement passwords, and the half of one that was being written.
fn remove_passwords(dir: &Path) -> Result<(), String> {
    let path = dir.join(PASSWORDS_FILE);
    remove(&with_suffix(&path, ".tmp"))?;
    remove(&path)
}

/// Remove the `*.vault-tmp` files under the kept copies and the snapshots: each is a file that was being rewritten
/// and never renamed into place, so the file it was to replace is whole.
fn remove_half_written(dir: &Path) {
    for path in files_under(&dir.join(IMPORTS_DIR)) {
        if file_name(&path).ends_with(TMP_SUFFIX) {
            let _ = fs::remove_file(&path);
        }
    }
    if let Ok(entries) = fs::read_dir(dir.join(BACKUPS_DIR)) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            // the copy itself, and the journal SQLite may have left beside it
            if name.ends_with(TMP_SUFFIX) || name.contains(&format!("{TMP_SUFFIX}-")) {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}

/// Decide the state from what is on disk, finishing or undoing any change that was cut short (the cases are listed at
/// the top of the file). Runs before anything is opened, holds no key, and in the `Corrupt` outcome removes nothing
/// but the `.tmp` halves of an atomic write.
fn recover(dir: &Path, platform: &dyn Platform) -> Phase {
    let live = dir.join(DB_FILE_NAME);
    let converted = with_suffix(&live, TMP_SUFFIX);
    let staged = with_suffix(&live, RESTORE_SUFFIX);
    let drop_copies = |names: &[&Path]| {
        for path in names {
            let _ = fs::remove_file(path);
            for journal in ["-journal", "-wal", "-shm"] {
                let _ = fs::remove_file(with_suffix(path, journal));
            }
        }
    };

    // halves of an atomic write: never the file itself
    for name in [VAULT_FILE, VAULT_BAK, JOURNAL_FILE, TOUCH_ID_FILE, PASSWORDS_FILE] {
        let _ = fs::remove_file(dir.join(format!("{name}.tmp")));
    }

    let journal = match read_journal(dir) {
        Ok(journal) => journal,
        Err(what) => return Phase::Corrupt(what),
    };
    match &journal {
        // case 8
        Some(Journal::Reset) => {
            return match wipe(dir, platform) {
                Ok(()) => Phase::None,
                Err(e) => Phase::Corrupt(format!("a delete of all data was cut short and could not be finished ({e})")),
            };
        }
        // cases 6 and 7: the rename is the commit, and the file in place says whether it happened
        Some(Journal::Adopt { vault, db_mark: mark }) => {
            if db_mark(&live).as_deref() == Some(mark.as_str()) {
                if let Err(e) = write_vault_files(dir, vault) {
                    return Phase::Corrupt(format!(
                        "a restore put its database in place but its vault.json could not be written ({e})"
                    ));
                }
                if let Some(mark) = read_touch_id_mark(dir) {
                    let _ = platform.key_delete(&mark.key_id);
                }
                let _ = platform.key_delete(&vault.key_id);
                let _ = fs::remove_file(dir.join(TOUCH_ID_FILE));
            }
            if let Err(e) = remove_journal(dir) {
                return Phase::Corrupt(e);
            }
        }
        _ => {}
    }

    let vault = match load_vault_files(dir) {
        Ok(vault) => vault,
        Err(what) => return Phase::Corrupt(what),
    };
    let phase = match (vault, db_header(&live)) {
        // case 1, and the everyday start with no password
        (None, Header::Absent | Header::Plain) => {
            drop_copies(&[&converted, &staged]);
            Phase::None
        }
        // case 12
        (None, Header::Other) => {
            return Phase::Corrupt(format!(
                "{DB_FILE_NAME} is encrypted (or is not a database) and there is no vault.json to open it with"
            ));
        }
        // cases 3 and 4, and the everyday start with a password
        (Some((file, heal)), Header::Other) => {
            drop_copies(&[&converted, &staged]);
            if heal {
                let _ = write_vault_files(dir, &file);
            }
            Phase::Locked(file)
        }
        // case 11
        (Some((file, heal)), Header::Absent) => {
            if converted.exists() {
                return Phase::Corrupt(format!(
                    "vault.json and {DB_FILE_NAME}{TMP_SUFFIX} are here but {DB_FILE_NAME} is not"
                ));
            }
            drop_copies(&[&staged]);
            if heal {
                let _ = write_vault_files(dir, &file);
            }
            Phase::Locked(file)
        }
        (Some((file, _)), Header::Plain) => match &journal {
            // cases 2 and 5: either way the plain database is whole and nothing else is encrypted
            Some(Journal::Set { key_id } | Journal::Remove { key_id }) if *key_id == file.key_id => {
                if let Err(e) = remove_vault_files(dir) {
                    return Phase::Corrupt(e);
                }
                let _ = platform.key_delete(&file.key_id);
                drop_copies(&[&converted, &staged]);
                Phase::None
            }
            // case 12
            _ => {
                return Phase::Corrupt(format!(
                    "vault.json is beside a {DB_FILE_NAME} that is not encrypted, and nothing says a password was being set or removed"
                ));
            }
        },
    };

    let _ = remove_journal(dir);
    remove_half_written(dir);
    // a removal cut short before it got to the saved statement passwords: with no lock there is no key to open them
    if matches!(phase, Phase::None) {
        let _ = remove_passwords(dir);
    }
    // a Touch ID setting for a lock that is not this one
    let mark = read_touch_id_mark(dir);
    let keep_mark = match (&phase, &mark) {
        (Phase::Locked(file), Some(mark)) => mark.key_id == file.key_id,
        _ => false,
    };
    if !keep_mark {
        if let Some(mark) = mark {
            let _ = platform.key_delete(&mark.key_id);
        }
        let _ = fs::remove_file(dir.join(TOUCH_ID_FILE));
    }
    phase
}

// ---------------------------------------------------------------------------
// Copying a database from one key to another, and proving the copy
// ---------------------------------------------------------------------------

fn quoted(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn sql_err(e: rusqlite::Error) -> String {
    e.to_string()
}

/// One table of a fingerprint: how many rows, and the sum of a digest of each row (of its row number, where the table
/// has row numbers, and of every value in it). A sum, so the order rows are read in does not matter.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct TableSum {
    pub rows: u64,
    sum: [u64; 4],
}

/// Everything a copy of a database must have in common with it.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Fingerprint {
    /// Every object of the schema: type, name, table, SQL text.
    schema: Vec<(String, String, String, String)>,
    user_version: i64,
    application_id: i64,
    pub tables: BTreeMap<String, TableSum>,
}

/// A table that holds rows of its own (not a view, not a virtual table).
struct TableInfo {
    name: String,
    /// The word that names the row number in this table (`rowid`, unless a column took the name); None for a table
    /// without row numbers.
    row_number: Option<&'static str>,
    /// The columns a row can be written with (not the computed ones).
    columns: Vec<String>,
}

fn tables_of(conn: &Connection, schema: &str) -> Result<Vec<TableInfo>, String> {
    let mut listed: Vec<(String, bool)> = Vec::new();
    {
        let mut stmt = conn
            .prepare("SELECT name, wr FROM pragma_table_list WHERE schema = ?1 AND type IN ('table', 'shadow') ORDER BY name")
            .map_err(sql_err)?;
        let mut rows = stmt.query([schema]).map_err(sql_err)?;
        while let Some(row) = rows.next().map_err(sql_err)? {
            let name: String = row.get(0).map_err(sql_err)?;
            let without_row_numbers: i64 = row.get(1).map_err(sql_err)?;
            // the schema table lists the others; it is compared on its own
            if !matches!(name.as_str(), "sqlite_schema" | "sqlite_master" | "sqlite_temp_schema" | "sqlite_temp_master") {
                listed.push((name, without_row_numbers != 0));
            }
        }
    }
    let mut out = Vec::with_capacity(listed.len());
    for (name, without_row_numbers) in listed {
        let mut all: Vec<String> = Vec::new();
        let mut columns: Vec<String> = Vec::new();
        let mut stmt = conn.prepare("SELECT name, hidden FROM pragma_table_xinfo(?1, ?2)").map_err(sql_err)?;
        let mut rows = stmt.query([name.as_str(), schema]).map_err(sql_err)?;
        while let Some(row) = rows.next().map_err(sql_err)? {
            let column: String = row.get(0).map_err(sql_err)?;
            let hidden: i64 = row.get(1).map_err(sql_err)?;
            if hidden == 0 {
                columns.push(column.clone());
            }
            all.push(column);
        }
        drop(rows);
        drop(stmt);
        // SQLite's own tables (its sequence and statistics tables) have row numbers that mean nothing
        let row_number = if without_row_numbers || name.starts_with("sqlite_") {
            None
        } else {
            ["rowid", "_rowid_", "oid"].into_iter().find(|word| !all.iter().any(|c| c.eq_ignore_ascii_case(word)))
        };
        out.push(TableInfo { name, row_number, columns });
    }
    Ok(out)
}

fn table_sum(conn: &Connection, schema: &str, table: &TableInfo) -> Result<TableSum, String> {
    let sql = match table.row_number {
        Some(word) => format!("SELECT {word}, * FROM {}.{}", quoted(schema), quoted(&table.name)),
        None => format!("SELECT * FROM {}.{}", quoted(schema), quoted(&table.name)),
    };
    let mut stmt = conn.prepare(&sql).map_err(sql_err)?;
    let width = stmt.column_count();
    let mut rows = stmt.query([]).map_err(sql_err)?;
    let mut total = TableSum { rows: 0, sum: [0; 4] };
    while let Some(row) = rows.next().map_err(sql_err)? {
        let mut hash = Sha256::new();
        for i in 0..width {
            match row.get_ref(i).map_err(sql_err)? {
                ValueRef::Null => hash.update([0u8]),
                ValueRef::Integer(v) => {
                    hash.update([1u8]);
                    hash.update(v.to_le_bytes());
                }
                ValueRef::Real(v) => {
                    hash.update([2u8]);
                    hash.update(v.to_bits().to_le_bytes());
                }
                ValueRef::Text(v) => {
                    hash.update([3u8]);
                    hash.update((v.len() as u64).to_le_bytes());
                    hash.update(v);
                }
                ValueRef::Blob(v) => {
                    hash.update([4u8]);
                    hash.update((v.len() as u64).to_le_bytes());
                    hash.update(v);
                }
            }
        }
        let digest = hash.finalize();
        for (limb, bytes) in total.sum.iter_mut().zip(digest.chunks_exact(8)) {
            let mut eight = [0u8; 8];
            eight.copy_from_slice(bytes);
            *limb = limb.wrapping_add(u64::from_le_bytes(eight));
        }
        total.rows += 1;
    }
    Ok(total)
}

/// The fingerprint of the database `conn` has open as `schema`.
pub(crate) fn fingerprint(conn: &Connection, schema: &str) -> Result<Fingerprint, String> {
    let mut objects = Vec::new();
    {
        let mut stmt = conn
            .prepare(&format!("SELECT type, name, tbl_name, coalesce(sql, '') FROM {}.sqlite_master", quoted(schema)))
            .map_err(sql_err)?;
        let mut rows = stmt.query([]).map_err(sql_err)?;
        while let Some(row) = rows.next().map_err(sql_err)? {
            objects.push((
                row.get::<_, String>(0).map_err(sql_err)?,
                row.get::<_, String>(1).map_err(sql_err)?,
                row.get::<_, String>(2).map_err(sql_err)?,
                row.get::<_, String>(3).map_err(sql_err)?,
            ));
        }
    }
    objects.sort();
    let number = |pragma: &str| -> Result<i64, String> {
        conn.query_row(&format!("PRAGMA {}.{pragma}", quoted(schema)), [], |row| row.get(0)).map_err(sql_err)
    };
    let mut tables = BTreeMap::new();
    for table in tables_of(conn, schema)? {
        let sum = table_sum(conn, schema, &table)?;
        tables.insert(table.name, sum);
    }
    Ok(Fingerprint { schema: objects, user_version: number("user_version")?, application_id: number("application_id")?, tables })
}

/// Where two fingerprints differ, in words; None when they are the same.
fn difference(source: &Fingerprint, copy: &Fingerprint) -> Option<String> {
    if source.schema != copy.schema {
        return Some("its tables, indexes, views or triggers are not the same".into());
    }
    if source.user_version != copy.user_version || source.application_id != copy.application_id {
        return Some("its version numbers are not the same".into());
    }
    for (name, sum) in &source.tables {
        match copy.tables.get(name) {
            None => return Some(format!("table {name} is missing")),
            Some(other) if other.rows != sum.rows => {
                return Some(format!("table {name} has {} rows where there should be {}", other.rows, sum.rows));
            }
            Some(other) if other != sum => return Some(format!("table {name} does not hold the same rows")),
            Some(_) => {}
        }
    }
    if copy.tables.len() != source.tables.len() {
        return Some("it has tables the database does not".into());
    }
    None
}

const COPY_SCHEMA: &str = "vault_copy";

/// Write a copy of the database at `src` (opened with `src_key`; None: plain) to the new file `dest`, keyed with
/// `dest_key` (None: plain), and prove the copy before returning: `src` is only ever read, and when this returns an
/// error `dest` is not to be used (and has been removed).
///
/// The copy is made by SQLCipher's own `sqlcipher_export`, which writes the schema and every row into a database
/// attached under the other key. It keeps row numbers for a table that has an index and numbers the rows of a table
/// with none afresh (in the same order), as SQLite's `VACUUM` may; the app reads some tables in row-number order, so
/// those tables are written again with their row numbers. Then both files are opened fresh and compared: same schema
/// objects, same `user_version`, and for every table the same count and the same digest over every row (with its row
/// number) and value. The copy must also pass SQLite's integrity check and, when encrypted, SQLCipher's check of every
/// page.
pub(crate) fn copy_database(src: &Path, src_key: Option<&DbKey>, dest: &Path, dest_key: Option<&DbKey>) -> Result<(), String> {
    let clear = || {
        for suffix in ["", "-journal", "-wal", "-shm"] {
            let _ = fs::remove_file(with_suffix(dest, suffix));
        }
    };
    clear();
    let made = write_copy(src, src_key, dest, dest_key).and_then(|()| prove_copy(src, src_key, dest, dest_key));
    if made.is_err() {
        clear();
    }
    made
}

fn write_copy(src: &Path, src_key: Option<&DbKey>, dest: &Path, dest_key: Option<&DbKey>) -> Result<(), String> {
    let conn = db::open_raw(src, src_key).map_err(coded)?;
    let failed = |what: &'static str| move |e: rusqlite::Error| io(format!("cannot copy the database ({what}): {e}"));
    // the copy's rows are written outside the app's own rules: nothing may cascade or refuse
    conn.pragma_update(None, "foreign_keys", "OFF").map_err(failed("settings"))?;
    // the key is bound, never written into the statement: an error text can repeat a statement, not what was bound
    let key_text: Zeroizing<String> = match dest_key {
        Some(key) => key.literal(),
        None => Zeroizing::new(String::new()),
    };
    conn.execute(
        &format!("ATTACH DATABASE ?1 AS {COPY_SCHEMA} KEY ?2"),
        rusqlite::params![dest.to_string_lossy().as_ref(), key_text.as_str()],
    )
    .map_err(|_| io(format!("cannot create {}", dest.display())))?;
    let number = |pragma: &str| -> Result<i64, String> {
        conn.query_row(&format!("PRAGMA main.{pragma}"), [], |row| row.get(0)).map_err(failed("settings"))
    };
    let auto_vacuum = number("auto_vacuum")?;
    conn.execute_batch(&format!("PRAGMA {COPY_SCHEMA}.auto_vacuum = {auto_vacuum};")).map_err(failed("settings"))?;
    conn.query_row(&format!("SELECT sqlcipher_export('{COPY_SCHEMA}')"), [], |_| Ok(())).map_err(failed("rows"))?;
    conn.execute_batch(&format!(
        "PRAGMA {COPY_SCHEMA}.user_version = {}; PRAGMA {COPY_SCHEMA}.application_id = {};",
        number("user_version")?,
        number("application_id")?
    ))
    .map_err(failed("settings"))?;

    // row numbers: a table whose rows were numbered afresh is written again with the numbers it had
    for table in tables_of(&conn, "main")? {
        let Some(word) = table.row_number else { continue };
        let name = quoted(&table.name);
        let span = |schema: &str| -> Result<(i64, Option<i64>, Option<i64>), String> {
            conn.query_row(&format!("SELECT count(*), min({word}), max({word}) FROM {schema}.{name}"), [], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })
            .map_err(failed("row numbers"))
        };
        if span("main")? == span(COPY_SCHEMA)? {
            continue;
        }
        let triggers: i64 = conn
            .query_row(
                &format!("SELECT count(*) FROM {COPY_SCHEMA}.sqlite_master WHERE type = 'trigger' AND tbl_name = ?1"),
                [table.name.as_str()],
                |row| row.get(0),
            )
            .map_err(failed("row numbers"))?;
        if triggers > 0 {
            return Err(io(format!(
                "cannot copy the database: table {} has triggers and no index, so its rows cannot be written with their row numbers",
                table.name
            )));
        }
        let columns: Vec<String> = table.columns.iter().map(|c| quoted(c)).collect();
        let list = columns.join(", ");
        conn.execute_batch(&format!(
            "BEGIN; DELETE FROM {COPY_SCHEMA}.{name}; INSERT INTO {COPY_SCHEMA}.{name} ({word}, {list}) SELECT {word}, {list} FROM main.{name}; COMMIT;"
        ))
        .map_err(failed("row numbers"))?;
    }

    conn.execute_batch(&format!("DETACH DATABASE {COPY_SCHEMA};")).map_err(failed("finishing"))?;
    conn.close().map_err(|(_, e)| io(format!("cannot copy the database (closing): {e}")))?;
    db::sync_file(dest).map_err(|e| io(format!("cannot write {}: {e}", dest.display())))
}

fn prove_copy(src: &Path, src_key: Option<&DbKey>, dest: &Path, dest_key: Option<&DbKey>) -> Result<(), String> {
    let unproved = |what: String| io(format!("the copy of the database could not be proved ({what}); nothing was changed"));
    db::check_database(dest, dest_key).map_err(unproved)?;
    let copy = db::open_raw(dest, dest_key).map_err(unproved)?;
    let verdict: Vec<String> = {
        let mut stmt = copy.prepare("PRAGMA integrity_check").map_err(|e| unproved(e.to_string()))?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0)).map_err(|e| unproved(e.to_string()))?;
        rows.collect::<Result<_, _>>().map_err(|e| unproved(e.to_string()))?
    };
    if verdict != ["ok"] {
        return Err(unproved("it fails the integrity check".into()));
    }
    let source = db::open_raw(src, src_key).map_err(unproved)?;
    let want = fingerprint(&source, "main").map_err(unproved)?;
    let have = fingerprint(&copy, "main").map_err(unproved)?;
    if let Some(what) = difference(&want, &have) {
        return Err(unproved(what));
    }
    let _ = source.close();
    let _ = copy.close();
    Ok(())
}

/// Rewrite the snapshot at `path` from one key to another, in place: a proved copy beside it, renamed over it.
fn rekey_snapshot(path: &Path, from: Option<&DbKey>, to: Option<&DbKey>) -> Result<(), String> {
    let tmp = with_suffix(path, TMP_SUFFIX);
    copy_database(path, from, &tmp, to)?;
    // opening the snapshot may have left an empty log beside it
    let _ = db::remove_journals(path);
    fs::rename(&tmp, path).map_err(|e| io(format!("cannot replace {}: {e}", path.display())))?;
    db::sync_parent(path);
    Ok(())
}

// ---------------------------------------------------------------------------
// Kept copies and snapshots, brought in line with the lock
// ---------------------------------------------------------------------------

/// What `tidy` did.
#[derive(Default, Debug)]
struct Tidied {
    /// Kept copies that were plain and are now encrypted.
    encrypted: usize,
    /// Files and snapshots that should have been rewritten and could not be (they are as they were).
    failed: usize,
}

/// Which pass over the kept copies and snapshots this is.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Pass {
    /// A password was just set for the first time. Until now nothing was encrypted, so every kept copy is plain,
    /// whatever its first bytes look like, and is encrypted; a plain pre-restore snapshot is encrypted and kept, a
    /// plain scratch one deleted.
    First,
    /// Any later time (an unlock, a restore). A kept copy with the magic is this lock's already; a plain pre-restore
    /// snapshot is encrypted and kept, a plain scratch one deleted.
    Later,
}

/// Bring everything under `imports/` and `backups/` under this lock's own key: a plain kept copy is encrypted, one
/// stored under a legacy key is encrypted again under this one, a snapshot likewise. Each file is rewritten beside
/// itself and renamed into place, so a crash leaves every file whole, and whatever was not reached still reads (a
/// plain file as it is, a legacy one through the legacy key) and is done by the next unlock.
fn tidy(dir: &Path, keys: &Keys, pass: Pass) -> Tidied {
    let mut done = Tidied::default();
    for path in files_under(&dir.join(IMPORTS_DIR)) {
        if file_name(&path).ends_with(TMP_SUFFIX) {
            let _ = fs::remove_file(&path);
            continue;
        }
        let sealed = match has_magic(&path) {
            Ok(sealed) => sealed,
            Err(_) => {
                done.failed += 1;
                continue;
            }
        };
        // an encrypted file is read to the end only when there is a legacy key it might be under
        if sealed && keys.legacy.is_empty() && pass == Pass::Later {
            continue;
        }
        let rewritten = (|| -> Result<bool, String> {
            let stored = fs::read(&path).map_err(io)?;
            let (plain, under) = match keys.open_file(&stored) {
                Some((_, Under::Own)) => return Ok(false),
                Some(opened) => opened,
                // the magic, and no key opens it: on the first pass that is a plain file that happens to start so
                None if pass == Pass::First => (Cow::Borrowed(stored.as_slice()), Under::Nothing),
                None => return Ok(false),
            };
            write_atomic(&path, TMP_SUFFIX, &keys.seal_file(&plain)?, false)?;
            Ok(under == Under::Nothing)
        })();
        match rewritten {
            Ok(true) => done.encrypted += 1,
            Ok(false) => {}
            Err(_) => done.failed += 1,
        }
    }

    let own = keys.db();
    for path in snapshots(dir) {
        match db_header(&path) {
            Header::Absent => {}
            Header::Plain => {
                let keep = file_name(&path).starts_with(PRE_RESTORE_PREFIX);
                // a snapshot that cannot be encrypted is not left in the clear
                if !keep || rekey_snapshot(&path, None, Some(&own)).is_err() {
                    let _ = db::remove_journals(&path);
                    if fs::remove_file(&path).is_err() {
                        done.failed += 1;
                    }
                }
            }
            Header::Other => {
                if keys.legacy.is_empty() || db::open_raw(&path, Some(&own)).is_ok() {
                    continue;
                }
                let Some(old) = keys.legacy.iter().map(|l| db_key(&l.dek)).find(|k| db::open_raw(&path, Some(k)).is_ok()) else {
                    continue;
                };
                if rekey_snapshot(&path, Some(&old), Some(&own)).is_err() {
                    done.failed += 1;
                }
            }
        }
    }
    done
}

/// The reverse, for removing the password: every kept copy and snapshot that one of the keys opens goes back to
/// plain. An error (a file that could not be written) stops the removal; a file no key opens is left as it is, since
/// it was unreadable before and stays so.
fn untidy(dir: &Path, keys: &Keys) -> Result<(), String> {
    for path in files_under(&dir.join(IMPORTS_DIR)) {
        if file_name(&path).ends_with(TMP_SUFFIX) {
            let _ = fs::remove_file(&path);
            continue;
        }
        let sealed = has_magic(&path).map_err(|e| io(format!("cannot read {}: {e}", path.display())))?;
        if !sealed {
            continue;
        }
        let stored = fs::read(&path).map_err(|e| io(format!("cannot read {}: {e}", path.display())))?;
        if let Some((plain, Under::Own | Under::Legacy)) = keys.open_file(&stored) {
            write_atomic(&path, TMP_SUFFIX, &plain, false)?;
        }
    }
    let mut all = vec![keys.db()];
    all.extend(keys.legacy.iter().map(|l| db_key(&l.dek)));
    for path in snapshots(dir) {
        if db_header(&path) != Header::Other {
            continue;
        }
        if let Some(key) = all.iter().find(|k| db::open_raw(&path, Some(k)).is_ok()) {
            // best effort: a snapshot that will not convert is left as it is
            let _ = rekey_snapshot(&path, Some(key), None);
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Paths the file commands may touch: inside `<app data>/imports`, nowhere else
// ---------------------------------------------------------------------------

fn imports_root(dir: &Path) -> Result<PathBuf, String> {
    let root = dir.join(IMPORTS_DIR);
    fs::create_dir_all(&root).map_err(|e| io(format!("cannot create {}: {e}", root.display())))?;
    root.canonicalize().map_err(|e| io(format!("cannot resolve {}: {e}", root.display())))
}

fn outside(requested: &str) -> String {
    io(format!("{requested} is not inside the imports folder"))
}

/// An existing file inside the imports folder, with every link and `..` resolved before the check.
fn confined_existing(dir: &Path, requested: &str) -> Result<PathBuf, String> {
    let root = imports_root(dir)?;
    let path = Path::new(requested);
    if !path.is_absolute() {
        return Err(outside(requested));
    }
    let resolved = path.canonicalize().map_err(|e| io(format!("cannot read {requested}: {e}")))?;
    if resolved == root || !resolved.starts_with(&root) {
        return Err(outside(requested));
    }
    Ok(resolved)
}

/// A file to write inside the imports folder; its folders are made. The deepest folder that exists is resolved (links
/// and all) and must be inside; what is below it must be plain names; and the folder the file lands in is resolved and
/// checked once more after it is made.
fn confined_new(dir: &Path, requested: &str) -> Result<PathBuf, String> {
    let root = imports_root(dir)?;
    let path = Path::new(requested);
    let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
        return Err(outside(requested));
    };
    if !path.is_absolute()
        || path.components().any(|c| matches!(c, Component::ParentDir | Component::CurDir))
        || name.to_string_lossy().ends_with(TMP_SUFFIX)
    {
        return Err(outside(requested));
    }
    let mut exists = parent;
    while !exists.exists() {
        exists = exists.parent().ok_or_else(|| outside(requested))?;
    }
    let anchor = exists.canonicalize().map_err(|e| io(format!("cannot resolve {requested}: {e}")))?;
    if !anchor.starts_with(&root) {
        return Err(outside(requested));
    }
    fs::create_dir_all(parent).map_err(|e| io(format!("cannot create {}: {e}", parent.display())))?;
    let parent = parent.canonicalize().map_err(|e| io(format!("cannot resolve {requested}: {e}")))?;
    if !parent.starts_with(&root) {
        return Err(outside(requested));
    }
    let target = parent.join(name);
    // a link or a folder in the file's place is not written through
    if let Ok(meta) = fs::symlink_metadata(&target)
        && !meta.is_file()
    {
        return Err(outside(requested));
    }
    Ok(target)
}

// ---------------------------------------------------------------------------
// Touch ID and the keychain, behind a trait so the rest is tested without either
// ---------------------------------------------------------------------------

/// Why Touch ID did not say yes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum NoTouch {
    /// This computer has none, or none is set up, or it is locked out.
    Unavailable,
    /// The person (or the system) called it off, or the finger was not recognised.
    Cancelled,
}

/// The system's part of unlocking by Touch ID.
pub(crate) trait Platform: Send + Sync {
    fn touch_available(&self) -> bool;
    /// Ask for Touch ID, showing `reason`; returns when the person has answered.
    fn touch_prompt(&self, reason: &str) -> Result<(), NoTouch>;
    /// The data key kept for the vault `key_id`, if any.
    fn key_get(&self, key_id: &str) -> Result<Option<Zeroizing<Vec<u8>>>, String>;
    fn key_set(&self, key_id: &str, key: &[u8]) -> Result<(), String>;
    /// Not an error when there is none.
    fn key_delete(&self, key_id: &str) -> Result<(), String>;
}

#[cfg(target_os = "macos")]
mod system {
    use super::{NoTouch, Platform};
    use block2::RcBlock;
    use keyring::{Entry, Error};
    use objc2::runtime::Bool;
    use objc2_foundation::{NSError, NSString};
    use objc2_local_authentication::{LAContext, LAPolicy};
    use zeroize::Zeroizing;

    const SERVICE: &str = "me.isstiaung.kantha.vault";

    /// Touch ID through LocalAuthentication and the login keychain through the `keyring` crate.
    ///
    /// The keychain item is an ordinary one of the login keychain: this app asks for Touch ID before it reads the item,
    /// but the system does not ask on the item's behalf (see the top of the file).
    pub struct System;

    /// The keychain's own words, never a stored value.
    fn say(e: Error) -> String {
        match e {
            Error::NoStorageAccess(why) => format!("The Keychain could not be opened: {why}"),
            Error::PlatformFailure(why) => format!("The Keychain could not be used: {why}"),
            _ => "The Keychain could not be used".to_string(),
        }
    }

    impl Platform for System {
        fn touch_available(&self) -> bool {
            let context = unsafe { LAContext::new() };
            unsafe { context.canEvaluatePolicy_error(LAPolicy::DeviceOwnerAuthenticationWithBiometrics) }.is_ok()
        }

        fn touch_prompt(&self, reason: &str) -> Result<(), NoTouch> {
            let context = unsafe { LAContext::new() };
            let policy = LAPolicy::DeviceOwnerAuthenticationWithBiometrics;
            if unsafe { context.canEvaluatePolicy_error(policy) }.is_err() {
                return Err(NoTouch::Unavailable);
            }
            // no "Enter Password" button: the app's own password field is the other way in
            unsafe { context.setLocalizedFallbackTitle(Some(&NSString::from_str(""))) };
            let (answer, answered) = std::sync::mpsc::channel::<Result<(), isize>>();
            let reply = RcBlock::new(move |ok: Bool, error: *mut NSError| {
                let outcome = if ok.as_bool() {
                    Ok(())
                } else if error.is_null() {
                    Err(0)
                } else {
                    Err(unsafe { (*error).code() })
                };
                let _ = answer.send(outcome);
            });
            unsafe { context.evaluatePolicy_localizedReason_reply(policy, &NSString::from_str(reason), &reply) };
            match answered.recv() {
                Ok(Ok(())) => Ok(()),
                // LAError: passcode not set (-5), biometry not available (-6), not enrolled (-7), locked out (-8)
                Ok(Err(-8..=-5)) => Err(NoTouch::Unavailable),
                // failed (-1), cancelled by the person (-2), fallback (-3), by the system (-4), by the app (-9), ...
                Ok(Err(_)) | Err(_) => Err(NoTouch::Cancelled),
            }
        }

        fn key_get(&self, key_id: &str) -> Result<Option<Zeroizing<Vec<u8>>>, String> {
            match Entry::new(SERVICE, key_id).map_err(say)?.get_secret() {
                Ok(secret) => Ok(Some(Zeroizing::new(secret))),
                Err(Error::NoEntry) => Ok(None),
                Err(e) => Err(say(e)),
            }
        }

        fn key_set(&self, key_id: &str, key: &[u8]) -> Result<(), String> {
            Entry::new(SERVICE, key_id).map_err(say)?.set_secret(key).map_err(say)
        }

        fn key_delete(&self, key_id: &str) -> Result<(), String> {
            match Entry::new(SERVICE, key_id).map_err(say)?.delete_credential() {
                Ok(()) | Err(Error::NoEntry) => Ok(()),
                Err(e) => Err(say(e)),
            }
        }
    }
}

/// Every other system: no Touch ID, nothing kept.
#[cfg(not(target_os = "macos"))]
mod system {
    use super::{NoTouch, Platform};
    use zeroize::Zeroizing;

    pub struct System;

    impl Platform for System {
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
}

// ---------------------------------------------------------------------------
// The vault: state and every change of it
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct TouchId {
    pub available: bool,
    pub enabled: bool,
}

/// What `vault_status` answers.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// `none`, `locked` or `unlocked`; `elsewhere` when another copy of the app has the data open.
    pub state: &'static str,
    pub touch_id: TouchId,
    /// The id of the lock in use (what `vault.json` calls `keyId`): a backup made under the same lock carries the same
    /// one. Null when no password is set.
    pub key_id: Option<String>,
    /// Whether the app keeps saved statement passwords in a file of its own, which goes when the lock goes.
    pub passwords_file: bool,
    /// Set when what is on disk is no state the app can open (the state is then `locked`): what was found.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
}

/// What `vault_set_password` answers.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SetResult {
    /// Kept copies that were encrypted.
    pub files: usize,
    /// Kept copies and snapshots that could not be rewritten now; they read as they are and the next unlock tries again.
    pub not_yet: usize,
}

/// A backup's lock, checked against its password and waiting for the restore that brings its database. In memory
/// only: nothing is written when it is taken, and it is dropped when the restore fails or never comes.
struct Adoption {
    file: VaultFile,
    dek: Secret,
}

struct Inner {
    phase: Phase,
    adoption: Option<Adoption>,
}

/// What `vault_status` last could say without waiting: read while a long change holds the state.
#[derive(Clone)]
struct Shown {
    state: &'static str,
    problem: Option<String>,
    key_id: Option<String>,
}

/// Managed state: the lock. Its mutex is always taken before the database's (`Db::hold`), never after.
pub struct Vault {
    dir: PathBuf,
    inner: Mutex<Inner>,
    shown: Mutex<Shown>,
    platform: Box<dyn Platform>,
    cost: KdfCost,
    /// The lock that keeps other copies of the app out, held for as long as this is.
    _alone: Option<fs::File>,
    /// Tests stop a change at a named step, as a crash would.
    #[cfg(test)]
    pub(crate) crash_at: Mutex<Option<&'static str>>,
}

/// Start-up: decide the state from what is on disk in `dir` (the app data directory) and open the database if no
/// password is set. A locked or unreadable vault is not a failure to start: the database simply has no connection yet.
///
/// When another copy of the app has this data open, nothing of it is read or changed: both come back closed for good.
pub fn start(dir: &Path) -> Result<(Vault, Db), String> {
    start_alone(dir, Box::new(system::System), REAL_COST, CLOSING)
}

pub(crate) fn start_alone(dir: &Path, platform: Box<dyn Platform>, cost: KdfCost, wait: std::time::Duration) -> Result<(Vault, Db), String> {
    match be_alone(dir, wait) {
        Alone::Yes(file) => {
            let (mut vault, db) = start_with(dir, platform, cost)?;
            vault._alone = Some(file);
            Ok((vault, db))
        }
        Alone::Unknown => start_with(dir, platform, cost),
        Alone::No => started(dir, Phase::Elsewhere, platform, cost),
    }
}

/// The same with no regard to other copies.
pub(crate) fn start_with(dir: &Path, platform: Box<dyn Platform>, cost: KdfCost) -> Result<(Vault, Db), String> {
    let phase = recover(dir, platform.as_ref());
    started(dir, phase, platform, cost)
}

fn started(dir: &Path, phase: Phase, platform: Box<dyn Platform>, cost: KdfCost) -> Result<(Vault, Db), String> {
    let path = dir.join(DB_FILE_NAME);
    let database = match &phase {
        Phase::None => Db::open(path)?,
        Phase::Locked(_) | Phase::Unlocked(..) => Db::closed(path, Shut::Locked),
        Phase::Corrupt(what) => Db::closed(path, Shut::Corrupt(what.clone())),
        Phase::Elsewhere => Db::closed(path, Shut::Elsewhere),
    };
    let inner = Inner { phase, adoption: None };
    let shown = Mutex::new(shown_of(&inner));
    let vault = Vault {
        dir: dir.to_path_buf(),
        inner: Mutex::new(inner),
        shown,
        platform,
        cost,
        _alone: None,
        #[cfg(test)]
        crash_at: Mutex::new(None),
    };
    Ok((vault, database))
}

fn shown_of(inner: &Inner) -> Shown {
    match &inner.phase {
        Phase::None => Shown { state: "none", problem: None, key_id: None },
        Phase::Locked(file) => Shown { state: "locked", problem: None, key_id: Some(file.key_id.clone()) },
        Phase::Unlocked(file, _) => Shown { state: "unlocked", problem: None, key_id: Some(file.key_id.clone()) },
        Phase::Corrupt(what) => Shown { state: "locked", problem: Some(what.clone()), key_id: None },
        Phase::Elsewhere => Shown { state: "elsewhere", problem: None, key_id: None },
    }
}

/// The state lock, which also brings `vault_status` up to date when it is let go.
struct Guard<'a> {
    inner: MutexGuard<'a, Inner>,
    shown: &'a Mutex<Shown>,
}

impl Drop for Guard<'_> {
    fn drop(&mut self) {
        let now = shown_of(&self.inner);
        *self.shown.lock().unwrap_or_else(|p| p.into_inner()) = now;
    }
}

impl std::ops::Deref for Guard<'_> {
    type Target = Inner;
    fn deref(&self) -> &Inner {
        &self.inner
    }
}

impl std::ops::DerefMut for Guard<'_> {
    fn deref_mut(&mut self) -> &mut Inner {
        &mut self.inner
    }
}

impl Vault {
    fn guard(&self) -> Guard<'_> {
        Guard { inner: self.inner.lock().unwrap_or_else(|p| p.into_inner()), shown: &self.shown }
    }

    #[cfg(test)]
    fn crash(&self, at: &str) {
        if self.crash_at.lock().unwrap_or_else(|p| p.into_inner()).as_deref() == Some(at) {
            panic!("simulated crash at {at}");
        }
    }

    #[cfg(not(test))]
    #[inline(always)]
    fn crash(&self, _at: &str) {}

    /// Never fails and never waits long: while a change holds the state, the last state shown is given again.
    pub fn status(&self) -> Status {
        let shown = match self.inner.try_lock() {
            Ok(inner) => shown_of(&inner),
            Err(std::sync::TryLockError::Poisoned(p)) => shown_of(&p.into_inner()),
            Err(std::sync::TryLockError::WouldBlock) => self.shown.lock().unwrap_or_else(|p| p.into_inner()).clone(),
        };
        let available = self.platform.touch_available();
        let enabled = available
            && match (&shown.key_id, read_touch_id_mark(&self.dir)) {
                (Some(key_id), Some(mark)) => mark.key_id == *key_id,
                _ => false,
            };
        Status {
            state: shown.state,
            touch_id: TouchId { available, enabled },
            key_id: shown.key_id,
            passwords_file: self.has_passwords_file(),
            problem: shown.problem,
        }
    }

    /// Set the first password: the database is copied into an encrypted file, the copy proved, the lock written, the
    /// copy put in the database's place; then every kept copy is encrypted and plain snapshots are deleted.
    pub fn set_password(&self, db: &Db, password: &str) -> Result<SetResult, String> {
        let mut inner = self.guard();
        match &inner.phase {
            Phase::None => {}
            Phase::Corrupt(what) => return Err(corrupt(what)),
            Phase::Elsewhere => return Err(code("already_open")),
            Phase::Locked(_) | Phase::Unlocked(..) => return Err(code("already_set")),
        }
        check_strength(password)?;
        let (file, dek) = VaultFile::create(password, self.cost)?;
        let keys = Keys::of(&file, dek);
        let key = keys.db();
        let converted = with_suffix(&db.path, TMP_SUFFIX);

        let mut held = db.hold().map_err(coded)?;
        held.live().map_err(coded)?;
        held.close().map_err(coded)?;
        // Up to the swap nothing of the database is touched; whatever fails, what was written is taken back (the lock
        // first, the journal last, so that a start in between still knows what it is looking at) and the app goes on
        // as it was.
        let take_back = |held: &mut db::Held<'_>, e: String| -> String {
            let _ = remove_vault_files(&self.dir);
            let _ = fs::remove_file(&converted);
            let _ = remove_journal(&self.dir);
            match held.open(None) {
                Ok(()) => e,
                Err(again) => format!("{e}; additionally the database could not be reopened: {again}"),
            }
        };
        let prepared = (|| -> Result<(), String> {
            copy_database(&db.path, None, &converted, Some(&key))?;
            self.crash("set:copied");
            write_journal(&self.dir, &Journal::Set { key_id: file.key_id.clone() })?;
            self.crash("set:journal");
            write_vault_files(&self.dir, &file)?;
            self.crash("set:vault-written");
            Ok(())
        })();
        if let Err(e) = prepared {
            return Err(take_back(&mut held, e));
        }
        match held.swap_in(&converted, Some(key)) {
            Ok(()) => {}
            Err(failed) if !failed.swapped => return Err(take_back(&mut held, io(failed.why))),
            Err(failed) => {
                // the encrypted database is in place and proved; it only did not reopen. The password is set.
                let _ = remove_journal(&self.dir);
                held.shut(Shut::Locked);
                inner.phase = Phase::Locked(file);
                return Err(io(format!("the password is set, but the database could not be reopened: {}", failed.why)));
            }
        }
        self.crash("set:swapped");
        let _ = remove_journal(&self.dir);
        drop(held);
        self.crash("set:before-files");
        let tidied = tidy(&self.dir, &keys, Pass::First);
        inner.phase = Phase::Unlocked(file, keys);
        inner.adoption = None;
        Ok(SetResult { files: tidied.encrypted, not_yet: tidied.failed })
    }

    /// Open the data with the password. A wrong one changes nothing, in memory or on disk.
    pub fn unlock(&self, db: &Db, password: &str) -> Result<(), String> {
        let mut inner = self.guard();
        let file = match &inner.phase {
            Phase::None => return Err(code("not_set")),
            Phase::Corrupt(what) => return Err(corrupt(what)),
            Phase::Elsewhere => return Err(code("already_open")),
            // already open: the password is still checked, so the answer means the same thing
            Phase::Unlocked(file, _) => return file.unwrap_dek(password).map(|_| ()),
            Phase::Locked(file) => file.clone(),
        };
        let dek = file.unwrap_dek(password)?;
        let keys = Keys::of(&file, dek);
        // only a right password gets this far, so saying that it was right gives nothing away
        db.hold().map_err(coded)?.open(Some(keys.db())).map_err(|e| {
            corrupt(format!("the password is right, but {DB_FILE_NAME} does not open with this lock's key ({e})"))
        })?;
        inner.phase = Phase::Unlocked(file, keys);
        self.settle(&mut inner);
        Ok(())
    }

    /// After an unlock or a restore: bring kept copies and snapshots under this lock's key, and once nothing is left
    /// under a legacy key, forget the legacy keys.
    fn settle(&self, inner: &mut Inner) {
        let Phase::Unlocked(file, keys) = &mut inner.phase else { return };
        let tidied = tidy(&self.dir, keys, Pass::Later);
        if tidied.failed == 0 && !file.legacy.is_empty() {
            let mut without = file.clone();
            without.legacy.clear();
            if write_vault_files(&self.dir, &without).is_ok() {
                *file = without;
                keys.legacy.clear();
            }
        }
    }

    /// Close the database and forget the keys. Nothing to do when no password is set.
    pub fn lock(&self, db: &Db) -> Result<(), String> {
        let mut inner = self.guard();
        // a backup's lock waiting for its restore does not outlive a lock
        inner.adoption = None;
        if !matches!(inner.phase, Phase::Unlocked(..)) {
            return Ok(());
        }
        db.hold().map_err(coded)?.shut(Shut::Locked);
        if let Phase::Unlocked(file, _keys) = std::mem::replace(&mut inner.phase, Phase::None) {
            inner.phase = Phase::Locked(file);
        }
        Ok(())
    }

    /// Wrap the data key under another password. Nothing else changes: not the data key, not a file.
    pub fn change_password(&self, current: &str, next: &str) -> Result<(), String> {
        let mut inner = self.guard();
        let file = match &inner.phase {
            Phase::None => return Err(code("not_set")),
            Phase::Corrupt(what) => return Err(corrupt(what)),
            Phase::Elsewhere => return Err(code("already_open")),
            Phase::Locked(file) | Phase::Unlocked(file, _) => file.clone(),
        };
        check_strength(next)?;
        let dek = file.unwrap_dek(current)?;
        let rewrapped = file.rewrapped(&dek, next, self.cost)?;
        write_vault_files(&self.dir, &rewrapped)?;
        match &mut inner.phase {
            Phase::Locked(file) | Phase::Unlocked(file, _) => *file = rewrapped,
            _ => {}
        }
        Ok(())
    }

    /// Check the password, then store everything without one again.
    pub fn remove_password(&self, db: &Db, password: &str) -> Result<(), String> {
        let mut inner = self.guard();
        let file = match &inner.phase {
            Phase::None => return Err(code("not_set")),
            Phase::Corrupt(what) => return Err(corrupt(what)),
            Phase::Elsewhere => return Err(code("already_open")),
            Phase::Locked(file) | Phase::Unlocked(file, _) => file.clone(),
        };
        let was_open = matches!(inner.phase, Phase::Unlocked(..));
        let dek = file.unwrap_dek(password)?;
        let keys = Keys::of(&file, dek);
        let key = keys.db();
        let converted = with_suffix(&db.path, TMP_SUFFIX);

        let mut held = db.hold().map_err(coded)?;
        held.close().map_err(coded)?;
        // back to how it was: open if it was open, locked if it was locked
        let as_before = |held: &mut db::Held<'_>, e: String| -> String {
            let _ = fs::remove_file(&converted);
            let _ = remove_journal(&self.dir);
            if !was_open {
                held.shut(Shut::Locked);
                return e;
            }
            match held.open(Some(keys.db())) {
                Ok(()) => e,
                Err(again) => format!("{e}; additionally the database could not be reopened: {again}"),
            }
        };
        let there_is_a_database = db_header(&db.path) != Header::Absent;
        let prepared = (|| -> Result<(), String> {
            if there_is_a_database {
                copy_database(&db.path, Some(&key), &converted, None)?;
            }
            self.crash("remove:copied");
            // before the swap, while the keys are at hand: a crash after it must find nothing left to decrypt
            untidy(&self.dir, &keys)?;
            self.crash("remove:files");
            write_journal(&self.dir, &Journal::Remove { key_id: file.key_id.clone() })?;
            self.crash("remove:journal");
            Ok(())
        })();
        if let Err(e) = prepared {
            return Err(as_before(&mut held, e));
        }
        let swapped = if there_is_a_database {
            held.swap_in(&converted, None)
        } else {
            held.open(None).map_err(|why| db::SwapFailed { swapped: true, why })
        };
        let reopened = match swapped {
            Ok(()) => Ok(()),
            Err(failed) if !failed.swapped => return Err(as_before(&mut held, io(failed.why))),
            Err(failed) => Err(io(format!("the password is removed, but the database could not be reopened: {}", failed.why))),
        };
        self.crash("remove:swapped");
        // The plain database is in place. The saved statement passwords go first, for their key goes with the lock (the
        // next start tries again if they would not); then the lock, then the journal.
        let _ = remove_passwords(&self.dir);
        let removed = remove_vault_files(&self.dir);
        let _ = fs::remove_file(self.dir.join(TOUCH_ID_FILE));
        let _ = self.platform.key_delete(&file.key_id);
        if removed.is_ok() {
            let _ = remove_journal(&self.dir);
        }
        inner.phase = Phase::None;
        inner.adoption = None;
        // if the lock's files would not go, the journal stays and the next start finishes the removal
        reopened.and(removed)
    }

    /// The way out of a forgotten password: delete the database, every kept copy, every snapshot and the lock. Ends
    /// with no password and a new, empty database that is open.
    pub fn reset(&self, db: &Db) -> Result<(), String> {
        let mut inner = self.guard();
        if matches!(inner.phase, Phase::Elsewhere) {
            return Err(code("already_open"));
        }
        inner.adoption = None;
        let mut held = db.hold().map_err(coded)?;
        // the journal first: if it cannot be written nothing has changed, and once it is written the delete will be
        // finished, now or by the next start
        write_journal(&self.dir, &Journal::Reset)?;
        held.shut(Shut::Corrupt("all data is being deleted".into()));
        self.crash("reset:journal");
        if let Err(e) = wipe(&self.dir, self.platform.as_ref()) {
            // the journal is still there: the next start finishes the delete
            inner.phase = Phase::Corrupt(format!("a delete of all data could not be finished ({e}); start the app again"));
            return Err(e);
        }
        inner.phase = Phase::None;
        held.open(None).map_err(coded)
    }

    /// Turn unlocking with Touch ID on (asks for Touch ID once, then keeps the data key in the keychain) or off.
    pub fn touch_id_set(&self, enabled: bool, reason: &str) -> Result<(), String> {
        let inner = self.guard();
        let (file, keys) = match &inner.phase {
            Phase::None => return Err(code("not_set")),
            Phase::Corrupt(what) => return Err(corrupt(what)),
            Phase::Elsewhere => return Err(code("already_open")),
            Phase::Locked(_) => return Err(code("locked")),
            Phase::Unlocked(file, keys) => (file, keys),
        };
        let mark = self.dir.join(TOUCH_ID_FILE);
        if !enabled {
            remove(&mark)?;
            return self.platform.key_delete(&file.key_id).map_err(io);
        }
        if !self.platform.touch_available() {
            return Err(code("touch_id_unavailable"));
        }
        self.platform.touch_prompt(reason).map_err(no_touch)?;
        self.platform.key_set(&file.key_id, keys.dek.as_slice()).map_err(io)?;
        let text = serde_json::to_string(&TouchIdMark { key_id: file.key_id.clone(), check: keys.check() })
            .map_err(|_| io("cannot write the Touch ID setting"))?;
        write_atomic(&mark, ".tmp", text.as_bytes(), true)
    }

    /// Ask for Touch ID and open the data with the key the keychain holds. A key that is not this lock's (or does not
    /// open the database) is deleted and Touch ID turned off: `vault:touch_id_stale`.
    pub fn unlock_touch_id(&self, db: &Db, reason: &str) -> Result<(), String> {
        let mut inner = self.guard();
        let file = match &inner.phase {
            Phase::None => return Err(code("not_set")),
            Phase::Corrupt(what) => return Err(corrupt(what)),
            Phase::Elsewhere => return Err(code("already_open")),
            Phase::Unlocked(..) => return Ok(()),
            Phase::Locked(file) => file.clone(),
        };
        let mark = read_touch_id_mark(&self.dir).filter(|mark| mark.key_id == file.key_id);
        let (Some(mark), true) = (mark, self.platform.touch_available()) else {
            return Err(code("touch_id_unavailable"));
        };
        self.platform.touch_prompt(reason).map_err(no_touch)?;
        let stale = || {
            let _ = self.platform.key_delete(&file.key_id);
            let _ = fs::remove_file(self.dir.join(TOUCH_ID_FILE));
            code("touch_id_stale")
        };
        let kept = self.platform.key_get(&file.key_id).map_err(io)?;
        let Some(dek) = kept.and_then(|k| <[u8; 32]>::try_from(k.as_slice()).ok()).map(Zeroizing::new) else {
            return Err(stale());
        };
        let keys = Keys::of(&file, dek);
        if keys.check() != mark.check {
            return Err(stale());
        }
        if db.hold().map_err(coded)?.open(Some(keys.db())).is_err() {
            return Err(stale());
        }
        inner.phase = Phase::Unlocked(file, keys);
        self.settle(&mut inner);
        Ok(())
    }

    /// A kept copy as it was imported: decrypted when it is stored encrypted, as it is otherwise.
    pub fn read_file(&self, requested: &str) -> Result<Vec<u8>, String> {
        let inner = self.guard();
        let keys = match &inner.phase {
            Phase::Locked(_) => return Err(code("locked")),
            Phase::Corrupt(what) => return Err(corrupt(what)),
            Phase::Elsewhere => return Err(code("already_open")),
            Phase::None => None,
            Phase::Unlocked(_, keys) => Some(keys),
        };
        let path = confined_existing(&self.dir, requested)?;
        let stored = fs::read(&path).map_err(|e| io(format!("cannot read {requested}: {e}")))?;
        let Some(keys) = keys else { return Ok(stored) };
        let opened = match keys.open_file(&stored) {
            None => return Err(corrupt(format!("{} is encrypted, and not with this lock's key", file_name(&path)))),
            Some((Cow::Owned(plain), _)) => Some(plain),
            Some((Cow::Borrowed(_), _)) => None,
        };
        Ok(opened.unwrap_or(stored))
    }

    /// Keep a statement copy: encrypted when a password is set, as it is otherwise. Bytes that are already a kept
    /// copy under this lock's key (a restore putting back what a backup holds) are stored as they are, not encrypted twice.
    pub fn write_file(&self, requested: &str, bytes: &[u8]) -> Result<(), String> {
        let inner = self.guard();
        let keys = match &inner.phase {
            Phase::Locked(_) => return Err(code("locked")),
            Phase::Corrupt(what) => return Err(corrupt(what)),
            Phase::Elsewhere => return Err(code("already_open")),
            Phase::None => None,
            Phase::Unlocked(_, keys) => Some(keys),
        };
        let path = confined_new(&self.dir, requested)?;
        match keys {
            None => write_atomic(&path, TMP_SUFFIX, bytes, false),
            Some(keys) if matches!(keys.open_file(bytes), Some((_, Under::Own))) => write_atomic(&path, TMP_SUFFIX, bytes, false),
            Some(keys) => write_atomic(&path, TMP_SUFFIX, &keys.seal_file(bytes)?, false),
        }
    }

    /// Whether another copy of the app has the data open, so that this one can do nothing.
    pub(crate) fn is_second_copy(&self) -> bool {
        matches!(self.guard().phase, Phase::Elsewhere)
    }

    /// Whether there is a file of saved statement passwords. Asks for no key and waits for nothing.
    pub(crate) fn has_passwords_file(&self) -> bool {
        self.dir.join(PASSWORDS_FILE).exists()
    }

    /// What the file of saved statement passwords holds.
    pub(crate) fn passwords_read(&self) -> SavedFile {
        self.passwords_of(&self.guard())
    }

    fn passwords_of(&self, inner: &Inner) -> SavedFile {
        let keys = match &inner.phase {
            Phase::None => return SavedFile::NoLock,
            Phase::Locked(_) | Phase::Corrupt(_) | Phase::Elsewhere => return SavedFile::Locked,
            Phase::Unlocked(_, keys) => keys,
        };
        let stored = match fs::read(self.dir.join(PASSWORDS_FILE)) {
            Ok(stored) => stored,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return SavedFile::Absent,
            Err(_) => return SavedFile::Unopened,
        };
        let start = PASSWORDS_MAGIC.len() + NONCE_LEN;
        if stored.len() < start || !stored.starts_with(PASSWORDS_MAGIC) {
            return SavedFile::Unopened;
        }
        unseal(&passwords_key(keys), &stored[PASSWORDS_MAGIC.len()..start], PASSWORDS_AAD, &stored[start..])
            .and_then(|plain| std::str::from_utf8(&plain).ok().map(|text| Zeroizing::new(text.to_owned())))
            .map_or(SavedFile::Unopened, SavedFile::Open)
    }

    /// Put `text` in the file of saved statement passwords, in place of what it held; None removes the file. One that is
    /// there and cannot be opened is neither written over nor removed.
    pub(crate) fn passwords_write(&self, text: Option<&str>) -> Result<(), NotSaved> {
        let inner = self.guard();
        match self.passwords_of(&inner) {
            SavedFile::NoLock => return Err(NotSaved::NoLock),
            SavedFile::Locked => return Err(NotSaved::Locked),
            SavedFile::Unopened => return Err(NotSaved::Unopened),
            SavedFile::Absent | SavedFile::Open(_) => {}
        }
        let (Some(text), Phase::Unlocked(_, keys)) = (text, &inner.phase) else {
            return remove_passwords(&self.dir).map_err(|_| NotSaved::Disk);
        };
        let (nonce, ct) = seal(&passwords_key(keys), PASSWORDS_AAD, text.as_bytes()).map_err(|_| NotSaved::Disk)?;
        let stored = [PASSWORDS_MAGIC.as_slice(), &nonce, &ct].concat();
        let path = self.dir.join(PASSWORDS_FILE);
        // a half left by an earlier write would keep whatever permissions it has
        remove(&with_suffix(&path, ".tmp")).map_err(|_| NotSaved::Disk)?;
        write_atomic(&path, ".tmp", &stored, true).map_err(|_| NotSaved::Disk)
    }

    /// The person chose to forget saved statement passwords that cannot be opened. A file that does open stays.
    pub(crate) fn passwords_forget_unopened(&self) -> Result<(), NotSaved> {
        let inner = self.guard();
        match self.passwords_of(&inner) {
            SavedFile::Locked => Err(NotSaved::Locked),
            SavedFile::Unopened => remove_passwords(&self.dir).map_err(|_| NotSaved::Disk),
            SavedFile::NoLock | SavedFile::Absent | SavedFile::Open(_) => Ok(()),
        }
    }

    /// A plain SQLite copy of the database at `dest`, proved against the database, for "Export an unlocked copy".
    pub fn export_plain(&self, db: &Db, dest: &Path) -> Result<(), String> {
        let inner = self.guard();
        match &inner.phase {
            Phase::Locked(_) => Err(code("locked")),
            Phase::Corrupt(what) => Err(corrupt(what)),
            Phase::Elsewhere => Err(code("already_open")),
            Phase::None => db.backup(dest).map_err(coded),
            Phase::Unlocked(_, keys) => {
                // held, so nothing is written to the database while the copy is made and compared
                let held = db.hold().map_err(coded)?;
                held.live().map_err(coded)?;
                if let Some(parent) = dest.parent() {
                    fs::create_dir_all(parent).map_err(|e| io(format!("cannot create {}: {e}", parent.display())))?;
                }
                copy_database(&db.path, Some(&keys.db()), dest, None)
            }
        }
    }

    /// For a restore: check `password` against a backup's `vault.json` and keep that lock ready, in memory. Nothing
    /// on disk changes here; the `restore` that follows brings this lock with the backup's database, and whether it
    /// succeeds or fails the lock kept here is used up.
    pub fn adopt(&self, vault_text: &str, password: &str) -> Result<(), String> {
        let mut inner = self.guard();
        // one at a time: an earlier one that never got its restore is forgotten, whatever happens to this one
        inner.adoption = None;
        match &inner.phase {
            Phase::Locked(_) => return Err(code("locked")),
            Phase::Corrupt(what) => return Err(corrupt(what)),
            Phase::Elsewhere => return Err(code("already_open")),
            Phase::None | Phase::Unlocked(..) => {}
        }
        if vault_text.len() > MAX_VAULT_TEXT {
            return Err(corrupt("this backup's vault.json cannot be read"));
        }
        let file = match VaultFile::parse(vault_text) {
            Ok(file) => file,
            Err(Unreadable::Damaged) => return Err(corrupt("this backup's vault.json cannot be read")),
            Err(Unreadable::Version(v)) => {
                return Err(corrupt(format!("this backup's vault.json is of version {v}, which this build of the app does not know")));
            }
        };
        let dek = file.unwrap_dek(password)?;
        inner.adoption = Some(Adoption { file, dek });
        Ok(())
    }

    /// Replace the database with the one at `src`, by what `src` is and what the state is:
    ///
    /// * a file the live key opens (a plain file while no password is set, one encrypted with this lock's key while
    ///   one is): it goes in as it is;
    /// * a plain file while a password is set: it is encrypted with this lock's key first (a proved copy), so the app
    ///   stays locked with the current password;
    /// * a file encrypted with another key: only after `adopt` was given the password of the lock it belongs to; the
    ///   database goes in and, once it is in, that lock becomes the app's (its password is now the app's password,
    ///   Touch ID is off) and the snapshots in `backups/` are encrypted again under it.
    ///
    /// Whatever happens, a lock taken by `adopt` is used up. While locked: `vault:locked`.
    pub fn restore(&self, db: &Db, src: &Path) -> Result<(), String> {
        let mut inner = self.guard();
        let adoption = inner.adoption.take();
        let own = match &inner.phase {
            Phase::Locked(_) => return Err(code("locked")),
            Phase::Corrupt(what) => return Err(corrupt(what)),
            Phase::Elsewhere => return Err(code("already_open")),
            Phase::None => None,
            Phase::Unlocked(_, keys) => Some(keys.db()),
        };
        match (db_header(src), own) {
            (Header::Absent, _) => db::validate_sqlite_file(src),
            (Header::Plain, None) => db.restore(src),
            (Header::Plain, Some(key)) => self.restore_plain_under(db, src, key),
            (Header::Other, Some(key)) if db::open_raw(src, Some(&key)).is_ok() => db.restore(src),
            (Header::Other, _) => {
                let Some(adoption) = adoption else {
                    return Err(format!(
                        "{} is not a SQLite database that can be opened: it is locked with a password that has not been given, or it is not a database",
                        src.display()
                    ));
                };
                self.restore_adopting(&mut inner, adoption, db, src)?;
                self.settle(&mut inner);
                Ok(())
            }
        }
    }

    /// A plain backup while a password is set: an encrypted, proved copy of it is what goes in.
    fn restore_plain_under(&self, db: &Db, src: &Path, key: DbKey) -> Result<(), String> {
        let staged = with_suffix(&db.path, RESTORE_SUFFIX);
        copy_database(src, None, &staged, Some(&key))?;
        // opening the backup's file may have left an empty log beside it
        let _ = db::remove_journals(src);
        let mut held = db.hold()?;
        held.live()?;
        match held.swap_in(&staged, Some(key.clone())) {
            Ok(()) => Ok(()),
            Err(failed) if failed.swapped => {
                Err(db::swapped(&failed.why))
            }
            Err(failed) => {
                let _ = fs::remove_file(&staged);
                match held.open(Some(key)) {
                    Ok(()) => Err(failed.why),
                    Err(e) => Err(format!("{}; additionally the database could not be reopened: {e}", failed.why)),
                }
            }
        }
    }

    /// A backup locked with another password: its database goes in and its lock becomes the app's (cases 6 and 7 at
    /// the top of the file). The live `vault.json` is written only after the swap has succeeded.
    fn restore_adopting(&self, inner: &mut Inner, adoption: Adoption, db: &Db, src: &Path) -> Result<(), String> {
        let mut file = adoption.file.clone();
        let key = db_key(&adoption.dek);
        // the backup's database must open with the backup's key, every page of it, before anything is touched
        db::check_database(src, Some(&key))
            .map_err(|e| format!("this backup's database does not open with the password given for it ({e})"))?;
        // What the lock in use until now can open goes along, wrapped under the new key: the pre-restore snapshot (and
        // any kept copy still there) is under it, and is encrypted again after the swap.
        let (old_key, old_key_id) = match &inner.phase {
            Phase::Unlocked(old_file, old_keys) => {
                if old_keys.dek.as_slice() != adoption.dek.as_slice() {
                    file.add_legacy(&adoption.dek, &old_file.key_id, &old_keys.dek)?;
                    for legacy in &old_keys.legacy {
                        file.add_legacy(&adoption.dek, &legacy.key_id, &legacy.dek)?;
                    }
                }
                (Some(old_keys.db()), Some(old_file.key_id.clone()))
            }
            _ => (None, None),
        };
        let new_keys = Keys::of(&file, adoption.dek.clone());

        let staged = with_suffix(&db.path, RESTORE_SUFFIX);
        let back_out = |e: String| -> String {
            let _ = fs::remove_file(&staged);
            let _ = remove_journal(&self.dir);
            e
        };
        db::copy_synced(src, &staged).map_err(back_out)?;
        let mark = db_mark(&staged).ok_or_else(|| back_out(format!("cannot read {}", staged.display())))?;
        // the same first bytes as the database in place would leave a start unable to tell the two apart
        if db_mark(&db.path).as_deref() == Some(mark.as_str()) {
            return Err(back_out("this backup's database cannot be told from the one in place".to_string()));
        }
        write_journal(&self.dir, &Journal::Adopt { vault: file.clone(), db_mark: mark }).map_err(back_out)?;
        self.crash("adopt:journal");
        let mut held = db.hold().map_err(back_out)?;
        let reopened = match held.swap_in(&staged, Some(key)) {
            Ok(()) => Ok(()),
            Err(failed) if !failed.swapped => {
                let e = match held.open(old_key) {
                    Ok(()) => failed.why,
                    Err(again) => format!("{}; additionally the database could not be reopened: {again}", failed.why),
                };
                return Err(back_out(e));
            }
            Err(failed) => Err(db::swapped(&failed.why)),
        };
        self.crash("adopt:swapped");
        // The backup's database is in place: its lock is the app's from here on. If writing vault.json fails the
        // journal stays, and the next start writes it.
        let written = write_vault_files(&self.dir, &file);
        if let Some(old) = &old_key_id {
            let _ = self.platform.key_delete(old);
        }
        let _ = self.platform.key_delete(&file.key_id);
        let _ = fs::remove_file(self.dir.join(TOUCH_ID_FILE));
        if written.is_ok() {
            let _ = remove_journal(&self.dir);
        }
        self.crash("adopt:installed");
        if reopened.is_err() {
            held.shut(Shut::Locked);
            inner.phase = Phase::Locked(file);
        } else {
            inner.phase = Phase::Unlocked(file, new_keys);
        }
        reopened.and(written.map_err(|e| db::swapped(&e.to_string())))
    }
}

fn no_touch(why: NoTouch) -> String {
    match why {
        NoTouch::Unavailable => code("touch_id_unavailable"),
        NoTouch::Cancelled => code("touch_id_cancelled"),
    }
}

// ---------------------------------------------------------------------------
// Tauri commands (invoked from src/platform/vault.ts)
// ---------------------------------------------------------------------------

/// What Touch ID shows after the app's name ("... is trying to ..."), unless the screen gives its own words.
const DEFAULT_REASON: &str = "open your data";

fn reason_or_default(reason: Option<String>) -> String {
    match reason {
        Some(text) if !text.trim().is_empty() && text.chars().count() <= 200 => text,
        _ => DEFAULT_REASON.to_string(),
    }
}

#[tauri::command]
pub async fn vault_status(lock: State<'_, Vault>) -> Result<Status, String> {
    Ok(lock.status())
}

/// Closes this copy of the app, when another has the data open. The copy that has it is never closed this way.
#[tauri::command]
pub async fn vault_close_second_copy(app: tauri::AppHandle, lock: State<'_, Vault>) -> Result<(), String> {
    if lock.is_second_copy() {
        app.exit(0);
    }
    Ok(())
}

#[tauri::command]
pub async fn vault_set_password(
    lock: State<'_, Vault>,
    db: State<'_, Db>,
    password: Zeroizing<String>,
) -> Result<SetResult, String> {
    lock.set_password(&db, &password)
}

#[tauri::command]
pub async fn vault_unlock(lock: State<'_, Vault>, db: State<'_, Db>, password: Zeroizing<String>) -> Result<(), String> {
    lock.unlock(&db, &password)
}

#[tauri::command]
pub async fn vault_unlock_touch_id(lock: State<'_, Vault>, db: State<'_, Db>, reason: Option<String>) -> Result<(), String> {
    lock.unlock_touch_id(&db, &reason_or_default(reason))
}

#[tauri::command]
pub async fn vault_lock(lock: State<'_, Vault>, db: State<'_, Db>) -> Result<(), String> {
    lock.lock(&db)
}

#[tauri::command]
pub async fn vault_change_password(
    lock: State<'_, Vault>,
    current: Zeroizing<String>,
    next: Zeroizing<String>,
) -> Result<(), String> {
    lock.change_password(&current, &next)
}

#[tauri::command]
pub async fn vault_remove_password(
    lock: State<'_, Vault>,
    db: State<'_, Db>,
    password: Zeroizing<String>,
) -> Result<(), String> {
    lock.remove_password(&db, &password)
}

#[tauri::command]
pub async fn vault_touch_id_set(lock: State<'_, Vault>, enabled: bool, reason: Option<String>) -> Result<(), String> {
    lock.touch_id_set(enabled, &reason_or_default(reason))
}

/// The bytes of a kept copy, as a raw response (an `ArrayBuffer` on the other side).
#[tauri::command]
pub async fn vault_read_file(lock: State<'_, Vault>, path: String) -> Result<tauri::ipc::Response, String> {
    lock.read_file(&path).map(tauri::ipc::Response::new)
}

/// Takes the call either way it can be made: `{ path, bytes }` as ordinary arguments (`bytes` a list of numbers, which
/// is what a `Uint8Array` inside the arguments becomes), or the bytes as the raw body with the path, percent-encoded,
/// in a `path` header, which costs far less for a large file.
#[tauri::command]
pub async fn vault_write_file(lock: State<'_, Vault>, request: tauri::ipc::Request<'_>) -> Result<(), String> {
    #[derive(Deserialize)]
    struct Args {
        path: String,
        bytes: Vec<u8>,
    }
    match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => {
            let header = request
                .headers()
                .get("path")
                .ok_or_else(|| io("no path was given for the file to write"))?;
            let path = percent_encoding::percent_decode(header.as_bytes())
                .decode_utf8()
                .map_err(|_| io("the path of the file to write is not text"))?;
            lock.write_file(&path, bytes)
        }
        tauri::ipc::InvokeBody::Json(value) => {
            let args = Args::deserialize(value).map_err(|_| io("the file to write needs a path and its bytes"))?;
            lock.write_file(&args.path, &args.bytes)
        }
    }
}

#[tauri::command]
pub async fn vault_export_plain(
    app: tauri::AppHandle,
    lock: State<'_, Vault>,
    db: State<'_, Db>,
    dest: String,
) -> Result<(), String> {
    let dest = db::confined_to_backups(&app, &dest).map_err(io)?;
    lock.export_plain(&db, &dest)
}

/// `vault`: the text of a backup's `vault.json`.
#[tauri::command]
pub async fn vault_adopt(lock: State<'_, Vault>, vault: String, password: Zeroizing<String>) -> Result<(), String> {
    lock.adopt(&vault, &password)
}

#[tauri::command]
pub async fn vault_reset(lock: State<'_, Vault>, db: State<'_, Db>) -> Result<(), String> {
    lock.reset(&db)
}

#[cfg(test)]
#[path = "vault_tests.rs"]
mod tests;
