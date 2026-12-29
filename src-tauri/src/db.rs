//! SQLite access for the webview, exposed as Tauri commands.
//!
//! A single `rusqlite::Connection` lives behind a mutex in managed state and
//! every command serialises through it. The frontend `Executor` maps 1:1 onto
//! `db_query` / `db_execute` / `db_batch`; `db_backup` / `db_restore` back the
//! zip backup feature; `db_path` is informational.
//!
//! The commands are thin wrappers over `Db` methods so the SQL plumbing can be
//! unit-tested without a Tauri runtime (`cargo test`).
//!
//! The library underneath is SQLCipher. With no key it reads and writes plain SQLite files, as before. While
//! a password is set (`src/vault.rs`) the connection is opened with a raw 256-bit key and the file is encrypted; while the
//! app is locked there is no connection at all and every command here answers `vault:locked`.

use std::{
    fmt, fs,
    io::Read,
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard},
    time::Duration,
};

use rusqlite::{
    Connection, limits::Limit, params_from_iter,
    types::{Value as SqlValue, ValueRef},
};
use serde::{Deserialize, Serialize};
use serde_json::Value as Json;
use tauri::{Manager, State};
use zeroize::Zeroizing;

use crate::vault::Vault;

pub const DB_FILE_NAME: &str = "finance.sqlite";

/// The key an encrypted database is opened with: 32 bytes that SQLCipher uses as they are (a "raw key", so it runs no
/// password stretching of its own). Wiped from memory when dropped; never printed.
#[derive(Clone)]
pub struct DbKey(Zeroizing<[u8; 32]>);

impl DbKey {
    pub fn new(bytes: Zeroizing<[u8; 32]>) -> Self {
        Self(bytes)
    }

    /// SQLCipher's spelling of a raw key: `x'<64 hex digits>'`.
    pub(crate) fn literal(&self) -> Zeroizing<String> {
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let mut out = Zeroizing::new(String::with_capacity(67));
        out.push_str("x'");
        for byte in self.0.iter() {
            out.push(HEX[usize::from(byte >> 4)] as char);
            out.push(HEX[usize::from(byte & 15)] as char);
        }
        out.push('\'');
        out
    }
}

impl fmt::Debug for DbKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("DbKey(..)")
    }
}

/// Why there is no connection, when that is on purpose.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Shut {
    /// A password is set and the app is locked.
    Locked,
    /// What is on disk is not a state the app can open; the text says what was found.
    Corrupt(String),
    /// Another copy of the app has this data open.
    Elsewhere,
}

/// What the mutex guards: the live connection (None while locked, and briefly while files are swapped), the key it was
/// opened with (None for a plain database) and, when it is closed on purpose, why.
pub struct Slot {
    conn: Option<Connection>,
    key: Option<DbKey>,
    shut: Option<Shut>,
}

/// Managed state: the connection slot and the path of the database file.
pub struct Db {
    slot: Mutex<Slot>,
    pub path: PathBuf,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExecResult {
    pub changes: u64,
    pub last_insert_rowid: i64,
}

#[derive(Deserialize)]
pub struct BatchStatement {
    pub sql: String,
    #[serde(default)]
    pub params: Option<Vec<Json>>,
}

impl Db {
    /// Open (creating if needed) the plain database at `path`, creating its parent directory.
    pub fn open(path: PathBuf) -> Result<Self, String> {
        let conn = open_connection(&path, None)?;
        Ok(Self {
            slot: Mutex::new(Slot { conn: Some(conn), key: None, shut: None }),
            path,
        })
    }

    /// The database at `path` with no connection yet: the app starts like this while a password is set.
    pub fn closed(path: PathBuf, why: Shut) -> Self {
        Self {
            slot: Mutex::new(Slot { conn: None, key: None, shut: Some(why) }),
            path,
        }
    }

    /// The slot, held: for the app lock, which closes, swaps and reopens the database under it (`src/vault.rs`).
    pub(crate) fn hold(&self) -> Result<Held<'_>, String> {
        Ok(Held { slot: self.lock()?, path: &self.path })
    }

    /// Run a statement that returns rows. Rows come back as arrays in column order.
    pub fn query(&self, sql: &str, params: &[Json]) -> Result<Vec<Vec<Json>>, String> {
        let guard = self.lock()?;
        query_rows(guard.live()?, sql, params)
    }

