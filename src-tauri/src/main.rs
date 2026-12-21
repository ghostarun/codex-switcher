// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Under Wayland with XWayland available, run GTK on X11 so the floating quota widget
    // can position itself, stay always-on-top, and apply GDK input shapes reliably.
    #[cfg(target_os = "linux")]
    {
        if std::env::var_os("GDK_BACKEND").is_none()
            && std::env::var_os("DISPLAY").is_some_and(|v| !v.is_empty())
        {
            std::env::set_var("GDK_BACKEND", "x11");
        }
    }
    codex_switcher_lib::run()
}
