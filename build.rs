use std::{env, path::Path, process::Command};

fn main() {
    println!("cargo:rerun-if-changed=assets/icon.res");
    println!("cargo:rerun-if-env-changed=WINDRES");
    let target = env::var("TARGET").unwrap_or_default();
    if !target.contains("windows") {
        return;
    }
    let root = env::var("CARGO_MANIFEST_DIR").unwrap();
    let res = Path::new(&root).join("assets/icon.res");
    if target.ends_with("msvc") {
        println!("cargo:rustc-link-arg-bin=MyMeta={}", res.display());
        return;
    }
    // GNU / gnullvm: the linker needs the resource converted to a COFF object first.
    let arch = target.split('-').next().unwrap_or("x86_64");
    let windres = env::var("WINDRES").unwrap_or_else(|_| format!("{arch}-w64-mingw32-windres"));
    let object = Path::new(&env::var("OUT_DIR").unwrap()).join("icon.o");
    let status = Command::new(&windres)
        .args(["-J", "res", "-i"])
        .arg(&res)
        .args(["-O", "coff", "-o"])
        .arg(&object)
        .status()
        .unwrap_or_else(|error| panic!("cannot run {windres} to embed the icon: {error}"));
    assert!(status.success(), "{windres} failed to convert {}", res.display());
    println!("cargo:rustc-link-arg-bin=MyMeta={}", object.display());
}
