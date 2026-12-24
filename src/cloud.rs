//! WebDAV cloud sync of the manual content and settings (the same JSON as export) between machines.
//! The cloud file is `MyMeta/mymeta.json` under the configured WebDAV folder. Each side is compared with the hash
//! it had at the last sync: only one side changed → that side wins; both changed → this machine wins and the cloud
//! copy is kept in the history; first sync with an existing cloud file → the cloud wins (local backup first).
//! Every upload also leaves a copy in `MyMeta/history/`, keeping the newest 48.
use crate::{AppState, api::{ApiResult, fail}, jobs, secrets, store, transfer};
use axum::{Json, extract::State, http::StatusCode};
use base64::{Engine, engine::general_purpose::STANDARD};
use http_body_util::{BodyExt, Full};
use hyper::body::Bytes;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{sync::Arc, time::{Duration, SystemTime, UNIX_EPOCH}};

const KEY: &str = "cloud";
const FOLDER: &str = "MyMeta";
const FILE: &str = "mymeta.json";
const HISTORY: &str = "MyMeta/history";
const KEEP_HISTORY: usize = 48;
static RUNNING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Serialize, Deserialize, Clone)]
#[serde(default)]
struct Config {
    url: String,
    user: String,
    /// DPAPI-encrypted for the current Windows user, base64.
    password: String,
    enabled: bool,
    interval_minutes: u64,
    last_local: String,
    last_remote: String,
    /// Unix seconds of the last attempt, successful or not.
    last_attempt: u64,
    last_at: String,
    last_result: String,
    last_error: String,
}

impl Default for Config {
    fn default() -> Self {
        Self { url: String::new(), user: String::new(), password: String::new(), enabled: true, interval_minutes: 30, last_local: String::new(),
            last_remote: String::new(), last_attempt: 0, last_at: String::new(), last_result: String::new(), last_error: String::new() }
    }
}

fn load(db: &Connection) -> Config { store::setting(db, KEY).and_then(|v| serde_json::from_value(v).ok()).unwrap_or_default() }
fn save(db: &Connection, config: &Config) -> Result<(), String> { store::set_setting(db, KEY, &json!(config)) }
fn now() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs()) }

