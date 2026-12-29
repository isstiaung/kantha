# Kantha

A desktop app that turns the statements your banks, brokers and funds already give you into one exact picture of your money: what you are
worth over time, what each investment has really returned, and where your money goes. Built for people in India, in rupees, with US
shares and foreign accounts alongside.

Kantha is a kind of embroidery from Bengal in which layers of old cloth are stitched into something new. The app does that with old statements.

Built with [Claude](https://claude.com/claude-code).

A look at it in 48 seconds, on made-up data:

https://github.com/user-attachments/assets/1c011512-b5f9-4084-8036-cb925062cb99

- **Your data stays on your computer.** No account, no server. The app goes online only to look up public prices and rates and, if you ask it to, whether there is a
  new version. [What those requests say](SECURITY.md)
- **It starts from files, not from typing.** Import a folder of statements, and transfers, deposits, dividends and card bills are matched up.
- **It says what it does not know.** Balances and holdings are checked against those your statements print. What does not add up is listed, with the
  document that would settle it.
- **It can always be rebuilt.** What you decide in the app can be saved as a setup file. Delete everything, import the same files with it, and you get the same figures.

> Kantha helps you keep track. It is not financial or tax advice, and its tax figures are estimates. Check them before you file or act.
>
> Kantha is not connected to, or endorsed by, any bank, broker, fund house, company or government department named here. Their names belong to
> them and are used only to say which files it reads.

## Try it

[Open the demo](https://isstiaung.github.io/kantha/): the app in your browser, on made-up data. Nothing is saved, and it sends nothing anywhere.
Importing statements, price updates, backups and App lock are only in the app itself.

## What it reads

| | |
|---|---|
| Banks | HDFC Bank, Axis Bank, Canara Bank, Federal Bank (Jupiter), DBS Singapore, and any bank's CSV, Excel or PDF table by matching up its columns |
| Credit cards | American Express, Axis, HDFC, ICICI, SBI |
| Shares and funds | Zerodha, CDSL consolidated statements (NSDL's are not tested yet), CAMS and KFintech |
| Bonds and deposits | Stable Bonds, Wint Wealth, HDFC deposit summary, Axis deposit statements |
| Retirement | EPF, PPF (Canara Bank), NPS |
| US shares and stock options | INDmoney, EquityList |
| Tax documents | AIS, TIS, intimations, filed returns (JSON or XML) |
| Anything else | A CSV template you fill in yourself, and Ghostfolio exports |

Some spreadsheet and CSV layouts have not been tried on a real file yet; the Sources page in the app says which. Statement layouts change. If yours is not read correctly, [open an issue](../../issues/new/choose) and describe the layout, but **never attach a real statement**.

## Download

Get the file for your computer from [Releases](../../releases). The `.sha256` file beside each one lets you check that it arrived whole.

**Mac** (Apple silicon and Intel): `Kantha-mac.dmg`

1. Open it and drag Kantha into Applications.
2. Open Kantha. macOS stops it the first time, because the app is not registered with Apple.
3. Go to **System Settings → Privacy & Security**, scroll down to Security and click **Open Anyway**. You do this once for each version.

**Windows** (64-bit Intel or AMD): `Kantha-windows-x64-setup.exe`

1. Run it. Windows may say it protected your PC, because the installer is not signed by a registered publisher.
2. Click **More info**, then **Run anyway**.

**Linux** (64-bit Intel or AMD): `Kantha-linux-x64.tar.gz`

1. Install WebKitGTK 4.1 if you don't have it: `sudo apt install libwebkit2gtk-4.1-0` on Ubuntu or Debian.
2. Unpack the file and run `./kantha`.

To save statement passwords, Kantha uses your desktop's keyring. GNOME and KDE come with one. If there is none, or it was never set up, turn on App lock in
Settings: Kantha then saves them in its own encrypted file, which opens when you unlock the app. With neither, it asks for them at
each import.

Kantha is made and used on a Mac. The Windows and Linux builds are new, so please [say what breaks](../../issues/new/choose).

## Build it yourself

You need [Node](https://nodejs.org) 22, [Rust](https://rustup.rs) and, on a Mac, the Xcode command-line tools (`xcode-select --install`). For Windows and
Linux, install [what Tauri needs](https://tauri.app/start/prerequisites/). Windows also needs Perl, such as
[Strawberry Perl](https://strawberryperl.com), to build the encryption library; run the commands from PowerShell, as Git Bash has a Perl of its own
that cannot.

```sh
git clone https://github.com/isstiaung/kantha.git
cd kantha
npm install
npm run tauri build -- --bundles app              # Mac
open src-tauri/target/release/bundle/macos/       # then drag Kantha into Applications
```

On Windows, build with `npm run tauri build -- --bundles nsis`, which makes an installer in `src-tauri\target\release\bundle\nsis`. On Linux, use
`npm run tauri build -- --no-bundle`, which makes `src-tauri/target/release/kantha`.

An add-on goes into a folder of its own in `src/addons/` before you build. It runs with everything the app can do, so use only one you
have read and trust. [How add-ons work](docs/ADD-ONS.md)

To look around first, `npm run dev` opens it in a browser at `localhost:1420` with made-up data. Nothing is saved there.

## How it is built

Tauri 2, React and TypeScript over SQLite. All the money logic is plain TypeScript in `src/core/`, which runs without the app and is where most
of the tests are.

```
src/core/       ledger, importers, returns, tax, matching: no Tauri, no browser
src/features/   one folder per page
src/platform/   the bridge to the desktop app
src/strings/    the app's texts, but for the readers' own notes
src-tauri/      the Rust side: database, encryption, files
fixtures/       invented statements in the layouts the importers read
```

[docs/DESIGN.md](docs/DESIGN.md) explains the rules it follows, and [docs/STATE-MACHINES.md](docs/STATE-MACHINES.md) what can be in progress and how it
recovers when interrupted. To help, read [CONTRIBUTING.md](CONTRIBUTING.md).

Your data is kept in a folder of its own: `~/Library/Application Support/me.isstiaung.kantha/` on a Mac, `%APPDATA%\me.isstiaung.kantha\` on Windows and
`~/.local/share/me.isstiaung.kantha/` on Linux.

## Licence

[MIT](LICENSE). Each download also holds `THIRD-PARTY.txt`, the licences of the libraries inside it.
