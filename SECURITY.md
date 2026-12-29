# Security

Please report a security problem privately: open the **Security** tab of this repository and choose **Report a vulnerability**. Do not
open a public issue for it, and do not send real financial data, only steps or a made-up example.

Things worth reporting include: a way to read data that App lock should protect, a statement file that can run code or reach outside the
app, and anything that sends a person's data off their computer.

Only the latest version is supported.

## What the app does and does not protect

- Your statements, transactions and balances stay on your computer. The app goes online for two things only:
  - **Prices and rates**, from public sites: Yahoo Finance, AMFI, the stock exchanges, mfapi.in (the history of a mutual fund's price),
    Frankfurter (the European Central Bank's exchange rates) and IBJA (gold). The app looks them up when you ask, and by itself for what an import has
    just brought in. A request names the share, fund
    or currency and the dates, so the site can see what you look up, along with your internet address; some of them are told the app's name too. It never says how much you hold or who you are.
  - **The number of the latest version**, from GitHub, only when you press Check now, or once a day if you turn that on in Settings. It is off to
    begin with, and says nothing about you or your data. GitHub sees your internet address, as any site you visit does.
- The app may read files anywhere in your home folder, so that you can import from any place. It reads only the files and folders you choose, and
  `Documents/statements` when you press its button. It may write in Desktop, Documents and Downloads, and saves there only what you
  ask it to. The sites it may reach and the folders it may use are listed in
  [`src-tauri/capabilities/default.json`](src-tauri/capabilities/default.json).
- This page is about the app as published. An [add-on](docs/ADD-ONS.md) you build in yourself has all the app's rights and can bring sites of its own.
- The app does not download or install new versions. It opens the download page in your browser.
- App lock is off until you set a password. With it on, the database and the kept copies of your statements are encrypted. With it off,
  they are protected only by your computer's own disk encryption (FileVault on a Mac, BitLocker on Windows).
- Touch ID is a convenience, not a second lock. With it on, the key to your data is in your Mac's login keychain, so a program that can read that
  keychain can open your data. It is off until you turn it on.
- Statement passwords you choose to save are in your system's own password store: the Keychain, Windows Credential Manager or the Linux
  keyring. On a Linux desktop with no keyring, or one never set up, they are saved only while App lock is on, in a file of the app encrypted under the same
  random key as your data. Whoever has your App lock password can then open them too. That file is in no backup or export, and turning off
  App lock deletes it. With no keyring and no App lock they are not saved.
- Exports and backups you save elsewhere are yours to protect.