/// Hash of the content only: export time and row order do not count as changes.
fn hash(body: &Value) -> String {
    let tables: serde_json::Map<String, Value> = body["tables"].as_object().into_iter().flatten().map(|(name, rows)| {
        let mut rows: Vec<String> = rows.as_array().into_iter().flatten().map(Value::to_string).collect();
        rows.sort();
        (name.clone(), json!(rows))
    }).collect();
    let digest = Sha256::digest(json!({ "settings": body["settings"], "tables": tables }).to_string());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

struct Dav { base: String, auth: String }

impl Dav {
    fn new(config: &Config) -> Result<Self, String> {
        if config.url.is_empty() || config.user.is_empty() || config.password.is_empty() { return Err("未配置云同步账号".into()); }
        let password = secrets::unprotect(&STANDARD.decode(&config.password).map_err(|e| e.to_string())?)?;
        let password = String::from_utf8(password).map_err(|e| e.to_string())?;
        Ok(Self { base: config.url.trim_end_matches('/').to_owned(), auth: format!("Basic {}", STANDARD.encode(format!("{}:{password}", config.user))) })
    }

    async fn request(&self, method: &str, path: &str, body: Option<Vec<u8>>) -> Result<(u16, Vec<u8>), String> {
        tokio::time::timeout(Duration::from_secs(60), self.send(method, path, body, "0")).await.map_err(|_| "云端请求超时".to_string())?
    }

    async fn send(&self, method: &str, path: &str, body: Option<Vec<u8>>, depth: &str) -> Result<(u16, Vec<u8>), String> {
        let uri: hyper::Uri = format!("{}/{path}", self.base).parse().map_err(|e| format!("地址无效：{e}"))?;
        if uri.scheme_str() != Some("https") { return Err("WebDAV 地址需以 https:// 开头".into()); }
        let host = uri.host().ok_or("地址无效")?.to_owned();
        let tcp = tokio::net::TcpStream::connect((host.as_str(), uri.port_u16().unwrap_or(443))).await.map_err(|e| format!("无法连接云端：{e}"))?;
        let tls = tokio_native_tls::TlsConnector::from(native_tls::TlsConnector::new().map_err(|e| e.to_string())?)
            .connect(&host, tcp).await.map_err(|e| format!("TLS 连接失败：{e}"))?;
        let (mut sender, connection) = hyper::client::conn::http1::handshake(hyper_util::rt::TokioIo::new(tls)).await.map_err(|e| e.to_string())?;
        tokio::spawn(connection);
        let mut request = hyper::Request::builder().method(method).uri(uri.path_and_query().map_or("/", |p| p.as_str()))
            .header("Host", &host).header("Authorization", &self.auth).header("User-Agent", "MyMeta");
        if method == "PROPFIND" { request = request.header("Depth", depth); }
        if body.is_some() { request = request.header("Content-Type", "application/json; charset=utf-8"); }
        let request = request.body(Full::new(Bytes::from(body.unwrap_or_default()))).map_err(|e| e.to_string())?;
        let response = sender.send_request(request).await.map_err(|e| format!("云端请求失败：{e}"))?;
        let status = response.status().as_u16();
        let bytes = response.into_body().collect().await.map_err(|e| e.to_string())?.to_bytes();
        if status == 401 { return Err("云端账号或密码错误".into()); }
        Ok((status, bytes.to_vec()))
    }

    async fn folder(&self, path: &str) -> Result<(), String> {
        // Collections take a trailing slash; without it this server answers an existing folder with a 301 redirect.
        let (status, _) = self.request("MKCOL", &format!("{path}/"), None).await?;
        // 405: the folder already exists.
        if !(200..300).contains(&status) && status != 405 { return Err(format!("无法创建云端目录（HTTP {status}）")); }
        Ok(())
    }

    async fn put(&self, path: &str, body: &Value) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(body).map_err(|e| e.to_string())?;
        let (status, _) = self.request("PUT", path, Some(bytes)).await?;
        if !(200..300).contains(&status) { return Err(format!("上传失败（HTTP {status}）")); }
        Ok(())
    }

    /// Writes the current file and a history copy named by UTC time, then keeps the newest history copies.
    async fn upload(&self, body: &Value, stamp: &str) -> Result<(), String> {
        self.folder(FOLDER).await?;
        self.put(&format!("{FOLDER}/{FILE}"), body).await?;
        self.archive(body, &format!("mymeta-{stamp}.json")).await
    }

    async fn archive(&self, body: &Value, name: &str) -> Result<(), String> {
        self.folder(HISTORY).await?;
        self.put(&format!("{HISTORY}/{name}"), body).await?;
        let (status, listing) = tokio::time::timeout(Duration::from_secs(60), self.send("PROPFIND", &format!("{HISTORY}/"), None, "1")).await
            .map_err(|_| "云端请求超时".to_string())??;
        if !(200..300).contains(&status) { return Err(format!("无法读取云端历史（HTTP {status}）")); }
        let mut names = history_names(&String::from_utf8_lossy(&listing));
        names.sort();
        while names.len() > KEEP_HISTORY {
            let (status, _) = self.request("DELETE", &format!("{HISTORY}/{}", names.remove(0)), None).await?;
            if !(200..300).contains(&status) && status != 404 { return Err(format!("无法删除旧的云端历史（HTTP {status}）")); }
        }
        Ok(())
    }
}

/// History file names in a PROPFIND listing (the folder itself and other files are skipped).
fn history_names(listing: &str) -> Vec<String> {
    let href = regex::Regex::new(r"(?i)<(?:[a-z0-9]+:)?href>([^<]+)</").unwrap();
    let mut names: Vec<String> = href.captures_iter(listing).filter_map(|c| c[1].trim_end_matches('/').rsplit('/').next().map(str::to_owned))
        .filter(|name| name.starts_with("mymeta-") && name.ends_with(".json")).collect();
    names.dedup();
    names
}