    /// Run a single statement and report affected rows + last inserted rowid.
    pub fn execute(&self, sql: &str, params: &[Json]) -> Result<ExecResult, String> {
        let guard = self.lock()?;
        run_statement(guard.live()?, sql, params)
    }

    /// Run every statement inside one transaction; any failure rolls all of them back.
    pub fn batch(&self, statements: &[BatchStatement]) -> Result<(), String> {
        let mut guard = self.lock()?;
        let conn = guard.live_mut()?;
        let tx = conn.transaction().map_err(sql_err)?;
        for (index, statement) in statements.iter().enumerate() {
            run_statement(
                &tx,
                &statement.sql,
                statement.params.as_deref().unwrap_or(&[]),
            )
            .map_err(|e| format!("batch statement {} failed: {e}", index + 1))?;
        }
        // Dropping `tx` without commit (on any `?` above) rolls back.
        tx.commit().map_err(sql_err)
    }

    /// Write a consistent snapshot of the database to `dest` (replacing it if present). The snapshot of an encrypted
    /// database is encrypted with the same key (SQLCipher's `VACUUM INTO` keys the new file like the one it copies).
    pub fn backup(&self, dest: &Path) -> Result<(), String> {
        let guard = self.lock()?;
        // while locked nothing is written, not even the removal of an older file
        let conn = guard.live()?;
        if dest.exists() {
            fs::remove_file(dest).map_err(|e| format!("cannot replace {}: {e}", dest.display()))?;
        }
        if let Some(parent) = dest.parent()
            && !parent.as_os_str().is_empty()
        {
            fs::create_dir_all(parent)
                .map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
        }
        // the one statement that writes another file: allowed for this alone (`open_connection`), while the lock is held
        conn.set_limit(Limit::SQLITE_LIMIT_ATTACHED, 1).map_err(sql_err)?;
        let copied = conn.execute("VACUUM INTO ?1", [dest.to_string_lossy().as_ref()]);
        conn.set_limit(Limit::SQLITE_LIMIT_ATTACHED, 0).map_err(sql_err)?;
        copied.map_err(|e| format!("backup to {} failed: {e}", dest.display()))?;
        Ok(())
    }

    /// Replace the live database with the database file at `src`, which must be one the live key opens: a plain SQLite
    /// file while no password is set, a file encrypted with the same key while one is. (A backup of another kind goes
    /// through `Vault::restore`, which converts it or takes over its lock first.)
    ///
    /// Closes the connection, puts a copy of `src` in the database's place, removes `-wal` / `-shm` and reopens.
    /// Whatever happens, the connection is reopened on the file that ends up on disk so the app keeps working.
    pub fn restore(&self, src: &Path) -> Result<(), String> {
        let mut held = self.hold()?;
        held.live()?;
        let key = held.key().cloned();
        match &key {
            None => validate_sqlite_file(src)?,
            Some(key) => check_database(src, Some(key))?,
        }
        // Copy next to the live file first so a failed copy (disk full, source gone) leaves the
        // current database untouched; the rename is atomic on the same volume.
        let staged = with_suffix(&self.path, RESTORE_SUFFIX);
        if let Err(e) = copy_synced(src, &staged) {
            let _ = fs::remove_file(&staged);
            return Err(e);
        }
        match held.swap_in(&staged, key.clone()) {
            Ok(()) => Ok(()),
            Err(failed) if failed.swapped => Err(swapped(&failed.why)),
            Err(failed) => {
                let _ = fs::remove_file(&staged);
                match held.open(key) {
                    Ok(()) => Err(failed.why),
                    Err(e) => Err(format!(
                        "{}; additionally the database could not be reopened: {e}",
                        failed.why
                    )),
                }
            }
        }
    }

    fn lock(&self) -> Result<MutexGuard<'_, Slot>, String> {
        self.slot
            .lock()
            .map_err(|_| "database lock poisoned".to_string())
    }
}

impl Slot {
    fn live(&self) -> Result<&Connection, String> {
        match &self.conn {
            Some(conn) => Ok(conn),
            None => Err(self.why_not()),
        }
    }

