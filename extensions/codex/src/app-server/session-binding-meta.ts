/** Process-stable plugin-state metadata for Codex app-server bindings. */
export const CODEX_APP_SERVER_BINDING_NAMESPACE = "app-server-thread-bindings";
export const CODEX_APP_SERVER_BINDING_MAX_ENTRIES = 50_000;
export const CODEX_APP_SERVER_WORKSPACE_INSTRUCTION_NAMESPACE = "app-server-workspace-instructions";
export const CODEX_APP_SERVER_WORKSPACE_INSTRUCTION_MAX_ENTRIES = 50_000;
export const CODEX_APP_SERVER_WORKSPACE_INSTRUCTION_MAX_BYTES_PER_ENTRY = 100 * 1024 * 1024;
export const CODEX_APP_SERVER_WORKSPACE_INSTRUCTION_MAX_BYTES_PER_NAMESPACE = 512 * 1024 * 1024;
