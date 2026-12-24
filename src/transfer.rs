//! Import / export of manual metadata and settings (F9.3) as one zip: JSON for backup and V1 → V2 migration,
//! Excel for reading and bulk editing.
use crate::{AppState, api::{ApiResult, fail, rows}, jobs, manual, naming, store::{self, NOW}};
use axum::{Json, body::Bytes, extract::State, http::{StatusCode, header}, response::{IntoResponse, Response}};
use calamine::{Data, Reader, Xlsx};
use rusqlite::{Connection, ToSql};
use serde_json::{Map, Value, json};
use std::sync::Arc;

type St = State<Arc<AppState>>;
const TABLES: [&str; 8] = ["object_biz", "column_biz", "rule", "relation", "flow_step", "metric", "object_usage", "lineage_manual"];
const SETTINGS: [&str; 9] = ["scopes", "sync_interval_minutes", "naming", "script_folders", "freshness_time", "mybi_path", "rename_threshold", "catalog", "cleanup"];

/// The cleanup rule is restored without its confirmation, so an imported rule never starts dropping objects until confirmed again here.
fn imported_setting(key: &str, value: &Value) -> Value {
    let mut value = value.clone();
    if key == "cleanup" && let Some(rule) = value.as_object_mut() { rule.insert("confirmed".into(), Value::Null); }
    value
}

fn download(bytes: Vec<u8>, kind: &str, name: &str) -> Response {
    ([(header::CONTENT_TYPE, kind.to_owned()), (header::CONTENT_DISPOSITION, format!("attachment; filename=\"{name}\""))], bytes).into_response()
}

fn date(db: &Connection) -> String { db.query_row("SELECT strftime('%Y%m%d', 'now')", [], |r| r.get(0)).unwrap_or_default() }

type Error = (StatusCode, String);
const JSON_ENTRY: &str = "mymeta.json";
const XLSX_ENTRY: &str = "mymeta.xlsx";
fn bad(message: impl Into<String>) -> Error { (StatusCode::BAD_REQUEST, message.into()) }

/// One zip with the full restore file (mymeta.json) and the editable workbook (mymeta.xlsx).
/// The JSON records the workbook's CRC32 so an import can tell whether the workbook was edited.
pub async fn export_zip(State(s): St) -> Result<Response, Error> {
    use std::io::Write;
    let db = s.db.lock().unwrap();
    let workbook = xlsx_bytes(&db)?;
    let mut body = json_value(&db)?;
    body["excel_crc32"] = json!(crc32fast::hash(&workbook));
    let mut archive = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    let options = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    for (name, bytes) in [(JSON_ENTRY, serde_json::to_vec_pretty(&body).map_err(fail)?), (XLSX_ENTRY, workbook)] {
        archive.start_file(name, options).map_err(fail)?;
        archive.write_all(&bytes).map_err(fail)?;
    }
    let bytes = archive.finish().map_err(fail)?.into_inner();
    Ok(download(bytes, "application/zip", &format!("mymeta-{}.zip", date(&db))))
}

pub fn json_value(db: &Connection) -> Result<Value, Error> {
    let mut tables = Map::new();
    for table in TABLES { tables.insert(table.into(), json!(rows(db, &format!("SELECT * FROM {table}"), &[])?)); }
    let settings: Map<String, Value> = SETTINGS.iter().filter_map(|k| store::setting(db, k).map(|v| (k.to_string(), v))).collect();
    Ok(json!({ "format": "mymeta", "version": 1, "exported_at": db.query_row(&format!("SELECT {NOW}"), [], |r| r.get::<_, String>(0)).map_err(fail)?, "settings": settings, "tables": tables }))
}

/// What an uploaded file holds: the restore JSON and/or a workbook to apply on top.
struct Upload { json: Option<Value>, workbook: Option<Vec<u8>> }

