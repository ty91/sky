#[cfg(not(target_os = "ios"))]
fn main() {
    uniffi::uniffi_bindgen_main()
}

#[cfg(target_os = "ios")]
fn main() {}