    fn live_mut(&mut self) -> Result<&mut Connection, String> {
        if self.conn.is_none() {
            return Err(self.why_not());
        }
        self.conn.as_mut().ok_or_else(not_open)
    }

    fn why_not(&self) -> String {
        match &self.shut {
            Some(Shut::Locked) => "vault:locked".to_string(),
            Some(Shut::Corrupt(what)) => format!("vault:corrupt: {what}"),
            Some(Shut::Elsewhere) => "vault:already_open".to_string(),
            None => not_open(),
        }
    }
}

/// A swap that did not go through. `swapped` says whether the new file is already in the database's place (then it
/// only failed to reopen); when it is false the old file is untouched and still closed.
pub(crate) struct SwapFailed {
    pub swapped: bool,
    pub why: String,
}

/// The connection slot, held by the app lock for as long as it works on the database files: nothing else can query,
/// write or reopen meanwhile.
pub(crate) struct Held<'a> {
    slot: MutexGuard<'a, Slot>,
    path: &'a Path,
}

impl Held<'_> {
    /// The live connection, or why there is none (`vault:locked`, ...).
    pub(crate) fn live(&self) -> Result<&Connection, String> {
        self.slot.live()
    }

    /// The key the live connection was opened with; None for a plain database or when closed.
    pub(crate) fn key(&self) -> Option<&DbKey> {
        self.slot.key.as_ref()
    }

    /// Fold the write-ahead log into the file and close the connection, so the file alone is the whole database.
    /// Nothing to do when already closed. On failure the connection stays as it was.
    pub(crate) fn close(&mut self) -> Result<(), String> {
        let Some(conn) = self.slot.conn.take() else {
            return Ok(());
        };
        let busy: Result<i64, _> = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0));
        match busy {
            Ok(0) => {}
            Ok(_) => {
                self.slot.conn = Some(conn);
                return Err("cannot close database: its write-ahead log is in use".to_string());
            }
            Err(e) => {
                self.slot.conn = Some(conn);
                return Err(format!("cannot close database: {e}"));
            }
        }
        if let Err((conn, e)) = conn.close() {
            self.slot.conn = Some(conn);
            return Err(format!("cannot close database: {e}"));
        }
        Ok(())
    }

    /// Close for locking: the same, but a connection that will not close tidily is dropped all the same (SQLite still
    /// closes it), because the app must end up locked. The key is forgotten.
    pub(crate) fn shut(&mut self, why: Shut) {
        if self.close().is_err() {
            self.slot.conn = None;
        }
        self.slot.key = None;
        self.slot.shut = Some(why);
    }

    /// Open the database file with `key` (None: plain). On failure there is no connection and no key.
    pub(crate) fn open(&mut self, key: Option<DbKey>) -> Result<(), String> {
        self.slot.conn = None;
        self.slot.key = None;
        let conn = open_connection(self.path, key.as_ref())?;
        self.slot.conn = Some(conn);
        self.slot.key = key;
        self.slot.shut = None;
        Ok(())
    }

    /// Put `staged` (a whole, synced database file beside the live one) in the database's place and open it with `key`.
    ///
    /// The rename is the one step that changes the database, and it is atomic: before it the old file is whole, after
    /// it the new one is. The old file's `-wal` / `-shm` go first: after a clean close they are empty or gone, and left
    /// behind they would be replayed into the new file. A log that still holds changes stops the swap instead.
    pub(crate) fn swap_in(&mut self, staged: &Path, key: Option<DbKey>) -> Result<(), SwapFailed> {
        let untouched = |why: String| SwapFailed { swapped: false, why };
        self.close().map_err(untouched)?;
        self.slot.key = None;
        remove_journals(self.path).map_err(untouched)?;
        fs::rename(staged, self.path)
            .map_err(|e| untouched(format!("cannot replace {}: {e}", self.path.display())))?;
        sync_parent(self.path);
        self.open(key).map_err(|why| SwapFailed { swapped: true, why })
    }
}

// ---------------------------------------------------------------------------
// Tauri commands (invoked from src/platform/tauriExecutor.ts and backup.ts)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn db_query(
    db: State<'_, Db>,
    sql: String,
    params: Option<Vec<Json>>,
) -> Result<Vec<Vec<Json>>, String> {
    db.query(&sql, params.as_deref().unwrap_or(&[]))
}

