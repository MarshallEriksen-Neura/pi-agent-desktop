use notify_rust::Notification;
#[cfg(any(windows, target_os = "macos"))]
use tauri::Manager;
use tauri::WebviewWindow;

// The desktop plugin does not forward sound to notify-rust. Keep the sound on
// the notification itself so the OS can apply mute and Do Not Disturb rules.
#[tauri::command]
pub async fn desktop_notify(
    window: WebviewWindow,
    title: String,
    body: String,
    sound: bool,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Desktop notifications require the main window".into());
    }
    #[cfg(any(windows, target_os = "macos"))]
    let identifier = window.config().identifier.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut alert = Notification::new();
        alert.summary(&title).body(&body).auto_icon();
        #[cfg(windows)]
        {
            // Only installed apps have a registered AppUserModelID.
            let exe = tauri::utils::platform::current_exe().map_err(|e| e.to_string())?;
            let local_build = exe.parent().is_some_and(|dir| {
                dir.ends_with("target/debug") || dir.ends_with("target/release")
            });
            if !local_build {
                alert.app_id(&identifier);
            }
            if sound {
                alert.sound_name("Default");
            }
        }
        #[cfg(target_os = "macos")]
        {
            let _ = notify_rust::set_application(if tauri::is_dev() {
                "com.apple.Terminal"
            } else {
                &identifier
            });
            if sound {
                alert.sound_name("Glass");
            }
        }
        #[cfg(all(unix, not(target_os = "macos")))]
        if sound {
            alert.sound_name("message-new-instant");
        } else {
            alert.hint(notify_rust::Hint::SuppressSound(true));
        }
        alert.show().map(|_| ()).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