fn read_upload(body: &[u8]) -> Result<Upload, Error> {
    use std::io::Read;
    let not_ours = || bad("不是 MyMeta 导出文件");
    if !body.starts_with(b"PK") {
        // Plain JSON exported before 1.2.0.
        return Ok(Upload { json: Some(serde_json::from_slice(body).map_err(|_| not_ours())?), workbook: None });
    }
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(body)).map_err(|_| not_ours())?;
    if archive.index_for_name(JSON_ENTRY).is_none() {
        // A workbook on its own (an .xlsx is a zip too).
        if archive.index_for_name("[Content_Types].xml").is_none() { return Err(not_ours()); }
        return Ok(Upload { json: None, workbook: Some(body.to_vec()) });
    }
    let mut read = |name: &str| -> Result<Option<Vec<u8>>, Error> {
        let Ok(mut entry) = archive.by_name(name) else { return Ok(None) };
        let mut bytes = Vec::new();
        entry.read_to_end(&mut bytes).map_err(|e| bad(format!("无法读取 {name}：{e}")))?;
        Ok(Some(bytes))
    };
    let json: Value = serde_json::from_slice(&read(JSON_ENTRY)?.unwrap_or_default()).map_err(|_| not_ours())?;
    // The workbook is applied only when it was edited after export; an untouched one would just repeat the JSON.
    let workbook = read(XLSX_ENTRY)?.filter(|bytes| json["excel_crc32"].as_u64() != Some(crc32fast::hash(bytes) as u64));
    Ok(Upload { json: Some(json), workbook })
}

/// Imports a zip from `export_zip` (or a plain JSON / workbook): the JSON replaces all manual content and settings,
/// then an edited workbook updates business fields on top. One backup is taken first and everything runs in one transaction.
pub async fn import(State(s): St, body: Bytes) -> ApiResult {
    let upload = read_upload(&body)?;
    if let Some(json) = &upload.json && (json["format"] != "mymeta" || !json["tables"].is_object()) { return Err(bad("不是 MyMeta 导出文件")); }
    let mut book = match &upload.workbook {
        Some(bytes) => Some(Xlsx::new(std::io::Cursor::new(bytes.clone())).map_err(|e| bad(format!("无法读取 Excel：{e}")))?),
        None => None,
    };
    let backup = jobs::backup(&s, "-before-import").map_err(fail)?;
    let mut db = s.db.lock().unwrap();
    let tx = db.transaction().map_err(fail)?;
    let counts = match &upload.json { Some(json) => Some(restore_json(&tx, json)?), None => None };
    let excel = match &mut book { Some(book) => Some(update_from_xlsx(&tx, book)?), None => None };
    tx.commit().map_err(fail)?;
    drop(db);
    // Sync interval and job times may have changed.
    s.schedule_changed.notify_one();
    Ok(Json(json!({ "counts": counts, "excel": excel, "backup": backup })))
}

/// Replaces all manual content with the file's content (restore semantics).
pub fn restore_json(tx: &Connection, body: &Value) -> Result<Map<String, Value>, Error> {
    let mut counts = Map::new();
    for table in TABLES {
        // Files from before a table existed (e.g. object_usage) leave that table as it is.
        if body["tables"].get(table).is_none() { continue; }
        let columns: Vec<String> = { let mut stmt = tx.prepare(&format!("SELECT name FROM pragma_table_info('{table}')")).map_err(fail)?; stmt.query_map([], |r| r.get(0)).map_err(fail)?.flatten().collect() };
        tx.execute(&format!("DELETE FROM {table}"), []).map_err(fail)?;
        let items = body["tables"][table].as_array().cloned().unwrap_or_default();
        for item in &items {
            let present: Vec<&String> = columns.iter().filter(|c| item.get(c.as_str()).is_some()).collect();
            if present.is_empty() { continue; }
            let values: Vec<rusqlite::types::Value> = present.iter().map(|c| match &item[c.as_str()] {
                Value::Null => rusqlite::types::Value::Null,
                Value::Number(n) => n.as_i64().map(rusqlite::types::Value::Integer).unwrap_or(rusqlite::types::Value::Real(n.as_f64().unwrap_or(0.0))),
                Value::String(t) => rusqlite::types::Value::Text(t.clone()),
                Value::Bool(b) => rusqlite::types::Value::Integer(*b as i64),
                other => rusqlite::types::Value::Text(other.to_string()),
            }).collect();
            tx.execute(&format!("INSERT INTO {table} ({}) VALUES ({})", present.iter().map(|c| c.as_str()).collect::<Vec<_>>().join(", "), vec!["?"; present.len()].join(", ")), rusqlite::params_from_iter(values.iter())).map_err(|e| bad(format!("{table}: {e}")))?;
        }
        counts.insert(table.into(), json!(items.len()));
    }
    if let Some(settings) = body["settings"].as_object() {
        for (k, v) in settings { if SETTINGS.contains(&k.as_str()) { store::set_setting(tx, k, &imported_setting(k, v)).map_err(fail)?; } }
        counts.insert("settings".into(), json!(settings.keys().filter(|k| SETTINGS.contains(&k.as_str())).count()));
    }
    naming::refresh(tx, None).map_err(fail)?;
    manual::log(tx, "system", "import", "json", None, Some(&Value::Object(counts.clone()).to_string())).map_err(fail)?;
    Ok(counts)
}

