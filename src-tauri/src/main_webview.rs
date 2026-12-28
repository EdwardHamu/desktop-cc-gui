//! Windows 主窗口的 WebView 尺寸同步。仅用于铺满客户区的主视图，
//! 不接管内嵌浏览器等有独立位置和尺寸的子视图。

use tauri::{PhysicalSize, WebviewWindow, WindowEvent};

fn needs_resize(size: PhysicalSize<u32>, minimized: bool, current: PhysicalSize<u32>) -> bool {
    !minimized && size.width != 0 && size.height != 0 && size != current
}

fn sync_size(window: &WebviewWindow, size: PhysicalSize<u32>) -> tauri::Result<()> {
    let view = window.as_ref();
    if needs_resize(size, window.is_minimized()?, view.size()?) {
        // 与窗口事件使用同一物理像素坐标系，不经过逻辑尺寸比例换算。
        view.set_size(size)?;
    }
    Ok(())
}

// on_window_event 通过事件队列异步注册，可能错过 setup 内的尺寸事件。
pub(crate) fn sync_current(window: &WebviewWindow) -> tauri::Result<()> {
    sync_size(window, window.inner_size()?)
}

pub(crate) fn install(window: &WebviewWindow) -> tauri::Result<()> {
    // tauri-runtime-wry 2.12 的 unstable 路径把主视图也建成 child。
    // 默认自动跟随会把 WM_SIZE 的最小化占位尺寸（实测 144×19）传给
    // 仍报告 visible 的 WebView2，导致整页重排并替换共享毛玻璃纹理。
    // 原生标题栏可能到 show 时才真正最大化，接管前再核对一次实际客户区。
    sync_current(window)?;
    window.as_ref().set_auto_resize(false)?;
    let main = window.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::Resized(size) = event {
            if let Err(error) = sync_size(&main, *size) {
                eprintln!("[window] resize main webview: {error}");
            }
        }
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn minimize_restore_preserves_webview_but_real_resizes_still_apply() {
        let normal = PhysicalSize::new(1050, 680);
        let maximized = PhysicalSize::new(1920, 1032);
        let resized = PhysicalSize::new(1100, 710);
        let mut current = normal;
        let mut updates = Vec::new();
        for (size, minimized) in [
            (PhysicalSize::new(144, 19), true),
            (normal, false),
            (maximized, false),
            (PhysicalSize::new(144, 19), true),
            (maximized, false),
            (PhysicalSize::new(0, 710), false),
            (PhysicalSize::new(1100, 0), false),
            (normal, true),
            (resized, false),
        ] {
            if needs_resize(size, minimized, current) {
                current = size;
                updates.push(size);
            }
        }
        assert_eq!(updates, [maximized, resized]);
    }
}
