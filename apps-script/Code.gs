/* Guest check in: receives the form at /intake/, emails it to the studio with
   the ID photo attached, and keeps a private copy in this account's Drive.
   No keys or passwords belong in this file. The repo is public.

   Set up: paste into script.google.com, run setup() once and approve it, then
   Deploy > New deployment > Web app, Execute as: Me, Who has access: Anyone.
   Put the /exec address in ENDPOINT in intake/index.html. */

var STUDIO_EMAIL = "thacarterstudios@gmail.com";
var FOLDER_NAME  = "Guest check in IDs (private)";
var KEEP_DAYS    = 30;               // Drive copies older than this go to the trash
var MAX_PER_DAY  = 60;               // stops a spammer using up the mail allowance
var MAX_BYTES    = 6 * 1024 * 1024;

/* Run once by hand. Asks for permission, makes the folder, starts daily clean up. */
function setup() {
  getFolder_();
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === "deleteOldIds") ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger("deleteOldIds").timeBased().everyDays(1).atHour(4).create();
  Logger.log("Ready. Emails left today: " + MailApp.getRemainingDailyQuota());
}

function doGet() { return reply_({ ok: true, service: "check in" }); }

function doPost(e) {
  try {
    var d = JSON.parse(e.postData.contents);
    if (d.website) return reply_({ ok: true });   // hidden field only bots fill in

    var name = line_(d.name, 100), email = line_(d.email, 150), date = line_(d.date, 40);
    var text = String(d.body || "").slice(0, 8000);
    if (!name || !date || !text || !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email))
      return reply_({ ok: false, error: "missing details" });

    var bytes = Utilities.base64Decode(String(d.photo || ""));
    var isJpeg = bytes.length > 1000 && (bytes[0] & 255) === 0xFF && (bytes[1] & 255) === 0xD8;
    if (!isJpeg || bytes.length > MAX_BYTES) return reply_({ ok: false, error: "bad photo" });

    if (!underDailyLimit_()) return reply_({ ok: false, error: "busy" });

    var stamp = Utilities.formatDate(new Date(), "America/New_York", "yyyy-MM-dd HHmm");
    var file = "ID " + stamp + " " + name.replace(/[^\w .'-]/g, "") + ".jpg";
    var photo = Utilities.newBlob(bytes, "image/jpeg", file);

    MailApp.sendEmail({
      to: STUDIO_EMAIL,
      replyTo: email,
      name: "Studio website",
      subject: "Check in - " + name + " - " + date,
      body: text,
      attachments: [photo]
    });

    // The studio has it now, so a Drive problem must not tell the guest it failed.
    try { getFolder_().createFile(photo); } catch (err) { console.error(err); }
    return reply_({ ok: true });
  } catch (err) {
    console.error(err);
    return reply_({ ok: false, error: "failed" });
  }
}

function deleteOldIds() {
  var cutoff = Date.now() - KEEP_DAYS * 86400000, files = getFolder_().getFiles();
  while (files.hasNext()) {
    var f = files.next();
    if (f.getDateCreated().getTime() < cutoff) f.setTrashed(true);
  }
}

/* The folder is remembered by id, so renaming it is safe. Never share it. */
function getFolder_() {
  var props = PropertiesService.getScriptProperties(), id = props.getProperty("folderId");
  if (id) return DriveApp.getFolderById(id);
  var folder = DriveApp.createFolder(FOLDER_NAME);
  props.setProperty("folderId", folder.getId());
  return folder;
}

function underDailyLimit_() {
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var props = PropertiesService.getScriptProperties();
    var today = Utilities.formatDate(new Date(), "America/New_York", "yyyy-MM-dd");
    var n = props.getProperty("day") === today ? Number(props.getProperty("count")) : 0;
    if (n >= MAX_PER_DAY) return false;
    props.setProperties({ day: today, count: String(n + 1) });
    return true;
  } finally { lock.releaseLock(); }
}

function line_(v, max) { return String(v || "").replace(/[\r\n]+/g, " ").trim().slice(0, max); }

function reply_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