// Excel layout: sheet name, query, (header, column) pairs. The first column is the business key used on import.
const OBJECT_COLUMNS: [(&str, &str); 14] = [("业务键", "key"), ("类型", "kind"), ("数据库注释", "comment"), ("中文名", "cn_name"), ("用途说明", "description"), ("产品", "product"), ("层级", "layer"), ("粒度", "grain"), ("主键/业务键", "primary_key"), ("来源表", "source_tables"), ("刷新方式", "refresh_method"), ("维护人", "maintainer"), ("是否临时对象", "is_temporary"), ("日期字段", "date_column")];
const COLUMN_COLUMNS: [(&str, &str); 11] = [("业务键", "key"), ("字段类型", "data_type"), ("数据库注释", "comment"), ("业务含义", "meaning"), ("单位", "unit"), ("币种", "currency"), ("时区与切日", "timezone"), ("是否敏感", "is_sensitive"), ("注意事项", "notes"), ("所在对象", "object_key"), ("示例值", "sample")];
const RULE_COLUMNS: [(&str, &str); 6] = [("ID", "id"), ("目标（对象或字段）", "target_key"), ("规则类型", "kind"), ("取值", "value"), ("SQL 条件", "condition"), ("说明", "note")];
const READ_ONLY: [&str; 4] = ["kind", "comment", "data_type", "object_key"];

fn xlsx_bytes(db: &Connection) -> Result<Vec<u8>, Error> {
    let mut book = rust_xlsxwriter::Workbook::new();
    let bold = rust_xlsxwriter::Format::new().set_bold();
    let sheets: [(&str, &[(&str, &str)], &str); 3] = [
        ("对象", &OBJECT_COLUMNS, "SELECT o.key, o.kind, o.comment, b.cn_name, b.description, b.product, b.layer, b.grain, b.primary_key, b.source_tables, b.refresh_method, b.maintainer, b.is_temporary, b.date_column FROM object_tech o LEFT JOIN object_biz b ON b.key = o.key WHERE o.is_deleted = 0 ORDER BY o.key"),
        ("字段", &COLUMN_COLUMNS, "SELECT c.key, c.data_type, c.comment, b.meaning, b.unit, b.currency, b.timezone, b.is_sensitive, b.notes, c.object_key, b.sample FROM column_tech c JOIN object_tech o ON o.key = c.object_key LEFT JOIN column_biz b ON b.key = c.key WHERE c.is_deleted = 0 AND o.is_deleted = 0 ORDER BY c.object_key, c.ordinal"),
        ("规则", &RULE_COLUMNS, "SELECT id, target_key, kind, value, condition, note FROM rule ORDER BY target_key, id"),
    ];
    for (name, columns, sql) in sheets {
        let sheet = book.add_worksheet().set_name(name).map_err(fail)?;
        for (i, (header, _)) in columns.iter().enumerate() { sheet.write_string_with_format(0, i as u16, *header, &bold).map_err(fail)?; sheet.set_column_width(i as u16, if i == 0 { 48 } else { 18 }).map_err(fail)?; }
        let mut stmt = db.prepare(sql).map_err(fail)?;
        let mut result = stmt.query([]).map_err(fail)?;
        let mut r = 1u32;
        while let Some(row) = result.next().map_err(fail)? {
            for i in 0..columns.len() {
                match row.get_ref(i).map_err(fail)? {
                    rusqlite::types::ValueRef::Integer(v) => { sheet.write_number(r, i as u16, v as f64).map_err(fail)?; }
                    rusqlite::types::ValueRef::Real(v) => { sheet.write_number(r, i as u16, v).map_err(fail)?; }
                    rusqlite::types::ValueRef::Text(t) => { sheet.write_string(r, i as u16, String::from_utf8_lossy(t)).map_err(fail)?; }
                    _ => {}
                }
            }
            r += 1;
        }
        sheet.set_freeze_panes(1, 1).map_err(fail)?;
    }
    book.save_to_buffer().map_err(fail)
}

