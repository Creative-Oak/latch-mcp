[Latch](../README.md) / [Documentation](../README.md#documentation)

# Tool reference

Relative tool paths start at `WORKSPACE_DIR` (default `/home/devagent/workspace`). For `git_diff`, `paths` filters are relative to the directory selected by `path`. A trailing `?` marks an optional argument. All 21 tools advertise an MCP `outputSchema` and return text and `structuredContent` on success.

[Workspace and Git](#workspace-and-git) · [Files and search](#files-and-search) · [Code navigation](#code-navigation-and-diagnostics) · [Edits and undo](#edits-and-undo) · [Commands](#commands-and-background-jobs)

## Workspace and Git

| Tool | Parameters | Behavior |
| --- | --- | --- |
| `discover_workspaces` | `path?`, `max_depth?`, `max_workspaces?`, `include_git?` | Finds repositories and package roots, identifies package managers and lists project commands without running them. |
| `inspect_workspace` | `path?`, `max_depth?` | Single-call repo orientation: returns git branch/status/recent commits, bounded file tree (default depth 2), and key manifests/instructions (`AGENTS.md`, `CLAUDE.md`, `package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, `Makefile`) under a ~32 KB budget. |
| `git_overview` | `path?`, `max_commits?`, `max_files?`, `include_remotes?` | Shows branch, upstream, changed files, recent commits, stash and operations in progress. |
| `git_diff` | `path?`, `scope?`, `base_ref?`, `head_ref?`, `paths?`, `context_lines?`, `name_only?`, `offset?`, `limit?`, `max_bytes?`, `patch_offset?` | Select unstaged, staged or all tracked changes, or compare refs. Continue with `next_offset` for files and `next_patch_offset` within large patches. |

## Files and search

| Tool | Parameters | Behavior |
| --- | --- | --- |
| `batch_read` | `operations` | Runs 1–25 read-only operations (`read`, `files`, `grep`) concurrently in a single tool call, preserving order under a ~128 KB aggregate budget with per-item inline errors. |
| `search_workspace` | `mode`, `path?`, `pattern?`, `max_depth?`, `glob?`, `context_lines?` | `mode="files"` lists files using `fd`/`rg` (respects `.gitignore`, skips `.git`, includes hidden files; capped at 1,000 files). `mode="grep"` searches contents with `rg` grouped by filename, optional `context_lines` (0–10), and a 64 KB cap. 30 s timeout. |
| `read_file` | `path`, `start_line?`, `end_line?` | Reads a UTF-8 text file with 1-based line numbers. Returns a full-file SHA-256 for use as `expected_hash` in either edit tool. Rejects binary files. Output is capped at ~64 KB and includes the next `start_line` to continue reading. |
| `write_file` | `path`, `content` | Creates parent directories as needed and writes atomically (temporary file + rename), preserving the permissions of existing files. |

## Code navigation and diagnostics

| Tool | Parameters | Behavior |
| --- | --- | --- |
| `list_symbols` | `path`, `query?`, `kinds?`, `exported_only?`, `include_children?`, `max_depth?`, `limit?` | Lists declarations in a file or directory using Tree-sitter. |
| `read_symbol` | `path`, `symbol`, `kind?`, `occurrence?`, `include_docs?`, `context_lines?`, `max_bytes?` | Reads a named declaration such as `ClassName.method` with numbered lines. |
| `find_definition` | `path?`, `line?`, `column?`, `symbol?`, `include_external?`, `include_declaration_preview?`, `limit?` | Locates definitions by name or source position. |
| `find_references` | `path?`, `line?`, `column?`, `symbol?`, `include_declarations?`, `limit?` | Finds uses and reports whether matches are semantic or syntactic. |
| `get_diagnostics` | `path?`, `severity?`, `include_suggestions?`, `max_depth?`, `limit?` | Reports syntax errors and, where enabled, TypeScript type errors. |

TypeScript and JavaScript navigation uses the server’s TypeScript 5.9 language service within the active project. For JavaScript type checks, enable `checkJs` or `// @ts-check`. Python, Go, Rust, Java, C/C++, C#, Ruby, PHP, Bash and CSS use Tree-sitter for syntactic matches and syntax diagnostics. Scans are limited to 250 files and 512 KiB per source file. Check `truncated` and narrow the path for large projects.

## Edits and undo

| Tool | Parameters | Behavior |
| --- | --- | --- |
| `edit_file` | `path`, `old_str`, `new_str`, `expected_hash?` | Replaces a single exact occurrence of `old_str`. On mismatch or ambiguity, returns candidate snippets/line previews so clients can self-correct without an extra read turn. |
| `edit_files` | `edits`, `expected_hashes?`, `dry_run?`, `return_diff?`, `verify?`, `rollback_on_failure?` | Validates 1–50 edits before writing. Use `dry_run` with `return_diff` to preview without running verification. On write failure, attempts to restore earlier writes. Failed verification keeps changes by default. Rollback restores edited files only and reports conflicts if their contents changed during verification. |
| `undo_edit` | `edit_id?`, `path?`, `dry_run?`, `return_diff?`, `force?` | Restores an entire edit batch. A path selects the latest batch touching that file. Later changes block undo unless forced. History is shared across clients, held in memory (50 entries or 16 MiB), and lost on restart. |

**Preview and verify a change**

For example, to change a retry limit, call `edit_files` with these arguments. The preview leaves the file untouched and skips verification.

```json
{
  "edits": [
    { "path": "src/config.ts", "old_str": "const retries = 2;", "new_str": "const retries = 3;" }
  ],
  "dry_run": true,
  "return_diff": true
}
```

To apply the change, remove `dry_run` and add `"verify": { "command": "npm test" }`. Set `"rollback_on_failure": true` to restore edited files if verification fails. Rollback cannot undo other side effects of the command. To undo a successful edit later, pass its `edit_id` to `undo_edit`. Using the ID matters when several clients share a workspace.

## Commands and background jobs

| Tool | Parameters | Behavior |
| --- | --- | --- |
| `run_shell` | `command`, `cwd?`, `timeout_ms?` | Executes `/bin/bash -c "<command>"` as `devagent` (passwordless `sudo` available). Default timeout 60 s, max 90 s (stays below Cloudflare's 100 s proxy timeout). Returns `exit_code` and non-empty `stdout`/`stderr` truncated to ~32 KB (head and tail preserved). Kills the full process group (including `sudo` children) on timeout. |
| `start_process` | `command`, `cwd?`, `name?`, `timeout_ms?` | Runs a noninteractive background job. Returns a process ID. Up to 8 simultaneous jobs, 30 minutes by default, 4 hours maximum. |
| `list_processes` | `status?` | Lists running and finished jobs shared across clients on this server. Keeps up to 32 jobs, expiring finished jobs after 15 minutes. Restarting clears jobs and logs. |
| `read_process` | `process_id`, `cursor?`, `max_bytes?`, `stream?`, `wait_ms?` | Keep a separate `next_cursor` for each stream. Wait up to 30 seconds for output. Each job retains the latest 512 KiB across both streams and reports skipped bytes. |
| `stop_process` | `process_id`, `force?`, `grace_ms?`, `remove?` | Stops the process group, escalating to SIGKILL after 2 seconds by default. Set `remove` to discard the log. |

Server-only environment variables (`ADMIN_PASSPHRASE`, `ADMIN_TOTP_SECRET`, `JWT_SECRET`, `OAUTH_CLIENT_SECRET`, `NODE_ENV`, `PORT`, and `HOST`) are stripped from processes launched by `start_process`, `run_shell`, `edit_files`, and `search_workspace`.
