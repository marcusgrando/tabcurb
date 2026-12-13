use crate::sync;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use ureq::tls::{RootCerts, TlsConfig};

pub const UPDATE_INTERVAL_SECS: u64 = 5 * 60;
pub const FAILED_VERSION_BACKOFF_SECS: u64 = 24 * 60 * 60;
/// Set at compile time by release workflows (`TABCURB_UPDATE_REPO=${{ github.repository }}`).
/// Local `--from-source` / `cargo build` binaries leave this unset so custom builds are never
/// overwritten automatically by upstream releases.
const COMPILED_UPDATE_REPO: Option<&str> = option_env!("TABCURB_UPDATE_REPO");
const MAX_SUMS_BYTES: usize = 64 * 1024;
const MAX_BINARY_BYTES: u64 = 20 * 1024 * 1024;

fn parse_update_repo(raw: Option<&str>) -> Option<&str> {
    let repo = raw?.trim();
    let (owner, name) = repo.split_once('/')?;
    if owner.is_empty() || name.is_empty() || name.contains('/') {
        return None;
    }
    let valid_segment = |seg: &str| {
        seg != "."
            && seg != ".."
            && seg
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    };
    if !valid_segment(owner) || !valid_segment(name) {
        return None;
    }
    Some(repo)
}

fn configured_update_repo() -> Option<&'static str> {
    parse_update_repo(COMPILED_UPDATE_REPO)
}

fn latest_release_url(repo: &str) -> String {
    format!("https://github.com/{repo}/releases/latest")
}

fn release_tag_prefix(repo: &str) -> String {
    format!("https://github.com/{repo}/releases/tag/")
}

fn release_download_url(repo: &str, version: &str, asset: &str) -> String {
    format!("https://github.com/{repo}/releases/download/v{version}/{asset}")
}

#[derive(Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
struct UpdateState {
    #[serde(default, rename = "lastCheckAt")]
    last_check_at: u64,
    #[serde(default, rename = "lastUpdatedTo")]
    last_updated_to: Option<String>,
    #[serde(
        default,
        rename = "lastFailedVersion",
        skip_serializing_if = "Option::is_none"
    )]
    last_failed_version: Option<String>,
    #[serde(
        default,
        rename = "lastFailedAt",
        skip_serializing_if = "Option::is_none"
    )]
    last_failed_at: Option<u64>,
}

struct TempFileGuard {
    path: PathBuf,
    armed: bool,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

const SPARKLE_CLI: &str = "Contents/Helpers/TabCurb Updater.app/Contents/MacOS/sparkle";

pub fn sparkle_bundle() -> Option<PathBuf> {
    if !cfg!(target_os = "macos") || configured_update_repo().is_none() {
        return None;
    }
    let exe = env::current_exe().ok()?;
    if !exe.ends_with("TabCurb.app/Contents/MacOS/tabcurb-host") {
        return None;
    }
    let bundle = exe.ancestors().nth(3)?;
    bundle.join(SPARKLE_CLI).is_file().then(|| bundle.to_owned())
}

fn auto_update_disabled() -> bool {
    // The standalone Mac binary cannot bootstrap Sparkle. Only Quick setup installs the app.
    if cfg!(target_os = "macos") && sparkle_bundle().is_none() {
        return true;
    }
    match env::var("TABCURB_NO_AUTO_UPDATE") {
        Ok(val) => matches!(
            val.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes"
        ),
        Err(_) => false,
    }
}

fn update_dir() -> Result<PathBuf, String> {
    let config_path = sync::host_config_path()?;
    config_path
        .parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| "host config has no parent dir".to_string())
}

fn update_state_path(dir: &Path) -> PathBuf {
    dir.join("update-state.json")
}

fn update_lock_path(dir: &Path) -> PathBuf {
    dir.join("update.lock")
}

fn read_update_state(dir: &Path) -> UpdateState {
    match fs::read(update_state_path(dir)) {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_default(),
        Err(_) => UpdateState::default(),
    }
}

fn write_update_state(dir: &Path, state: &UpdateState) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| format!("create update dir: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    let json = serde_json::to_vec_pretty(state).map_err(|e| format!("serialize state: {e}"))?;
    let tmp = dir.join(format!(".tmp.{}.update-state.json", std::process::id()));
    let mut guard = TempFileGuard::new(tmp.clone());
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts
        .open(&tmp)
        .map_err(|e| format!("create temp state: {e}"))?;
    f.write_all(&json)
        .map_err(|e| format!("write temp state: {e}"))?;
    f.sync_all().map_err(|e| format!("sync temp state: {e}"))?;
    drop(f);
    fs::rename(&tmp, update_state_path(dir)).map_err(|e| format!("replace update state: {e}"))?;
    guard.disarm();
    Ok(())
}