/// One sync run; returns what happened.
// shortcut: no ETag/If-Match, so two machines syncing within the same second can overwrite each other; add If-Match if that happens.
pub async fn sync(state: &AppState) -> Result<String, String> {
    let _running = RUNNING.try_lock().map_err(|_| "云同步正在进行".to_string())?;
    let mut config = load(&state.db.lock().unwrap());
    config.last_attempt = now();
    let outcome = run(state, &mut config).await;
    let db = state.db.lock().unwrap();
    // Reload so settings saved meanwhile (e.g. the account) are kept; only the sync state is written back.
    let mut saved = load(&db);
    saved.last_attempt = config.last_attempt;
    saved.last_at = db.query_row(&format!("SELECT {}", store::NOW), [], |r| r.get(0)).unwrap_or_default();
    match &outcome {
        Ok(result) => { saved.last_local = config.last_local; saved.last_remote = config.last_remote; saved.last_result = result.clone(); saved.last_error.clear(); }
        Err(error) => saved.last_error = error.clone(),
    }
    save(&db, &saved)?;
    outcome
}

async fn run(state: &AppState, config: &mut Config) -> Result<String, String> {
    let dav = Dav::new(config)?;
    let (local, stamp) = {
        let db = state.db.lock().unwrap();
        (transfer::json_value(&db).map_err(|e| e.1)?, db.query_row("SELECT strftime('%Y%m%d-%H%M%S', 'now')", [], |r| r.get::<_, String>(0)).map_err(|e| e.to_string())?)
    };
    let local_hash = hash(&local);
    let (status, bytes) = dav.request("GET", &format!("{FOLDER}/{FILE}"), None).await?;
    let remote: Value = match status {
        404 => {
            dav.upload(&local, &stamp).await?;
            (config.last_local, config.last_remote) = (local_hash.clone(), local_hash);
            return Ok("已上传到云端".into());
        }
        200 => serde_json::from_slice(&bytes).map_err(|_| "云端文件不是 MyMeta 同步文件".to_string())?,
        status => return Err(format!("读取云端失败（HTTP {status}）")),
    };
    if remote["format"] != "mymeta" || !remote["tables"].is_object() { return Err("云端文件不是 MyMeta 同步文件".into()); }
    let remote_hash = hash(&remote);
    let local_changed = local_hash != config.last_local;
    let remote_changed = remote_hash != config.last_remote;
    if local_hash == remote_hash {
        (config.last_local, config.last_remote) = (local_hash, remote_hash);
        return Ok("已是最新".into());
    }
    if config.last_remote.is_empty() || (remote_changed && !local_changed) {
        // Joining an existing cloud copy, or only the cloud changed: take the cloud version.
        jobs::backup(state, "-before-cloud")?;
        let applied = {
            let mut db = state.db.lock().unwrap();
            let tx = db.transaction().map_err(|e| e.to_string())?;
            transfer::restore_json(&tx, &remote).map_err(|e| e.1)?;
            tx.commit().map_err(|e| e.to_string())?;
            transfer::json_value(&db).map_err(|e| e.1)?
        };
        state.schedule_changed.notify_one();
        // Restoring can differ slightly from the file (e.g. cleanup needs confirming again); that is not a local edit.
        (config.last_local, config.last_remote) = (hash(&applied), remote_hash);
        return Ok("已从云端更新".into());
    }
    if !remote_changed && !local_changed { return Ok("已是最新".into()); }
    let mut result = "已上传到云端".to_string();
    if remote_changed {
        // Both sides changed: this machine wins, the replaced cloud version stays in the history.
        let name = format!("mymeta-{stamp}-conflict.json");
        dav.archive(&remote, &name).await?;
        result = format!("两边都有修改，已上传本机版本，原云端版本保存在云端历史 {name}");
    }
    dav.upload(&local, &stamp).await?;
    (config.last_local, config.last_remote) = (local_hash.clone(), local_hash);
    Ok(result)
}

