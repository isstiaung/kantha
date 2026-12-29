//! Tests of the app lock. Every one works in a directory of its own under the system's temp folder, with a made-up
//! database, a stand-in for Touch ID and the keychain, and (but for one test) a light Argon2 cost so they run fast.

use super::*;
use serde_json::{Value as Json, json};
use std::collections::BTreeMap;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

const LIGHT: KdfCost = KdfCost { m: 64, t: 1, p: 1 };
const PASSWORD: &str = "correct horse battery";
const OTHER: &str = "another password 42";

/// Per-test scratch directory under the OS temp dir, removed on drop.
struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> Self {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).expect("clock").as_nanos();
        let dir = std::env::temp_dir().join(format!("kantha-vault-test-{tag}-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }

    fn path(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// Touch ID and the keychain, made up: says yes or no as told, keeps keys in memory.
struct Fake {
    available: AtomicBool,
    answer: Mutex<Result<(), NoTouch>>,
    prompts: AtomicUsize,
    keys: Mutex<BTreeMap<String, Vec<u8>>>,
}

impl Fake {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            available: AtomicBool::new(true),
            answer: Mutex::new(Ok(())),
            prompts: AtomicUsize::new(0),
            keys: Mutex::new(BTreeMap::new()),
        })
    }
}

struct Shared(Arc<Fake>);

impl Platform for Shared {
    fn touch_available(&self) -> bool {
        self.0.available.load(Ordering::SeqCst)
    }
    fn touch_prompt(&self, _reason: &str) -> Result<(), NoTouch> {
        self.0.prompts.fetch_add(1, Ordering::SeqCst);
        *self.0.answer.lock().unwrap()
    }
    fn key_get(&self, key_id: &str) -> Result<Option<Zeroizing<Vec<u8>>>, String> {
        Ok(self.0.keys.lock().unwrap().get(key_id).cloned().map(Zeroizing::new))
    }
    fn key_set(&self, key_id: &str, key: &[u8]) -> Result<(), String> {
        self.0.keys.lock().unwrap().insert(key_id.to_string(), key.to_vec());
        Ok(())
    }
    fn key_delete(&self, key_id: &str) -> Result<(), String> {
        self.0.keys.lock().unwrap().remove(key_id);
        Ok(())
    }
}

/// The app started on `dir`, as `lib.rs` starts it.
fn app_with(dir: &Path, fake: &Arc<Fake>) -> (Vault, Db) {
    start_with(dir, Box::new(Shared(fake.clone())), LIGHT).expect("start")
}

fn app(dir: &Path) -> (Vault, Db) {
    app_with(dir, &Fake::new())
}

/// A database with everything a copy could get wrong: gaps in row numbers (with and without an index), a table
/// without row numbers, an autoincrement counter ahead of its rows, a view, an index, a trigger, a cascade, a blob, a
/// real, a null, a quote in a name, a column named `rowid`, and a `user_version`.
fn seed(db: &Db) {
    for sql in [
        "CREATE TABLE accounts (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, balance REAL, blob BLOB)",
        "CREATE TABLE notes (body TEXT)",
        "CREATE TABLE pairs (a TEXT, b TEXT, v INTEGER, PRIMARY KEY (a, b)) WITHOUT ROWID",
        "CREATE TABLE counted (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)",
        "CREATE TABLE children (parent TEXT REFERENCES accounts(id) ON DELETE CASCADE, v TEXT)",
        "CREATE TABLE \"odd \"\"name\" (rowid TEXT, v TEXT)",
        "CREATE TABLE log (what TEXT)",
        "CREATE INDEX accounts_name ON accounts (name)",
        "CREATE VIEW rich AS SELECT id FROM accounts WHERE balance > 100",
        "CREATE TRIGGER accounts_log AFTER INSERT ON accounts BEGIN INSERT INTO log VALUES ('account ' || new.id); END",
        "INSERT INTO accounts VALUES ('a', 'Savings', 1234.5, X'00FF10'), ('b', 'Gone', NULL, NULL), ('c', 'Card', -20.25, NULL)",
        "DELETE FROM accounts WHERE id = 'b'",
        "INSERT INTO accounts VALUES ('d', 'Deposit', 300000, NULL)",
        "INSERT INTO notes VALUES ('first'), ('second'), ('third'), ('fourth')",
        "DELETE FROM notes WHERE body IN ('first', 'third')",
        "INSERT INTO notes VALUES ('fifth')",
        "INSERT INTO pairs VALUES ('x', 'y', 1), ('x', 'z', 2)",
        "INSERT INTO counted (v) VALUES ('one'), ('two'), ('three')",
        "DELETE FROM counted WHERE v <> 'one'",
        "INSERT INTO children VALUES ('a', 'kid 1'), ('c', 'kid 2'), ('a', 'kid 3')",
        "DELETE FROM children WHERE v = 'kid 1'",
        "INSERT INTO \"odd \"\"name\" VALUES ('not a number', 'v1'), ('x', 'v2')",
        "DELETE FROM \"odd \"\"name\" WHERE v = 'v1'",
        "PRAGMA user_version = 7",
    ] {
        db.execute(sql, &[]).unwrap_or_else(|e| panic!("{sql}: {e}"));
    }
}

/// What the app would read back, row numbers included.
fn contents(db: &Db) -> Vec<Vec<Vec<Json>>> {
    [
        "SELECT rowid, * FROM accounts ORDER BY rowid",
        "SELECT rowid, * FROM notes ORDER BY rowid",
        "SELECT * FROM pairs ORDER BY a, b",
        "SELECT rowid, * FROM counted ORDER BY rowid",
        "SELECT rowid, * FROM children ORDER BY rowid",
        "SELECT _rowid_, * FROM \"odd \"\"name\" ORDER BY _rowid_",
        "SELECT * FROM log ORDER BY rowid",
        "SELECT * FROM rich ORDER BY id",
        "SELECT seq FROM sqlite_sequence WHERE name = 'counted'",
        "SELECT type, name, sql FROM sqlite_master ORDER BY type, name",
        "PRAGMA user_version",
    ]
    .iter()
    .map(|sql| db.query(sql, &[]).unwrap_or_else(|e| panic!("{sql}: {e}")))
    .collect()
}

fn print(db: &Db) -> Fingerprint {
    let held = db.hold().expect("hold");
    fingerprint(held.live().expect("open"), "main").expect("fingerprint")
}

fn head(path: &Path) -> Vec<u8> {
    let bytes = fs::read(path).expect("read");
    bytes[..16.min(bytes.len())].to_vec()
}

fn is_plain_db(path: &Path) -> bool {
    head(path) == b"SQLite format 3\0"
}

/// Every file under `dir` with its bytes: to prove that something changed nothing. Names are written with `/` on every system.
/// Windows does not let a file be read while an open copy of the app holds a lock on it; that it is held is what is noted then.
fn tree(dir: &Path) -> BTreeMap<String, Vec<u8>> {
    let bytes = |p: &Path| match fs::read(p) {
        Err(e) if cfg!(windows) && e.raw_os_error() == Some(33) => b"held by an open copy".to_vec(),
        read => read.unwrap_or_else(|e| panic!("{}: {e}", p.display())),
    };
    let name = |p: &Path| p.strip_prefix(dir).unwrap().iter().map(|part| part.to_string_lossy()).collect::<Vec<_>>().join("/");
    files_under(dir).iter().map(|p| (name(p), bytes(p))).collect()
}

fn names(dir: &Path) -> Vec<String> {
    tree(dir).into_keys().collect()
}