fn try_lock_updater(dir: &Path) -> Result<Option<File>, String> {
    fs::create_dir_all(dir).map_err(|e| format!("create update dir: {e}"))?;
    let mut opts = OpenOptions::new();
    opts.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let file = opts
        .open(update_lock_path(dir))
        .map_err(|e| format!("open update lock: {e}"))?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(fs::TryLockError::WouldBlock) => Ok(None),
        Err(fs::TryLockError::Error(e)) => Err(format!("lock updater: {e}")),
    }
}

fn should_check_now(state: &UpdateState, now_secs: u64, interval_secs: u64) -> bool {
    if state.last_check_at == 0 || now_secs < state.last_check_at {
        return true;
    }
    now_secs - state.last_check_at >= interval_secs
}

/// Suppresses repeated download/verification attempts (such as Gatekeeper failures) for the same
/// target version for 24 hours, while still picking up a newer release immediately.
fn should_skip_failed_version(state: &UpdateState, target_version: &str, now_secs: u64) -> bool {
    if state.last_failed_version.as_deref() != Some(target_version) {
        return false;
    }
    let Some(failed_at) = state.last_failed_at else {
        return false;
    };
    if now_secs < failed_at {
        return false;
    }
    now_secs - failed_at < FAILED_VERSION_BACKOFF_SECS
}

fn record_update_failure(dir: &Path, state: &mut UpdateState, version: &str, now_secs: u64) {
    state.last_failed_version = Some(version.to_string());
    state.last_failed_at = Some(now_secs);
    let _ = write_update_state(dir, state);
}

fn record_update_success(dir: &Path, state: &mut UpdateState, version: &str) {
    state.last_updated_to = Some(version.to_string());
    state.last_failed_version = None;
    state.last_failed_at = None;
    let _ = write_update_state(dir, state);
}

pub fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw.trim();
    let stripped = trimmed.strip_prefix('v').unwrap_or(trimmed);
    let mut parts = stripped.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    // Reject leading/trailing whitespace or signs inside components (e.g. "+1").
    if !stripped
        .bytes()
        .all(|b| b.is_ascii_digit() || b == b'.')
    {
        return None;
    }
    Some((major, minor, patch))
}

pub fn is_newer_semver(candidate: &str, current: &str) -> bool {
    match (parse_semver(candidate), parse_semver(current)) {
        (Some(a), Some(b)) => a > b,
        _ => false,
    }
}

fn parse_latest_version_from_location(location: &str, repo: &str) -> Option<String> {
    let loc = location.trim();
    let prefix = release_tag_prefix(repo);
    let tag = loc.strip_prefix(&prefix)?;
    if tag.contains('/') || tag.contains('?') || tag.contains('#') {
        return None;
    }
    let (maj, min, pat) = parse_semver(tag)?;
    Some(format!("{maj}.{min}.{pat}"))
}

fn parse_sha256_for_asset(sums: &str, asset: &str) -> Option<String> {
    for line in sums.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let hash = parts.next()?;
        let name = parts.next()?;
        if parts.next().is_some() {
            continue;
        }
        let clean_name = name.strip_prefix('*').unwrap_or(name);
        if clean_name != asset {
            continue;
        }
        if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        return Some(hash.to_ascii_lowercase());
    }
    None
}

fn compute_file_sha256(path: &Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|e| format!("open downloaded binary: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut total: u64 = 0;
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("read downloaded binary: {e}"))?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        if total > MAX_BINARY_BYTES {
            return Err("downloaded binary exceeds maximum size".to_string());
        }
        hasher.update(&buf[..n]);
    }
    if total == 0 {
        return Err("downloaded binary is empty".to_string());
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Ok(hex)
}

pub fn release_asset_name(os: &str, arch: &str) -> Option<&'static str> {
    match (os, arch) {
        ("linux", "x86_64") => Some("tabcurb-host-linux-x86_64"),
        ("linux", "aarch64") => Some("tabcurb-host-linux-arm64"),
        ("macos", "aarch64") => Some("tabcurb-host-darwin-arm64"),
        ("macos", "x86_64") => Some("tabcurb-host-darwin-x86_64"),
        ("windows", "x86_64") => Some("tabcurb-host-windows-x86_64.exe"),
        ("windows", "aarch64") => Some("tabcurb-host-windows-arm64.exe"),
        ("windows", "x86") => Some("tabcurb-host-windows-x86.exe"),
        _ => None,
    }
}