fn cell(data: &Data) -> Value {
    match data {
        Data::Empty => Value::Null,
        Data::Int(i) => json!(i),
        Data::Float(f) if f.fract() == 0.0 => json!(*f as i64),
        Data::Float(f) => json!(f),
        Data::Bool(b) => json!(*b as i64),
        other => json!(other.to_string()),
    }
}

/// Updates business fields from an exported workbook (matched by key); empty cells clear values. Changes are logged.
fn update_from_xlsx(tx: &Connection, book: &mut Xlsx<std::io::Cursor<Vec<u8>>>) -> Result<Map<String, Value>, Error> {
    let mut counts = Map::new();
    for (sheet, columns, table) in [("对象", &OBJECT_COLUMNS[..], "object_biz"), ("字段", &COLUMN_COLUMNS[..], "column_biz"), ("规则", &RULE_COLUMNS[..], "rule")] {
        let Ok(range) = book.worksheet_range(sheet) else { continue };
        let mut lines = range.rows();
        let Some(header) = lines.next() else { continue };
        let index: Vec<Option<&str>> = header.iter().map(|h| columns.iter().find(|(name, _)| *name == h.to_string().trim()).map(|(_, c)| *c)).collect();
        let spec = manual::SPECS.iter().find(|s| s.table == table).unwrap();
        let mut n = 0;
        for line in lines {
            let mut row = Map::new();
            for (i, column) in index.iter().enumerate() {
                if let Some(column) = column && !READ_ONLY.contains(column) { row.insert(column.to_string(), line.get(i).map(cell).unwrap_or(Value::Null)); }
            }
            let key_field = if table == "rule" { "target_key" } else { "key" };
            if row.get(key_field).is_none_or(Value::is_null) { continue; }
            if table != "rule" {
                // Skip rows that carry no business content and have nothing stored yet.
                let empty = row.iter().all(|(k, v)| k == "key" || v.is_null());
                let exists: bool = tx.query_row(&format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE key = ?)"), [row["key"].as_str().unwrap_or_default()], |r| r.get(0)).map_err(fail)?;
                if empty && !exists { continue; }
            }
            manual::upsert(tx, spec, &row).map_err(|e| bad(format!("{sheet}: {e}")))?;
            n += 1;
        }
        counts.insert(table.into(), json!(n));
    }
    manual::log(tx, "system", "import", "xlsx", None, Some(&Value::Object(counts.clone()).to_string())).map_err(fail)?;
    Ok(counts)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn imported_cleanup_rule_needs_confirmation_again() {
        let rule = json!({ "enabled": true, "pattern": "x_(\\d{8})", "days": 3, "time": "02:00", "confirmed": { "pattern": "x_(\\d{8})", "days": 3 } });
        let imported = imported_setting("cleanup", &rule);
        assert_eq!(imported["confirmed"], Value::Null);
        assert_eq!(imported["days"], json!(3));
        let catalog = json!({ "order": ["a"], "hiddenColumns": ["a.b"] });
        assert_eq!(imported_setting("catalog", &catalog), catalog);
    }

    fn bundle(json: &Value, workbook: &[u8]) -> Vec<u8> {
        use std::io::Write;
        let mut archive = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        for (name, bytes) in [(JSON_ENTRY, serde_json::to_vec(json).unwrap()), (XLSX_ENTRY, workbook.to_vec())] {
            archive.start_file(name, zip::write::SimpleFileOptions::default()).unwrap();
            archive.write_all(&bytes).unwrap();
        }
        archive.finish().unwrap().into_inner()
    }

    #[test]
    fn upload_applies_the_workbook_only_when_edited() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE object_tech (key TEXT, kind TEXT, comment TEXT, is_deleted INTEGER); CREATE TABLE object_biz (key TEXT, cn_name TEXT, description TEXT, product TEXT, layer TEXT, grain TEXT, primary_key TEXT, source_tables TEXT, refresh_method TEXT, maintainer TEXT, is_temporary INTEGER, date_column TEXT);
            CREATE TABLE column_tech (key TEXT, object_key TEXT, data_type TEXT, comment TEXT, ordinal INTEGER, is_deleted INTEGER); CREATE TABLE column_biz (key TEXT, meaning TEXT, unit TEXT, currency TEXT, timezone TEXT, is_sensitive INTEGER, notes TEXT, sample TEXT);
            CREATE TABLE rule (id INTEGER, target_key TEXT, kind TEXT, value TEXT, condition TEXT, note TEXT);").unwrap();
        let workbook = xlsx_bytes(&db).unwrap();
        let json = json!({ "format": "mymeta", "tables": {}, "excel_crc32": crc32fast::hash(&workbook) });
        let untouched = read_upload(&bundle(&json, &workbook)).unwrap();
        assert!(untouched.json.is_some() && untouched.workbook.is_none());
        let edited = read_upload(&bundle(&json, b"changed")).unwrap();
        assert_eq!(edited.workbook.as_deref(), Some(&b"changed"[..]));
        let alone = read_upload(&workbook).unwrap();
        assert!(alone.json.is_none() && alone.workbook.is_some());
        assert!(read_upload(br#"{"format":"mymeta","tables":{}}"#).unwrap().json.is_some());
        assert!(read_upload(b"not a file").is_err());
    }
}

/// Built-in industry metric definitions (F7.3), inserted once.
pub fn seed_metrics(db: &Connection) {
    let seeded: bool = db.query_row("SELECT EXISTS(SELECT 1 FROM metric WHERE builtin = 1)", [], |r| r.get(0)).unwrap_or(true);
    if seeded { return; }
    let metrics: [(&str, &str, &str, &str, &str, &str); 10] = [
        ("DAU", "Daily active users", "当日有任意活跃行为的去重用户数", "COUNT(DISTINCT user_id)", "", ""),
        ("新增用户", "New users", "当日首次活跃（首次启动）的去重用户数", "COUNT(DISTINCT user_id) WHERE first_active_date = dt", "", ""),
        ("D1 留存率", "D1 retention", "某日新增用户中，第 1 天（次日）再次活跃的比例", "D1 活跃新增用户数 / 当日新增用户数", "第 1 天仍活跃的当日新增用户数", "当日新增用户数"),
        ("D7 留存率", "D7 retention", "某日新增用户中，第 7 天再次活跃的比例", "D7 活跃新增用户数 / 当日新增用户数", "第 7 天仍活跃的当日新增用户数", "当日新增用户数"),
        ("D30 留存率", "D30 retention", "某日新增用户中，第 30 天再次活跃的比例", "D30 活跃新增用户数 / 当日新增用户数", "第 30 天仍活跃的当日新增用户数", "当日新增用户数"),
        ("付费率", "Payer rate", "活跃用户中当期有付费的用户比例", "付费用户数 / 活跃用户数", "付费用户数", "活跃用户数"),
        ("ARPU", "Average revenue per user", "活跃用户平均收入", "收入（USD）/ 活跃用户数", "收入（USD）", "活跃用户数"),
        ("ARPPU", "Average revenue per paying user", "付费用户平均收入", "收入（USD）/ 付费用户数", "收入（USD）", "付费用户数"),
        ("ARPDAU", "Average revenue per daily active user", "每日活跃用户平均收入", "当日收入（USD）/ DAU", "当日收入（USD）", "DAU"),
        ("收入", "Revenue", "IAP 等收入，统一换算为 USD", "SUM(revenue_usd)", "", ""),
    ];
    for (cn, en, definition, formula, numerator, denominator) in metrics {
        let none = |s: &str| (!s.is_empty()).then(|| s.to_owned());
        let args: [&dyn ToSql; 6] = [&cn, &en, &definition, &formula, &none(numerator), &none(denominator)];
        db.execute(&format!("INSERT INTO metric(name_cn, name_en, definition, formula, numerator, denominator, builtin, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, {NOW})"), args.as_slice()).ok();
    }
}