/// Called every minute by the job scheduler.
pub async fn due(state: &AppState) {
    let config = load(&state.db.lock().unwrap());
    if !config.enabled || config.url.is_empty() || now() < config.last_attempt + config.interval_minutes.max(1) * 60 { return; }
    match sync(state).await { Ok(result) => println!("cloud sync: {result}"), Err(error) => eprintln!("cloud sync failed: {error}") }
}

type St = State<Arc<AppState>>;

fn status_json(config: &Config) -> Value {
    json!({ "url": config.url, "user": config.user, "has_password": !config.password.is_empty(), "enabled": config.enabled,
        "interval_minutes": config.interval_minutes, "last_at": config.last_at, "last_result": config.last_result, "last_error": config.last_error,
        "running": RUNNING.try_lock().is_err() })
}

pub async fn status(State(s): St) -> ApiResult { Ok(Json(status_json(&load(&s.db.lock().unwrap())))) }

#[derive(Deserialize)]
pub struct Account { url: String, user: String, #[serde(default)] password: String, enabled: bool, interval_minutes: u64 }

/// Saves the account after checking it against the server; an empty password keeps the saved one.
pub async fn configure(State(s): St, Json(body): Json<Account>) -> ApiResult {
    let bad = |message: String| (StatusCode::BAD_REQUEST, message);
    if !(1..=1440).contains(&body.interval_minutes) { return Err(bad("同步间隔需在 1–1440 分钟之间".into())); }
    let mut config = load(&s.db.lock().unwrap());
    let account_changed = config.url != body.url.trim() || config.user != body.user.trim() || !body.password.is_empty();
    config.url = body.url.trim().to_owned();
    config.user = body.user.trim().to_owned();
    if !body.password.is_empty() { config.password = STANDARD.encode(secrets::protect(body.password.as_bytes()).map_err(fail)?); }
    config.enabled = body.enabled;
    config.interval_minutes = body.interval_minutes;
    if account_changed {
        let (status, _) = Dav::new(&config).map_err(bad)?.request("PROPFIND", "", None).await.map_err(bad)?;
        if !(200..300).contains(&status) { return Err(bad(format!("无法访问 WebDAV 地址（HTTP {status}）"))); }
        // Another account or folder: the next sync starts fresh and takes the cloud copy if there is one.
        (config.last_local, config.last_remote) = (String::new(), String::new());
    }
    let db = s.db.lock().unwrap();
    save(&db, &config).map_err(fail)?;
    Ok(Json(status_json(&config)))
}

pub async fn sync_now(State(s): St) -> ApiResult {
    let result = sync(&s).await.map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    Ok(Json(json!({ "result": result, "status": status_json(&load(&s.db.lock().unwrap())) })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hash_ignores_export_time_and_row_order() {
        let a = json!({ "exported_at": "1", "settings": { "x": 1 }, "tables": { "t": [{ "k": 1 }, { "k": 2 }] } });
        let b = json!({ "exported_at": "2", "settings": { "x": 1 }, "tables": { "t": [{ "k": 2 }, { "k": 1 }] } });
        let c = json!({ "exported_at": "2", "settings": { "x": 2 }, "tables": { "t": [{ "k": 2 }, { "k": 1 }] } });
        assert_eq!(hash(&a), hash(&b));
        assert_ne!(hash(&a), hash(&c));
    }

    #[test]
    fn history_names_from_propfind() {
        let listing = r#"<D:multistatus xmlns:D="DAV:"><D:response><D:href>/dav/MyMeta/history/</D:href></D:response>
            <D:response><D:href>/dav/MyMeta/history/mymeta-20261202-010000.json</D:href></D:response>
            <d:response><d:href>/dav/MyMeta/history/other.txt</d:href></d:response></D:multistatus>"#;
        assert_eq!(history_names(listing), ["mymeta-20261202-010000.json"]);
    }
}