fn s(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// Run `f` with the lock told to stop at `at`, as a crash there would; the app objects are then dropped by the caller.
fn crash_at(vault: &Vault, at: &'static str, f: impl FnOnce()) {
    *vault.crash_at.lock().unwrap() = Some(at);
    let outcome = catch_unwind(AssertUnwindSafe(f));
    assert!(outcome.is_err(), "the change was meant to stop at {at}");
}

fn with_keys<T>(vault: &Vault, f: impl FnOnce(&VaultFile, &Keys) -> T) -> T {
    let inner = vault.guard();
    match &inner.phase {
        Phase::Unlocked(file, keys) => f(file, keys),
        _ => panic!("not unlocked"),
    }
}

/// An app with data, three kept copies and two plain snapshots, no password yet.
fn stocked(tag: &str) -> (TempDir, Arc<Fake>, Vault, Db) {
    let tmp = TempDir::new(tag);
    let fake = Fake::new();
    let (vault, db) = app_with(&tmp.0, &fake);
    seed(&db);
    vault.write_file(&s(&tmp.path("imports/2024/hdfc.pdf")), b"%PDF-1.7 hdfc statement").unwrap();
    vault.write_file(&s(&tmp.path("imports/2024/deep/er/axis.csv")), b"date,amount\n2024-01-01,10\n").unwrap();
    vault.write_file(&s(&tmp.path("imports/empty.txt")), b"").unwrap();
    db.backup(&tmp.path("backups/pre-restore-1.sqlite")).unwrap();
    db.backup(&tmp.path("backups/tmp-2.sqlite")).unwrap();
    (tmp, fake, vault, db)
}

// ---------------------------------------------------------------------------
// SQLCipher itself
// ---------------------------------------------------------------------------

#[test]
fn a_file_to_write_comes_as_raw_bytes_or_as_a_list_of_numbers() {
    use tauri::ipc::InvokeBody;
    let path = Some(&b"/data/imports/a%20b%2F%E0%AE%86.pdf"[..]);
    let raw = InvokeBody::Raw(vec![0, 7, 255]);
    let listed = InvokeBody::Json(serde_json::json!([0, 7, 255]));
    for body in [&raw, &listed] {
        let (at, bytes) = file_to_write(path, body).unwrap();
        assert_eq!((at.as_ref(), bytes.as_ref()), ("/data/imports/a b/\u{0B86}.pdf", &[0u8, 7, 255][..]));
    }
    assert!(file_to_write(None, &raw).is_err());
    assert!(file_to_write(Some(b"%FF"), &raw).is_err());
    assert!(file_to_write(path, &InvokeBody::Json(serde_json::json!([256]))).is_err());
    assert!(file_to_write(path, &InvokeBody::Json(serde_json::json!({ "bytes": [1] }))).is_err());
}

#[test]
fn an_encrypted_database_does_not_look_like_one_and_needs_its_key() {
    let tmp = TempDir::new("sqlcipher");
    let path = tmp.path("enc.sqlite");
    let key = db_key(&Zeroizing::new([7u8; 32]));
    {
        let conn = db::open_raw(&path, Some(&key)).unwrap();
        conn.execute_batch("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('secret words');").unwrap();
    }
    assert_ne!(head(&path), b"SQLite format 3\0");
    let whole = fs::read(&path).unwrap();
    assert!(!whole.windows(12).any(|w| w == b"secret words"), "the text is not on disk in the clear");
    assert!(db::open_raw(&path, None).is_err(), "no key");
    assert!(db::open_raw(&path, Some(&db_key(&Zeroizing::new([8u8; 32])))).is_err(), "wrong key");
    let conn = db::open_raw(&path, Some(&key)).unwrap();
    let v: String = conn.query_row("SELECT v FROM t", [], |r| r.get(0)).unwrap();
    assert_eq!(v, "secret words");
    // and a database opened with a key is refused by the plain start-up path
    assert_eq!(db_header(&path), Header::Other);
}

#[test]
fn a_key_is_never_printed() {
    let key = db_key(&Zeroizing::new([0xabu8; 32]));
    let literal = key.literal();
    assert_eq!(literal.len(), 67);
    assert_eq!(format!("{key:?}"), "DbKey(..)");
    // the error of opening with a wrong key names the file and SQLite's words, not the key
    let tmp = TempDir::new("keyprint");
    let path = tmp.path("enc.sqlite");
    drop(db::open_raw(&path, Some(&db_key(&Zeroizing::new([1u8; 32])))).unwrap().execute_batch("CREATE TABLE t (v)"));
    let err = db::open_raw(&path, Some(&key)).unwrap_err();
    assert!(!err.contains(&literal[2..66]), "{err}");
    assert!(!err.contains("PRAGMA"), "{err}");
}

// ---------------------------------------------------------------------------
// Copying a database and proving the copy
// ---------------------------------------------------------------------------

#[test]
fn a_copy_keeps_every_row_number_both_ways() {
    let tmp = TempDir::new("copy");
    let (_vault, db) = app(&tmp.0);
    seed(&db);
    let before = print(&db);
    assert_eq!(before.tables["notes"].rows, 3);
    drop(db);

    let key = db_key(&Zeroizing::new([3u8; 32]));
    let plain = tmp.path(DB_FILE_NAME);
    let enc = tmp.path("enc.sqlite");
    copy_database(&plain, None, &enc, Some(&key)).unwrap();
    assert!(!is_plain_db(&enc));
    let conn = db::open_raw(&enc, Some(&key)).unwrap();
    assert_eq!(fingerprint(&conn, "main").unwrap(), before);
    // the table with no index is the one `sqlcipher_export` numbers afresh: its numbers were put back
    let numbers: Vec<i64> =
        conn.prepare("SELECT rowid FROM notes ORDER BY rowid").unwrap().query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
    assert_eq!(numbers, vec![2, 4, 5]);
    drop(conn);

    let back = tmp.path("back.sqlite");
    copy_database(&enc, Some(&key), &back, None).unwrap();
    assert!(is_plain_db(&back));
    assert_eq!(fingerprint(&db::open_raw(&back, None).unwrap(), "main").unwrap(), before);
    // the source was only read
    assert_eq!(fingerprint(&db::open_raw(&plain, None).unwrap(), "main").unwrap(), before);
}

#[test]
fn a_fingerprint_tells_a_changed_value_a_missing_row_and_a_moved_row_number() {
    let tmp = TempDir::new("print");
    let (_vault, db) = app(&tmp.0);
    seed(&db);
    let before = print(&db);
    db.execute("UPDATE accounts SET balance = 1234.6 WHERE id = 'a'", &[]).unwrap();
    assert_eq!(difference(&before, &print(&db)).unwrap(), "table accounts does not hold the same rows");
    db.execute("UPDATE accounts SET balance = 1234.5 WHERE id = 'a'", &[]).unwrap();
    assert_eq!(difference(&before, &print(&db)), None);
    db.execute("UPDATE notes SET rowid = 9 WHERE body = 'fifth'", &[]).unwrap();
    assert_eq!(difference(&before, &print(&db)).unwrap(), "table notes does not hold the same rows");
    db.execute("UPDATE notes SET rowid = 5 WHERE body = 'fifth'", &[]).unwrap();
    db.execute("DELETE FROM pairs WHERE b = 'z'", &[]).unwrap();
    assert_eq!(difference(&before, &print(&db)).unwrap(), "table pairs has 1 rows where there should be 2");
    db.execute("INSERT INTO pairs VALUES ('x', 'z', 2)", &[]).unwrap();
    db.execute("PRAGMA user_version = 8", &[]).unwrap();
    assert!(difference(&before, &print(&db)).is_some());
    db.execute("PRAGMA user_version = 7", &[]).unwrap();
    db.execute("CREATE INDEX extra ON notes (body)", &[]).unwrap();
    assert!(difference(&before, &print(&db)).is_some());
}

#[test]
fn a_copy_that_cannot_be_made_leaves_nothing_behind() {
    let tmp = TempDir::new("copyfail");
    let not_a_db = tmp.path("junk.sqlite");
    fs::write(&not_a_db, b"this is not a database at all, not even close").unwrap();
    let dest = tmp.path("dest.sqlite");
    assert!(copy_database(&not_a_db, None, &dest, Some(&db_key(&Zeroizing::new([3u8; 32])))).is_err());
    assert!(!dest.exists());
    assert_eq!(fs::read(&not_a_db).unwrap(), b"this is not a database at all, not even close");
}

// ---------------------------------------------------------------------------
// Set, unlock, lock, change, remove
// ---------------------------------------------------------------------------

#[test]
fn starts_with_no_password_and_works_as_before() {
    let tmp = TempDir::new("none");
    let (vault, db) = app(&tmp.0);
    let status = vault.status();
    assert_eq!(status.state, "none");
    assert_eq!(status.key_id, None);
    assert_eq!(status.problem, None);
    assert!(!status.touch_id.enabled);
    seed(&db);
    assert!(is_plain_db(&tmp.path(DB_FILE_NAME)));
    assert_eq!(vault.unlock(&db, PASSWORD).unwrap_err(), "vault:not_set");
    assert_eq!(vault.change_password(PASSWORD, OTHER).unwrap_err(), "vault:not_set");
    assert_eq!(vault.remove_password(&db, PASSWORD).unwrap_err(), "vault:not_set");
    assert_eq!(vault.touch_id_set(true, "x").unwrap_err(), "vault:not_set");
    vault.lock(&db).unwrap();
    assert_eq!(vault.status().state, "none");
    assert_eq!(db.query("SELECT count(*) FROM accounts", &[]).unwrap(), vec![vec![json!(3)]]);
    assert_eq!(names(&tmp.0), vec![DB_FILE_NAME, "finance.sqlite-shm", "finance.sqlite-wal"]);
}

#[test]
fn setting_a_password_encrypts_everything_and_loses_nothing() {
    let (tmp, _fake, vault, db) = stocked("set");
    let before = contents(&db);
    let printed = print(&db);

    assert_eq!(vault.set_password(&db, "short").unwrap_err(), "vault:weak_password");
    assert_eq!(vault.set_password(&db, "sept ça").unwrap_err(), "vault:weak_password", "7 characters, 8 bytes");
    assert_eq!(vault.status().state, "none");
    assert!(is_plain_db(&tmp.path(DB_FILE_NAME)));

    let done = vault.set_password(&db, PASSWORD).unwrap();
    assert_eq!(done, SetResult { files: 3, not_yet: 0 });
    let status = vault.status();
    assert_eq!(status.state, "unlocked");
    assert!(status.key_id.is_some());
    assert_eq!(vault.set_password(&db, PASSWORD).unwrap_err(), "vault:already_set");

    // the database: encrypted on disk, the same to the app
    assert!(!is_plain_db(&tmp.path(DB_FILE_NAME)));
    assert!(db::open_raw(&tmp.path(DB_FILE_NAME), None).is_err());
    assert_eq!(contents(&db), before);
    assert_eq!(print(&db), printed);
    assert_eq!(db.query("PRAGMA journal_mode", &[]).unwrap(), vec![vec![json!("wal")]]);
    assert_eq!(db.query("PRAGMA foreign_keys", &[]).unwrap(), vec![vec![json!(1)]]);
    db.execute("INSERT INTO notes VALUES ('written while unlocked')", &[]).unwrap();

    // the kept copies: encrypted on disk, the same through the command
    for (rel, plain) in [
        ("imports/2024/hdfc.pdf", &b"%PDF-1.7 hdfc statement"[..]),
        ("imports/2024/deep/er/axis.csv", &b"date,amount\n2024-01-01,10\n"[..]),
        ("imports/empty.txt", &b""[..]),
    ] {
        let stored = fs::read(tmp.path(rel)).unwrap();
        assert!(stored.starts_with(MAGIC), "{rel}");
        assert_eq!(stored.len(), 4 + 24 + plain.len() + 16, "{rel}");
        assert!(plain.is_empty() || !stored.windows(plain.len()).any(|w| w == plain), "{rel}");
        assert_eq!(vault.read_file(&s(&tmp.path(rel))).unwrap(), plain, "{rel}");
    }

    // the pre-restore snapshot is kept, encrypted with the new key; the scratch one is gone; the lock is written twice
    assert!(!is_plain_db(&tmp.path("backups/pre-restore-1.sqlite")));
    assert!(db::open_raw(&tmp.path("backups/pre-restore-1.sqlite"), Some(&with_keys(&vault, |_, k| k.db()))).is_ok());
    assert_eq!(
        names(&tmp.0),
        vec![
            "backups/pre-restore-1.sqlite",
            "finance.sqlite",
            "finance.sqlite-shm",
            "finance.sqlite-wal",
            "imports/2024/deep/er/axis.csv",
            "imports/2024/hdfc.pdf",
            "imports/empty.txt",
            "vault.json",
            "vault.json.bak",
        ]
    );
    assert_eq!(fs::read(tmp.path(VAULT_FILE)).unwrap(), fs::read(tmp.path(VAULT_BAK)).unwrap());
    let vault_json: Json = serde_json::from_slice(&fs::read(tmp.path(VAULT_FILE)).unwrap()).unwrap();
    assert_eq!(vault_json["version"], json!(1));
    assert_eq!(vault_json["kdf"]["alg"], json!("argon2id"));
    assert_eq!(vault_json["keyId"].as_str().unwrap().len(), 16);
    assert_eq!(Some(vault_json["keyId"].as_str().unwrap().to_string()), status.key_id);
    assert!(vault_json.get("legacy").is_none());
    assert_eq!(B64.decode(vault_json["kdf"]["salt"].as_str().unwrap()).unwrap().len(), 16);
    assert_eq!(B64.decode(vault_json["wrap"]["nonce"].as_str().unwrap()).unwrap().len(), 24);
    assert_eq!(B64.decode(vault_json["wrap"]["ct"].as_str().unwrap()).unwrap().len(), 32 + 16);
}

#[test]
fn the_app_starts_locked_and_refuses_everything_until_the_right_password() {
    let (tmp, fake, vault, db) = stocked("locked");
    let before = contents(&db);
    vault.set_password(&db, PASSWORD).unwrap();
    drop((vault, db));

    let (vault, db) = app_with(&tmp.0, &fake);
    assert_eq!(vault.status().state, "locked");
    assert_eq!(db.query("SELECT 1", &[]).unwrap_err(), "vault:locked");
    assert_eq!(db.execute("CREATE TABLE x (v)", &[]).unwrap_err(), "vault:locked");
    assert_eq!(db.batch(&[]).unwrap_err(), "vault:locked");
    assert_eq!(db.backup(&tmp.path("backups/x.sqlite")).unwrap_err(), "vault:locked");
    assert!(!tmp.path("backups/x.sqlite").exists());
    assert_eq!(db.restore(&tmp.path(DB_FILE_NAME)).unwrap_err(), "vault:locked");
    assert_eq!(vault.restore(&db, &tmp.path(DB_FILE_NAME)).unwrap_err(), "vault:locked");
    assert_eq!(vault.read_file(&s(&tmp.path("imports/2024/hdfc.pdf"))).unwrap_err(), "vault:locked");
    assert_eq!(vault.write_file(&s(&tmp.path("imports/new.pdf")), b"x").unwrap_err(), "vault:locked");
    assert!(!tmp.path("imports/new.pdf").exists());
    assert_eq!(vault.export_plain(&db, &tmp.path("backups/plain.sqlite")).unwrap_err(), "vault:locked");
    assert_eq!(vault.touch_id_set(true, "x").unwrap_err(), "vault:locked");
    assert_eq!(vault.adopt("{}", PASSWORD).unwrap_err(), "vault:locked");
    assert_eq!(vault.set_password(&db, PASSWORD).unwrap_err(), "vault:already_set");

    // a wrong password: the same answer every time, and not a byte on disk changes
    let on_disk = tree(&tmp.0);
    for wrong in ["", "wrong password", "correct horse batter", "correct horse battery "] {
        assert_eq!(vault.unlock(&db, wrong).unwrap_err(), "vault:wrong_password");
    }
    assert_eq!(vault.status().state, "locked");
    assert_eq!(db.query("SELECT 1", &[]).unwrap_err(), "vault:locked");
    assert_eq!(tree(&tmp.0), on_disk);

    vault.unlock(&db, PASSWORD).unwrap();
    assert_eq!(vault.status().state, "unlocked");
    assert_eq!(contents(&db), before);
    // unlocking again checks the password and changes nothing
    vault.unlock(&db, PASSWORD).unwrap();
    assert_eq!(vault.unlock(&db, "wrong password").unwrap_err(), "vault:wrong_password");
    assert_eq!(vault.status().state, "unlocked");

    vault.lock(&db).unwrap();
    assert_eq!(vault.status().state, "locked");
    assert_eq!(db.query("SELECT 1", &[]).unwrap_err(), "vault:locked");
    // locked: the log was folded in and the file alone is the database
    assert!(!tmp.path("finance.sqlite-wal").exists());
    vault.lock(&db).unwrap();
    vault.unlock(&db, PASSWORD).unwrap();
    assert_eq!(contents(&db), before);
}

#[test]
fn a_damaged_wrap_reads_as_a_wrong_password_and_changes_nothing() {
    let (tmp, fake, vault, db) = stocked("wrap");
    vault.set_password(&db, PASSWORD).unwrap();
    drop((vault, db));
    for field in ["ct", "nonce"] {
        for name in [VAULT_FILE, VAULT_BAK] {
            let mut json: Json = serde_json::from_slice(&fs::read(tmp.path(name)).unwrap()).unwrap();
            let mut bytes = B64.decode(json["wrap"][field].as_str().unwrap()).unwrap();
            bytes[5] ^= 1;
            json["wrap"][field] = json!(B64.encode(bytes));
            fs::write(tmp.path(name), serde_json::to_vec(&json).unwrap()).unwrap();
        }
        let (vault, db) = app_with(&tmp.0, &fake);
        assert_eq!(vault.status(), Status { state: "locked", ..vault.status() });
        assert_eq!(vault.status().problem, None);
        let on_disk = tree(&tmp.0);
        assert_eq!(vault.unlock(&db, PASSWORD).unwrap_err(), "vault:wrong_password", "{field}");
        assert_eq!(vault.unlock(&db, "wrong password").unwrap_err(), "vault:wrong_password", "{field}");
        assert_eq!(tree(&tmp.0), on_disk);
    }
    // a wrap that is not even the right shape: still the same answer
    for name in [VAULT_FILE, VAULT_BAK] {
        let mut json: Json = serde_json::from_slice(&fs::read(tmp.path(name)).unwrap()).unwrap();
        json["wrap"] = json!({ "nonce": "!!", "ct": "" });
        fs::write(tmp.path(name), serde_json::to_vec(&json).unwrap()).unwrap();
    }
    let (vault, db) = app_with(&tmp.0, &fake);
    assert_eq!(vault.unlock(&db, PASSWORD).unwrap_err(), "vault:wrong_password");
}

#[test]
fn changing_the_password_rewraps_the_key_and_nothing_else() {
    let (tmp, fake, vault, db) = stocked("change");
    vault.set_password(&db, PASSWORD).unwrap();
    let before = contents(&db);
    let key_id = vault.status().key_id;
    let dek = with_keys(&vault, |_, keys| keys.dek.clone());
    let database = fs::read(tmp.path(DB_FILE_NAME)).unwrap();
    let kept = fs::read(tmp.path("imports/2024/hdfc.pdf")).unwrap();
    let old_vault = fs::read(tmp.path(VAULT_FILE)).unwrap();

    assert_eq!(vault.change_password("wrong password", OTHER).unwrap_err(), "vault:wrong_password");
    assert_eq!(vault.change_password(PASSWORD, "short").unwrap_err(), "vault:weak_password");
    assert_eq!(fs::read(tmp.path(VAULT_FILE)).unwrap(), old_vault);

    vault.change_password(PASSWORD, OTHER).unwrap();
    assert_ne!(fs::read(tmp.path(VAULT_FILE)).unwrap(), old_vault);
    assert_eq!(fs::read(tmp.path(VAULT_FILE)).unwrap(), fs::read(tmp.path(VAULT_BAK)).unwrap());
    assert_eq!(fs::read(tmp.path(DB_FILE_NAME)).unwrap(), database);
    assert_eq!(fs::read(tmp.path("imports/2024/hdfc.pdf")).unwrap(), kept);
    assert_eq!(vault.status().state, "unlocked");
    assert_eq!(vault.status().key_id, key_id);
    assert_eq!(with_keys(&vault, |_, keys| keys.dek.clone()), dek);
    assert_eq!(contents(&db), before);

    drop((vault, db));
    let (vault, db) = app_with(&tmp.0, &fake);
    assert_eq!(vault.unlock(&db, PASSWORD).unwrap_err(), "vault:wrong_password");
    // it can be changed while locked too, given the current one
    vault.change_password(OTHER, PASSWORD).unwrap();
    assert_eq!(vault.status().state, "locked");
    vault.unlock(&db, PASSWORD).unwrap();
    assert_eq!(contents(&db), before);
}

#[test]
fn removing_the_password_puts_everything_back_in_the_clear() {
    let (tmp, fake, vault, db) = stocked("remove");
    let before = contents(&db);
    let printed = print(&db);
    vault.set_password(&db, PASSWORD).unwrap();
    db.backup(&tmp.path("backups/pre-restore-9.sqlite")).unwrap();
    assert!(!is_plain_db(&tmp.path("backups/pre-restore-9.sqlite")));
    vault.touch_id_set(true, "x").unwrap();
    assert_eq!(fake.keys.lock().unwrap().len(), 1);

    assert_eq!(vault.remove_password(&db, "wrong password").unwrap_err(), "vault:wrong_password");
    assert_eq!(vault.status().state, "unlocked");
    assert!(!is_plain_db(&tmp.path(DB_FILE_NAME)));

    vault.remove_password(&db, PASSWORD).unwrap();
    assert_eq!(vault.status().state, "none");
    assert_eq!(vault.status().key_id, None);
    assert!(is_plain_db(&tmp.path(DB_FILE_NAME)));
    assert_eq!(contents(&db), before);
    assert_eq!(print(&db), printed);
    assert_eq!(fs::read(tmp.path("imports/2024/hdfc.pdf")).unwrap(), b"%PDF-1.7 hdfc statement");
    assert_eq!(fs::read(tmp.path("imports/empty.txt")).unwrap(), b"");
    assert_eq!(vault.read_file(&s(&tmp.path("imports/2024/deep/er/axis.csv"))).unwrap(), b"date,amount\n2024-01-01,10\n");
    assert!(is_plain_db(&tmp.path("backups/pre-restore-9.sqlite")), "the snapshot is readable again");
    assert!(fake.keys.lock().unwrap().is_empty(), "the keychain item is gone");
    // the snapshot from before the password was set was kept through it, and is readable again too
    assert!(is_plain_db(&tmp.path("backups/pre-restore-1.sqlite")));
    assert_eq!(
        names(&tmp.0),
        vec![
            "backups/pre-restore-1.sqlite",
            "backups/pre-restore-9.sqlite",
            "finance.sqlite",
            "finance.sqlite-shm",
            "finance.sqlite-wal",
            "imports/2024/deep/er/axis.csv",
            "imports/2024/hdfc.pdf",
            "imports/empty.txt",
        ]
    );
    // and a password can be set again: a new lock, a new key
    vault.set_password(&db, OTHER).unwrap();
    assert_eq!(contents(&db), before);
    drop((vault, db));
    let (vault, db) = app_with(&tmp.0, &fake);
    assert_eq!(vault.status().state, "locked");
    // removing works from locked as well, since the password is asked for
    vault.remove_password(&db, OTHER).unwrap();
    assert_eq!(vault.status().state, "none");
    assert_eq!(contents(&db), before);
}

#[test]
fn nothing_secret_is_on_disk_or_in_an_error() {
    let (tmp, _fake, vault, db) = stocked("secrets");
    vault.set_password(&db, PASSWORD).unwrap();
    let (dek, db_literal, files) = with_keys(&vault, |_, keys| (keys.dek.clone(), keys.db().literal(), keys.files.clone()));
    let needles: Vec<Vec<u8>> = vec![
        PASSWORD.as_bytes().to_vec(),
        dek.to_vec(),
        hex(dek.as_slice()).into_bytes(),
        B64.encode(dek.as_slice()).into_bytes(),
        files.to_vec(),
        db_literal.as_bytes()[2..66].to_vec(),
    ];
    for (name, bytes) in tree(&tmp.0) {
        for needle in &needles {
            assert!(!bytes.windows(needle.len()).any(|w| w == needle.as_slice()), "{name} holds a secret");
        }
    }
    // every refusal there is, and none of them says a secret
    vault.lock(&db).unwrap();
    let mut said = vec![
        vault.unlock(&db, "wrong password").unwrap_err(),
        vault.change_password("wrong password", OTHER).unwrap_err(),
        vault.remove_password(&db, "wrong password").unwrap_err(),
        vault.adopt("not json", PASSWORD).unwrap_err(),
        db.query("SELECT 1", &[]).unwrap_err(),
    ];
    // the database swapped for another lock's: the password is right, the key is not this file's
    fs::write(tmp.path(DB_FILE_NAME), vec![0x5au8; 8192]).unwrap();
    said.push(vault.unlock(&db, PASSWORD).unwrap_err());
    assert!(said.last().unwrap().starts_with("vault:corrupt: the password is right"), "{said:?}");
    assert_eq!(vault.status().state, "locked");
    for text in &said {
        assert!(text.starts_with("vault:"), "{text}");
        for needle in &needles {
            let needle = String::from_utf8_lossy(needle);
            assert!(!text.contains(needle.as_ref()), "{text}");
        }
        assert!(!text.contains("wrong password") && !text.contains(OTHER), "{text}");
    }
}

#[test]
fn the_real_cost_is_64_mib_three_passes_and_it_works() {
    let tmp = TempDir::new("realcost");
    let (vault, db) = start_with(&tmp.0, Box::new(Shared(Fake::new())), REAL_COST).unwrap();
    assert_eq!(REAL_COST, KdfCost { m: 64 * 1024, t: 3, p: 1 });
    seed(&db);
    let before = contents(&db);
    vault.set_password(&db, PASSWORD).unwrap();
    let json: Json = serde_json::from_slice(&fs::read(tmp.path(VAULT_FILE)).unwrap()).unwrap();
    assert_eq!(json["kdf"], json!({ "alg": "argon2id", "m": 65536, "t": 3, "p": 1, "salt": json["kdf"]["salt"] }));
    vault.lock(&db).unwrap();
    assert_eq!(vault.unlock(&db, "wrong password").unwrap_err(), "vault:wrong_password");
    vault.unlock(&db, PASSWORD).unwrap();
    assert_eq!(contents(&db), before);
}

// ---------------------------------------------------------------------------
// Kept copies
// ---------------------------------------------------------------------------

#[test]
fn kept_copies_round_trip_and_plain_ones_pass_through() {
    let (tmp, _fake, vault, db) = stocked("files");
    // no password: stored and read as they are, even one that happens to start like an encrypted copy
    let lookalike = [&MAGIC[..], &[9u8; 60][..]].concat();
    vault.write_file(&s(&tmp.path("imports/lookalike.bin")), &lookalike).unwrap();
    assert_eq!(fs::read(tmp.path("imports/lookalike.bin")).unwrap(), lookalike);
    assert_eq!(vault.read_file(&s(&tmp.path("imports/lookalike.bin"))).unwrap(), lookalike);

    vault.set_password(&db, PASSWORD).unwrap();
    // the lookalike was plain, so it was encrypted like the rest and reads back as it was
    assert_ne!(fs::read(tmp.path("imports/lookalike.bin")).unwrap(), lookalike);
    assert_eq!(vault.read_file(&s(&tmp.path("imports/lookalike.bin"))).unwrap(), lookalike);

    let big: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).collect();
    let path = s(&tmp.path("imports/new/folder/big.bin"));
    vault.write_file(&path, &big).unwrap();
    let stored = fs::read(tmp.path("imports/new/folder/big.bin")).unwrap();
    assert!(stored.starts_with(MAGIC));
    assert_eq!(stored.len(), big.len() + 44);
    assert_eq!(vault.read_file(&path).unwrap(), big);
    // written again: a new nonce, the same content
    vault.write_file(&path, &big).unwrap();
    assert_ne!(fs::read(tmp.path("imports/new/folder/big.bin")).unwrap(), stored);
    // bytes that are already this lock's encrypted copy go in as they are (a restore putting them back)
    vault.write_file(&s(&tmp.path("imports/again.bin")), &stored).unwrap();
    assert_eq!(fs::read(tmp.path("imports/again.bin")).unwrap(), stored);
    assert_eq!(vault.read_file(&s(&tmp.path("imports/again.bin"))).unwrap(), big);

    // a plain file put there by other means (the file plugin, a half-done conversion) reads as it is
    fs::write(tmp.path("imports/plain.txt"), b"plain as day").unwrap();
    assert_eq!(vault.read_file(&s(&tmp.path("imports/plain.txt"))).unwrap(), b"plain as day");
    // a changed byte is noticed, and the answer says so without the content
    let mut bent = stored.clone();
    bent[100] ^= 1;
    fs::write(tmp.path("imports/bent.bin"), &bent).unwrap();
    let err = vault.read_file(&s(&tmp.path("imports/bent.bin"))).unwrap_err();
    assert_eq!(err, "vault:corrupt: bent.bin is encrypted, and not with this lock's key");

    // the next unlock encrypts the plain one, leaves the others
    vault.lock(&db).unwrap();
    vault.unlock(&db, PASSWORD).unwrap();
    assert!(fs::read(tmp.path("imports/plain.txt")).unwrap().starts_with(MAGIC));
    assert_eq!(vault.read_file(&s(&tmp.path("imports/plain.txt"))).unwrap(), b"plain as day");
    assert_eq!(fs::read(tmp.path("imports/bent.bin")).unwrap(), bent);
    assert_eq!(fs::read(tmp.path("imports/again.bin")).unwrap(), stored);
}

