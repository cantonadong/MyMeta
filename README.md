# MyMeta

MyMeta is a local data catalog, lineage and metadata tool for Amazon Redshift and PostgreSQL. It is a single Windows executable: a small web server with a built-in UI that opens in your browser and keeps its own metadata in SQLite.

It reads the database connections from MyQuery, so you don't set up connections or passwords in MyMeta.

## Features

- **Catalog**: browse and search tables, views and columns across your sync scopes.
  - Search matches table and column names.
  - Pin, drag, move to bottom or hide tables, and hide individual columns.
  - Save quick filters.
  - Edit table and column comments inline.
  - Copy table names, or copy table structures (comments, sample values and notes) as tab-separated text.
  - Box-select several tables to act on them together.
- **Business metadata**: Chinese name, purpose, layer, grain, owner, units, sensitivity and more for each table and column.
  - Column rules: enum values, excluded values and SQL conditions, from which column notes are built.
  - Generates `COMMENT ON` statements and standard query SQL.
- **Sync**: reads the system tables on startup, on a schedule or on demand.
  - Compares each sync with the previous snapshot and records a change history.
  - Creates to-dos for new, deleted, renamed or changed objects.
  - Sync never overwrites manual content.
- **Lineage**: table- and column-level lineage parsed from view / materialized view definitions and SQL script folders, plus edges you add by hand.
  - Interactive graph.
  - Impact analysis and layer dependency checks.
  - MyBI datasets, reports and scheduled tasks appear as lineage nodes.
- **Relations, flows and metrics**: join relations (including JOIN-based suggestions), business process flows and metric definitions.
- **Data freshness**: a daily check of the latest date in each table, with the date column detected automatically or set by hand.
- **Naming rules**: parses layer, subject, grain and suffix from object names and flags names that don't follow the rules.
- **Housekeeping**:
  - Optional automatic DROP of expired temporary objects, which only runs after you confirm the rule.
  - Daily backups.
- **Import / export**: one zip with a JSON file and an Excel workbook.
  - The JSON holds all manual content and settings: quick filters, order, hidden items, comments, notes, rules, usage counts and manual lineage.
  - The workbook holds tables, columns and rules for bulk editing.
  - Importing restores the JSON, then applies any edits made in the workbook.
- **System tray** (Windows): shows the service status and lets you open the page, stop / start or restart the service, or quit.
- **Interface**: English and Simplified Chinese.
- **Times**: stored and shown in UTC.

## Requirements

- Windows 10 or later (x64).
- MyQuery installed and configured. MyMeta reads `%APPDATA%\MyDataTools\connections.json`, and the DPAPI-protected `passwords.dat` next to it, read-only.

## Getting started

1. Download `MyMeta-x.y.z-win-x64-portable.zip` from [Releases](https://github.com/cantonadong/MyMeta/releases) and unzip it anywhere.
2. Run `MyMeta.exe`. It starts the server on `http://127.0.0.1:8100/` and opens your browser.
3. In **Settings**, add sync scopes: a MyQuery connection plus a database schema. Then run a sync.

Notes:

- Running data is stored in `data\` next to the executable: `mymeta.db`, `config.json` and `backups\`.
- To change the port, edit `"port"` in `data\config.json`.
- Starting MyMeta again while it is already running just opens the browser.
- `MyMeta.exe --no-browser` starts without opening a browser.
- Add `?mock` to the URL (for example `http://127.0.0.1:8100/?mock`) to preview every page with built-in sample data, without connecting to a database.

## Building from source

The backend is Rust (axum, rusqlite with bundled SQLite, sqlparser) and the frontend is React + TypeScript + Vite. The built frontend is embedded in the executable.

Prerequisites:

- Rust, with the `stable-x86_64-pc-windows-gnullvm` toolchain. `rust-toolchain.toml` selects it automatically.
- [llvm-mingw](https://github.com/mstorsjo/llvm-mingw), default location `D:\Program\llvm-mingw`. Set `MYMETA_LLVM_MINGW` to use another location. Visual Studio C++ tools are not needed.
- Node.js and npm.
- The MyQuery source checked out next to this repository (`../MyQuery`). Its query core is a path dependency.

Build:

```powershell
./build.ps1   # builds web/, then the release exe, and copies MyMeta.exe to the repository root
```

Development:

```powershell
cargo run               # backend on port 8100 (put <llvm-mingw>\bin on PATH first)
cd web; npm run dev     # frontend dev server, proxies /api to 8100
cargo test              # backend tests
cd web; node catalog-smoke.mjs   # catalog smoke test
```

Architecture notes, decisions and milestones are in `开发文档.md` (Chinese).

## License

MIT
