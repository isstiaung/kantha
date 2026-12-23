mod db;
mod secrets;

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
            std::fs::create_dir_all(&data_dir)?;
            let database = db::Db::open(data_dir.join(db::DB_FILE_NAME))?;
            app.manage(database);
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
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
