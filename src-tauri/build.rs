fn main() {
    println!("cargo:rustc-check-cfg=cfg(weixin_headless)");
    tauri_build::build();

    #[cfg(windows)]
    println!(
        "cargo:rustc-link-search=native={}",
        std::env::var("OUT_DIR").unwrap()
    );
}