#[tauri::command]
pub async fn db_execute(
    db: State<'_, Db>,
    sql: String,
    params: Option<Vec<Json>>,
) -> Result<ExecResult, String> {
    db.execute(&sql, params.as_deref().unwrap_or(&[]))
}

#[tauri::command]
pub async fn db_batch(db: State<'_, Db>, statements: Vec<BatchStatement>) -> Result<(), String> {
    db.batch(&statements)
}

/// Backup and restore only ever move files through `<app data>/backups` (the JS side zips
/// from there and stages restores there). Confining the commands to that directory, and refusing a
/// second database on the live connection (`open_connection`), means a
/// compromised webview cannot vacuum the database to an arbitrary path or copy an arbitrary
/// SQLite file over the live one.
pub(crate) fn confined_to_backups(app: &tauri::AppHandle, requested: &str) -> Result<PathBuf, String> {
    let backups = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("cannot resolve app data dir: {e}"))?
        .join("backups");
    fs::create_dir_all(&backups).map_err(|e| format!("cannot create {}: {e}", backups.display()))?;
    let backups = backups
        .canonicalize()
        .map_err(|e| format!("cannot resolve {}: {e}", backups.display()))?;
    let path = Path::new(requested);
    let file_name = path
        .file_name()
        .ok_or_else(|| format!("{requested} has no file name"))?;
    // The file itself may not exist yet (backup target); its parent must, and must be the backups dir.
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| format!("{requested} is not inside the backups directory"))?
        .canonicalize()
        .map_err(|e| format!("cannot resolve {}: {e}", path.display()))?;
    if parent != backups {
        return Err(format!("{requested} is not inside the backups directory"));
    }
    Ok(backups.join(file_name))
}

#[tauri::command]
pub async fn db_backup(app: tauri::AppHandle, db: State<'_, Db>, dest: String) -> Result<(), String> {
    let dest = confined_to_backups(&app, &dest)?;
    db.backup(&dest)
}

/// Restore under the app lock's rules (`Vault::restore`): a backup the live key opens goes in as it is, a plain backup
/// is encrypted with the live key while a password is set, and a backup locked with another password goes in only
/// after `vault_adopt` was given that password, and brings its lock with it.
#[tauri::command]
pub async fn db_restore(
    app: tauri::AppHandle,
    db: State<'_, Db>,
    vault: State<'_, Vault>,
    src: String,
) -> Result<(), String> {
    let src = confined_to_backups(&app, &src)?;
    vault.restore(&db, &src)
}

