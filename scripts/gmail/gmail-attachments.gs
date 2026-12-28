// Gmail → Drive: save every PDF attachment matching a Gmail search into Drive, one folder per sender.
// No install, nothing leaves your Google account.
//
//   1. Open https://script.google.com → New project → replace the editor contents with this file.
//   2. Set QUERY (test it in Gmail's own search box first) and FOLDER.
//   3. Pick `preview` in the function list → Run → authorise. It saves nothing: the log lists each sender the
//      search matches, how many PDFs, from when to when, the months with none, and what the subjects look
//      like. Change QUERY until only statements are left.
//   4. Pick `saveAttachments` → Run → check the log at the bottom.
//   5. In Drive, right-click the folder → Download. Unzip into ~/Documents/statements/.
//
// Re-running is safe: files already in the folder are skipped. Google stops a script after 6 minutes, so
// saveAttachments stops by itself before that and says to run it again; the next run carries on.

const QUERY = "has:attachment filename:pdf (subject:(credit card statement) OR (from:sbicard subject:(monthly statement)))";
const FOLDER = "Statements/Cards";
const STOP_AFTER_MS = 5 * 60 * 1000;

function saveAttachments() {
  const folders = new Map();
  let saved = 0;
  let skipped = 0;
  let left = 0;
  const started = Date.now();
  const copies = eachPdf((msg, att, i) => {
    if (left > 0 || Date.now() - started >= STOP_AFTER_MS) {
      left += 1;
      return;
    }
    const sender = senderName(msg.getFrom());
    if (!folders.has(sender)) folders.set(sender, openFolder(`${FOLDER}/${sender}`));
    const { folder, have } = folders.get(sender);
    const day = Utilities.formatDate(msg.getDate(), Session.getScriptTimeZone(), "yyyy-MM-dd");
    // the message's id keeps apart two cards' statements that came on one day under one file name
    const name = `${day} ${msg.getId()}-${i + 1} ${att.getName()}`;
    if (have.has(name)) {
      skipped += 1;
      return;
    }
    folder.createFile(att.copyBlob().setName(name));
    have.add(name);
    saved += 1;
  });
  Logger.log(`saved ${saved} PDF(s) to ${FOLDER}, skipped ${skipped} already there, left out ${copies} forwarded copy(ies)`);
  for (const [sender, { have }] of folders) Logger.log(`${sender}: ${have.size} file(s)`);
  Logger.log(left > 0 ? `NOT FINISHED: out of time with up to ${left} PDF(s) to go. Run saveAttachments again.` : "Finished: every matching PDF is in the folder.");
}

/** What saveAttachments would save, by sender. Nothing is saved. */
function preview() {
  const senders = new Map();
  let total = 0;
  const span = () => ({ n: 0, months: new Set() });
  const note = (s, month) => {
    s.n += 1;
    s.months.add(month);
  };
  const range = (s) => {
    const m = [...s.months].sort();
    return `${m[0]} to ${m[m.length - 1]}`;
  };
  const copies = eachPdf((msg) => {
    const from = ((msg.getFrom().match(/[\w.+-]+@[\w.-]+/) || [])[0] || "unknown").toLowerCase();
    const month = Utilities.formatDate(msg.getDate(), Session.getScriptTimeZone(), "yyyy-MM");
    if (!senders.has(from)) senders.set(from, { ...span(), subjects: new Map() });
    const s = senders.get(from);
    note(s, month);
    const shape = subjectShape(msg.getSubject());
    if (!s.subjects.has(shape)) s.subjects.set(shape, span());
    note(s.subjects.get(shape), month);
    total += 1;
  });
  Logger.log(`${total} PDF(s) would be saved; ${copies} forwarded copy(ies) of one already in its thread left out`);
  for (const [from, s] of [...senders].sort((a, b) => b[1].n - a[1].n)) {
    Logger.log(`${from}: ${s.n} PDF(s), ${range(s)}`);
    const none = monthsBetween(s.months);
    if (none.length > 0) Logger.log(`    no PDF in: ${none.join(", ")}`);
    const shapes = [...s.subjects].sort((a, b) => b[1].n - a[1].n);
    for (const [shape, x] of shapes.slice(0, 8)) Logger.log(`    ${x.n} × ${shape} (${range(x)})`);
    if (shapes.length > 8) Logger.log(`    … and ${shapes.length - 8} other subject(s)`);
  }
}

/**
 * Every PDF the search matches, once. Gmail matches whole threads, and a forward sits in its original's thread with the
 * same attachment: a PDF with the name and size of one earlier in the thread is left out. Returns how many were.
 */
function eachPdf(visit) {
  let copies = 0;
  const PAGE = 100;
  for (let start = 0; ; start += PAGE) {
    const threads = GmailApp.search(QUERY, start, PAGE);
    if (threads.length === 0) break;
    for (const thread of GmailApp.getMessagesForThreads(threads)) {
      const seen = new Set();
      for (const msg of thread) {
        msg.getAttachments({ includeInlineImages: false, includeAttachments: true }).forEach((att, i) => {
          if (att.getContentType() !== "application/pdf" && !/\.pdf$/i.test(att.getName())) return;
          const key = `${att.getName()}|${att.getSize()}`;
          if (seen.has(key)) {
            copies += 1;
            return;
          }
          seen.add(key);
          visit(msg, att, i);
        });
      }
    }
  }
  return copies;
}

/** A subject with its month, year and numbers taken out, so every month's statement reads alike. */
function subjectShape(subject) {
  return subject
    .replace(/\b(jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|june?|july?|aug(ust)?|sep(t(ember)?)?|oct(ober)?|nov(ember)?|dec(ember)?)\b/gi, "<month>")
    .replace(/[\dxX*]*\d[\dxX*]*/g, "#")
    .replace(/\s+/g, " ")
    .trim();
}

/** The months between the first and the last of a set of "yyyy-MM" that are not in it. */
function monthsBetween(months) {
  const sorted = [...months].sort();
  const out = [];
  let [y, m] = sorted[0].split("-").map(Number);
  const last = sorted[sorted.length - 1];
  for (;;) {
    const key = `${y}-${String(m).padStart(2, "0")}`;
    if (key >= last) break;
    if (!months.has(key)) out.push(key);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return out;
}

/** "Bank <x@alerts.bluebank.co.in>" → "bluebank" */
function senderName(from) {
  const domain = (from.match(/@([\w.-]+)/) || [])[1] || "unknown";
  return domain.toLowerCase().replace(/\.(bank\.in|co\.in|com|net|org|in)$/, "").split(".").pop();
}

/** "A/B/C" under My Drive, creating what is missing, with the names of the files in it. */
function openFolder(path) {
  let folder = DriveApp.getRootFolder();
  for (const part of path.split("/").filter(Boolean)) {
    const it = folder.getFoldersByName(part);
    folder = it.hasNext() ? it.next() : folder.createFolder(part);
  }
  const have = new Set();
  const files = folder.getFiles();
  while (files.hasNext()) have.add(files.next().getName());
  return { folder, have };
}
