# Security

Please report a security problem privately: open the **Security** tab of this repository and choose **Report a vulnerability**. Do not
open a public issue for it, and do not send real financial data, only steps or a made-up example.

Things worth reporting include: a way to read data that App lock should protect, a statement file that can run code or reach outside the
app, and anything that sends a person's data off their computer.

Only the latest version is supported.

## What the app does and does not protect

- Everything stays on your Mac. The app makes network requests only to look up public prices and rates.
- App lock is off until you set a password. With it on, the database and the kept copies of your statements are encrypted. With it off,
  they are protected only by your Mac's own disk encryption (FileVault).
- Exports and backups you save elsewhere are yours to protect.
