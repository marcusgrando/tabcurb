use std::env;
use std::fs;
use std::io;
use std::path::PathBuf;

#[derive(Debug, Default)]
pub struct UninstallTargets {
    pub files: Vec<PathBuf>,
    pub dirs: Vec<PathBuf>,
    #[cfg(target_os = "macos")]
    app_bundle: Option<PathBuf>,
    #[cfg(target_os = "windows")]
    pub registry_keys: Vec<String>,
    #[cfg(target_os = "windows")]
    pub deferred_exe: Option<PathBuf>,
    #[cfg(target_os = "windows")]
    pub deferred_dir: Option<PathBuf>,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct UninstallReport {
    pub removed: Vec<String>,
    pub warnings: Vec<String>,
}

pub fn uninstall_host() -> Result<UninstallReport, String> {
    let targets = collect_targets()?;
    Ok(execute_uninstall(&targets))
}

impl UninstallTargets {
    fn add_config(&mut self, dir: PathBuf) {
        if dir.is_symlink() {
            return;
        }
        for name in ["host.json", "host.lock", "update-state.json", "update.lock"] {
            self.files.push(dir.join(name));
        }
        self.dirs.push(dir);
    }

    fn add_extension(&mut self, dir: PathBuf) {
        if dir.is_symlink() {
            return;
        }
        for name in [
            "manifest.json",
            "background.js",
            "form-observer.js",
            "ui.css",
            "ui.svg",
            "popup.html",
            "popup.css",
            "popup.js",
            "options.html",
            "options.css",
            "options.js",
        ] {
            self.files.push(dir.join(name));
        }
        let icons = dir.join("icons");
        if !icons.is_symlink() {
            for name in ["icon16.png", "icon48.png", "icon128.png"] {
                self.files.push(icons.join(name));
            }
            self.dirs.push(icons);
        }
        self.dirs.push(dir);
    }
}

fn collect_targets() -> Result<UninstallTargets, String> {
    let mut targets = UninstallTargets::default();

    if let Ok(override_path) = env::var("TABCURB_HOST_CONFIG") {
        let trimmed = override_path.trim();
        if !trimmed.is_empty() {
            let cfg = PathBuf::from(trimmed);
            if let Some(parent) = cfg.parent() {
                targets.files.push(parent.join("update-state.json"));
            }
            targets.files.push(cfg);
        }
    }

    #[cfg(target_os = "macos")]
    {
        let home = env::var_os("HOME")
            .map(PathBuf::from)
            .ok_or_else(|| "HOME not set".to_string())?;
        targets.files.push(home.join(".local/bin/tabcurb-host"));
        for dir in [
            "Library/Application Support/Google/Chrome/NativeMessagingHosts",
            "Library/Application Support/Chromium/NativeMessagingHosts",
            "Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts",
        ] {
            let base = home.join(dir);
            targets.files.push(base.join("com.tabcurb.host.json"));
            targets.files.push(base.join("com.tabcurb.host.json.lock"));
        }
        let app = home.join("Library/Application Support/TabCurb");
        if !app.is_symlink() {
            let bundle = app.join("TabCurb.app");
            let exe = env::current_exe().map_err(|e| format!("locate running companion: {e}"))?;
            if !bundle.is_symlink() && bundle.join("Contents/MacOS/tabcurb-host") == exe {
                targets.app_bundle = Some(bundle);
            }
            targets.files.push(app.join("tabcurb-host"));
            targets.add_extension(app.join("extension"));
            targets.add_config(app);
        }
    }

    #[cfg(target_os = "linux")]
    {
        let home = env::var_os("HOME")
            .map(PathBuf::from)
            .ok_or_else(|| "HOME not set".to_string())?;
        targets.files.push(home.join(".local/bin/tabcurb-host"));
        for dir in [
            ".config/google-chrome/NativeMessagingHosts",
            ".config/chromium/NativeMessagingHosts",
            ".config/BraveSoftware/Brave-Browser/NativeMessagingHosts",
        ] {
            let base = home.join(dir);
            targets.files.push(base.join("com.tabcurb.host.json"));
            targets.files.push(base.join("com.tabcurb.host.json.lock"));
        }
        let config_base = env::var_os("XDG_CONFIG_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config"));
        let data_base = env::var_os("XDG_DATA_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".local/share"));
        targets.add_config(config_base.join("tabcurb"));
        let app = data_base.join("tabcurb");
        if !app.is_symlink() {
            targets.files.push(app.join("tabcurb-host"));
            targets.add_extension(app.join("extension"));
            targets.dirs.push(app);
        }
    }

    #[cfg(target_os = "windows")]
    {
        if let Some(appdata) = env::var_os("APPDATA").filter(|v| !v.is_empty()) {
            targets.add_config(PathBuf::from(appdata).join("TabCurb"));
        }
        if let Some(local) = env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty()) {
            let app_dir = PathBuf::from(local).join("TabCurb");
            if !app_dir.is_symlink() {
                targets.files.push(app_dir.join("com.tabcurb.host.json"));
                targets
                    .files
                    .push(app_dir.join("com.tabcurb.host.json.lock"));
                targets.add_extension(app_dir.join("extension"));
                targets.deferred_exe = Some(app_dir.join("tabcurb-host.exe"));
                targets.deferred_dir = Some(app_dir);
            }
        }
        targets.registry_keys = vec![
            r"HKCU\Software\Google\Chrome\NativeMessagingHosts\com.tabcurb.host".to_string(),
            r"HKCU\Software\Chromium\NativeMessagingHosts\com.tabcurb.host".to_string(),
            r"HKCU\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.tabcurb.host"
                .to_string(),
        ];
    }

