mod db;
mod secrets;
mod vault;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_http::init())
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            db::make_private_dir(&data_dir)?;
            // One copy of the app at a time: a second one gets a lock and a database that refuse everything, and says so.
            // The app lock decides from what is on disk whether a password is set. With one set the app
            // starts locked: there is no database connection until `vault_unlock`, and that is not a failure to start.
            let (lock, database) = vault::start(&data_dir)?;
            app.manage(database);
            app.manage(lock);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            db::db_query,
            db::db_execute,
            db::db_batch,
            db::db_backup,
            db::db_restore,
            db::db_path,
            secrets::statement_passwords_get,
            secrets::statement_passwords_set,
            secrets::statement_passwords_delete,
            secrets::statement_passwords_forget_unopened,
            vault::vault_status,
            vault::vault_close_second_copy,
            vault::vault_set_password,
            vault::vault_unlock,
            vault::vault_unlock_touch_id,
            vault::vault_lock,
            vault::vault_change_password,
            vault::vault_remove_password,
            vault::vault_touch_id_set,
            vault::vault_read_file,
            vault::vault_write_file,
            vault::vault_export_plain,
            vault::vault_adopt,
            vault::vault_reset,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
