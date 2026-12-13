// DotAbyss desktop shell (Tauri v2, Windows / macOS / Linux).
//
// Responsibilities:
//   * pick a free localhost port and spawn the Python FastAPI backend sidecar
//     (packaged DotAbyssBackend[.exe], or `python -m backend.main` in dev),
//     passing it the data dir + tool paths;
//   * ensure zero orphan child processes on exit/crash:
//     - Windows: bind child to a Win32 Job Object with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
//     - Unix (macOS / Linux): spawn in its own process group via `setsid()` and send
//       SIGTERM -> wait -> SIGKILL to `-pgid` on shutdown and Drop;
//   * wait for the backend's /healthz, then navigate the WebView to it;
//   * system tray (show / quit).

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;

use tauri::{Manager, RunEvent, WebviewWindow};

#[cfg(windows)]
mod win_job {
    use std::ffi::c_void;
    use std::mem::{size_of, zeroed};
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;
    use std::ptr::null;

    type Handle = *mut c_void;
    type Bool = i32;

    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: i32 = 9;
    const JOB_OBJECT_LIMIT_BREAKAWAY_OK: u32 = 0x0000_0800;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;

    #[repr(C)]
    struct JobObjectBasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    struct JobObjectExtendedLimitInformation {
        basic_limit_information: JobObjectBasicLimitInformation,
        io_info: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(lp_job_attributes: *const c_void, lp_name: *const u16) -> Handle;
        fn SetInformationJobObject(
            h_job: Handle,
            job_object_information_class: i32,
            lp_job_object_information: *const c_void,
            cb_job_object_information_length: u32,
        ) -> Bool;
        fn AssignProcessToJobObject(h_job: Handle, h_process: Handle) -> Bool;
        fn CloseHandle(h_object: Handle) -> Bool;
    }

    /// Owns a Win32 Job Object handle that kills all assigned processes when closed.
    pub struct ProcessJob(isize);

    impl ProcessJob {
        pub fn bind(child: &Child) -> Option<Self> {
            unsafe {
                let job = CreateJobObjectW(null(), null());
                if job.is_null() {
                    return None;
                }

                let mut info: JobObjectExtendedLimitInformation = zeroed();
                info.basic_limit_information.limit_flags =
                    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK;

                let ok = SetInformationJobObject(
                    job,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                    (&info as *const JobObjectExtendedLimitInformation).cast::<c_void>(),
                    size_of::<JobObjectExtendedLimitInformation>() as u32,
                );
                if ok == 0 {
                    let _ = CloseHandle(job);
                    return None;
                }

                let assigned = AssignProcessToJobObject(job, child.as_raw_handle() as Handle);
                if assigned == 0 {
                    let _ = CloseHandle(job);
                    return None;
                }

                Some(Self(job as isize))
            }
        }
    }

    impl Drop for ProcessJob {
        fn drop(&mut self) {
            if self.0 != 0 {
                unsafe {
                    let _ = CloseHandle(self.0 as Handle);
                }
                self.0 = 0;
            }
        }
    }
}

struct BackendProcess {
    child: Child,
    #[cfg(windows)]
    job: Option<win_job::ProcessJob>,
    #[cfg(unix)]
    pgid: libc::pid_t,
}

impl BackendProcess {
    fn terminate(&mut self) {
        #[cfg(unix)]
        {
            if self.pgid > 0 {
                let pgid = self.pgid;
                self.pgid = 0;
                unsafe {
                    let _ = libc::kill(-pgid, libc::SIGTERM);
                }
                let mut exited = false;
                for _ in 0..30 {
                    if matches!(self.child.try_wait(), Ok(Some(_))) {
                        exited = true;
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                if !exited {
                    unsafe {
                        let _ = libc::kill(-pgid, libc::SIGKILL);
                    }
                    let _ = self.child.kill();
                    let _ = self.child.wait();
                }
            }
        }

        #[cfg(windows)]
        {
            let _ = self.child.kill();
            let _ = self.child.wait();
            // Dropping `ProcessJob` closes the Win32 Job Object handle and immediately
            // terminates the entire child process tree.
            let _ = self.job.take();
        }
    }
}

impl Drop for BackendProcess {
    fn drop(&mut self) {
        self.terminate();
    }
}

const UPDATER_EXIT_CODE: i32 = 42;

struct Backend(Mutex<Option<BackendProcess>>);

#[cfg(unix)]
fn ensure_executable(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    if let Ok(meta) = std::fs::metadata(path) {
        let mode = meta.permissions().mode();
        if (mode & 0o111) != 0o111 {
            let mut perms = meta.permissions();
            perms.set_mode(mode | 0o755);
            let _ = std::fs::set_permissions(path, perms);
        }
    }
}

#[cfg(not(unix))]
fn ensure_executable(_path: &Path) {}

/// Bind :0 to grab a free port from the OS, then release it for the child to reuse.
fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .and_then(|l| l.local_addr())
        .map(|a| a.port())
        .unwrap_or(8777)
}

/// Look for a bundled resource across candidate roots: the Tauri resource dir (NSIS/DMG/AppImage/deb)
/// and the executable's own directory (portable layout).
fn resource_file(app: &tauri::AppHandle, rel: &str) -> Option<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(r) = app.path().resource_dir() {
        roots.push(r.clone());
        roots.push(r.join("resources"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            roots.push(dir.to_path_buf());
        }
    }
    roots.into_iter().map(|r| r.join(rel)).find(|p| p.exists())
}

/// Resolve the backend command: bundled PyInstaller exe if present, else dev Python (`-m backend.main`).
fn backend_command(app: &tauri::AppHandle) -> Command {
    let backend_rel = if cfg!(windows) {
        "backend/DotAbyssBackend.exe"
    } else {
        "backend/DotAbyssBackend"
    };
    if let Some(exe) = resource_file(app, backend_rel) {
        ensure_executable(&exe);
        return Command::new(exe);
    }
    // Dev fallback: run the modular FastAPI backend with the repo's venv/python.
    let repo = repo_root();
    let py = repo.join(".venv").join(if cfg!(windows) {
        "Scripts/python.exe"
    } else {
        "bin/python"
    });
    let program = if py.exists() {
        py
    } else {
        PathBuf::from(if cfg!(windows) { "python.exe" } else { "python3" })
    };
    let mut cmd = Command::new(program);
    cmd.current_dir(&repo);
    cmd.arg("-m").arg("backend.main");
    cmd
}

/// Repo root for dev (compile-time desktop/src-tauri -> ../..).
fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| PathBuf::from("."))
}