fn build_http_agent(max_redirects: u32, global_timeout: Duration, status_as_error: bool) -> ureq::Agent {
    let tls = TlsConfig::builder()
        .root_certs(RootCerts::PlatformVerifier)
        .build();
    let config = ureq::Agent::config_builder()
        .https_only(true)
        .tls_config(tls)
        .max_redirects(max_redirects)
        .http_status_as_error(status_as_error)
        .timeout_connect(Some(Duration::from_secs(5)))
        .timeout_global(Some(global_timeout))
        .user_agent(format!("tabcurb-host/{}", env!("CARGO_PKG_VERSION")))
        .build();
    ureq::Agent::new_with_config(config)
}

fn fetch_latest_version(repo: &str) -> Result<Option<String>, String> {
    let agent = build_http_agent(0, Duration::from_secs(15), false);
    let url = latest_release_url(repo);
    let response = agent
        .head(&url)
        .call()
        .map_err(|e| format!("HTTPS HEAD latest release failed: {e}"))?;
    if !matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
        return Ok(None);
    }
    let Some(location) = response
        .headers()
        .get("location")
        .and_then(|v| v.to_str().ok())
    else {
        return Ok(None);
    };
    Ok(parse_latest_version_from_location(location, repo))
}

fn fetch_checksums(repo: &str, version: &str) -> Result<String, String> {
    let url = release_download_url(repo, version, "SHA256SUMS.txt");
    let agent = build_http_agent(5, Duration::from_secs(20), true);
    let response = agent
        .get(&url)
        .call()
        .map_err(|e| format!("HTTPS GET SHA256SUMS.txt failed: {e}"))?;
    response
        .into_body()
        .with_config()
        .limit(MAX_SUMS_BYTES as u64)
        .read_to_string()
        .map_err(|e| format!("read SHA256SUMS.txt failed: {e}"))
}

fn download_release_asset(
    repo: &str,
    version: &str,
    asset: &str,
    dest: &mut File,
) -> Result<(), String> {
    let url = release_download_url(repo, version, asset);
    let agent = build_http_agent(5, Duration::from_secs(60), true);
    let response = agent
        .get(&url)
        .call()
        .map_err(|e| format!("HTTPS GET {asset} failed: {e}"))?;
    let mut reader = response.into_body().into_reader();
    let mut buf = [0u8; 64 * 1024];
    let mut total: u64 = 0;
    loop {
        let n = reader
            .read(&mut buf)
            .map_err(|e| format!("read {asset} body failed: {e}"))?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        if total > MAX_BINARY_BYTES {
            return Err(format!("{asset} exceeds maximum size limit"));
        }
        dest.write_all(&buf[..n])
            .map_err(|e| format!("write staged binary failed: {e}"))?;
    }
    if total == 0 {
        return Err(format!("{asset} download was empty"));
    }
    dest.sync_all()
        .map_err(|e| format!("sync staged binary failed: {e}"))?;
    Ok(())
}

const UPDATE_STAGE_PREFIX: &str = ".tabcurb-host.update.";
#[cfg(any(windows, test))]
const UPDATE_INSTALL_PREFIX: &str = ".tabcurb-host.install.";