#[test]
fn the_file_commands_stay_inside_the_imports_folder() {
    let (tmp, _fake, vault, _db) = stocked("confine");
    fs::write(tmp.path("outside.txt"), b"outside").unwrap();
    fs::create_dir_all(tmp.path("elsewhere")).unwrap();
    fs::write(tmp.path("elsewhere/secret.txt"), b"elsewhere").unwrap();
    let refused = |r: Result<Vec<u8>, String>| {
        let e = r.unwrap_err();
        assert!(e.starts_with("vault:io: ") && e.ends_with("is not inside the imports folder"), "{e}");
    };
    refused(vault.read_file(&s(&tmp.path("outside.txt"))));
    refused(vault.read_file(&s(&tmp.path(DB_FILE_NAME))));
    refused(vault.read_file(&s(&tmp.path("imports/../outside.txt"))));
    refused(vault.read_file(&s(&tmp.path("imports/2024/../../outside.txt"))));
    refused(vault.read_file(&s(&tmp.path("imports"))));
    refused(vault.read_file("imports/2024/hdfc.pdf"));
    assert!(vault.read_file(&s(&tmp.path("imports/missing.pdf"))).unwrap_err().starts_with("vault:io: cannot read"));
    // inside by another spelling is fine
    assert_eq!(vault.read_file(&s(&tmp.path("imports/2024/../2024/hdfc.pdf"))).unwrap(), b"%PDF-1.7 hdfc statement");

    let refused = |r: Result<(), String>| {
        let e = r.unwrap_err();
        assert!(e.starts_with("vault:io: ") && e.ends_with("is not inside the imports folder"), "{e}");
    };
    refused(vault.write_file(&s(&tmp.path("outside2.txt")), b"x"));
    refused(vault.write_file(&s(&tmp.path("imports/../outside2.txt")), b"x"));
    refused(vault.write_file(&s(&tmp.path("imports/a/../../outside2.txt")), b"x"));
    refused(vault.write_file(&s(&tmp.path("backups/x.sqlite")), b"x"));
    refused(vault.write_file(&s(&tmp.path("vault.json")), b"x"));
    refused(vault.write_file("imports/relative.txt", b"x"));
    refused(vault.write_file(&s(&tmp.path("imports/x.vault-tmp")), b"x"));
    refused(vault.write_file(&s(&tmp.path("imports/2024")), b"x"));
    assert!(!tmp.path("outside2.txt").exists());

    #[cfg(unix)]
    {
        // a link out of the folder is not followed, to read or to write
        std::os::unix::fs::symlink(tmp.path("elsewhere"), tmp.path("imports/link")).unwrap();
        std::os::unix::fs::symlink(tmp.path("outside.txt"), tmp.path("imports/file-link")).unwrap();
        let e = vault.read_file(&s(&tmp.path("imports/link/secret.txt"))).unwrap_err();
        assert!(e.ends_with("is not inside the imports folder"), "{e}");
        let e = vault.read_file(&s(&tmp.path("imports/file-link"))).unwrap_err();
        assert!(e.ends_with("is not inside the imports folder"), "{e}");
        refused(vault.write_file(&s(&tmp.path("imports/link/new.txt")), b"x"));
        refused(vault.write_file(&s(&tmp.path("imports/link/deeper/new.txt")), b"x"));
        refused(vault.write_file(&s(&tmp.path("imports/file-link")), b"x"));
        assert!(!tmp.path("elsewhere/new.txt").exists());
        assert!(!tmp.path("elsewhere/deeper").exists());
        assert_eq!(fs::read(tmp.path("outside.txt")).unwrap(), b"outside");
    }
}