/// Data dir: portable (`data-store` next to exe) when a `portable.txt` marker exists.
fn portable_data_dir() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    if dir.join("portable.txt").exists() {
        return Some(dir.join("data-store"));
    }
    None
}

/// The data dir the shell agrees on with the backend (kept in sync so logs land beside data).
fn data_dir() -> PathBuf {
    if let Ok(explicit) = std::env::var("DOTABYSS_DATA_DIR") {
        if !explicit.trim().is_empty() {
            return PathBuf::from(explicit);
        }
    }
    if let Some(p) = portable_data_dir() {
        return p;
    }

    #[cfg(target_os = "windows")]
    {
        let base = std::env::var("LOCALAPPDATA")
            .ok()
            .filter(|s| !s.is_empty())
            .or_else(|| std::env::var("HOME").ok().filter(|s| !s.is_empty()))
            .unwrap_or_else(|| ".".into());
        PathBuf::from(base).join("DotAbyssPlayer").join("data")
    }

    #[cfg(target_os = "macos")]
    {
        let home = std::env::var("HOME")
            .ok()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| ".".into());
        PathBuf::from(home)
            .join("Library")
            .join("Application Support")
            .join("DotAbyssPlayer")
            .join("data")
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
            if !xdg.is_empty() {
                return PathBuf::from(xdg).join("DotAbyssPlayer").join("data");
            }
        }
        let home = std::env::var("HOME")
            .ok()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| ".".into());
        PathBuf::from(home)
            .join(".local")
            .join("share")
            .join("DotAbyssPlayer")
            .join("data")
    }
}

/// Detect install mode for the runtime self-updater (`portable` / `nsis` / `macos_app` / `appimage` / `deb` / `dev`).
fn detect_install_mode(app: &tauri::AppHandle) -> &'static str {
    let backend_rel = if cfg!(windows) {
        "backend/DotAbyssBackend.exe"
    } else {
        "backend/DotAbyssBackend"
    };
    if resource_file(app, backend_rel).is_none() {
        return "dev";
    }

    #[cfg(target_os = "windows")]
    {
        if portable_data_dir().is_some() {
            "portable"
        } else {
            "nsis"
        }
    }

    #[cfg(target_os = "macos")]
    {
        let in_app_bundle = std::env::current_exe()
            .ok()
            .map(|p| p.to_string_lossy().contains(".app/Contents/"))
            .unwrap_or(false);
        if in_app_bundle {
            "macos_app"
        } else {
            "dev"
        }
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if std::env::var_os("APPIMAGE").is_some() {
            "appimage"
        } else {
            "deb"
        }
    }
}

fn backend_log_path() -> PathBuf {
    data_dir().join("backend.log")
}

