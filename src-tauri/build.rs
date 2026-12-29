use std::{fs, io, path::Path};

/// What an add-on needs permission for, such as the site its prices come from, is in its own folder:
/// `src/addons/<name>/capability.json`. Tauri reads permissions from `capabilities/` alone, so each is copied there as
/// `addon-<name>.json` (git ignores those), and one whose add-on is gone is removed.
fn add_on_capabilities() -> io::Result<()> {
    let (add_ons, capabilities) = (Path::new("../src/addons"), Path::new("capabilities"));
    println!("cargo:rerun-if-changed={}", add_ons.display());
    let mut wanted = Vec::new();
    for entry in fs::read_dir(add_ons)? {
        let folder = entry?.path();
        let file = folder.join("capability.json");
        if let (Some(name), true) = (folder.file_name().and_then(|n| n.to_str()), file.is_file()) {
            wanted.push((format!("addon-{name}.json"), fs::read(file)?));
        }
    }
    for entry in fs::read_dir(capabilities)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with("addon-") && name.ends_with(".json") && !wanted.iter().any(|(w, _)| *w == name) {
            fs::remove_file(entry.path())?;
        }
    }
    for (name, text) in wanted {
        let to = capabilities.join(name);
        // written only when it differs, or `tauri dev` would see a change and build again without end
        if fs::read(&to).ok().as_ref() != Some(&text) {
            fs::write(to, text)?;
        }
    }
    Ok(())
}

fn main() {
    add_on_capabilities().expect("the permissions of the add-ons in src/addons could not be put in place");
    tauri_build::build()
}
