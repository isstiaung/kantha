# Pulling statements out of Gmail

Banks e-mail a password-protected PDF every month; portals cap their own exports (Axis: 3 years).
The app opens protected PDFs itself, with a password you saved or one it asks for once per import, so the
only job is getting every attachment onto disk in one go. Two ways, same Gmail query syntax:

| | `gmail-attachments.gs` | `gmail_attachments.py` |
|---|---|---|
| Runs | inside your Google account (Apps Script) | on your Mac over IMAP |
| Setup | paste into script.google.com, authorise | 2-Step Verification + an app password |
| Output | a Drive folder you download as one zip | straight into the folder you name |
| Data path | never leaves Google | Gmail → your machine only |

Then: Import → choose the account → pick every PDF at once → type the password once → preview.

Useful queries (check them in Gmail's search box first):

- `from:axisbank.com has:attachment filename:pdf`
- `from:hdfcbank.net subject:"credit card statement" has:attachment`
- `subject:"consolidated account statement" has:attachment` (CAMS/KFintech CAS)

Statement files stay out of this repository: keep them under `~/Documents/statements/`.
