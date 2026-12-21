fn main() {
    println!("cargo:rerun-if-env-changed=CODEX_SWITCHER_ANTIGRAVITY_CLIENT_ID");
    println!("cargo:rerun-if-env-changed=CODEX_SWITCHER_ANTIGRAVITY_CLIENT_SECRET");

    // Compatibility shim for Cargo >= 1.100 nested build-script layout (`target/<profile>/build/<pkg>/<hash>/out`)
    // with tauri-build 2.5.5 on Windows GNU targets, which walks 3 parents and reads `<target_dir>/build`.
    #[cfg(all(target_os = "windows", target_env = "gnu"))]
    if let Ok(out_dir) = std::env::var("OUT_DIR") {
        let out_path = std::path::PathBuf::from(&out_dir);
        if let Some(p3) = out_path.parent().and_then(|p| p.parent()).and_then(|p| p.parent()) {
            if p3.file_name().and_then(|n| n.to_str()) == Some("build") {
                let _ = std::fs::create_dir_all(p3.join("build"));
                if let Some(profile_dir) = p3.parent() {
                    let arch = match std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
                        Ok("x86_64") => "x64",
                        Ok("x86") => "x86",
                        Ok("aarch64") => "arm64",
                        _ => "x64",
                    };
                    if let Ok(entries) = std::fs::read_dir(p3.join("webview2-com-sys")) {
                        for entry in entries.flatten() {
                            let dll = entry.path().join("out").join(arch).join("WebView2Loader.dll");
                            if dll.is_file() {
                                let _ = std::fs::copy(&dll, profile_dir.join("WebView2Loader.dll"));
                                break;
                            }
                        }
                    }
                }
            }
        }
    }

    tauri_build::build()
}