// ---------------------------------------------------------------------------
// A crash in the middle of a change, and other things a start can find
// ---------------------------------------------------------------------------

#[test]
fn case_1_a_crash_before_the_password_was_written_leaves_no_password() {
    let (tmp, fake, vault, db) = stocked("case1");
    let before = contents(&db);
    crash_at(&vault, "set:copied", || drop(vault.set_password(&db, PASSWORD)));
    drop((vault, db));
    assert!(tmp.path("finance.sqlite.vault-tmp").exists());
    assert!(!tmp.path(VAULT_FILE).exists());

    let (vault, db) = app_with(&tmp.0, &fake);
    assert_eq!(vault.status().state, "none");
    assert_eq!(vault.status().problem, None);
    assert_eq!(contents(&db), before);
    assert!(!tmp.path("finance.sqlite.vault-tmp").exists());
    assert!(is_plain_db(&tmp.path(DB_FILE_NAME)));
    assert_eq!(fs::read(tmp.path("imports/2024/hdfc.pdf")).unwrap(), b"%PDF-1.7 hdfc statement");
    assert!(tmp.path("backups/pre-restore-1.sqlite").exists());

    // the same with the journal written
    crash_at(&vault, "set:journal", || drop(vault.set_password(&db, PASSWORD)));
    drop((vault, db));
    assert!(tmp.path(JOURNAL_FILE).exists());
    let (vault, db) = app_with(&tmp.0, &fake);
    assert_eq!(vault.status().state, "none");
    assert_eq!(contents(&db), before);
    assert!(!tmp.path(JOURNAL_FILE).exists() && !tmp.path("finance.sqlite.vault-tmp").exists());
    // and the password can then be set
    vault.set_password(&db, PASSWORD).unwrap();
    assert_eq!(contents(&db), before);
}

#[test]
fn case_2_a_crash_after_the_password_was_written_but_before_the_swap_leaves_no_password() {
    let (tmp, fake, vault, db) = stocked("case2");
    let before = contents(&db);
    crash_at(&vault, "set:vault-written", || drop(vault.set_password(&db, PASSWORD)));
    drop((vault, db));
    assert!(tmp.path(VAULT_FILE).exists() && tmp.path(VAULT_BAK).exists() && tmp.path(JOURNAL_FILE).exists());
    assert!(is_plain_db(&tmp.path(DB_FILE_NAME)));

    let (vault, db) = app_with(&tmp.0, &fake);
    assert_eq!(vault.status().state, "none");
    assert_eq!(vault.status().problem, None);
    assert_eq!(contents(&db), before);
    for gone in [VAULT_FILE, VAULT_BAK, JOURNAL_FILE, "finance.sqlite.vault-tmp"] {
        assert!(!tmp.path(gone).exists(), "{gone}");
    }
    assert_eq!(fs::read(tmp.path("imports/2024/hdfc.pdf")).unwrap(), b"%PDF-1.7 hdfc statement");
    assert!(is_plain_db(&tmp.path("backups/pre-restore-1.sqlite")));
}

#[test]
fn case_3_a_crash_after_the_swap_leaves_the_password_set_and_the_next_unlock_finishes() {
    for at in ["set:swapped", "set:before-files"] {
        let (tmp, fake, vault, db) = stocked("case3");
        let before = contents(&db);
        crash_at(&vault, at, || drop(vault.set_password(&db, PASSWORD)));
        drop((vault, db));
        assert!(!is_plain_db(&tmp.path(DB_FILE_NAME)));
        assert_eq!(fs::read(tmp.path("imports/2024/hdfc.pdf")).unwrap(), b"%PDF-1.7 hdfc statement", "not yet encrypted");

        let (vault, db) = app_with(&tmp.0, &fake);
        assert_eq!(vault.status().state, "locked", "{at}");
        assert_eq!(vault.status().problem, None);
        assert!(!tmp.path(JOURNAL_FILE).exists());
        assert_eq!(vault.unlock(&db, "wrong password").unwrap_err(), "vault:wrong_password");
        vault.unlock(&db, PASSWORD).unwrap();
        assert_eq!(contents(&db), before);
        // the kept copies are encrypted now, and read the same
        assert!(fs::read(tmp.path("imports/2024/hdfc.pdf")).unwrap().starts_with(MAGIC));
        assert_eq!(vault.read_file(&s(&tmp.path("imports/2024/hdfc.pdf"))).unwrap(), b"%PDF-1.7 hdfc statement");
        // the pre-restore snapshot is kept, encrypted; the scratch one is gone
        assert!(!is_plain_db(&tmp.path("backups/pre-restore-1.sqlite")));
        assert!(db::open_raw(&tmp.path("backups/pre-restore-1.sqlite"), Some(&with_keys(&vault, |_, k| k.db()))).is_ok());
        assert!(!tmp.path("backups/tmp-2.sqlite").exists());
    }
}

#[test]
fn case_4_a_crash_before_the_swap_of_a_removal_leaves_the_password_set() {
    for at in ["remove:copied", "remove:files", "remove:journal"] {
        let (tmp, fake, vault, db) = stocked("case4");
        let before = contents(&db);
        vault.set_password(&db, PASSWORD).unwrap();
        db.backup(&tmp.path("backups/pre-restore-5.sqlite")).unwrap();
        crash_at(&vault, at, || drop(vault.remove_password(&db, PASSWORD)));
        drop((vault, db));
        assert!(is_plain_db(&tmp.path("finance.sqlite.vault-tmp")), "a plain copy was left");

        let (vault, db) = app_with(&tmp.0, &fake);
        assert_eq!(vault.status().state, "locked", "{at}");
        assert_eq!(vault.status().problem, None);
        assert!(!tmp.path("finance.sqlite.vault-tmp").exists(), "the plain copy is removed");
        assert!(!tmp.path(JOURNAL_FILE).exists());
        assert!(!is_plain_db(&tmp.path(DB_FILE_NAME)));
        vault.unlock(&db, PASSWORD).unwrap();
        assert_eq!(contents(&db), before);
        // whatever had been put back in the clear is encrypted again
        assert!(fs::read(tmp.path("imports/2024/hdfc.pdf")).unwrap().starts_with(MAGIC), "{at}");
        assert_eq!(vault.read_file(&s(&tmp.path("imports/2024/hdfc.pdf"))).unwrap(), b"%PDF-1.7 hdfc statement");
        assert!(db::open_raw(&tmp.path("backups/pre-restore-5.sqlite"), Some(&with_keys(&vault, |_, k| k.db()))).is_ok(), "{at}");
        // and the removal can be done again
        vault.remove_password(&db, PASSWORD).unwrap();
        assert_eq!(contents(&db), before);
    }
}

#[test]
fn case_5_a_crash_after_the_swap_of_a_removal_finishes_the_removal() {
    let (tmp, fake, vault, db) = stocked("case5");
    let before = contents(&db);
    vault.set_password(&db, PASSWORD).unwrap();
    vault.touch_id_set(true, "x").unwrap();
    db.backup(&tmp.path("backups/pre-restore-5.sqlite")).unwrap();
    crash_at(&vault, "remove:swapped", || drop(vault.remove_password(&db, PASSWORD)));
    drop((vault, db));
    assert!(is_plain_db(&tmp.path(DB_FILE_NAME)));
    assert!(tmp.path(VAULT_FILE).exists() && tmp.path(JOURNAL_FILE).exists());

    let (vault, db) = app_with(&tmp.0, &fake);
    assert_eq!(vault.status().state, "none");
    assert_eq!(vault.status().problem, None);
    assert_eq!(contents(&db), before);
    for gone in [VAULT_FILE, VAULT_BAK, JOURNAL_FILE, TOUCH_ID_FILE] {
        assert!(!tmp.path(gone).exists(), "{gone}");
    }
    assert!(fake.keys.lock().unwrap().is_empty());
    // everything else was already in the clear before the swap
    assert_eq!(fs::read(tmp.path("imports/2024/hdfc.pdf")).unwrap(), b"%PDF-1.7 hdfc statement");
    assert_eq!(fs::read(tmp.path("imports/2024/deep/er/axis.csv")).unwrap(), b"date,amount\n2024-01-01,10\n");
    assert!(is_plain_db(&tmp.path("backups/pre-restore-5.sqlite")));
}

