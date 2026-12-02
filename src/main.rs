#![cfg_attr(all(windows, not(test)), windows_subsystem = "windows")]

mod api;
mod biz;
mod catalog;
mod cloud;
mod jobs;
mod lineage;
mod manual;
mod mybi;
mod naming;
mod secrets;
mod store;
mod sync;
mod transfer;
#[cfg(windows)]
mod tray;

use axum::{http::{StatusCode, Uri, header}, response::{IntoResponse, Response}};
use std::{path::PathBuf, sync::{Arc, atomic::{AtomicBool, Ordering}}, time::Duration};

/// Set while the service is stopped from the tray: the web server is down and scheduled sync and jobs are skipped.
pub static SERVICE_STOPPED: AtomicBool = AtomicBool::new(false);
pub fn service_stopped() -> bool { SERVICE_STOPPED.load(Ordering::Relaxed) }

pub struct AppState {
    pub db: store::Db,
    pub sync_lock: tokio::sync::Mutex<()>,
    pub sample_lock: tokio::sync::RwLock<()>,
    pub schedule_changed: tokio::sync::Notify,
    pub data_dir: PathBuf,
}

#[derive(rust_embed::Embed)]
#[folder = "web/dist"]
struct Assets;

async fn assets(uri: Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    // Unknown paths fall back to index.html so front-end routes survive a reload.
    let (path, file) = match Assets::get(path) { Some(file) => (path, file), None => match Assets::get("index.html") { Some(file) => ("index.html", file), None => return StatusCode::NOT_FOUND.into_response() } };
    ([(header::CONTENT_TYPE, mime_guess::from_path(path).first_or_octet_stream().to_string())], file.data).into_response()
}

fn data_dir() -> PathBuf {
    let dir = std::env::current_exe().ok().and_then(|exe| exe.parent().map(|p| p.join("data"))).unwrap_or_else(|| PathBuf::from("data"));
    std::fs::create_dir_all(&dir).expect("create data directory");
    dir
}

fn port(dir: &std::path::Path) -> u16 {
    let path = dir.join("config.json");
    let config: serde_json::Value = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_else(|| {
        let default = serde_json::json!({ "port": 8100 });
        std::fs::write(&path, serde_json::to_vec_pretty(&default).unwrap()).ok();
        default
    });
    config["port"].as_u64().and_then(|p| u16::try_from(p).ok()).unwrap_or(8100)
}

fn open_browser(url: &str) {
    #[cfg(windows)]
    tray::open_browser(url);
    #[cfg(not(windows))]
    let _ = url;
}

#[cfg(windows)]
fn state_changed(url: &str) {
    tray::set_status(tray::Status::Running);
    println!("MyMeta 运行中：{url}");
}

fn main() {
    // SQL parsing of large view definitions recurses deeply; the default 2 MB worker stack is not enough.
    let restart = tokio::runtime::Builder::new_multi_thread().enable_all().thread_stack_size(32 << 20).build().expect("tokio runtime").block_on(run());
    if restart && let Err(error) = std::env::current_exe().and_then(|exe| std::process::Command::new(exe).arg("--no-browser").spawn()) {
        eprintln!("MyMeta could not restart: {error}");
    }
}

async fn run() -> bool {
    let dir = data_dir();
    let port = port(&dir);
    let url = format!("http://127.0.0.1:{port}/");
    let browser = !std::env::args().any(|a| a == "--no-browser");
    let listener = match tokio::net::TcpListener::bind(("127.0.0.1", port)).await {
        Ok(listener) => listener,
        Err(error) if error.kind() == std::io::ErrorKind::AddrInUse => {
            println!("MyMeta 已在运行：{url}");
            if browser { open_browser(&url); }
            return false;
        }
        Err(error) => panic!("监听 {url} 失败：{error}"),
    };
    let db = store::open(&dir.join("mymeta.db")).expect("open metadata database");
    db.execute("UPDATE sync_run SET status = 'error', error = 'interrupted' WHERE status = 'running'", []).ok();
    transfer::seed_metrics(&db);
    naming::refresh(&db, None).ok();
    let state = Arc::new(AppState { db: db.into(), sync_lock: Default::default(), sample_lock: Default::default(), schedule_changed: Default::default(), data_dir: dir.clone() });
    tokio::spawn(jobs::scheduler(state.clone()));

    let scheduler = state.clone();
    tokio::spawn(async move {
        let mut trigger = "startup";
        loop {
            if !service_stopped() { sync::run(&scheduler, None, None, trigger).await; }
            trigger = "schedule";
            let minutes = sync::interval_minutes(&scheduler.db.lock().unwrap());
            // Changing settings restarts the wait, so a new interval applies right away.
            loop {
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(minutes * 60)) => break,
                    _ = scheduler.schedule_changed.notified() => {
                        let updated = sync::interval_minutes(&scheduler.db.lock().unwrap());
                        if updated != minutes { break; }
                    }
                }
            }
        }
    });

    #[cfg(windows)]
    let mut tray_actions = tray::start(url.clone(), state.clone());
    println!("MyMeta 运行中：{url}");
    if browser { open_browser(&url); }
    let app = api::router().fallback(assets).layer(axum::extract::DefaultBodyLimit::max(64 << 20)).with_state(state);
    #[cfg(windows)]
    {
        use std::future::IntoFuture;
        let mut listener = Some(listener);
        loop {
            // Serving: wait for the server to end or a tray action.
            if let Some(listener) = listener.take() {
                let (stop, stopped) = tokio::sync::oneshot::channel();
                let server = axum::serve(listener, app.clone()).with_graceful_shutdown(async { let _ = stopped.await; }).into_future();
                tokio::pin!(server);
                let action = tokio::select! {
                    result = &mut server => { result.expect("serve"); return false; }
                    action = tray_actions.recv() => action,
                };
                let _ = stop.send(());
                let _ = tokio::time::timeout(Duration::from_secs(3), &mut server).await;
                match action {
                    Some(tray::Action::Stop) => {
                        SERVICE_STOPPED.store(true, Ordering::Relaxed);
                        tray::set_status(tray::Status::Stopped);
                        println!("MyMeta 已停止");
                    }
                    Some(tray::Action::Restart) => return true,
                    _ => return false,
                }
            }
            // Stopped: only the tray runs until it starts, restarts or closes the service.
            match tray_actions.recv().await {
                Some(tray::Action::Start) => match tokio::net::TcpListener::bind(("127.0.0.1", port)).await {
                    Ok(bound) => {
                        listener = Some(bound);
                        SERVICE_STOPPED.store(false, Ordering::Relaxed);
                        state_changed(&url);
                    }
                    Err(error) => { eprintln!("MyMeta could not listen on {url}: {error}"); tray::set_status(tray::Status::StartFailed); }
                },
                Some(tray::Action::Restart) => return true,
                Some(tray::Action::Stop) => {}
                _ => return false,
            }
        }
    }
    #[cfg(not(windows))]
    {
        axum::serve(listener, app).await.expect("serve");
        false
    }
}