fn spawn_backend(app: &tauri::AppHandle, port: u16) -> std::io::Result<BackendProcess> {
    let data = data_dir();
    let _ = std::fs::create_dir_all(&data);

    let mut cmd = backend_command(app);
    cmd.arg("--host").arg("127.0.0.1").arg("--port").arg(port.to_string());
    cmd.env("DOTABYSS_DATA_DIR", &data);
    cmd.env("DOTABYSS_APP_PID", std::process::id().to_string());
    cmd.env("DOTABYSS_INSTALL_MODE", detect_install_mode(app));
    if let Ok(exe) = std::env::current_exe() {
        cmd.env("DOTABYSS_APP_EXE", exe);
    }

    // Point the backend at bundled tools if present (packaged / portable build).
    let downloader_rel = if cfg!(windows) {
        "bin/DotAbyssClient.exe"
    } else {
        "bin/DotAbyssClient"
    };
    if let Some(dl) = resource_file(app, downloader_rel) {
        ensure_executable(&dl);
        cmd.env("DOTABYSS_CLIENT_EXE", &dl);
        cmd.env("DOTABYSS_DOWNLOADER", dl);
    }

    let vgmstream_rel = if cfg!(windows) {
        "bin/vgmstream/vgmstream-cli.exe"
    } else {
        "bin/vgmstream/vgmstream-cli"
    };
    if let Some(vg) = resource_file(app, vgmstream_rel) {
        ensure_executable(&vg);
        cmd.env("DOTABYSS_VGMSTREAM", vg);
    }

    if let Ok(out) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(backend_log_path())
    {
        if let Ok(err) = out.try_clone() {
            cmd.stdout(Stdio::from(out)).stderr(Stdio::from(err));
        }
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }

    let child = cmd.spawn()?;
    #[cfg(windows)]
    let job = win_job::ProcessJob::bind(&child);
    #[cfg(unix)]
    let pgid = child.id() as libc::pid_t;

    Ok(BackendProcess {
        child,
        #[cfg(windows)]
        job,
        #[cfg(unix)]
        pgid,
    })
}

/// Minimal HTTP GET /healthz over a raw socket.
fn healthz_ok(port: u16) -> bool {
    let addr = format!("127.0.0.1:{port}");
    let Ok(mut stream) = TcpStream::connect_timeout(
        &addr.parse().unwrap(),
        Duration::from_millis(400),
    ) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(800)));
    let req = format!("GET /healthz HTTP/1.0\r\nHost: {addr}\r\nConnection: close\r\n\r\n");
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = String::new();
    let _ = stream.read_to_string(&mut buf);
    buf.starts_with("HTTP/1.") && buf.contains(" 200")
}

fn fail_message(window: &WebviewWindow, extra: &str) {
    let log = backend_log_path().display().to_string();
    let msg = format!("本地服务启动失败{extra}。日志：{log}");
    if let Ok(quoted) = serde_json::to_string(&msg) {
        let js = format!(
            "document.getElementById('msg') && (document.getElementById('msg').textContent = {quoted});"
        );
        let _ = window.eval(&js);
    }
}

fn backend_alive(app: &tauri::AppHandle) -> bool {
    if let Some(state) = app.try_state::<Backend>() {
        if let Ok(mut guard) = state.0.lock() {
            if let Some(proc) = guard.as_mut() {
                return !matches!(proc.child.try_wait(), Ok(Some(_)));
            }
        }
    }
    false
}

fn watch_backend_for_updater_exit(app: tauri::AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(350));
        let exited_code = if let Some(state) = app.try_state::<Backend>() {
            match state.0.lock() {
                Ok(mut guard) => match guard.as_mut() {
                    Some(proc) => match proc.child.try_wait() {
                        Ok(Some(status)) => Some(status.code()),
                        Ok(None) => None,
                        Err(_) => Some(None),
                    },
                    None => Some(None),
                },
                Err(_) => Some(None),
            }
        } else {
            Some(None)
        };

        if let Some(code) = exited_code {
            if code == Some(UPDATER_EXIT_CODE) {
                eprintln!("backend exited with code {UPDATER_EXIT_CODE} (self-update restart); exiting shell cleanly");
                app.exit(0);
            }
            break;
        }
    });
}

fn navigate_when_ready(app: tauri::AppHandle, window: WebviewWindow, port: u16) {
    std::thread::spawn(move || {
        for _ in 0..150 {
            if healthz_ok(port) {
                if let Ok(url) = format!("http://127.0.0.1:{port}/").parse() {
                    let _ = window.navigate(url);
                }
                return;
            }
            if !backend_alive(&app) {
                fail_message(&window, "（后端进程已退出，请检查依赖或日志）");
                return;
            }
            std::thread::sleep(Duration::from_millis(400));
        }
        fail_message(&window, "（等待健康检查超时）");
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(Backend(Mutex::new(None)))
        .setup(|app| {
            let handle = app.handle().clone();
            let port = free_port();

            match spawn_backend(&handle, port) {
                Ok(proc) => {
                    app.state::<Backend>().0.lock().unwrap().replace(proc);
                    watch_backend_for_updater_exit(handle.clone());
                }
                Err(e) => {
                    eprintln!("failed to spawn backend: {e}");
                }
            }

            if let Err(e) = build_tray(&handle) {
                eprintln!("tray initialization skipped: {e}");
            }

            if let Some(window) = app.get_webview_window("main") {
                navigate_when_ready(handle.clone(), window, port);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            if let RunEvent::Exit = event {
                if let Some(state) = app_handle.try_state::<Backend>() {
                    if let Some(mut proc) = state.0.lock().unwrap().take() {
                        proc.terminate();
                    }
                }
            }
        });
}

fn build_tray(app: &tauri::AppHandle) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::TrayIconBuilder;

    let show = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出程序", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &quit])?;

    let mut builder = TrayIconBuilder::new()
        .tooltip("ドットアビス 剧情图鉴播放器")
        .menu(&menu)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.show();
                    let _ = w.set_focus();
                }
            }
            "quit" => app.exit(0),
            _ => {}
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    builder.build(app)?;
    Ok(())
}