/// Another app, locked with `OTHER`, with data of its own: its backup (an encrypted snapshot), its `vault.json` text
/// and one of its kept copies as stored.
struct Backup {
    _tmp: TempDir,
    snapshot: PathBuf,
    vault_text: String,
    kept: Vec<u8>,
    contents: Vec<Vec<Vec<Json>>>,
}

fn other_backup() -> Backup {
    let tmp = TempDir::new("other");
    let (vault, db) = app(&tmp.0);
    seed(&db);
    db.execute("INSERT INTO notes VALUES ('from the other app')", &[]).unwrap();
    vault.set_password(&db, OTHER).unwrap();
    vault.write_file(&s(&tmp.path("imports/other.pdf")), b"the other app's statement").unwrap();
    let snapshot = tmp.path("backups/tmp-1.sqlite");
    db.backup(&snapshot).unwrap();
    assert!(!is_plain_db(&snapshot));
    Backup {
        snapshot,
        vault_text: fs::read_to_string(tmp.path(VAULT_FILE)).unwrap(),
        kept: fs::read(tmp.path("imports/other.pdf")).unwrap(),
        contents: contents(&db),
        _tmp: tmp,
    }
}

#[test]
fn case_6_a_crash_before_the_swap_of_an_adopting_restore_keeps_the_old_lock() {
    let backup = other_backup();
    // from a password of its own, and from none
    for own_password in [Some(PASSWORD), None] {
        let (tmp, fake, vault, db) = stocked("case6");
        let before = contents(&db);
        if let Some(password) = own_password {
            vault.set_password(&db, password).unwrap();
        }
        let old_vault = fs::read(tmp.path(VAULT_FILE)).ok();
        fs::copy(&backup.snapshot, tmp.path("backups/restore-7.sqlite")).unwrap();
        vault.adopt(&backup.vault_text, OTHER).unwrap();
        crash_at(&vault, "adopt:journal", || drop(vault.restore(&db, &tmp.path("backups/restore-7.sqlite"))));
        drop((vault, db));
        assert!(tmp.path(JOURNAL_FILE).exists() && tmp.path("finance.sqlite.restore-tmp").exists());

        let (vault, db) = app_with(&tmp.0, &fake);
        assert_eq!(vault.status().problem, None);
        assert!(!tmp.path(JOURNAL_FILE).exists() && !tmp.path("finance.sqlite.restore-tmp").exists());
        assert_eq!(fs::read(tmp.path(VAULT_FILE)).ok(), old_vault, "the lock is the old one, or still none");
        match own_password {
            Some(password) => {
                assert_eq!(vault.status().state, "locked");
                assert_eq!(vault.unlock(&db, OTHER).unwrap_err(), "vault:wrong_password");
                vault.unlock(&db, password).unwrap();
            }
            None => assert_eq!(vault.status().state, "none"),
        }
        assert_eq!(contents(&db), before);
    }
}

#[test]
fn case_7_a_crash_after_the_swap_of_an_adopting_restore_brings_the_backups_lock() {
    let backup = other_backup();
    for own_password in [Some(PASSWORD), None] {
        for at in ["adopt:swapped", "adopt:installed"] {
            let (tmp, fake, vault, db) = stocked("case7");
            if let Some(password) = own_password {
                vault.set_password(&db, password).unwrap();
                vault.touch_id_set(true, "x").unwrap();
            }
            let before = print(&db);
            // what the screens do: a snapshot of what is live, the backup's database staged, the password, the restore
            db.backup(&tmp.path("backups/pre-restore-7.sqlite")).unwrap();
            fs::copy(&backup.snapshot, tmp.path("backups/restore-7.sqlite")).unwrap();
            vault.adopt(&backup.vault_text, OTHER).unwrap();
            crash_at(&vault, at, || drop(vault.restore(&db, &tmp.path("backups/restore-7.sqlite"))));
            drop((vault, db));

            let (vault, db) = app_with(&tmp.0, &fake);
            assert_eq!(vault.status().state, "locked", "{own_password:?} {at}");
            assert_eq!(vault.status().problem, None);
            assert!(!tmp.path(JOURNAL_FILE).exists());
            assert!(!tmp.path(TOUCH_ID_FILE).exists() && fake.keys.lock().unwrap().is_empty(), "Touch ID is off");
            assert!(!vault.status().touch_id.enabled);
            if let Some(password) = own_password {
                assert_eq!(vault.unlock(&db, password).unwrap_err(), "vault:wrong_password");
            }
            vault.unlock(&db, OTHER).unwrap();
            assert_eq!(contents(&db), backup.contents);
            // what the old lock (or no lock) had left behind is under the new key now
            let key = with_keys(&vault, |_, k| k.db());
            assert_eq!(vault.read_file(&s(&tmp.path("imports/2024/hdfc.pdf"))).unwrap(), b"%PDF-1.7 hdfc statement");
            assert!(fs::read(tmp.path("imports/2024/hdfc.pdf")).unwrap().starts_with(MAGIC));
            let snapshot = db::open_raw(&tmp.path("backups/pre-restore-7.sqlite"), Some(&key)).unwrap();
            assert_eq!(fingerprint(&snapshot, "main").unwrap(), before, "the pre-restore snapshot is whole, under the new key");
            // and with that done the old key is no longer carried
            let json: Json = serde_json::from_slice(&fs::read(tmp.path(VAULT_FILE)).unwrap()).unwrap();
            assert!(json.get("legacy").is_none());
            with_keys(&vault, |file, keys| assert!(file.legacy.is_empty() && keys.legacy.is_empty()));
        }
    }
}

#[test]
fn case_8_a_delete_of_all_data_that_was_cut_short_is_finished() {
    let (tmp, fake, vault, db) = stocked("case8");
    vault.set_password(&db, PASSWORD).unwrap();
    vault.touch_id_set(true, "x").unwrap();
    db.backup(&tmp.path("backups/pre-restore-5.sqlite")).unwrap();
    crash_at(&vault, "reset:journal", || drop(vault.reset(&db)));
    drop((vault, db));
    assert!(tmp.path(VAULT_FILE).exists() && tmp.path(DB_FILE_NAME).exists());

    let (vault, db) = app_with(&tmp.0, &fake);
    assert_eq!(vault.status().state, "none");
    assert_eq!(vault.status().problem, None);
    assert_eq!(db.query("SELECT count(*) FROM sqlite_master", &[]).unwrap(), vec![vec![json!(0)]]);
    assert_eq!(names(&tmp.0), vec![DB_FILE_NAME, "finance.sqlite-shm", "finance.sqlite-wal"]);
    assert!(fake.keys.lock().unwrap().is_empty());
}

#[test]
fn case_9_leftover_halves_are_removed_and_the_files_they_were_for_are_whole() {
    let (tmp, fake, vault, db) = stocked("case9");
    vault.set_password(&db, PASSWORD).unwrap();
    let before = contents(&db);
    drop((vault, db));
    let on_disk = tree(&tmp.0);
    fs::write(tmp.path("imports/2024/hdfc.pdf.vault-tmp"), b"half a file").unwrap();
    fs::write(tmp.path("backups/pre-restore-3.sqlite.vault-tmp"), b"half a snapshot").unwrap();
    fs::write(tmp.path("backups/pre-restore-3.sqlite.vault-tmp-journal"), b"its journal").unwrap();
    fs::write(tmp.path("finance.sqlite.restore-tmp"), b"half a restore").unwrap();
    fs::write(tmp.path("vault.json.tmp"), b"{ half").unwrap();
    fs::write(tmp.path("vault.json.bak.tmp"), b"{ half").unwrap();
    fs::write(tmp.path("vault.op.json.tmp"), b"{ half").unwrap();

    let (vault, db) = app_with(&tmp.0, &fake);
    assert_eq!(vault.status().state, "locked");
    assert_eq!(vault.status().problem, None);
    assert_eq!(tree(&tmp.0), on_disk);
    vault.unlock(&db, PASSWORD).unwrap();
    assert_eq!(contents(&db), before);
    assert_eq!(vault.read_file(&s(&tmp.path("imports/2024/hdfc.pdf"))).unwrap(), b"%PDF-1.7 hdfc statement");

    // the same with no password
    let tmp = TempDir::new("case9-none");
    let (_vault, db) = app(&tmp.0);
    seed(&db);
    let before = contents(&db);
    drop(db);
    fs::write(tmp.path("finance.sqlite.restore-tmp"), b"half a restore").unwrap();
    fs::write(tmp.path("finance.sqlite.vault-tmp"), b"half a copy").unwrap();
    let (vault, db) = app(&tmp.0);
    assert_eq!(vault.status().state, "none");
    assert_eq!(contents(&db), before);
    assert!(!tmp.path("finance.sqlite.restore-tmp").exists() && !tmp.path("finance.sqlite.vault-tmp").exists());
}

#[test]
fn case_10_a_lost_or_damaged_vault_json_is_written_again_from_its_copy() {
    let (tmp, fake, vault, db) = stocked("case10");
    vault.set_password(&db, PASSWORD).unwrap();
    let before = contents(&db);
    drop((vault, db));
    let good = fs::read(tmp.path(VAULT_FILE)).unwrap();
    type Damage = fn(&Path);
    let damages: [(&str, Damage); 6] = [
        (VAULT_FILE, |p| fs::remove_file(p).unwrap()),
        (VAULT_FILE, |p| fs::write(p, b"").unwrap()),
        (VAULT_FILE, |p| fs::write(p, b"{ \"version\": 1, \"keyId\": ").unwrap()),
        (VAULT_FILE, |p| fs::write(p, b"{ \"version\": 1, \"keyId\": \"../x\", \"kdf\": {}, \"wrap\": {} }").unwrap()),
        (VAULT_BAK, |p| fs::remove_file(p).unwrap()),
        (VAULT_BAK, |p| fs::write(p, b"garbage").unwrap()),
    ];
    for (name, damage) in damages {
        damage(&tmp.path(name));
        let (vault, db) = app_with(&tmp.0, &fake);
        assert_eq!(vault.status().state, "locked", "{name}");
        assert_eq!(vault.status().problem, None, "{name}");
        assert_eq!(fs::read(tmp.path(VAULT_FILE)).unwrap(), good, "{name}");
        assert_eq!(fs::read(tmp.path(VAULT_BAK)).unwrap(), good, "{name}");
        vault.unlock(&db, PASSWORD).unwrap();
        assert_eq!(contents(&db), before);
    }
}

#[test]
fn case_11_a_lock_with_no_database_unlocks_to_an_empty_one() {
    let (tmp, fake, vault, db) = stocked("case11");
    vault.set_password(&db, PASSWORD).unwrap();
    vault.lock(&db).unwrap();
    drop((vault, db));
    fs::remove_file(tmp.path(DB_FILE_NAME)).unwrap();
    let (vault, db) = app_with(&tmp.0, &fake);
    assert_eq!(vault.status().state, "locked");
    assert_eq!(vault.unlock(&db, "wrong password").unwrap_err(), "vault:wrong_password");
    assert!(!tmp.path(DB_FILE_NAME).exists());
    vault.unlock(&db, PASSWORD).unwrap();
    assert_eq!(db.query("SELECT count(*) FROM sqlite_master", &[]).unwrap(), vec![vec![json!(0)]]);
    assert!(!is_plain_db(&tmp.path(DB_FILE_NAME)));
    // and the password can be removed from it
    vault.remove_password(&db, PASSWORD).unwrap();
    assert!(is_plain_db(&tmp.path(DB_FILE_NAME)));
}

