use std::{fs, io, path::Path};

/// The sites an add-on asks, for prices say, are the lines of `src/addons/<name>/sites.txt`. Tauri reads permissions from
/// `capabilities/` alone, so each add-on's sites are written there as `addon-<name>.json` (git ignores those), and one whose
/// add-on is gone is removed. Sites are all it can ask for: the permission is written here, never taken from the add-on.
fn add_on_sites() -> io::Result<()> {
    let (add_ons, capabilities) = (Path::new("../src/addons"), Path::new("capabilities"));
    println!("cargo:rerun-if-changed={}", add_ons.display());
    let plain = |s: &str, more: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || more.contains(c));
    let mut wanted = Vec::new();
    for entry in fs::read_dir(add_ons)? {
        let folder = entry?.path();
        let name = folder.file_name().and_then(|n| n.to_str()).unwrap_or_default();
        // only for an add-on the app is built with: src/addons/index.ts takes the same folders
        let built_in = folder.join("index.ts").is_file() || folder.join("index.tsx").is_file();
        if name.starts_with('.') || !built_in || !folder.join("sites.txt").is_file() {
            continue;
        }
        if !plain(name, "-_") {
            return Err(io::Error::other(format!("src/addons/{name}: name the folder with letters, digits, - and _ only")));
        }
        let text = fs::read_to_string(folder.join("sites.txt"))?;
        let sites: Vec<&str> = text.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with('#')).collect();
        for site in &sites {
            // https://<host>/<path>, with no * but at the end
            let (host, path) = site.strip_prefix("https://").and_then(|s| s.split_once('/')).unwrap_or_default();
            let path = path.strip_suffix('*').unwrap_or(path);
            if !plain(host, "-.") || !host.contains('.') || !(path.is_empty() || plain(path, "-._~/%")) {
                return Err(io::Error::other(format!("src/addons/{name}/sites.txt: {site:?} is not an address such as https://prices.example.com/*")));
            }
        }
        if sites.is_empty() {
            continue;
        }
        println!("cargo:warning=The add-on {name} can reach: {}", sites.join(", "));
        let allow: Vec<String> = sites.iter().map(|s| format!(r#"{{ "url": "{s}" }}"#)).collect();
        let text = format!(
            r#"{{ "identifier": "addon-{name}", "windows": ["main"], "permissions": [{{ "identifier": "http:default", "allow": [{}] }}] }}"#,
            allow.join(", ")
        );
        wanted.push((format!("addon-{name}.json"), text));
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
        if fs::read(&to).ok().as_deref() != Some(text.as_bytes()) {
            fs::write(to, text)?;
        }
    }
    Ok(())
}

fn main() {
    if let Err(e) = add_on_sites() {
        // said in the build's own words, without a trace
        println!("cargo:warning=The add-ons in src/addons could not be put in place: {e}");
        std::process::exit(1);
    }
    tauri_build::build()
}
