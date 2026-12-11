pub mod commands;
pub mod db;
pub mod error;
pub mod local_pty;
pub mod models;
pub mod ssh;
pub mod storage;
pub mod updater;

use std::sync::Arc;

use tauri::Manager;

use crate::commands::AppState;
use crate::db::DbManager;
use crate::local_pty::LocalPtyManager;
use crate::ssh::host_key::HostKeyVerifier;
use crate::ssh::manager::ConnectionManager;
use crate::ssh::sftp::TransferManager;
use crate::storage::history_db::HistoryDb;
use crate::storage::json_store::JsonStore;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "nebula_ssh=info".into()),
        )
        .try_init();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let data_dir = app
                .path()
                .app_data_dir()
                .expect("Failed to resolve app_data_dir");
            let store = Arc::new(JsonStore::new(data_dir.clone())?);
            let history = Arc::new(HistoryDb::new(&data_dir.join("history.sqlite"))?);
            let verifier = Arc::new(HostKeyVerifier::new(store.clone()));
            let connections = Arc::new(ConnectionManager::new(store.clone(), verifier.clone()));
            let local_ptys = Arc::new(LocalPtyManager::new());
            let transfers = Arc::new(TransferManager::new());
            let databases = Arc::new(DbManager::new(store.clone(), connections.clone()));

            app.manage(AppState {
                store,
                history,
                verifier,
                connections,
                local_ptys,
                transfers,
                databases,
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_sessions_and_groups,
            commands::save_session,
            commands::delete_session,
            commands::save_group,
            commands::delete_group,
            commands::reorder_tree,
            commands::export_sessions_json,
            commands::export_sessions_to_file,
            commands::reveal_in_folder,
            commands::test_session_connection,
            commands::import_sessions_json,
            commands::preview_ssh_config,
            commands::import_ssh_config_hosts,
            commands::connect_session,
            commands::connect_quick,
            commands::disconnect_connection,
            commands::reconnect_connection,
            commands::send_terminal_input,
            commands::resize_terminal,
            commands::get_connection_info,
            commands::respond_host_key,
            commands::list_known_hosts,
            commands::delete_known_host,
            commands::list_port_forwards,
            commands::start_port_forward,
            commands::stop_port_forward,
            commands::remove_port_forward,
            commands::sftp_list_local,
            commands::sftp_list_remote,
            commands::sftp_upload,
            commands::sftp_download,
            commands::sftp_delete_remote,
            commands::sftp_rename_remote,
            commands::sftp_mkdir_remote,
            commands::sftp_chmod_remote,
            commands::sftp_read_text,
            commands::sftp_write_text,
            commands::sftp_delete_local,
            commands::sftp_rename_local,
            commands::sftp_list_transfers,
            commands::sftp_pause_transfer,
            commands::sftp_resume_transfer,
            commands::sftp_cancel_transfer,
            commands::sftp_clear_finished_transfers,
            commands::list_snippets,
            commands::save_snippet,
            commands::delete_snippet,
            commands::add_history_entry,
            commands::search_history,
            commands::delete_history_entry,
            commands::clear_history,
            commands::get_settings,
            commands::save_settings,
            commands::get_app_version,
            commands::check_for_update,
            commands::download_update,
            commands::open_external_url,
            commands::launch_downloaded_installer,
            commands::list_db_connections,
            commands::save_db_connection,
            commands::delete_db_connection,
            commands::test_db_connection,
            commands::connect_db,
            commands::quick_connect_db,
            commands::disconnect_db,
            commands::db_list_namespaces,
            commands::db_list_objects,
            commands::db_describe_object,
            commands::db_preview_object,
            commands::db_execute_query,
            commands::db_redis_get_key,
            commands::db_redis_set_key,
            commands::db_redis_delete_key,
            commands::db_mongo_insert_doc,
            commands::db_mongo_update_doc,
            commands::db_mongo_delete_doc,
            commands::db_es_request,
            commands::db_execute_batch,
            commands::list_db_groups,
            commands::save_db_group,
            commands::delete_db_group,
            commands::reorder_db_tree,
            commands::list_local_shells,
            commands::open_local_terminal,
            commands::send_local_input,
            commands::resize_local_terminal,
            commands::close_local_terminal,
            commands::get_server_metrics,
            commands::save_text_file,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Nebula SSH");
}