/// Start on a state that is not one the app leaves: it says what it found, deletes nothing, and offers only the way out.
fn assert_corrupt(dir: &Path, expect: &str) {
    let on_disk = tree(dir);
    let (vault, db) = app(dir);
    let status = vault.status();
    assert_eq!(status.state, "locked");
    let problem = status.problem.expect("a problem is reported");
    assert!(problem.contains(expect), "{problem}");
    assert_eq!(tree(dir), on_disk, "nothing was removed or written");
    let coded = format!("vault:corrupt: {problem}");
    assert_eq!(vault.unlock(&db, PASSWORD).unwrap_err(), coded);
    assert_eq!(vault.set_password(&db, PASSWORD).unwrap_err(), coded);
    assert_eq!(vault.change_password(PASSWORD, OTHER).unwrap_err(), coded);
    assert_eq!(vault.remove_password(&db, PASSWORD).unwrap_err(), coded);
    assert_eq!(vault.unlock_touch_id(&db, "x").unwrap_err(), coded);
    assert_eq!(vault.read_file(&s(&dir.join("imports/2024/hdfc.pdf"))).unwrap_err(), coded);
    assert_eq!(vault.restore(&db, &dir.join(DB_FILE_NAME)).unwrap_err(), coded);
    assert_eq!(db.query("SELECT 1", &[]).unwrap_err(), coded);
    assert_eq!(tree(dir), on_disk, "nothing was removed or written");
    // the way out
    vault.reset(&db).unwrap();
    assert_eq!(vault.status(), Status { state: "none", touch_id: vault.status().touch_id, key_id: None, passwords_file: false, problem: None });
    assert_eq!(db.query("SELECT count(*) FROM sqlite_master", &[]).unwrap(), vec![vec![json!(0)]]);
}