fn staged_temp_path(exe_dir: &Path) -> PathBuf {
    let pid = std::process::id();
    #[cfg(target_os = "windows")]
    {
        exe_dir.join(format!("{UPDATE_STAGE_PREFIX}{pid}.tmp.exe"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        exe_dir.join(format!("{UPDATE_STAGE_PREFIX}{pid}.tmp"))
    }
}

#[cfg(any(windows, test))]
fn is_updater_artifact_name(name: &str) -> bool {
    name.starts_with(UPDATE_STAGE_PREFIX) || name.starts_with(UPDATE_INSTALL_PREFIX)
}

/// Removes leftover temp/backup files created exclusively by earlier updater runs.
/// Never touches operator-owned files such as `tabcurb-host.old` or `tabcurb-host.exe.old`.
#[cfg(any(windows, test))]
fn cleanup_stale_updater_artifacts(exe_dir: &Path, current_exe: &Path) {
    let Ok(entries) = fs::read_dir(exe_dir) else {
        return;
    };
    let current_name = current_exe.file_name();
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        if current_name == Some(file_name.as_os_str()) {
            continue;
        }
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        if !is_updater_artifact_name(name_str) {
            continue;
        }
        if let Ok(ft) = entry.file_type() {
            if ft.is_file() {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}

fn verify_staged_binary(
    staged_path: &Path,
    expected_sha256: &str,
    expected_version: &str,
) -> Result<(), String> {
    let actual_sha256 = compute_file_sha256(staged_path)?;
    if actual_sha256 != expected_sha256 {
        return Err("SHA-256 mismatch for downloaded companion binary".to_string());
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(staged_path, fs::Permissions::from_mode(0o755))
            .map_err(|e| format!("chmod staged binary: {e}"))?;
    }

    // Execute the staged binary before replacing the live executable to confirm it runs on this
    // OS/architecture and reports the exact expected version.
    let probe = Command::new(staged_path)
        .arg("--version")
        .env("TABCURB_NO_AUTO_UPDATE", "1")
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("verify staged binary: {e}"))?;
    if !probe.status.success() {
        return Err(format!(
            "staged binary --version failed with {}",
            probe.status
        ));
    }
    let reported = String::from_utf8_lossy(&probe.stdout);
    let expected_banner = format!("tabcurb-host {expected_version}");
    if reported.trim() != expected_banner {
        return Err(format!(
            "staged binary reported unexpected version '{}'",
            reported.trim()
        ));
    }

    Ok(())
}

#[cfg(unix)]
fn install_verified_binary(
    staged_path: &Path,
    exe_path: &Path,
    _expected_version: &str,
) -> Result<bool, String> {
    fs::rename(staged_path, exe_path).map_err(|e| format!("replace executable: {e}"))?;
    Ok(true)
}

#[cfg(windows)]
fn install_verified_binary(
    staged_path: &Path,
    exe_path: &Path,
    expected_version: &str,
) -> Result<bool, String> {
    use std::os::windows::process::CommandExt;
    const DETACHED_PROCESS: u32 = 0x0000_0008;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    // On Windows, replacing a running executable via two renames leaves a crash window where
    // Chrome's registered path does not exist. Hand off replacement to the already-verified staged
    // binary so this process can exit and unmap `exe_path`, letting the helper execute a single
    // same-volume MoveFileExW replace-existing rename that leaves `exe_path` intact on any error.
    Command::new(staged_path)
        .arg("--apply-update")
        .arg(exe_path)
        .arg(std::process::id().to_string())
        .arg(expected_version)
        .env("TABCURB_NO_AUTO_UPDATE", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(DETACHED_PROCESS | CREATE_NO_WINDOW)
        .spawn()
        .map_err(|e| format!("spawn Windows update helper: {e}"))?;
    Ok(false)
}

#[cfg(windows)]
mod win_replace {
    use super::*;
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::thread;

    const SYNCHRONIZE: u32 = 0x0010_0000;
    const MOVEFILE_REPLACE_EXISTING: u32 = 0x0000_0001;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x0000_0008;
    const ERROR_ACCESS_DENIED: u32 = 5;
    const ERROR_SHARING_VIOLATION: u32 = 32;

    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(desired_access: u32, inherit_handle: i32, process_id: u32) -> *mut c_void;
        fn WaitForSingleObject(handle: *mut c_void, milliseconds: u32) -> u32;
        fn CloseHandle(handle: *mut c_void) -> i32;
        fn GetLastError() -> u32;
        fn MoveFileExW(
            existing_file_name: *const u16,
            new_file_name: *const u16,
            flags: u32,
        ) -> i32;
    }

    fn to_wide_null(path: &Path) -> Vec<u16> {
        path.as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    fn wait_for_parent_exit(parent_pid: u32) {
        if parent_pid == 0 {
            return;
        }
        // SAFETY: OpenProcess returns null on failure; non-null handles are waited on and closed.
        unsafe {
            let handle = OpenProcess(SYNCHRONIZE, 0, parent_pid);
            if !handle.is_null() {
                let _ = WaitForSingleObject(handle, 5_000);
                let _ = CloseHandle(handle);
            }
        }
    }

    fn acquire_lock_with_retry(dir: &Path) -> Result<File, String> {
        for _ in 0..30 {
            if let Some(lock) = try_lock_updater(dir)? {
                return Ok(lock);
            }
            thread::sleep(Duration::from_millis(100));
        }
        Err("timed out waiting for update lock".to_string())
    }

    pub fn apply(args: &[String], current_version: &str) -> Result<(), String> {
        let Some(pos) = args.iter().position(|a| a == "--apply-update") else {
            return Ok(());
        };
        let target_raw = args.get(pos + 1).ok_or("missing target path")?;
        let parent_pid: u32 = args
            .get(pos + 2)
            .ok_or("missing parent pid")?
            .parse()
            .map_err(|_| "invalid parent pid")?;
        let expected_version = args.get(pos + 3).ok_or("missing expected version")?;
        if expected_version != current_version {
            return Err("version mismatch in --apply-update".to_string());
        }

        let staged_exe = env::current_exe().map_err(|e| format!("current_exe: {e}"))?;
        let target_exe = PathBuf::from(target_raw);

        let staged_name = staged_exe
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or("invalid staged executable name")?;
        if !staged_name.starts_with(UPDATE_STAGE_PREFIX) {
            return Err("refusing --apply-update from non-staged executable".to_string());
        }
        let target_name = target_exe
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or("invalid target executable name")?;
        if !target_name.eq_ignore_ascii_case("tabcurb-host.exe") {
            return Err("refusing --apply-update for unexpected target name".to_string());
        }

        let staged_dir = staged_exe
            .parent()
            .ok_or("staged executable has no parent dir")?;
        let target_dir = target_exe
            .parent()
            .ok_or("target executable has no parent dir")?;
        let canon_staged = fs::canonicalize(staged_dir).map_err(|e| e.to_string())?;
        let canon_target = fs::canonicalize(target_dir).map_err(|e| e.to_string())?;
        if canon_staged != canon_target {
            return Err("staged and target executables must share the same directory".to_string());
        }

        wait_for_parent_exit(parent_pid);

        let dir = update_dir()?;
        let _lock = acquire_lock_with_retry(&dir)?;

        // Copy ourselves to an unmapped sibling file on the same volume, verify its digest, then
        // atomically overwrite the target via MoveFileExW(MOVEFILE_REPLACE_EXISTING). On any
        // error, Windows leaves `safe_target` untouched with no intermediate missing-file window.
        let pid = std::process::id();
        let safe_target = canon_target.join(target_name);
        let install_copy = canon_target.join(format!("{UPDATE_INSTALL_PREFIX}{pid}.tmp.exe"));
        let mut install_guard = TempFileGuard::new(install_copy.clone());

        fs::copy(&staged_exe, &install_copy)
            .map_err(|e| format!("copy staged binary for MoveFileExW: {e}"))?;
        let expected_hash = compute_file_sha256(&staged_exe)?;
        if compute_file_sha256(&install_copy)? != expected_hash {
            return Err("install copy SHA-256 verification failed".to_string());
        }

        let install_w = to_wide_null(&install_copy);
        let target_w = to_wide_null(&safe_target);

        let mut replaced = false;
        for _ in 0..20 {
            // SAFETY: Both pointers are NUL-terminated UTF-16 paths valid for the call.
            let ok = unsafe {
                MoveFileExW(
                    install_w.as_ptr(),
                    target_w.as_ptr(),
                    MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
                )
            };
            if ok != 0 {
                replaced = true;
                break;
            }
            // SAFETY: GetLastError returns the thread-local error code from MoveFileExW.
            let err = unsafe { GetLastError() };
            if matches!(err, ERROR_SHARING_VIOLATION | ERROR_ACCESS_DENIED) {
                thread::sleep(Duration::from_millis(100));
                continue;
            }
            return Err(format!("MoveFileExW failed with error {err}"));
        }

        if !replaced {
            return Err("MoveFileExW timed out waiting for target executable".to_string());
        }

        install_guard.disarm();

        let mut state = read_update_state(&dir);
        record_update_success(&dir, &mut state, expected_version);
        Ok(())
    }
}

pub fn run_apply_update(args: &[String], current_version: &str) {
    #[cfg(windows)]
    {
        let _ = win_replace::apply(args, current_version);
    }
    #[cfg(not(windows))]
    {
        let _ = (args, current_version);
    }
}

fn spawn_detached_updater(exe_path: &Path) -> io::Result<()> {
    let mut cmd = Command::new(exe_path);
    cmd.arg("--self-update")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        extern "C" {
            fn setsid() -> std::ffi::c_int;
        }
        // SAFETY: setsid() is async-signal-safe and detaches the updater into its own session so
        // Chrome's native messaging watchdog cannot kill an in-flight download after the host exits.
        unsafe {
            cmd.pre_exec(|| {
                let _ = setsid();
                Ok(())
            });
        }
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(DETACHED_PROCESS | CREATE_NO_WINDOW);
    }

    let _child = cmd.spawn()?;
    Ok(())
}

/// Called after the native messaging response has been flushed and Chrome has closed stdin.
/// Checks the 5-minute cooldown cheaply on disk and, when due, spawns a detached `--self-update`
/// worker so Chrome never waits on or kills an in-flight download.
pub fn maybe_schedule_self_update() {
    if auto_update_disabled() || configured_update_repo().is_none() {
        return;
    }
    let Ok(dir) = update_dir() else {
        return;
    };
    let state = read_update_state(&dir);
    if !should_check_now(&state, now_unix_secs(), UPDATE_INTERVAL_SECS) {
        return;
    }
    // Skip spawning if another updater already holds the lock.
    let Ok(Some(lock)) = try_lock_updater(&dir) else {
        return;
    };
    drop(lock);
    let Ok(exe_path) = env::current_exe() else {
        return;
    };
    let _ = spawn_detached_updater(&exe_path);
}

pub fn run_self_update(current_version: &str) {
    if let Err(error) = run_self_update_inner(current_version) {
        eprintln!("Companion update failed: {error}");
    }
}

fn update_with_sparkle() -> Result<(), String> {
    let bundle = sparkle_bundle().ok_or("missing Sparkle updater")?;
    // Let active native messaging calls finish. Sparkle owns the signed feed and the swap.
    let status = Command::new(bundle.join(SPARKLE_CLI))
        .arg(&bundle)
        .args(["--defer-install", "--user-agent-name", "TabCurb"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .status()
        .map_err(|e| format!("start Sparkle: {e}"))?;
    match status.code() {
        Some(0 | 4) => Ok(()), // 4 means no update is available.
        _ => Err(format!("Sparkle exited with {status}")),
    }
}

fn record_check_if_due(dir: &Path, now_secs: u64) -> Result<Option<UpdateState>, String> {
    let mut state = read_update_state(dir);
    if !should_check_now(&state, now_secs, UPDATE_INTERVAL_SECS) {
        return Ok(None);
    }
    // Persisting the timestamp must succeed before contacting GitHub; otherwise a full or
    // read-only disk would retry on every native call and violate the 5-minute cooldown.
    state.last_check_at = now_secs;
    write_update_state(dir, &state)?;
    Ok(Some(state))
}

fn run_self_update_inner(current_version: &str) -> Result<(), String> {
    if auto_update_disabled() {
        return Ok(());
    }
    let Some(repo) = configured_update_repo() else {
        return Ok(());
    };
    let exe_path = env::current_exe().map_err(|e| format!("current_exe: {e}"))?;
    let exe_dir = exe_path
        .parent()
        .ok_or_else(|| "executable has no parent dir".to_string())?;

    let dir = update_dir()?;
    let Some(_lock) = try_lock_updater(&dir)? else {
        return Ok(());
    };

    #[cfg(windows)]
    cleanup_stale_updater_artifacts(exe_dir, &exe_path);

    let now_secs = now_unix_secs();
    let Some(mut state) = record_check_if_due(&dir, now_secs)? else {
        return Ok(());
    };

    if cfg!(target_os = "macos") {
        return update_with_sparkle();
    }

    let Some(asset) = release_asset_name(env::consts::OS, env::consts::ARCH) else {
        return Ok(());
    };
    let Some(latest) = fetch_latest_version(repo)? else {
        return Ok(());
    };
    if !is_newer_semver(&latest, current_version) {
        return Ok(());
    }
    if should_skip_failed_version(&state, &latest, now_secs) {
        return Ok(());
    }

    let apply_result = (|| -> Result<bool, String> {
        let staged_path = staged_temp_path(exe_dir);
        let mut guard = TempFileGuard::new(staged_path.clone());

        // Open the staged file before downloading so read-only / system-managed installs fail early,
        // and stream directly into this handle without re-opening by path (no TOCTOU).
        let mut staged_file = {
            let mut opts = OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            opts.open(&staged_path)
                .map_err(|e| format!("executable directory is not writable: {e}"))?
        };

        let sums = fetch_checksums(repo, &latest)?;
        let expected_sha256 = parse_sha256_for_asset(&sums, asset)
            .ok_or_else(|| format!("checksum for {asset} not found in SHA256SUMS.txt"))?;

        download_release_asset(repo, &latest, asset, &mut staged_file)?;
        drop(staged_file);
        verify_staged_binary(&staged_path, &expected_sha256, &latest)?;
        let completed_inline = install_verified_binary(&staged_path, &exe_path, &latest)?;
        guard.disarm();
        Ok(completed_inline)
    })();

    match apply_result {
        Ok(completed_inline) => {
            if completed_inline {
                record_update_success(&dir, &mut state, &latest);
            }
            Ok(())
        }
        Err(err) => {
            record_update_failure(&dir, &mut state, &latest, now_unix_secs());
            Err(err)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_parsing_and_comparison_are_strict() {
        assert_eq!(parse_semver("0.11.1"), Some((0, 11, 1)));
        assert_eq!(parse_semver("v1.2.3"), Some((1, 2, 3)));
        assert_eq!(parse_semver("v1.2.3-beta.1"), None);
        assert_eq!(parse_semver("1.2"), None);
        assert_eq!(parse_semver("+1.2.3"), None);

        assert!(is_newer_semver("0.12.0", "0.11.1"));
        assert!(is_newer_semver("v0.11.2", "0.11.1"));
        assert!(!is_newer_semver("0.11.1", "0.11.1"));
        assert!(!is_newer_semver("0.10.9", "0.11.1"));
        assert!(!is_newer_semver("0.12.0-rc.1", "0.11.1"));
    }

    #[test]
    fn parses_update_repo_and_disables_unconfigured_local_builds() {
        assert_eq!(parse_update_repo(None), None);
        assert_eq!(parse_update_repo(Some("")), None);
        assert_eq!(parse_update_repo(Some("   ")), None);
        assert_eq!(parse_update_repo(Some("marcusgrando/tabcurb")), Some("marcusgrando/tabcurb"));
        assert_eq!(parse_update_repo(Some("example-org/tabcurb.fork")), Some("example-org/tabcurb.fork"));
        assert_eq!(parse_update_repo(Some("../evil")), None);
        assert_eq!(parse_update_repo(Some("a/b/c")), None);
        assert_eq!(parse_update_repo(Some("https://github.com/a/b")), None);
        assert_eq!(
            release_download_url("example-org/tabcurb", "0.12.0", "SHA256SUMS.txt"),
            "https://github.com/example-org/tabcurb/releases/download/v0.12.0/SHA256SUMS.txt"
        );
    }

    #[test]
    fn parses_github_latest_redirect_location_strictly() {
        assert_eq!(
            parse_latest_version_from_location(
                "https://github.com/marcusgrando/tabcurb/releases/tag/v0.12.0",
                "marcusgrando/tabcurb"
            ),
            Some("0.12.0".to_string())
        );
        // Must reject redirects targeting a different repository than the configured fork.
        assert_eq!(
            parse_latest_version_from_location(
                "https://github.com/marcusgrando/tabcurb/releases/tag/v0.12.0",
                "example-org/tabcurb"
            ),
            None
        );
        assert_eq!(
            parse_latest_version_from_location(
                "https://evil.example/marcusgrando/tabcurb/releases/tag/v0.12.0",
                "marcusgrando/tabcurb"
            ),
            None
        );
        assert_eq!(
            parse_latest_version_from_location(
                "https://github.com/marcusgrando/tabcurb/releases/tag/v0.12.0-beta.1",
                "marcusgrando/tabcurb"
            ),
            None
        );
        assert_eq!(
            parse_latest_version_from_location(
                "https://github.com/marcusgrando/tabcurb/releases/tag/v0.12.0/extra",
                "marcusgrando/tabcurb"
            ),
            None
        );
    }

    #[test]
    fn parses_sha256sums_lines_and_rejects_malformed_hashes() {
        let valid_hash = "a".repeat(64);
        let other_hash = "b".repeat(64);
        let sums = format!(
            "{other_hash}  tabcurb-extension.zip\n{valid_hash}  *tabcurb-host-darwin-arm64\n"
        );
        assert_eq!(
            parse_sha256_for_asset(&sums, "tabcurb-host-darwin-arm64"),
            Some(valid_hash.clone())
        );
        assert_eq!(
            parse_sha256_for_asset(&sums, "tabcurb-host-linux-x86_64"),
            None
        );

        let bad_sums = "not-a-hash  tabcurb-host-darwin-arm64\n";
        assert_eq!(
            parse_sha256_for_asset(bad_sums, "tabcurb-host-darwin-arm64"),
            None
        );
    }

    #[test]
    fn enforces_five_minute_cooldown_and_handles_backward_clock_jumps() {
        let fresh = UpdateState::default();
        assert!(should_check_now(&fresh, 1_000, UPDATE_INTERVAL_SECS));

        let recent = UpdateState {
            last_check_at: 1_000,
            last_updated_to: None,
            ..UpdateState::default()
        };
        assert!(!should_check_now(&recent, 1_299, UPDATE_INTERVAL_SECS));
        assert!(should_check_now(&recent, 1_300, UPDATE_INTERVAL_SECS));
        assert!(should_check_now(&recent, 900, UPDATE_INTERVAL_SECS));
    }

    #[test]
    fn enforces_24h_backoff_for_failed_version_and_allows_newer_version() {
        let dir = env::temp_dir().join(format!("tabcurb-backoff-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        // Older state files without failure fields must deserialize cleanly.
        fs::write(
            update_state_path(&dir),
            br#"{"lastCheckAt":10000,"lastUpdatedTo":null}"#,
        )
        .unwrap();
        let mut state = read_update_state(&dir);
        assert!(!should_skip_failed_version(&state, "0.13.0", 10_300));

        // Recording a failure suppresses retries for the same version for 24 hours.
        record_update_failure(&dir, &mut state, "0.13.0", 10_000);
        let persisted = read_update_state(&dir);
        assert_eq!(persisted.last_failed_version.as_deref(), Some("0.13.0"));
        assert_eq!(persisted.last_failed_at, Some(10_000));
        assert!(should_skip_failed_version(&persisted, "0.13.0", 10_300));
        assert!(should_skip_failed_version(
            &persisted,
            "0.13.0",
            10_000 + FAILED_VERSION_BACKOFF_SECS - 1
        ));
        assert!(!should_skip_failed_version(
            &persisted,
            "0.13.0",
            10_000 + FAILED_VERSION_BACKOFF_SECS
        ));
        // A newer release must not be blocked by an earlier version's failure backoff.
        assert!(!should_skip_failed_version(&persisted, "0.13.1", 10_300));
        // Backward clock jumps must not wedge updates indefinitely.
        assert!(!should_skip_failed_version(&persisted, "0.13.0", 9_000));

        // A successful update clears any recorded failure metadata.
        let mut next = persisted;
        record_update_success(&dir, &mut next, "0.13.1");
        let cleared = read_update_state(&dir);
        assert_eq!(cleared.last_updated_to.as_deref(), Some("0.13.1"));
        assert_eq!(cleared.last_failed_version, None);
        assert_eq!(cleared.last_failed_at, None);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn maps_all_supported_release_assets() {
        assert_eq!(
            release_asset_name("linux", "x86_64"),
            Some("tabcurb-host-linux-x86_64")
        );
        assert_eq!(
            release_asset_name("linux", "aarch64"),
            Some("tabcurb-host-linux-arm64")
        );
        assert_eq!(
            release_asset_name("macos", "aarch64"),
            Some("tabcurb-host-darwin-arm64")
        );
        assert_eq!(
            release_asset_name("macos", "x86_64"),
            Some("tabcurb-host-darwin-x86_64")
        );
        assert_eq!(
            release_asset_name("windows", "x86_64"),
            Some("tabcurb-host-windows-x86_64.exe")
        );
        assert_eq!(
            release_asset_name("windows", "aarch64"),
            Some("tabcurb-host-windows-arm64.exe")
        );
        assert_eq!(
            release_asset_name("windows", "x86"),
            Some("tabcurb-host-windows-x86.exe")
        );
        assert_eq!(release_asset_name("freebsd", "x86_64"), None);
    }

    #[test]
    fn computes_nist_sha256_vector() {
        let dir = env::temp_dir().join(format!("tabcurb-sha-test-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let file = dir.join("abc.txt");
        fs::write(&file, b"abc").unwrap();
        let digest = compute_file_sha256(&file).unwrap();
        let _ = fs::remove_dir_all(&dir);
        assert_eq!(
            digest,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[cfg(unix)]
    #[test]
    fn verifies_checksum_and_version_before_atomic_swap() {
        let dir = env::temp_dir().join(format!("tabcurb-swap-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let live = dir.join("tabcurb-host");
        let staged = dir.join(".tabcurb-host.update.tmp");
        fs::write(&live, b"#!/bin/sh\necho 'tabcurb-host 0.11.1'\n").unwrap();
        fs::write(&staged, b"#!/bin/sh\necho 'tabcurb-host 0.12.0'\n").unwrap();

        let real_hash = compute_file_sha256(&staged).unwrap();

        // Wrong checksum must abort without touching the live binary.
        let bad_hash = "0".repeat(64);
        assert!(verify_staged_binary(&staged, &bad_hash, "0.12.0").is_err());
        assert!(fs::read_to_string(&live).unwrap().contains("0.11.1"));

        // Wrong reported version must abort without touching the live binary.
        assert!(verify_staged_binary(&staged, &real_hash, "0.13.0").is_err());
        assert!(fs::read_to_string(&live).unwrap().contains("0.11.1"));

        // Matching checksum and --version replaces live binary atomically.
        verify_staged_binary(&staged, &real_hash, "0.12.0").unwrap();
        assert!(install_verified_binary(&staged, &live, "0.12.0").unwrap());
        assert!(fs::read_to_string(&live).unwrap().contains("0.12.0"));
        assert!(!staged.exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cleanup_removes_only_updater_artifacts_and_preserves_operator_old_backups() {
        let dir = env::temp_dir().join(format!("tabcurb-clean-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let live = dir.join("tabcurb-host");
        let operator_old = dir.join("tabcurb-host.old");
        let operator_win_old = dir.join("tabcurb-host.exe.old");
        let stale_stage = dir.join(".tabcurb-host.update.99.tmp.exe");
        let stale_install = dir.join(".tabcurb-host.install.99.tmp.exe");

        for f in [
            &live,
            &operator_old,
            &operator_win_old,
            &stale_stage,
            &stale_install,
        ] {
            fs::write(f, b"x").unwrap();
        }

        cleanup_stale_updater_artifacts(&dir, &live);

        assert!(live.exists());
        assert!(operator_old.exists());
        assert!(operator_win_old.exists());
        assert!(!stale_stage.exists());
        assert!(!stale_install.exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn record_check_if_due_fails_when_state_cannot_be_persisted() {
        let blocker = env::temp_dir().join(format!("tabcurb-state-blocker-{}", std::process::id()));
        let _ = fs::remove_file(&blocker);
        fs::write(&blocker, b"not-a-directory").unwrap();

        // Passing a file path as the state directory forces write_update_state to fail;
        // the error must propagate so no network request can bypass the 5-minute cooldown.
        assert!(record_check_if_due(&blocker, 10_000).is_err());

        let _ = fs::remove_file(&blocker);
    }
}
