#!/usr/bin/env python3
"""Save every PDF attachment matching a Gmail search to a local folder, over IMAP.

Fully local: the only connection is your own IMAP session to Gmail. Needs 2-Step Verification on
the Google account and an app password (Google Account → Security → 2-Step Verification →
App passwords); your normal password will not work over IMAP.

    python3 scripts/gmail/gmail_attachments.py 'from:axisbank.com has:attachment filename:pdf' ~/Documents/statements/banks/axis

The query is ordinary Gmail search syntax (test it in Gmail's search box first). Files are named
"<email date> <attachment name>" and ones already in the folder are skipped, so re-running is safe.
"""

import email
import getpass
import imaplib
import os
import re
import sys
from email.header import decode_header, make_header
from email.utils import parsedate_to_datetime


def all_mail_folder(m: imaplib.IMAP4_SSL) -> str:
    """Gmail's All Mail folder is localised; find it by its \\All flag."""
    _, boxes = m.list()
    for raw in boxes:
        line = raw.decode() if isinstance(raw, bytes) else str(raw)
        match = re.match(r'\((?P<flags>[^)]*)\) "(?P<sep>.)" (?P<name>.+)$', line)
        if match and "\\All" in match.group("flags"):
            return match.group("name").strip('"')
    return '"[Gmail]/All Mail"'


def main() -> None:
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    query, out = sys.argv[1], os.path.expanduser(sys.argv[2])
    os.makedirs(out, exist_ok=True)
    user = input("Gmail address: ").strip()
    password = getpass.getpass("App password: ")

    m = imaplib.IMAP4_SSL("imap.gmail.com")
    m.login(user, password)
    m.select(all_mail_folder(m), readonly=True)
    escaped = query.replace("\\", "\\\\").replace('"', '\\"')
    _, data = m.uid("search", None, f'(X-GM-RAW "{escaped}")')
    uids = data[0].split() if data and data[0] else []
    print(f"{len(uids)} message(s) match")

    saved = skipped = 0
    for uid in uids:
        _, parts = m.uid("fetch", uid, "(RFC822)")
        raw = next((p[1] for p in parts if isinstance(p, tuple)), None)
        if raw is None:
            continue
        msg = email.message_from_bytes(raw)
        try:
            day = parsedate_to_datetime(msg["Date"]).strftime("%Y-%m-%d")
        except (TypeError, ValueError):
            day = "undated"
        for part in msg.walk():
            filename = part.get_filename()
            if not filename:
                continue
            filename = str(make_header(decode_header(filename)))
            if part.get_content_type() != "application/pdf" and not filename.lower().endswith(".pdf"):
                continue
            safe = re.sub(r"[^\w.\- ]+", "_", filename)
            path = os.path.join(out, f"{day} {safe}")
            if os.path.exists(path):
                skipped += 1
                continue
            payload = part.get_payload(decode=True)
            if not payload:
                continue
            with open(path, "wb") as f:
                f.write(payload)
            saved += 1
    m.logout()
    print(f"saved {saved} PDF(s) to {out}, skipped {skipped} already there")


if __name__ == "__main__":
    main()
