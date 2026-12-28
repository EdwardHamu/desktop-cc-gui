//! The dialog temporarily allows its selection in asset://. Restore only the
//! current desktop wallpaper, never the directory or the dialog's whole scope.
use crate::settings::AppSettings;
use std::path::{Component, Path, PathBuf};
use tauri::{AppHandle, Manager, Runtime};

const KEY: &str = "workspaceWallpaper";

fn local_path(settings: &AppSettings) -> Option<&Path> {
    let value = settings.bin_overrides.get(KEY)?;
    if value.get("mode")?.as_str()? != "custom" {
        return None;
    }
    let raw = value.get("mediaPath")?.as_str()?.trim();
    let path = Path::new(raw);
    // Never even stat a share, device namespace or relative path on startup.
    if !path.is_absolute() || raw.starts_with(['/', '\\']) && raw[1..].starts_with(['/', '\\']) {
        return None;
    }
    #[cfg(windows)]
    if !matches!(path.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), std::path::Prefix::Disk(_)))
    {
        return None;
    }
    for component in path.components() {
        match component {
            Component::ParentDir => return None,
            Component::Normal(name) => {
                let name = name.to_str()?;
                if name.contains(':')
                    || matches!(
                        name.to_ascii_lowercase().as_str(),
                        ".ssh" | ".aws" | ".gnupg" | ".ccgui-next"
                    )
                {
                    return None;
                }
                #[cfg(windows)]
                if windows_device(name) {
                    return None;
                }
            }
            _ => {}
        }
    }
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp" | "mp4" | "webm" => Some(path),
        _ => None,
    }
}

#[cfg(windows)]
fn windows_device(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    matches!(
        stem.as_str(),
        "CON" | "AUX" | "PRN" | "NUL" | "CONIN$" | "CONOUT$"
    ) || stem
        .strip_prefix("COM")
        .or_else(|| stem.strip_prefix("LPT"))
        .is_some_and(|n| n.chars().count() == 1 && "0123456789¹²³".contains(n))
}

// Walk from the root: checking only the final file follows a parent junction
// before we know where it points. Portable app data can be outside $HOME.
fn regular_file(path: &Path, app_home: &Path) -> Option<PathBuf> {
    let mut cursor = PathBuf::new();
    for part in path.components() {
        cursor.push(part);
        if matches!(part, Component::Normal(_)) {
            let meta = std::fs::symlink_metadata(&cursor).ok()?;
            if meta.is_symlink() {
                return None;
            }
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if meta.file_attributes() & 0x400 != 0 {
                    return None;
                }
            }
        }
    }
    let target = dunce::canonicalize(path).ok()?;
    let denied = crate::files::boundary_path(app_home)?;
    (target.is_file() && !target.starts_with(denied)).then_some(target)
}

pub(crate) fn restore_scope<R: Runtime>(app: &AppHandle<R>, settings: &AppSettings) {
    let Some(path) = local_path(settings) else {
        return;
    };
    let Some(file) = regular_file(path, &crate::paths::app_home()) else {
        return;
    };
    let scope = app.asset_protocol_scope();
    if !scope.is_forbidden(&file) && !scope.is_allowed(&file) && scope.allow_file(file).is_err() {
        eprintln!("[wallpaper] failed to restore local media access");
    }
}

// A full settings write must not become a grant primitive. The web settings
// page has no wallpaper picker. A new desktop path must already be allowed by
// the picker or static scope; unchanged missing files never block other edits.
pub(crate) fn guard_update<R: Runtime>(
    app: &AppHandle<R>,
    incoming: &mut AppSettings,
    current: Option<&AppSettings>,
    remote: bool,
) -> Result<(), String> {
    if remote {
        incoming.bin_overrides.remove(KEY);
        if let Some(value) = current.and_then(|s| s.bin_overrides.get(KEY)) {
            incoming.bin_overrides.insert(KEY.into(), value.clone());
        }
    } else if let Some(path) = local_path(incoming) {
        if Some(path) != current.and_then(local_path)
            && !regular_file(path, &crate::paths::app_home())
                .is_some_and(|file| app.asset_protocol_scope().is_allowed(file))
        {
            return Err("Wallpaper must be an authorized local media file".into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn custom(path: &Path) -> AppSettings {
        serde_json::from_value(serde_json::json!({
            "workspaceWallpaper": { "mode": "custom", "mediaPath": path }
        }))
        .unwrap()
    }

    #[test]
    fn skips_inactive_nonlocal_and_unsafe_sources() {
        for raw in [
            "https://example.org/a.jpg",
            "relative.png",
            "//host/share/a.png",
            r"\\host\share\a.jpg",
            r"\\?\C:\img.png",
            r"\\.\pipe\img.png",
            r"C:\img.jpg:stream.png",
            r"C:\NUL.png",
        ] {
            assert!(local_path(&custom(Path::new(raw))).is_none(), "{raw}");
        }
        let root = std::env::temp_dir();
        for bad in [
            "a.svg",
            "x/../a.png",
            ".ssh/a.jpg",
            ".AWS/b.mp4",
            ".ccgui-next/a.bmp",
        ] {
            assert!(local_path(&custom(&root.join(bad))).is_none(), "{bad}");
        }
        let mut off = custom(&root.join("a.jpg"));
        off.bin_overrides.get_mut(KEY).unwrap()["mode"] = "none".into();
        assert!(local_path(&off).is_none());
    }

    #[test]
    fn restores_one_selected_file_only_and_rejects_forged_changes() {
        let dir = std::env::temp_dir().join(format!("ccgui-wallpaper-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let dir = dunce::canonicalize(&dir).unwrap();
        let selected = dir.join("壁纸 [1].PNG");
        let neighbor = dir.join("other.webm");
        std::fs::write(&selected, b"\x89PNG\r\n\x1a\n").unwrap();
        std::fs::write(&neighbor, b"\x1a\x45\xdf\xa3").unwrap();
        let app = tauri::test::mock_app();
        let scope = app.asset_protocol_scope();
        let settings = custom(&selected);
        let mut change = custom(&neighbor);
        assert!(!scope.is_allowed(&selected));
        assert!(guard_update(app.handle(), &mut change, Some(&settings), false).is_err());
        guard_update(app.handle(), &mut change, Some(&settings), true).unwrap();
        assert_eq!(local_path(&change), Some(selected.as_path()));
        guard_update(app.handle(), &mut change, None, true).unwrap();
        assert!(local_path(&change).is_none());

        restore_scope(app.handle(), &settings);
        assert!(scope.is_allowed(&selected));
        assert!(!scope.is_allowed(&neighbor));
        assert!(regular_file(&selected, &dir).is_none());
        assert!(regular_file(&dir, &selected).is_none());
        assert!(regular_file(&dir.join("missing.jpg"), &selected).is_none());
        #[cfg(unix)]
        {
            let link = dir.join("link.png");
            std::os::unix::fs::symlink(&neighbor, &link).unwrap();
            assert!(regular_file(&link, &selected).is_none());
        }
        std::fs::remove_dir_all(dir).unwrap();
    }
}