/// Absolute path of the database file.
#[tauri::command]
pub fn db_path(db: State<'_, Db>) -> Result<String, String> {
    Ok(db.path.to_string_lossy().into_owned())
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/// How a restore's error starts when the restored file is already in the database's place: the data is the backup's, and the
/// app must finish the restore instead of saying nothing was changed (src/platform/backup.ts reads it).
pub(crate) fn swapped(why: &str) -> String {
    format!("restore:swapped: {why}")
}

/// The suffix of the copy a restore stages beside the live database before the swap.
pub(crate) const RESTORE_SUFFIX: &str = ".restore-tmp";

/// Open the file at `path` as a database and read its schema once, which is where a wrong key, a missing key or a file
/// that is no database shows. No setting of the file is changed. `key`: None for a plain file.
///
/// The key goes in with `PRAGMA key` before anything else. That statement's own error text is never passed on, because
/// rusqlite's errors can repeat the statement.
pub(crate) fn open_raw(path: &Path, key: Option<&DbKey>) -> Result<Connection, String> {
    let conn = Connection::open(path)
        .map_err(|e| format!("cannot open database {}: {e}", path.display()))?;
    if let Some(key) = key {
        let mut sql = Zeroizing::new(String::with_capacity(84));
        sql.push_str("PRAGMA key = \"");
        sql.push_str(&key.literal());
        sql.push_str("\";");
        conn.execute_batch(&sql)
            .map_err(|_| format!("cannot set the key of database {}", path.display()))?;
    }
    conn.busy_timeout(Duration::from_millis(5000))
        .map_err(sql_err)?;
    conn.query_row("SELECT count(*) FROM sqlite_master", [], |row| row.get::<_, i64>(0))
        .map_err(|e| match key {
            Some(_) => format!("database {} does not open with this key: {e}", path.display()),
            None => format!("cannot open database {}: {e}", path.display()),
        })?;
    Ok(conn)
}

fn open_connection(path: &Path, key: Option<&DbKey>) -> Result<Connection, String> {
    if let Some(dir) = path.parent()
        && !dir.as_os_str().is_empty()
    {
        fs::create_dir_all(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    }
    let conn = open_raw(path, key)?;
    // `PRAGMA journal_mode` returns the resulting mode as a row, so read it back.
    let mode: String = conn
        .query_row("PRAGMA journal_mode=WAL", [], |row| row.get(0))
        .map_err(sql_err)?;
    if !mode.eq_ignore_ascii_case("wal") {
        return Err(format!("could not enable WAL (journal_mode={mode})"));
    }
    conn.pragma_update(None, "foreign_keys", "ON")
        .map_err(sql_err)?;
    // no statement of a page may open or write another file (`ATTACH`, `VACUUM INTO`)
    conn.set_limit(Limit::SQLITE_LIMIT_ATTACHED, 0).map_err(sql_err)?;
    Ok(conn)
}

/// Whether the file at `path` is a database that `key` opens, read to the end: every page of an encrypted file carries
/// a check value that only the right key makes, and all of them are checked.
pub(crate) fn check_database(path: &Path, key: Option<&DbKey>) -> Result<(), String> {
    let conn = open_raw(path, key)?;
    if key.is_some() {
        let mut stmt = conn.prepare("PRAGMA cipher_integrity_check").map_err(sql_err)?;
        let mut rows = stmt.query([]).map_err(sql_err)?;
        if rows.next().map_err(sql_err)?.is_some() {
            return Err(format!("database {} is damaged (a page fails its check)", path.display()));
        }
    }
    Ok(())
}

fn not_open() -> String {
    "database is not open".to_string()
}

fn sql_err(e: rusqlite::Error) -> String {
    e.to_string()
}

fn query_rows(conn: &Connection, sql: &str, params: &[Json]) -> Result<Vec<Vec<Json>>, String> {
    let mut stmt = conn.prepare(sql).map_err(sql_err)?;
    let column_count = stmt.column_count();
    let mut rows = stmt
        .query(params_from_iter(params.iter().map(to_sql)))
        .map_err(sql_err)?;
    let mut out = Vec::new();
    while let Some(row) = rows.next().map_err(sql_err)? {
        let mut values = Vec::with_capacity(column_count);
        for index in 0..column_count {
            values.push(from_sql(row.get_ref(index).map_err(sql_err)?));
        }
        out.push(values);
    }
    Ok(out)
}

fn run_statement(conn: &Connection, sql: &str, params: &[Json]) -> Result<ExecResult, String> {
    let mut stmt = conn.prepare(sql).map_err(sql_err)?;
    let bound = params_from_iter(params.iter().map(to_sql));
    if stmt.column_count() > 0 {
        // Statements that yield rows (RETURNING, some PRAGMAs) must be stepped
        // to completion; `execute` would refuse them.
        let mut rows = stmt.query(bound).map_err(sql_err)?;
        while rows.next().map_err(sql_err)?.is_some() {}
    } else {
        stmt.execute(bound).map_err(sql_err)?;
    }
    Ok(ExecResult {
        changes: conn.changes(),
        last_insert_rowid: conn.last_insert_rowid(),
    })
}

/// JSON (from `invoke`) -> SQLite parameter.
fn to_sql(value: &Json) -> SqlValue {
    match value {
        Json::Null => SqlValue::Null,
        Json::Bool(b) => SqlValue::Integer(i64::from(*b)),
        Json::Number(n) => match n.as_i64() {
            Some(i) => SqlValue::Integer(i),
            None => SqlValue::Real(n.as_f64().unwrap_or(f64::NAN)),
        },
        Json::String(s) => SqlValue::Text(s.clone()),
        Json::Array(_) | Json::Object(_) => SqlValue::Text(value.to_string()),
    }
}

/// SQLite cell -> JSON (back to `invoke`).
fn from_sql(value: ValueRef<'_>) -> Json {
    match value {
        ValueRef::Null => Json::Null,
        ValueRef::Integer(i) => Json::from(i),
        ValueRef::Real(f) => serde_json::Number::from_f64(f)
            .map(Json::Number)
            .unwrap_or(Json::Null),
        ValueRef::Text(t) => Json::String(String::from_utf8_lossy(t).into_owned()),
        ValueRef::Blob(b) => Json::Array(b.iter().map(|byte| Json::from(*byte)).collect()),
    }
}

/// Remove the `-wal` / `-shm` beside a closed database. A write-ahead log that still holds changes is not removed: it
/// is part of the database, and the caller must not go on.
pub(crate) fn remove_journals(path: &Path) -> Result<(), String> {
    let wal = with_suffix(path, "-wal");
    if let Ok(meta) = fs::metadata(&wal)
        && meta.len() > 0
    {
        return Err(format!("{} still holds changes that are not in the database file", wal.display()));
    }
    for file in [wal, with_suffix(path, "-shm")] {
        match fs::remove_file(&file) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("cannot remove {}: {e}", file.display())),
        }
    }
    Ok(())
}