#[test]
fn case_12_a_state_the_app_does_not_leave_is_reported_and_nothing_is_deleted() {
    // an encrypted database with no vault.json
    let (tmp, _fake, vault, db) = stocked("case12a");
    vault.set_password(&db, PASSWORD).unwrap();
    drop((vault, db));
    fs::remove_file(tmp.path(VAULT_FILE)).unwrap();
    fs::remove_file(tmp.path(VAULT_BAK)).unwrap();
    assert_corrupt(&tmp.0, "finance.sqlite is encrypted (or is not a database) and there is no vault.json");

    // a file that is no database at all, no password
    let tmp = TempDir::new("case12b");
    fs::write(tmp.path(DB_FILE_NAME), b"not a database").unwrap();
    assert_corrupt(&tmp.0, "finance.sqlite is encrypted (or is not a database)");

    // vault.json beside a plain database, and no journal to explain it
    let (tmp, _fake, vault, db) = stocked("case12c");
    vault.set_password(&db, PASSWORD).unwrap();
    let vault_text = fs::read(tmp.path(VAULT_FILE)).unwrap();
    vault.remove_password(&db, PASSWORD).unwrap();
    drop((vault, db));
    fs::write(tmp.path(VAULT_FILE), &vault_text).unwrap();
    fs::write(tmp.path(VAULT_BAK), &vault_text).unwrap();
    assert_corrupt(&tmp.0, "vault.json is beside a finance.sqlite that is not encrypted");

    // the same with a journal of another lock: it explains nothing
    let (tmp, _fake, vault, db) = stocked("case12d");
    vault.set_password(&db, PASSWORD).unwrap();
    let vault_text = fs::read(tmp.path(VAULT_FILE)).unwrap();
    vault.remove_password(&db, PASSWORD).unwrap();
    drop((vault, db));
    fs::write(tmp.path(VAULT_FILE), &vault_text).unwrap();
    fs::write(tmp.path(JOURNAL_FILE), br#"{"op":"set","keyId":"0000000000000000"}"#).unwrap();
    assert_corrupt(&tmp.0, "vault.json is beside a finance.sqlite that is not encrypted");

    // vault.json and its copy both unreadable
    let (tmp, _fake, vault, db) = stocked("case12e");
    vault.set_password(&db, PASSWORD).unwrap();
    drop((vault, db));
    fs::write(tmp.path(VAULT_FILE), b"{").unwrap();
    fs::write(tmp.path(VAULT_BAK), b"").unwrap();
    assert_corrupt(&tmp.0, "vault.json and its copy vault.json.bak cannot be read");

    // vault.json unreadable and no copy
    let (tmp, _fake, vault, db) = stocked("case12f");
    vault.set_password(&db, PASSWORD).unwrap();
    drop((vault, db));
    fs::write(tmp.path(VAULT_FILE), b"{").unwrap();
    fs::remove_file(tmp.path(VAULT_BAK)).unwrap();
    assert_corrupt(&tmp.0, "vault.json cannot be read and there is no copy of it");

    // a vault.json of a later version: not this build's to touch, even with a good copy beside it
    let (tmp, _fake, vault, db) = stocked("case12g");
    vault.set_password(&db, PASSWORD).unwrap();
    drop((vault, db));
    let mut json: Json = serde_json::from_slice(&fs::read(tmp.path(VAULT_FILE)).unwrap()).unwrap();
    json["version"] = json!(2);
    fs::write(tmp.path(VAULT_FILE), serde_json::to_vec(&json).unwrap()).unwrap();
    assert_corrupt(&tmp.0, "vault.json is of version 2");

    // a journal that cannot be read
    let (tmp, _fake, vault, db) = stocked("case12h");
    vault.set_password(&db, PASSWORD).unwrap();
    drop((vault, db));
    fs::write(tmp.path(JOURNAL_FILE), b"{ what").unwrap();
    assert_corrupt(&tmp.0, "vault.op.json");

    // the lock and a conversion copy, but no database
    let (tmp, _fake, vault, db) = stocked("case12i");
    vault.set_password(&db, PASSWORD).unwrap();
    vault.lock(&db).unwrap();
    drop((vault, db));
    fs::rename(tmp.path(DB_FILE_NAME), tmp.path("finance.sqlite.vault-tmp")).unwrap();
    assert_corrupt(&tmp.0, "finance.sqlite.vault-tmp are here but finance.sqlite is not");
}

// ---------------------------------------------------------------------------
// Backup and restore
// ---------------------------------------------------------------------------

#[test]
fn a_backup_made_under_the_lock_is_encrypted_and_restores_under_it() {
    let (tmp, _fake, vault, db) = stocked("restore-same");
    vault.set_password(&db, PASSWORD).unwrap();
    let before = contents(&db);
    let snapshot = tmp.path("backups/tmp-5.sqlite");
    db.backup(&snapshot).unwrap();
    assert!(!is_plain_db(&snapshot));
    assert!(db::open_raw(&snapshot, None).is_err());
    assert!(db::check_database(&snapshot, Some(&with_keys(&vault, |_, k| k.db()))).is_ok());

    db.execute("DELETE FROM accounts", &[]).unwrap();
    assert_ne!(contents(&db), before);
    let vault_text = fs::read(tmp.path(VAULT_FILE)).unwrap();
    vault.restore(&db, &snapshot).unwrap();
    assert_eq!(contents(&db), before);
    assert_eq!(vault.status().state, "unlocked");
    assert_eq!(fs::read(tmp.path(VAULT_FILE)).unwrap(), vault_text, "the lock is untouched");
    assert!(!is_plain_db(&tmp.path(DB_FILE_NAME)));
    assert!(!tmp.path("finance.sqlite.restore-tmp").exists());
    assert_eq!(db.query("PRAGMA journal_mode", &[]).unwrap(), vec![vec![json!("wal")]]);
    // it survives a lock and an unlock with the same password
    vault.lock(&db).unwrap();
    vault.unlock(&db, PASSWORD).unwrap();
    assert_eq!(contents(&db), before);

    // a damaged backup is refused and the database stays
    let mut bytes = fs::read(&snapshot).unwrap();
    let middle = bytes.len() / 2;
    bytes[middle] ^= 0xff;
    fs::write(&snapshot, &bytes).unwrap();
    assert!(vault.restore(&db, &snapshot).is_err());
    assert_eq!(contents(&db), before);
}

#[test]
fn a_plain_backup_restored_under_a_lock_is_encrypted_with_the_locks_key() {
    // the backup: taken while there was no password
    let (tmp, fake, vault, db) = stocked("restore-plain");
    let before = contents(&db);
    let staged = tmp.path("backups/restore-5.sqlite");
    db.backup(&staged).unwrap();
    assert!(is_plain_db(&staged));
    vault.set_password(&db, PASSWORD).unwrap();
    // set_password deleted the plain snapshot along with the others; the screens write the zip's database there
    let (other_tmp, _f, _v, other) = stocked("restore-plain-src");
    other.backup(&other_tmp.path("x.sqlite")).unwrap();
    fs::copy(other_tmp.path("x.sqlite"), &staged).unwrap();
    assert!(is_plain_db(&staged));

    db.execute("DELETE FROM accounts", &[]).unwrap();
    let vault_text = fs::read(tmp.path(VAULT_FILE)).unwrap();
    vault.restore(&db, &staged).unwrap();
    assert_eq!(contents(&db), before);
    assert_eq!(vault.status().state, "unlocked");
    assert!(!is_plain_db(&tmp.path(DB_FILE_NAME)), "the database on disk is encrypted");
    assert!(db::open_raw(&tmp.path(DB_FILE_NAME), None).is_err());
    assert_eq!(fs::read(tmp.path(VAULT_FILE)).unwrap(), vault_text, "the password is still the current one");
    assert!(is_plain_db(&staged), "the staged file is the screens' to remove, and was only read");
    assert!(!tmp.path("backups/restore-5.sqlite-wal").exists());
    // the kept copies of a plain backup come through the file command and are encrypted
    vault.write_file(&s(&tmp.path("imports/from-backup.pdf")), b"plain in the zip").unwrap();
    assert!(fs::read(tmp.path("imports/from-backup.pdf")).unwrap().starts_with(MAGIC));
    drop((vault, db));
    let (vault, db) = app_with(&tmp.0, &fake);
    vault.unlock(&db, PASSWORD).unwrap();
    assert_eq!(contents(&db), before);
    // a staged plain file left behind is scratch: the unlock removed it
    assert!(!staged.exists());
}

#[test]
fn a_backup_with_another_lock_needs_its_password_and_then_brings_its_lock() {
    let backup = other_backup();
    for own_password in [Some(PASSWORD), None] {
        let (tmp, fake, vault, db) = stocked("adopt");
        if let Some(password) = own_password {
            vault.set_password(&db, password).unwrap();
            vault.touch_id_set(true, "x").unwrap();
            assert!(vault.status().touch_id.enabled);
        }
        let before = contents(&db);
        let printed = print(&db);
        let old_vault = fs::read(tmp.path(VAULT_FILE)).ok();
        let staged = tmp.path("backups/restore-7.sqlite");
        db.backup(&tmp.path("backups/pre-restore-7.sqlite")).unwrap();
        fs::copy(&backup.snapshot, &staged).unwrap();

        // without the backup's password: refused, nothing changes
        let on_disk = tree(&tmp.0);
        let err = vault.restore(&db, &staged).unwrap_err();
        assert!(err.contains("locked with a password that has not been given"), "{err}");
        assert_eq!(contents(&db), before);
        // a wrong password for the backup: said so, nothing kept, nothing written
        assert_eq!(vault.adopt(&backup.vault_text, "wrong password").unwrap_err(), "vault:wrong_password");
        assert_eq!(vault.adopt(&backup.vault_text, PASSWORD).unwrap_err(), "vault:wrong_password");
        assert!(vault.restore(&db, &staged).is_err());
        assert_eq!(vault.adopt("{ not a vault", OTHER).unwrap_err(), "vault:corrupt: this backup's vault.json cannot be read");
        // the right one: still nothing on disk changes until the restore
        vault.adopt(&backup.vault_text, OTHER).unwrap();
        assert_eq!(tree(&tmp.0), on_disk, "adopt writes nothing");
        assert_eq!(fs::read(tmp.path(VAULT_FILE)).ok(), old_vault);
        assert_eq!(vault.status().state, if own_password.is_some() { "unlocked" } else { "none" });

        vault.restore(&db, &staged).unwrap();
        assert_eq!(vault.status().state, "unlocked");
        assert_eq!(contents(&db), backup.contents);
        let backup_key_id = serde_json::from_str::<Json>(&backup.vault_text).unwrap()["keyId"].as_str().unwrap().to_string();
        assert_eq!(vault.status().key_id, Some(backup_key_id));
        assert!(!vault.status().touch_id.enabled, "Touch ID is off");
        assert!(fake.keys.lock().unwrap().is_empty() && !tmp.path(TOUCH_ID_FILE).exists());
        assert!(!tmp.path(JOURNAL_FILE).exists() && !tmp.path("finance.sqlite.restore-tmp").exists());
        // the live vault.json is the backup's (same wrap), with nothing of the old lock left in it
        let live: Json = serde_json::from_slice(&fs::read(tmp.path(VAULT_FILE)).unwrap()).unwrap();
        assert_eq!(live, serde_json::from_str::<Json>(&backup.vault_text).unwrap());
        assert_eq!(fs::read(tmp.path(VAULT_FILE)).unwrap(), fs::read(tmp.path(VAULT_BAK)).unwrap());

        // the snapshot taken before the restore is under the adopted key, whole
        let key = with_keys(&vault, |_, k| k.db());
        let snapshot = db::open_raw(&tmp.path("backups/pre-restore-7.sqlite"), Some(&key)).unwrap();
        assert_eq!(fingerprint(&snapshot, "main").unwrap(), printed);
        drop(snapshot);
        assert!(!is_plain_db(&tmp.path("backups/pre-restore-7.sqlite")));
        // kept copies that were still there are under it too
        assert_eq!(vault.read_file(&s(&tmp.path("imports/2024/hdfc.pdf"))).unwrap(), b"%PDF-1.7 hdfc statement");
        assert!(fs::read(tmp.path("imports/2024/hdfc.pdf")).unwrap().starts_with(MAGIC));
        // the backup's own kept copies, already encrypted with its key, go in raw or through the command alike
        fs::write(tmp.path("imports/other.pdf"), &backup.kept).unwrap();
        assert_eq!(vault.read_file(&s(&tmp.path("imports/other.pdf"))).unwrap(), b"the other app's statement");
        vault.write_file(&s(&tmp.path("imports/other-2.pdf")), &backup.kept).unwrap();
        assert_eq!(fs::read(tmp.path("imports/other-2.pdf")).unwrap(), backup.kept);

        // the app's password is now the backup's
        vault.lock(&db).unwrap();
        if let Some(password) = own_password {
            assert_eq!(vault.unlock(&db, password).unwrap_err(), "vault:wrong_password");
        }
        vault.unlock(&db, OTHER).unwrap();
        assert_eq!(contents(&db), backup.contents);
        drop((vault, db));
        let (vault, db) = app_with(&tmp.0, &fake);
        assert_eq!(vault.status().state, "locked");
        vault.unlock(&db, OTHER).unwrap();
        assert_eq!(contents(&db), backup.contents);
    }
}

#[test]
fn an_adopted_lock_is_used_up_by_one_restore_and_dropped_by_everything_else() {
    let backup = other_backup();
    let (tmp, _fake, vault, db) = stocked("adopt-drop");
    vault.set_password(&db, PASSWORD).unwrap();
    let before = contents(&db);
    let staged = tmp.path("backups/restore-7.sqlite");
    fs::copy(&backup.snapshot, &staged).unwrap();
    let pending = |vault: &Vault| vault.guard().adoption.is_some();

    // a restore that fails uses it up: the staged file is not the backup's database
    vault.adopt(&backup.vault_text, OTHER).unwrap();
    assert!(pending(&vault));
    fs::write(&staged, vec![0x33u8; 8192]).unwrap();
    let err = vault.restore(&db, &staged).unwrap_err();
    assert!(err.contains("does not open with the password given for it"), "{err}");
    assert!(!pending(&vault));
    assert_eq!(contents(&db), before);
    assert_eq!(vault.status().state, "unlocked");
    fs::copy(&backup.snapshot, &staged).unwrap();
    assert!(vault.restore(&db, &staged).is_err(), "the password has to be given again");
    assert_eq!(contents(&db), before);

    // a restore of something else uses it up
    vault.adopt(&backup.vault_text, OTHER).unwrap();
    db.backup(&tmp.path("backups/tmp-own.sqlite")).unwrap();
    vault.restore(&db, &tmp.path("backups/tmp-own.sqlite")).unwrap();
    assert!(!pending(&vault));

    // another adopt that fails, a lock, a delete of all data: each drops it
    vault.adopt(&backup.vault_text, OTHER).unwrap();
    assert_eq!(vault.adopt(&backup.vault_text, "wrong password").unwrap_err(), "vault:wrong_password");
    assert!(!pending(&vault));
    vault.adopt(&backup.vault_text, OTHER).unwrap();
    vault.lock(&db).unwrap();
    assert!(!pending(&vault));
    vault.unlock(&db, PASSWORD).unwrap();
    assert!(vault.restore(&db, &staged).is_err());
    assert_eq!(contents(&db), before);
    vault.adopt(&backup.vault_text, OTHER).unwrap();
    vault.reset(&db).unwrap();
    assert!(!pending(&vault));
    // nothing of it was ever on disk
    assert_eq!(names(&tmp.0), vec![DB_FILE_NAME, "finance.sqlite-shm", "finance.sqlite-wal"]);
}

#[test]
fn restore_with_no_password_is_as_it_was() {
    let (tmp, _fake, vault, db) = stocked("restore-none");
    let before = contents(&db);
    let snapshot = tmp.path("backups/tmp-5.sqlite");
    db.backup(&snapshot).unwrap();
    assert!(is_plain_db(&snapshot));
    db.execute("DELETE FROM accounts", &[]).unwrap();
    vault.restore(&db, &snapshot).unwrap();
    assert_eq!(contents(&db), before);
    assert_eq!(vault.status().state, "none");
    assert!(is_plain_db(&tmp.path(DB_FILE_NAME)));
    fs::write(&snapshot, b"definitely not a database").unwrap();
    assert!(vault.restore(&db, &snapshot).is_err());
    fs::write(&snapshot, b"").unwrap();
    let err = vault.restore(&db, &snapshot).unwrap_err();
    assert!(err.contains("not a SQLite database"), "{err}");
    assert_eq!(contents(&db), before);
}

#[test]
fn an_unlocked_copy_is_a_plain_database_with_everything_in_it() {
    let (tmp, _fake, vault, db) = stocked("export");
    let printed = print(&db);
    // with no password it is a snapshot like any other
    let dest = tmp.path("backups/tmp-unlocked-1.sqlite");
    vault.export_plain(&db, &dest).unwrap();
    assert!(is_plain_db(&dest));
    vault.set_password(&db, PASSWORD).unwrap();
    assert!(!dest.exists());

    vault.export_plain(&db, &dest).unwrap();
    assert!(is_plain_db(&dest));
    assert_eq!(fingerprint(&db::open_raw(&dest, None).unwrap(), "main").unwrap(), printed);
    assert!(!is_plain_db(&tmp.path(DB_FILE_NAME)), "the database itself stays encrypted");
    db.execute("INSERT INTO notes VALUES ('still writable')", &[]).unwrap();
    // an older file of the same name is replaced
    vault.export_plain(&db, &dest).unwrap();
    assert_eq!(
        db::open_raw(&dest, None).unwrap().query_row("SELECT count(*) FROM notes", [], |r| r.get::<_, i64>(0)).unwrap(),
        4
    );
}

// ---------------------------------------------------------------------------
// Touch ID
// ---------------------------------------------------------------------------

#[test]
fn touch_id_unlocks_only_after_the_system_says_yes() {
    let (tmp, fake, vault, db) = stocked("touch");
    vault.set_password(&db, PASSWORD).unwrap();
    let before = contents(&db);
    assert_eq!(vault.status().touch_id, TouchId { available: true, enabled: false });

    // turning it on asks once; a no leaves it off and stores nothing
    *fake.answer.lock().unwrap() = Err(NoTouch::Cancelled);
    assert_eq!(vault.touch_id_set(true, "x").unwrap_err(), "vault:touch_id_cancelled");
    assert!(fake.keys.lock().unwrap().is_empty() && !vault.status().touch_id.enabled);
    fake.available.store(false, Ordering::SeqCst);
    assert_eq!(vault.touch_id_set(true, "x").unwrap_err(), "vault:touch_id_unavailable");
    assert_eq!(vault.status().touch_id, TouchId { available: false, enabled: false });
    fake.available.store(true, Ordering::SeqCst);
    *fake.answer.lock().unwrap() = Ok(());
    let asked = fake.prompts.load(Ordering::SeqCst);
    vault.touch_id_set(true, "x").unwrap();
    assert_eq!(fake.prompts.load(Ordering::SeqCst), asked + 1);
    assert!(vault.status().touch_id.enabled);
    let key_id = vault.status().key_id.unwrap();
    assert_eq!(fake.keys.lock().unwrap().keys().cloned().collect::<Vec<_>>(), vec![key_id.clone()]);
    // the setting on disk says which lock, not the key
    let mark = fs::read(tmp.path(TOUCH_ID_FILE)).unwrap();
    let dek = with_keys(&vault, |_, keys| keys.dek.clone());
    assert!(!mark.windows(8).any(|w| w == &dek[..8]));

    vault.lock(&db).unwrap();
    // a no: still locked
    *fake.answer.lock().unwrap() = Err(NoTouch::Cancelled);
    assert_eq!(vault.unlock_touch_id(&db, "x").unwrap_err(), "vault:touch_id_cancelled");
    assert_eq!(vault.status().state, "locked");
    *fake.answer.lock().unwrap() = Err(NoTouch::Unavailable);
    assert_eq!(vault.unlock_touch_id(&db, "x").unwrap_err(), "vault:touch_id_unavailable");
    assert!(vault.status().touch_id.enabled, "a no does not turn it off");
    // a yes
    *fake.answer.lock().unwrap() = Ok(());
    vault.unlock_touch_id(&db, "x").unwrap();
    assert_eq!(vault.status().state, "unlocked");
    assert_eq!(contents(&db), before);
    // a changed password does not change the key, so Touch ID still opens it
    vault.change_password(PASSWORD, OTHER).unwrap();
    vault.lock(&db).unwrap();
    vault.unlock_touch_id(&db, "x").unwrap();
    assert_eq!(contents(&db), before);

    // turned off: the item is gone, and it is not offered
    vault.touch_id_set(false, "x").unwrap();
    assert!(fake.keys.lock().unwrap().is_empty() && !tmp.path(TOUCH_ID_FILE).exists());
    vault.lock(&db).unwrap();
    let asked = fake.prompts.load(Ordering::SeqCst);
    assert_eq!(vault.unlock_touch_id(&db, "x").unwrap_err(), "vault:touch_id_unavailable");
    assert_eq!(fake.prompts.load(Ordering::SeqCst), asked, "nothing is asked when it is off");
    vault.unlock(&db, OTHER).unwrap();
}

#[test]
fn a_keychain_key_that_is_not_this_locks_is_stale_and_is_deleted() {
    type Spoil = fn(&mut BTreeMap<String, Vec<u8>>, &str);
    let spoils: [Spoil; 3] = [
        |keys, id| {
            keys.insert(id.to_string(), vec![9u8; 32]);
        },
        |keys, id| {
            keys.insert(id.to_string(), vec![1, 2, 3]);
        },
        |keys, id| {
            keys.remove(id);
        },
    ];
    for spoil in spoils {
        let (tmp, fake, vault, db) = stocked("stale");
        vault.set_password(&db, PASSWORD).unwrap();
        let before = contents(&db);
        vault.touch_id_set(true, "x").unwrap();
        let key_id = vault.status().key_id.unwrap();
        vault.lock(&db).unwrap();
        spoil(&mut fake.keys.lock().unwrap(), &key_id);
        let database = fs::read(tmp.path(DB_FILE_NAME)).unwrap();
        assert_eq!(vault.unlock_touch_id(&db, "x").unwrap_err(), "vault:touch_id_stale");
        assert_eq!(vault.status().state, "locked");
        assert!(fake.keys.lock().unwrap().is_empty() && !tmp.path(TOUCH_ID_FILE).exists());
        assert!(!vault.status().touch_id.enabled);
        assert_eq!(fs::read(tmp.path(DB_FILE_NAME)).unwrap(), database);
        assert_eq!(vault.unlock_touch_id(&db, "x").unwrap_err(), "vault:touch_id_unavailable");
        vault.unlock(&db, PASSWORD).unwrap();
        assert_eq!(contents(&db), before);
    }
}

// ---------------------------------------------------------------------------
// Delete all data
// ---------------------------------------------------------------------------

#[test]
fn deleting_all_data_from_the_lock_screen_leaves_an_empty_app_with_no_password() {
    let (tmp, fake, vault, db) = stocked("reset");
    vault.set_password(&db, PASSWORD).unwrap();
    vault.touch_id_set(true, "x").unwrap();
    db.backup(&tmp.path("backups/pre-restore-5.sqlite")).unwrap();
    drop((vault, db));

    let (vault, db) = app_with(&tmp.0, &fake);
    assert_eq!(vault.status().state, "locked");
    vault.reset(&db).unwrap();
    assert_eq!(vault.status(), Status { state: "none", touch_id: TouchId { available: true, enabled: false }, key_id: None, passwords_file: false, problem: None });
    assert_eq!(names(&tmp.0), vec![DB_FILE_NAME, "finance.sqlite-shm", "finance.sqlite-wal"]);
    assert!(tmp.path("imports").is_dir() && tmp.path("backups").is_dir(), "the folders stay, empty");
    assert!(fake.keys.lock().unwrap().is_empty());
    // an openable, empty, plain database, there and after the reload the screens do
    assert!(is_plain_db(&tmp.path(DB_FILE_NAME)));
    assert_eq!(db.query("SELECT count(*) FROM sqlite_master", &[]).unwrap(), vec![vec![json!(0)]]);
    db.execute("CREATE TABLE t (v TEXT)", &[]).unwrap();
    drop((vault, db));
    let (vault, db) = app_with(&tmp.0, &fake);
    assert_eq!(vault.status().state, "none");
    assert_eq!(db.query("SELECT count(*) FROM t", &[]).unwrap(), vec![vec![json!(0)]]);
    // and from there everything works again
    vault.set_password(&db, OTHER).unwrap();
    assert_eq!(vault.status().state, "unlocked");

    // with no password it is the same delete
    let (tmp, _fake, vault, db) = stocked("reset-none");
    vault.reset(&db).unwrap();
    assert_eq!(vault.status().state, "none");
    assert_eq!(names(&tmp.0), vec![DB_FILE_NAME, "finance.sqlite-shm", "finance.sqlite-wal"]);
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

#[test]
fn status_answers_while_a_change_holds_the_state() {
    let (_tmp, _fake, vault, db) = stocked("status");
    vault.set_password(&db, PASSWORD).unwrap();
    let held = vault.guard();
    let status = vault.status();
    assert_eq!(status.state, "unlocked");
    drop(held);
    assert_eq!(serde_json::to_value(vault.status()).unwrap(), json!({
        "state": "unlocked",
        "touchId": { "available": true, "enabled": false },
        "keyId": status.key_id,
        "passwordsFile": false,
    }));
    vault.lock(&db).unwrap();
    assert_eq!(serde_json::to_value(vault.status()).unwrap()["state"], json!("locked"));
    let none = TempDir::new("status-none");
    let (vault, _db) = app(&none.0);
    assert_eq!(serde_json::to_value(vault.status()).unwrap(), json!({
        "state": "none",
        "touchId": { "available": true, "enabled": false },
        "keyId": null,
        "passwordsFile": false,
    }));
}

// ---------------------------------------------------------------------------
// One copy of the app at a time
// ---------------------------------------------------------------------------

fn copy_of_the_app(dir: &Path) -> (Vault, Db) {
    start_alone(dir, Box::new(Shared(Fake::new())), LIGHT, std::time::Duration::ZERO).expect("start")
}

#[test]
fn a_second_copy_of_the_app_opens_nothing_and_changes_nothing() {
    let tmp = TempDir::new("second");
    let (first, first_db) = copy_of_the_app(&tmp.0);
    seed(&first_db);
    first.set_password(&first_db, PASSWORD).unwrap();
    let kept = s(&tmp.path("imports/a.pdf"));
    first.write_file(&kept, b"statement").unwrap();
    // what a start would finish or tidy away: the second copy leaves it to the first
    fs::write(tmp.path("vault.json.tmp"), b"half").unwrap();
    let before = tree(&tmp.0);

    let (second, db) = copy_of_the_app(&tmp.0);
    assert!(second.is_second_copy() && !first.is_second_copy());
    assert_eq!(second.status(), Status { state: "elsewhere", key_id: None, problem: None, ..second.status() });
    let already = "vault:already_open";
    for said in [
        second.set_password(&db, OTHER).map(|_| ()).unwrap_err(),
        second.unlock(&db, PASSWORD).unwrap_err(),
        second.unlock_touch_id(&db, "x").unwrap_err(),
        second.change_password(PASSWORD, OTHER).unwrap_err(),
        second.remove_password(&db, PASSWORD).unwrap_err(),
        second.reset(&db).unwrap_err(),
        second.touch_id_set(true, "x").unwrap_err(),
        second.read_file(&kept).unwrap_err(),
        second.write_file(&kept, b"other").unwrap_err(),
        second.export_plain(&db, &tmp.path("backups/plain.sqlite")).unwrap_err(),
        second.adopt("{}", PASSWORD).unwrap_err(),
        second.restore(&db, &tmp.path("finance.sqlite")).unwrap_err(),
        db.query("SELECT 1", &[]).unwrap_err(),
        db.execute("DELETE FROM accounts", &[]).unwrap_err(),
    ] {
        assert_eq!(said, already);
    }
    second.lock(&db).unwrap();
    assert_eq!(second.passwords_write(Some("[]")), Err(NotSaved::Locked));
    assert_eq!(tree(&tmp.0), before);

    // the first goes on as if nothing had been, and once it closes the next one opens
    assert_eq!(first_db.query("SELECT count(*) FROM accounts", &[]).unwrap()[0][0], json!(3));
    drop((first, first_db, second, db));
    let (next, _db) = copy_of_the_app(&tmp.0);
    assert_eq!(next.status().state, "locked");
}

#[test]
fn nothing_the_app_does_to_its_data_lets_a_second_copy_in() {
    let tmp = TempDir::new("held");
    let (vault, db) = copy_of_the_app(&tmp.0);
    let shut_out = |after: &str| {
        let (second, _db) = copy_of_the_app(&tmp.0);
        assert!(second.is_second_copy(), "after {after}");
        assert!(tmp.path(OPEN_FILE).exists(), "after {after}");
    };
    seed(&db);
    let plain = tmp.path("backups/plain.sqlite");
    db.backup(&plain).unwrap();
    vault.restore(&db, &plain).unwrap();
    shut_out("a restore");
    vault.set_password(&db, PASSWORD).unwrap();
    shut_out("a password set");
    vault.lock(&db).unwrap();
    vault.unlock(&db, PASSWORD).unwrap();
    shut_out("a lock and an unlock");
    let theirs = other_backup();
    vault.adopt(&theirs.vault_text, OTHER).unwrap();
    vault.restore(&db, &theirs.snapshot).unwrap();
    shut_out("a restore that brought another lock");
    vault.remove_password(&db, OTHER).unwrap();
    shut_out("a password removed");
    vault.set_password(&db, PASSWORD).unwrap();
    vault.lock(&db).unwrap();
    vault.reset(&db).unwrap();
    shut_out("a delete of all data from the lock screen");
}

/// Not a test of its own: the process the next one starts and kills. It opens the app on the folder it is given and waits.
#[test]
fn the_copy_that_is_killed() {
    let Ok(dir) = std::env::var("KANTHA_TEST_HOLD") else { return };
    let dir = PathBuf::from(dir);
    let _app = copy_of_the_app(&dir);
    fs::write(dir.join("ready"), b"").unwrap();
    std::thread::sleep(std::time::Duration::from_secs(60));
}

#[test]
fn a_copy_that_was_killed_leaves_nothing_that_keeps_the_next_one_out() {
    let tmp = TempDir::new("killed");
    let mut other = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "vault::tests::the_copy_that_is_killed"])
        .env("KANTHA_TEST_HOLD", &tmp.0)
        .stdout(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let until = std::time::Instant::now() + std::time::Duration::from_secs(30);
    while !tmp.path("ready").exists() && std::time::Instant::now() < until {
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    let held = copy_of_the_app(&tmp.0).0.is_second_copy();
    other.kill().unwrap();
    other.wait().unwrap();
    assert!(held, "another process has it");
    // the file is still there, and locks nobody out
    assert!(tmp.path(OPEN_FILE).exists());
    let (vault, _db) = copy_of_the_app(&tmp.0);
    assert_eq!(vault.status().state, "none");
}

#[test]
fn a_copy_that_starts_as_another_closes_waits_for_it() {
    let tmp = TempDir::new("closing");
    let first = copy_of_the_app(&tmp.0);
    std::thread::scope(|scope| {
        scope.spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(100));
            drop(first);
        });
        let (next, _db) = start_alone(&tmp.0, Box::new(Shared(Fake::new())), LIGHT, std::time::Duration::from_secs(20)).unwrap();
        assert_eq!(next.status().state, "none");
    });
}

