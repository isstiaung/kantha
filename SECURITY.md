# Security

Please report a security problem privately: open the **Security** tab of this repository and choose **Report a vulnerability**. Do not
open a public issue for it, and do not send real financial data, only steps or a made-up example.

Things worth reporting include: a way to read data that App lock should protect, a statement file that can run code or reach outside the
app, and anything that sends a person's data off their computer.

Only the latest version is supported.

## What the app does and does not protect

- Everything stays on your computer. The app makes network requests only to look up public prices and rates, and to ask GitHub for the
  number of its latest version. It asks GitHub only when you press Check now, or once a day if you turn that on in Settings; it is off to begin
  with. The request carries nothing about you or your data. GitHub sees your internet address, as any site you visit does.
- The app does not download or install new versions. It opens the download page in your browser.
- App lock is off until you set a password. With it on, the database and the kept copies of your statements are encrypted. With it off,
  they are protected only by your computer's own disk encryption (FileVault on a Mac, BitLocker on Windows).
- Statement passwords you choose to save are in your system's own password store: the Keychain, Windows Credential Manager or the Linux
  keyring. On a Linux desktop with no keyring, or one never set up, they are saved only while App lock is on, in a file of the app encrypted under the same
  random key as your data. Whoever has your App lock password can then open them too. That file is in no backup or export, and turning off
  App lock deletes it. With no keyring and no App lock they are not saved.
- Exports and backups you save elsewhere are yours to protect.