/// Copy `src` to `dest` and have the copy on disk before returning.
pub(crate) fn copy_synced(src: &Path, dest: &Path) -> Result<(), String> {
    fs::copy(src, dest)
        .map_err(|e| format!("cannot copy {} to {}: {e}", src.display(), dest.display()))?;
    sync_file(dest).map_err(|e| format!("cannot write {}: {e}", dest.display()))
}

/// Make the app's own folder, open to its owner alone: without a password set, the folder is what keeps other people who use the
/// same computer out of the data. (Windows gives each person's app data folder to that person already.) A disk that keeps no
/// such rights (a network or shared one) refuses to close it: the app opens all the same.
pub(crate) fn make_private_dir(dir: &Path) -> std::io::Result<()> {
    make_dir_closed_by(dir, |dir| {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
        }
        #[cfg(not(unix))]
        let _ = dir;
        Ok(())
    })
}

fn make_dir_closed_by(dir: &Path, close: impl FnOnce(&Path) -> std::io::Result<()>) -> std::io::Result<()> {
    fs::create_dir_all(dir)?;
    if let Err(e) = close(dir) {
        eprintln!("the app's folder could not be closed to other users of this computer: {e}");
    }
    Ok(())
}

/// Have what was written to `path` on disk. It is opened for writing, though nothing is written: Windows lets no other handle do this.
pub(crate) fn sync_file(path: &Path) -> std::io::Result<()> {
    fs::OpenOptions::new().write(true).open(path)?.sync_all()
}

/// Have a rename or a removal inside `path`'s directory on disk (where the system can; best effort elsewhere).
pub(crate) fn sync_parent(path: &Path) {
    #[cfg(unix)]
    if let Some(dir) = path.parent()
        && let Ok(dir) = fs::File::open(dir)
    {
        let _ = dir.sync_all();
    }
    #[cfg(not(unix))]
    let _ = path;
}

pub(crate) fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut os = path.as_os_str().to_owned();
    os.push(suffix);
    PathBuf::from(os)
}