    Ok(targets)
}

fn execute_uninstall(targets: &UninstallTargets) -> UninstallReport {
    let mut report = UninstallReport::default();

    #[cfg(target_os = "macos")]
    if let Some(app) = &targets.app_bundle {
        // An extra user file inside the bundle invalidates its seal. Preserve it on disk.
        let verified = std::process::Command::new("/usr/bin/codesign")
            .args(["--verify", "--strict", "--deep", "-R=identifier \"com.tabcurb.host\""])
            .arg(app)
            .output();
        match verified {
            Ok(output) if output.status.success() => match fs::remove_dir_all(app) {
                Ok(()) => report.removed.push(app.display().to_string()),
                Err(err) => report.warnings.push(format!("remove {}: {err}", app.display())),
            },
            Ok(output) => report.warnings.push(format!(
                "keeping {}: {}", app.display(), String::from_utf8_lossy(&output.stderr).trim()
            )),
            Err(err) => report.warnings.push(format!("verify {}: {err}", app.display())),
        }
    }

    for path in &targets.files {
        match fs::remove_file(path) {
            Ok(()) => report.removed.push(path.display().to_string()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(err) => report
                .warnings
                .push(format!("could not remove {}: {err}", path.display())),
        }
    }

    for dir in &targets.dirs {
        // A sync folder can be anywhere under an install or config directory.
        match fs::remove_dir(dir) {
            Ok(()) => report.removed.push(dir.display().to_string()),
            Err(err)
                if matches!(
                    err.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::DirectoryNotEmpty
                ) => {}
            Err(err) => report
                .warnings
                .push(format!("could not remove {}: {err}", dir.display())),
        }
    }

    #[cfg(target_os = "windows")]
    {
        windows_cleanup::remove_registry_keys(&targets.registry_keys, &mut report);
        windows_cleanup::schedule_deferred_cleanup(
            targets.deferred_exe.as_deref(),
            targets.deferred_dir.as_deref(),
            &mut report,
        );
    }

    report
}

#[cfg(target_os = "windows")]
mod windows_cleanup {
    use super::UninstallReport;
    use std::os::windows::process::CommandExt;
    use std::path::Path;
    use std::process::{Command, Stdio};

    const DETACHED_PROCESS: u32 = 0x0000_0008;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    pub fn remove_registry_keys(keys: &[String], report: &mut UninstallReport) {
        for key in keys {
            // Query first so absent keys do not surface as errors.
            let exists = Command::new("reg.exe")
                .args(["query", key])
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            if !exists {
                continue;
            }
            match Command::new("reg.exe")
                .args(["delete", key, "/f"])
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
            {
                Ok(status) if status.success() => report.removed.push(key.clone()),
                Ok(status) => report
                    .warnings
                    .push(format!("reg delete {key} exited with {status}")),
                Err(err) => report
                    .warnings
                    .push(format!("could not delete registry key {key}: {err}")),
            }
        }
    }

    pub fn schedule_deferred_cleanup(
        exe: Option<&Path>,
        dir: Option<&Path>,
        report: &mut UninstallReport,
    ) {
        let exe_exists = exe.is_some_and(Path::exists);
        let dir_exists = dir.is_some_and(Path::exists);
        if !exe_exists && !dir_exists {
            return;
        }
        // Pass paths via environment variables instead of interpolating into script text.
        const SCRIPT: &str = "$e=$env:TABCURB_UNINSTALL_EXE;$d=$env:TABCURB_UNINSTALL_DIR;\
            for($i=0;$i -lt 25;$i++){\
              if($e -and (Test-Path -LiteralPath $e)){Remove-Item -LiteralPath $e -Force -ErrorAction SilentlyContinue}\
              if(-not $e -or -not (Test-Path -LiteralPath $e)){break}\
              Start-Sleep -Milliseconds 200\
            };\
            if($d -and (Test-Path -LiteralPath $d)){try{[IO.Directory]::Delete($d)}catch [IO.IOException]{}}";

        let mut cmd = Command::new("powershell.exe");
        cmd.args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", SCRIPT])
            .creation_flags(DETACHED_PROCESS | CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if let Some(p) = exe {
            cmd.env("TABCURB_UNINSTALL_EXE", p);
        }
        if let Some(d) = dir {
            cmd.env("TABCURB_UNINSTALL_DIR", d);
        }
        match cmd.spawn() {
            Ok(_) => {
                if let Some(p) = exe {
                    if exe_exists {
                        report.removed.push(p.display().to_string());
                    }
                }
            }
            Err(err) => report
                .warnings
                .push(format!("could not schedule Windows binary removal: {err}")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn removes_only_explicit_tabcurb_targets_and_preserves_backup_folder() {
        let root = env::temp_dir().join(format!("tabcurb-uninstall-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let bin = root.join("bin/tabcurb-host");
        let manifest = root.join("chrome/com.tabcurb.host.json");
        let manifest_lock = root.join("chrome/com.tabcurb.host.json.lock");
        let cfg_dir = root.join("config/tabcurb");
        let backup_dir = root.join("cloud-backup/TabCurb");

        fs::create_dir_all(bin.parent().unwrap()).unwrap();
        fs::create_dir_all(manifest.parent().unwrap()).unwrap();
        fs::create_dir_all(&cfg_dir).unwrap();
        fs::create_dir_all(&backup_dir).unwrap();
        fs::write(&bin, b"binary").unwrap();
        fs::write(&manifest, b"{}").unwrap();
        fs::write(&manifest_lock, b"").unwrap();
        fs::write(cfg_dir.join("host.json"), b"{\"syncDirs\":{}}").unwrap();
        fs::write(cfg_dir.join("update-state.json"), b"{}").unwrap();
        fs::write(backup_dir.join("index.json"), b"{\"snapshots\":[]}").unwrap();

        let mut targets = UninstallTargets {
            files: vec![
                bin.clone(),
                manifest.clone(),
                manifest_lock.clone(),
                root.join("does-not-exist"),
            ],
            dirs: vec![root.join("missing-dir")],
            #[cfg(target_os = "macos")]
            app_bundle: None,
            #[cfg(target_os = "windows")]
            registry_keys: Vec::new(),
            #[cfg(target_os = "windows")]
            deferred_exe: None,
            #[cfg(target_os = "windows")]
            deferred_dir: None,
        };

        targets.add_config(cfg_dir.clone());
        let report = execute_uninstall(&targets);
        assert!(
            report.warnings.is_empty(),
            "unexpected warnings: {:?}",
            report.warnings
        );
        assert!(!bin.exists());
        assert!(!manifest.exists());
        assert!(!manifest_lock.exists());
        assert!(!cfg_dir.exists());
        // Cloud backup folder must remain intact.
        assert!(backup_dir.join("index.json").exists());
        assert_eq!(report.removed.len(), 6);

        let nested = cfg_dir.join("backups/devices/laptop/snapshots");
        fs::create_dir_all(&nested).unwrap();
        fs::write(nested.join("draft.json"), b"{}").unwrap();
        fs::write(cfg_dir.join("host.json"), b"{}").unwrap();
        let report = execute_uninstall(&targets);
        assert!(report.warnings.is_empty());
        assert!(nested.join("draft.json").exists());
        assert!(!cfg_dir.join("host.json").exists());

        let _ = fs::remove_dir_all(&root);
    }
}
