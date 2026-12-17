fn main() {
    println!("cargo:rustc-check-cfg=cfg(weixin_headless)");
    println!("cargo:rustc-cfg=weixin_headless");
    println!("cargo:rerun-if-env-changed=PI_WEIXIN_SERVICE_VERSION");
}