/// Cheap sanity check so a restore never swaps in a non-SQLite file.
pub(crate) fn validate_sqlite_file(path: &Path) -> Result<(), String> {
    let mut file =
        fs::File::open(path).map_err(|e| format!("cannot open {}: {e}", path.display()))?;
    let mut header = [0u8; 16];
    file.read_exact(&mut header)
        .map_err(|_| format!("{} is not a SQLite database (too short)", path.display()))?;
    if &header != b"SQLite format 3\0" {
        return Err(format!("{} is not a SQLite database", path.display()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Per-test scratch directory under the OS temp dir, removed on drop.
    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos();
            let dir = std::env::temp_dir().join(format!(
                "kantha-db-test-{tag}-{}-{nanos}",
                std::process::id()
            ));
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

    fn fresh(tag: &str) -> (TempDir, Db) {
        let tmp = TempDir::new(tag);
        // Nested path: `open` must create the missing parent directory.
        let db = Db::open(tmp.path("nested/finance.sqlite")).expect("open");
        (tmp, db)
    }

    fn stmt(sql: &str, params: Option<Vec<Json>>) -> BatchStatement {
        BatchStatement {
            sql: sql.to_string(),
            params,
        }
    }

    fn count(db: &Db) -> Json {
        db.query("SELECT count(*) FROM t", &[]).expect("count")[0][0].clone()
    }

    #[cfg(unix)]
    #[test]
    fn the_apps_folder_is_open_to_its_owner_alone() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = TempDir::new("private-dir");
        let dir = tmp.path("data/app");
        make_private_dir(&dir).unwrap();
        assert_eq!(fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
        // one made by an earlier version is closed to others too
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
        make_private_dir(&dir).unwrap();
        assert_eq!(fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
    }

    #[test]
    fn a_folder_that_refuses_to_be_closed_is_used_all_the_same() {
        let tmp = TempDir::new("shared-dir");
        let dir = tmp.path("data/app");
        make_dir_closed_by(&dir, |_| Err(std::io::ErrorKind::PermissionDenied.into())).unwrap();
        Db::open(dir.join(DB_FILE_NAME)).unwrap();
    }

    /// What `src/core/db/whole.ts` asks of SQLite: triggers of the connection alone note a decision's writes, in the
    /// writes' own transaction, those a foreign key makes included, and nobody else's.
    #[test]
    fn a_decisions_writes_are_noted_in_their_own_transaction() {
        let (_tmp, db) = fresh("noted");
        for sql in [
            "create table a (id text primary key, v text)",
            "create table b (id text primary key, a text references a(id) on delete set null)",
            "create table undo (id integer primary key, decision text, kind text, was text, now text)",
            "insert into a values ('1', 'x'), ('2', 'y')",
            "insert into b values ('b', '1')",
            "create temp table undoing (decision text not null)",
        ] {
            db.execute(sql, &[]).unwrap();
        }
        for (table, column) in [("a", "v"), ("b", "a")] {
            for (when, was, now) in [("update", "old", "new"), ("delete", "old", "old")] {
                db.execute(
                    &format!(
                        "create temp trigger undo_{when}_{table} after {when} on main.{table} when exists (select 1 from undoing) begin \
                         insert into undo (decision, kind, was, now) select decision, '{when} {table}', was, now from \
                         (select decision, json_object('{column}', {was}.{column}) as was, json_object('{column}', {now}.{column}) as now from undoing); end"
                    ),
                    &[],
                )
                .unwrap();
            }
        }
        let noted = || db.query("select kind, was, now from undo order by kind", &[]).unwrap();
        let on = || stmt("insert into undoing values ('d')", None);
        let off = || stmt("delete from undoing", None);

        db.execute("update a set v = 'z' where id = '2'", &[]).unwrap();
        assert!(noted().is_empty(), "a write of nobody's is not noted");
        db.batch(&[on(), stmt("delete from a where id = '1'", None), stmt("no such statement", None), off()]).unwrap_err();
        assert!(noted().is_empty(), "a transaction that failed leaves no note, and no decision under way");
        db.batch(&[on(), stmt("delete from a where id = '1'", None), off()]).unwrap();
        assert_eq!(
            noted(),
            vec![
                vec![json!("delete a"), json!(r#"{"v":"x"}"#), json!(r#"{"v":"x"}"#)],
                vec![json!("update b"), json!(r#"{"a":"1"}"#), json!(r#"{"a":null}"#)],
            ]
        );
    }

    #[test]
    fn a_statement_of_a_page_writes_no_other_file() {
        let (dir, db) = fresh("no-other-file");
        let other = dir.path("other.sqlite");
        for sql in ["VACUUM INTO ?1", "ATTACH DATABASE ?1 AS other"] {
            let refused = db.execute(sql, &[json!(other.to_string_lossy())]);
            assert!(refused.unwrap_err().contains("too many attached databases"), "{sql}");
        }
        assert!(!other.exists());
        // the app's own copy is still made, and nothing more after it
        db.backup(&other).unwrap();
        assert!(other.exists());
        assert!(db.execute("VACUUM INTO ?1", &[json!(dir.path("third.sqlite").to_string_lossy())]).is_err());
    }

    #[test]
    fn opens_with_wal_and_foreign_keys() {
        let (_tmp, db) = fresh("pragmas");
        assert_eq!(
            db.query("PRAGMA journal_mode", &[]).unwrap(),
            vec![vec![json!("wal")]]
        );
        assert_eq!(
            db.query("PRAGMA foreign_keys", &[]).unwrap(),
            vec![vec![json!(1)]]
        );
    }

    #[test]
    fn maps_values_both_ways() {
        let (_tmp, db) = fresh("values");
        db.execute(
            "CREATE TABLE t (i INTEGER, r REAL, s TEXT, b BLOB, n TEXT, j TEXT, flag INTEGER)",
            &[],
        )
        .unwrap();
        let result = db
            .execute(
                "INSERT INTO t VALUES (?1, ?2, ?3, X'0102', ?4, ?5, ?6)",
                &[
                    json!(42),
                    json!(1.5),
                    json!("hi"),
                    Json::Null,
                    json!({ "a": [1, 2] }),
                    json!(true),
                ],
            )
            .unwrap();
        assert_eq!(
            result,
            ExecResult {
                changes: 1,
                last_insert_rowid: 1
            }
        );
        assert_eq!(
            db.query("SELECT i, r, s, b, n, j, flag FROM t", &[]).unwrap(),
            vec![vec![
                json!(42),
                json!(1.5),
                json!("hi"),
                json!([1, 2]),
                Json::Null,
                json!(r#"{"a":[1,2]}"#),
                json!(1),
            ]]
        );
    }

    #[test]
    fn execute_handles_statements_that_return_rows() {
        let (_tmp, db) = fresh("returning");
        db.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)", &[])
            .unwrap();
        let result = db
            .execute("INSERT INTO t (v) VALUES (?1) RETURNING id", &[json!("x")])
            .unwrap();
        assert_eq!(result.changes, 1);
        assert_eq!(result.last_insert_rowid, 1);
        assert_eq!(count(&db), json!(1));
    }

    #[test]
    fn batch_is_atomic() {
        let (_tmp, db) = fresh("batch");
        db.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT NOT NULL)", &[])
            .unwrap();

        let err = db
            .batch(&[
                stmt("INSERT INTO t (v) VALUES (?1)", Some(vec![json!("ok")])),
                stmt("INSERT INTO t (v) VALUES (NULL)", None),
            ])
            .unwrap_err();
        assert!(err.contains("batch statement 2"), "{err}");
        assert_eq!(count(&db), json!(0), "failed batch must roll back");

        db.batch(&[
            stmt("INSERT INTO t (v) VALUES ('a')", None),
            stmt("INSERT INTO t (v) VALUES (?1)", Some(vec![json!("b")])),
        ])
        .unwrap();
        assert_eq!(count(&db), json!(2));
    }

    #[test]
    fn backup_and_restore_round_trip() {
        let (tmp, db) = fresh("backup");
        db.execute("CREATE TABLE t (v TEXT)", &[]).unwrap();
        db.execute("INSERT INTO t VALUES ('before')", &[]).unwrap();

        let snapshot = tmp.path("snapshots/snap.sqlite");
        db.backup(&snapshot).unwrap();
        db.backup(&snapshot).unwrap(); // must replace an existing file
        assert!(snapshot.is_file());

        db.execute("UPDATE t SET v = 'after'", &[]).unwrap();
        assert_eq!(
            db.query("SELECT v FROM t", &[]).unwrap(),
            vec![vec![json!("after")]]
        );

        db.restore(&snapshot).unwrap();
        assert_eq!(
            db.query("SELECT v FROM t", &[]).unwrap(),
            vec![vec![json!("before")]]
        );
        assert_eq!(
            db.query("PRAGMA journal_mode", &[]).unwrap(),
            vec![vec![json!("wal")]],
            "reopened connection is back in WAL mode"
        );
    }

    #[test]
    fn restore_rejects_non_sqlite_and_keeps_db_usable() {
        let (tmp, db) = fresh("bad-restore");
        db.execute("CREATE TABLE t (v TEXT)", &[]).unwrap();
        let bogus = tmp.path("bogus.sqlite");
        fs::write(&bogus, b"definitely not a database").unwrap();

        let err = db.restore(&bogus).unwrap_err();
        assert!(err.contains("not a SQLite database"), "{err}");
        assert_eq!(count(&db), json!(0), "connection still works");
    }
}
