#[cfg(target_os = "macos")]
use serde::Serialize;
use tauri::AppHandle;
#[cfg(target_os = "macos")]
use tauri::Emitter;

#[cfg(target_os = "macos")]
#[derive(Debug, Clone, Serialize)]
pub struct AccentColorPayload {
    pub color: String,
}

#[tauri::command(rename_all = "camelCase")]
pub fn system_theme_get_accent_color() -> Result<Option<String>, String> {
    Ok(read_system_accent_color())
}

pub fn start_accent_color_watch(app: &AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    install_macos_accent_observer(app);
    #[cfg(not(target_os = "macos"))]
    let _ = app;

    Ok(())
}

#[cfg(target_os = "macos")]
fn install_macos_accent_observer(app: &AppHandle) {
    use block2::RcBlock;
    use objc2::rc::autoreleasepool;
    use objc2_app_kit::NSSystemColorsDidChangeNotification;
    use objc2_foundation::{NSNotification, NSNotificationCenter, NSOperationQueue};
    use std::{ptr::NonNull, sync::Mutex};

    autoreleasepool(|_| {
        let initial = read_macos_accent_color();
        if let Some(color) = initial.clone() {
            broadcast_accent_color(app, color);
        }

        let app = app.clone();
        let last = Mutex::new(initial);
        let on_colors_changed = RcBlock::new(move |_: NonNull<NSNotification>| {
            autoreleasepool(|_| {
                let next = read_macos_accent_color();
                let changed = last
                    .lock()
                    .ok()
                    .and_then(|mut last| changed_accent_color(&mut last, next));
                if let Some(color) = changed {
                    broadcast_accent_color(&app, color);
                }
            });
        });

        // The default center owns the observer and its copied block for the
        // app lifetime. Deliver on the main queue for the AppKit color read.
        unsafe {
            NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
                Some(NSSystemColorsDidChangeNotification),
                None,
                Some(&NSOperationQueue::mainQueue()),
                &on_colors_changed,
            );
        }
    });
}

#[cfg(any(target_os = "macos", test))]
fn changed_accent_color(last: &mut Option<String>, next: Option<String>) -> Option<String> {
    let next = next?;
    if last.as_ref() == Some(&next) {
        return None;
    }
    *last = Some(next.clone());
    Some(next)
}

#[cfg(target_os = "macos")]
fn broadcast_accent_color(app: &AppHandle, color: String) {
    let _ = app.emit("system-accent-color-changed", AccentColorPayload { color });
}

fn read_system_accent_color() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        objc2::rc::autoreleasepool(|_| read_macos_accent_color())
    }

    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

#[cfg(target_os = "macos")]
fn read_macos_accent_color() -> Option<String> {
    use objc2_app_kit::NSColor;

    let color = NSColor::controlAccentColor();
    let rgb = color.colorUsingColorSpace(&objc2_app_kit::NSColorSpace::sRGBColorSpace())?;
    let mut red = 0.0f64;
    let mut green = 0.0f64;
    let mut blue = 0.0f64;
    let mut alpha = 0.0f64;
    unsafe {
        rgb.getRed_green_blue_alpha(
            &mut red as *mut f64,
            &mut green as *mut f64,
            &mut blue as *mut f64,
            &mut alpha as *mut f64,
        );
    }

    Some(format!(
        "#{:02X}{:02X}{:02X}",
        (red * 255.0).round() as u8,
        (green * 255.0).round() as u8,
        (blue * 255.0).round() as u8
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn emits_each_resolved_color_only_when_it_changes() {
        let mut last = None;
        let blue = || Some("#007AFF".to_string());
        let red = || Some("#FF3B30".to_string());
        assert_eq!(changed_accent_color(&mut last, blue()), blue());
        assert_eq!(changed_accent_color(&mut last, blue()), None);
        assert_eq!(changed_accent_color(&mut last, None), None);
        assert_eq!(changed_accent_color(&mut last, blue()), None);
        assert_eq!(changed_accent_color(&mut last, red()), red());
        assert_eq!(changed_accent_color(&mut last, red()), None);
    }
}
