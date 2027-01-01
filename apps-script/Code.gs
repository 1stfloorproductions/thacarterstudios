/* Guest check in: receives the form at /intake/, emails it to the studio with
   the ID photo attached, and keeps a private copy in this account's Drive.
   No keys or passwords belong in this file. The repo is public.

   Set up: paste into script.google.com, run setup() once and approve it, then
   Deploy > New deployment > Web app, Execute as: Me, Who has access: Anyone.
   Put the /exec address in ENDPOINT in intake/index.html.

   Card on file: off until a script property named STRIPE_KEY exists (Project
   Settings > Script Properties). Use a restricted key from the studio's own Stripe
   account with: Customers write, Checkout Sessions write, SetupIntents read,
   PaymentMethods read. With a practice (test) key, only a guest whose name starts
   with TEST is offered the card page, and those emails go to this account. The key goes nowhere but that property. */

var STUDIO_EMAIL = "thacarterstudios@gmail.com";
var FOLDER_NAME  = "Guest check in IDs (private)";
var KEEP_DAYS    = 30;               // Drive copies older than this go to the trash
var MAX_PER_DAY  = 60;               // stops a spammer using up the mail allowance
var MAX_BYTES    = 6 * 1024 * 1024;
var PAGE_URL     = "https://1stfloorproductions.github.io/thacarterstudios/intake/";
var STRIPE_VERSION = "2024-06-20";   // pinned so a Stripe update cannot change how this behaves

/* Run once by hand. Asks for permission, makes the folder, starts daily clean up. */
function setup() {
  getFolder_();
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === "deleteOldIds") ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger("deleteOldIds").timeBased().everyDays(1).atHour(4).create();
  Logger.log("Ready. Emails left today: " + MailApp.getRemainingDailyQuota());
  var key = stripeKey_();
  if (!key) Logger.log("Card on file: off");
  else {
    stripe_("get", "checkout/sessions?limit=1");   // stops here with an error if the key is wrong
    Logger.log("Card on file: " + (isLive_(key) ? "LIVE" : "practice, TEST guests only"));
  }
}

function doGet() { return reply_({ ok: true, service: "check in" }); }

function doPost(e) {
  try {
    var d = JSON.parse(e.postData.contents);
    if (d.website) return reply_({ ok: true });   // hidden field only bots fill in
    if (d.action === "card") return reply_(cardSaved_(String(d.session || "")));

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

    var key = stripeKey_(), askCard = !!key && (isLive_(key) || /^test\b/i.test(name));
    if (askCard) text += "\n\nCARD: the guest is being asked to save one now. You will get a second email" +
      "\nsaying \"Card saved\". If it never comes, no card is on file yet.";

    MailApp.sendEmail({
      to: askCard && !isLive_(key) ? me_() : STUDIO_EMAIL,   // practice runs stay out of the studio's inbox
      replyTo: email,
      name: "Studio website",
      subject: "Check in - " + name + " - " + date,
      body: text,
      attachments: [photo]
    });

    // The studio has it now, so a Drive problem must not tell the guest it failed.
    try { getFolder_().createFile(photo); } catch (err) { console.error(err); }
    var out = { ok: true };
    if (askCard) {
      try { out.cardUrl = cardPage_(name, email, date); } catch (err) { console.error(err); }
    }
    return reply_(out);
  } catch (err) {
    console.error(err);
    return reply_({ ok: false, error: "failed" });
  }
}

/* ---- card on file: the guest types the card on Stripe's own page, never here ---- */

function stripeKey_() { return PropertiesService.getScriptProperties().getProperty("STRIPE_KEY") || ""; }
function me_() { return Session.getEffectiveUser().getEmail(); }
function isLive_(key) { return /^(rk|sk)_live_/.test(key); }

function stripe_(method, path, fields) {
  var opt = { method: method, muteHttpExceptions: true,
    headers: { Authorization: "Bearer " + stripeKey_(), "Stripe-Version": STRIPE_VERSION } };
  if (fields) opt.payload = fields;
  var r = UrlFetchApp.fetch("https://api.stripe.com/v1/" + path, opt), o = JSON.parse(r.getContentText());
  if (r.getResponseCode() !== 200)
    throw new Error("Stripe " + r.getResponseCode() + ": " + ((o.error && (o.error.code || o.error.type)) || "error"));
  return o;
}

/* Makes the guest in Stripe and returns the address of a page that saves a card and charges nothing. */
function cardPage_(name, email, date) {
  var c = stripe_("post", "customers", { name: name, email: email, "metadata[session_date]": date });
  return stripe_("post", "checkout/sessions", {
    mode: "setup",
    customer: c.id,
    "payment_method_types[0]": "card",
    "metadata[from]": "check in",
    success_url: PAGE_URL + "?card={CHECKOUT_SESSION_ID}",
    cancel_url: PAGE_URL + "?card=back",
    "custom_text[submit][message]": "Nothing is charged today. By saving this card you allow Tha Carter Studios " +
      "to charge it only for damage, missing equipment, or time past the hours you booked."
  }).url;
}

/* The guest came back from Stripe. Ask Stripe what really happened, then tell the studio once. */
function cardSaved_(id) {
  if (!stripeKey_() || !/^cs_(test|live)_\w{10,200}$/.test(id)) return { ok: false, error: "bad card session" };
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var s = stripe_("get", "checkout/sessions/" + id + "?expand[]=customer&expand[]=setup_intent.payment_method");
    var pm = s.setup_intent && s.setup_intent.payment_method;
    if (s.mode !== "setup" || s.status !== "complete" || !s.metadata || s.metadata.from !== "check in" || !pm || !pm.card)
      return { ok: false, error: "not saved" };
    var c = s.customer, card = pm.card.brand.toUpperCase() + " ending " + pm.card.last4;
    if (c.metadata.card_session !== id) {
      // Making it the default is what lets the studio charge it from an invoice later.
      stripe_("post", "customers/" + c.id, { "invoice_settings[default_payment_method]": pm.id });
      MailApp.sendEmail({
        to: s.livemode ? STUDIO_EMAIL : me_(),
        name: "Studio website",
        subject: (s.livemode ? "" : "PRACTICE - ") + "Card saved - " + line_(c.name, 100) + " - " + line_(c.metadata.session_date, 40),
        body: line_(c.name, 100) + " saved a card: " + card + ", expires " + pm.card.exp_month + "/" + pm.card.exp_year +
          ".\n\nNothing was charged. The card is in Stripe under their name:\nhttps://dashboard.stripe.com/" +
          (s.livemode ? "" : "test/") + "customers/" + c.id
      });
      stripe_("post", "customers/" + c.id, { "metadata[card_session]": id });
    }
    return { ok: true, card: card };
  } finally { lock.releaseLock(); }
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