// ---------------------------------------------------------------------------
// A copy of a real database (run by hand)
// ---------------------------------------------------------------------------

/// Runs only when `VAULT_REAL_COPY=/path/to/a/copy.sqlite` is set: the file (and a `-wal` beside it, if there is one)
/// is copied into a temp directory, a password is set at the real cost, the app is locked and unlocked, and the
/// password is removed; after each step every table must hold the same rows (count, row numbers and every value) and
/// the schema must be the same. The given file is only read.
#[test]
fn real_copy_keeps_every_row() {
    let Some(given) = std::env::var_os("VAULT_REAL_COPY") else {
        return;
    };
    let given = PathBuf::from(given);
    let tmp = TempDir::new("real-copy");
    fs::copy(&given, tmp.path(DB_FILE_NAME)).expect("copy the database given in VAULT_REAL_COPY");
    let wal = with_suffix(&given, "-wal");
    if wal.exists() {
        fs::copy(&wal, tmp.path("finance.sqlite-wal")).expect("copy its -wal");
    }
    let (vault, db) = start_with(&tmp.0, Box::new(Shared(Fake::new())), REAL_COST).expect("start");
    assert_eq!(vault.status().state, "none", "{:?}", vault.status().problem);
    let before = print(&db);
    let rows: u64 = before.tables.values().map(|t| t.rows).sum();
    println!("VAULT_REAL_COPY: {} tables, {rows} rows", before.tables.len());
    for (name, table) in &before.tables {
        println!("  {name}: {}", table.rows);
    }
    let same = |step: &str, db: &Db| {
        let now = print(db);
        if let Some(what) = difference(&before, &now) {
            panic!("after {step}: {what}");
        }
        assert_eq!(now, before, "after {step}");
        for (name, table) in &before.tables {
            assert_eq!(now.tables[name].rows, table.rows, "after {step}: {name}");
        }
        println!("after {step}: every table holds the same rows");
    };

    let started = std::time::Instant::now();
    vault.set_password(&db, PASSWORD).expect("set password");
    println!("set password took {:?}", started.elapsed());
    assert!(!is_plain_db(&tmp.path(DB_FILE_NAME)));
    assert!(db::open_raw(&tmp.path(DB_FILE_NAME), None).is_err());
    same("setting a password", &db);

    vault.lock(&db).expect("lock");
    assert_eq!(vault.unlock(&db, "not the password").unwrap_err(), "vault:wrong_password");
    vault.unlock(&db, PASSWORD).expect("unlock");
    same("locking and unlocking", &db);

    let started = std::time::Instant::now();
    vault.remove_password(&db, PASSWORD).expect("remove password");
    println!("remove password took {:?}", started.elapsed());
    assert!(is_plain_db(&tmp.path(DB_FILE_NAME)));
    assert_eq!(vault.status().state, "none");
    same("removing the password", &db);
}
