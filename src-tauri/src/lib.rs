mod agents;
mod conversations;
mod debug;
mod fs;
mod git;
mod github;
mod history;
mod lsp;
mod notebook;
mod ollama;
mod preview;
mod project;
mod project_settings;
mod release;
mod search;
mod task_runner;
mod terminal;
mod tools;

use agents::AgentState;
use debug::DebugState;
use github::GithubState;
use lsp::LspState;
use notebook::NotebookState;
use ollama::OllamaState;
use preview::PreviewState;
use task_runner::TaskState;
use tauri::Manager;
use terminal::TerminalState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(LspState::default())
        .manage(TaskState::default())
        .manage(TerminalState::default())
        .manage(DebugState::default())
        .manage(GithubState::default())
        .manage(NotebookState::default())
        .manage(PreviewState::default())
        .manage(AgentState::default())
        .manage(OllamaState::default())
        .invoke_handler(tauri::generate_handler![
            fs::fs_read_file,
            fs::fs_write_file,
            fs::fs_list_dir,
            fs::fs_create_dir,
            fs::fs_create_file,
            fs::fs_rename,
            fs::fs_remove,
            history::history_save,
            history::history_list,
            history::history_read,
            project::project_detect_config,
            project_settings::project_settings_load,
            project_settings::project_settings_save,
            project_settings::project_create_cmake,
            project_settings::project_build,
            project_settings::project_run,
            project_settings::project_clean,
            project_settings::project_cmake_status,
            project_settings::project_reconfigure_cmake,
            project_settings::project_new,
            project_settings::project_default_task,
            task_runner::project_task_run,
            task_runner::project_file_run,
            notebook::notebook_start,
            notebook::notebook_send,
            notebook::notebook_interrupt,
            notebook::notebook_stop,
            preview::preview_url,
            task_runner::project_task_input,
            task_runner::project_task_stop,
            git::git_status,
            git::git_diff,
            git::git_base,
            git::git_blame,
            git::git_stage,
            git::git_unstage,
            git::git_discard,
            git::git_commit,
            git::git_branches,
            git::git_switch,
            git::git_push,
            git::git_pull,
            git::git_init,
            git::git_clone,
            github::github_session,
            github::github_device_start,
            github::github_device_wait,
            github::github_device_cancel,
            github::github_use_token,
            github::github_sign_out,
            github::github_repos,
            search::project_list_files,
            search::project_search,
            search::project_replace,
            terminal::terminal_open,
            terminal::terminal_input,
            terminal::terminal_resize,
            terminal::terminal_ack,
            terminal::terminal_close,
            agents::agents_list,
            agents::agent_start,
            agents::agent_send,
            agents::agent_stop,
            agents::agent_terminal,
            conversations::conversation_list,
            conversations::conversation_read,
            conversations::conversation_save,
            conversations::conversation_delete,
            ollama::ollama_models,
            ollama::ollama_complete,
            ollama::ollama_cancel,
            release::release_check,
            debug::debug_start,
            debug::debug_start_file,
            debug::debug_send,
            debug::debug_stop,
            lsp::lsp_start,
            lsp::lsp_install,
            lsp::lsp_open,
            lsp::lsp_close,
            lsp::lsp_change,
            lsp::lsp_completion,
            lsp::lsp_hover,
            lsp::lsp_definition,
            lsp::lsp_declaration,
            lsp::lsp_implementation,
            lsp::lsp_references,
            lsp::lsp_document_symbols,
            lsp::lsp_workspace_symbols,
            lsp::lsp_prepare_rename,
            lsp::lsp_rename_symbol,
            lsp::lsp_code_actions,
            lsp::lsp_execute_command,
            lsp::lsp_inlay_hints,
            lsp::lsp_format,
            lsp::lsp_signature_help
        ])
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                app.state::<TaskState>().kill();
                app.state::<NotebookState>().kill_all();
                app.state::<AgentState>().kill_all();
                app.state::<DebugState>().close(&app.state::<TerminalState>(), None);
            }
        });
}
