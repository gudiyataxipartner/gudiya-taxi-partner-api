const assert = require("node:assert/strict");
const fs = require("node:fs");
const source = fs.readFileSync("src/server.js", "utf8");

const helperStart = source.indexOf("function extractIndianMobile(value) {");
const helperEnd = source.indexOf("\nfunction cleanWhatsAppPosterName(value) {", helperStart);
assert(helperStart >= 0 && helperEnd > helperStart, "WhatsApp parser helper section must exist");
const helpers = source.slice(helperStart, helperEnd);
const production = new Function(helpers + "\nreturn {isWhatsAppAvailableVehicleMessage,isWhatsAppDutyRequestMessage,parseWhatsAppDutyForAutoPublish,getIndiaDutyTimeDefaults};")();

const availabilityCases = [
  ["vehicle offer with a passenger request", "Khandwa se Indore ke liye Ertiga gadi mil jayegi jiski bhai sawari Ho sampark Karen tatkal 6261086773"],
  ["empty vehicle asking for bookings", "Indore se Ujjain new model Ertiga gadi Khali a rahi hai koi booking ho to turant sampark Karen 7222983054"],
  ["typo available advertisement", "Available Avilable Avilable One Way Ertiga with carrier Dhar To Indore raat 8 baje khali gadi aaye gi koi booking ho to sampark 9926778041"],
  ["empty Dzire passenger sought", "Dzire jammu se srinagar khali ja rhi hai kisi bai k pass svari ho toh please contact me 6006738168"],
  ["available vehicle asking any bookings", "AVAILABLE AVAILABLE READY ONE WAY 3 HYCROOS 1 URBANIA UDAIPUR TO AHMEDABAD ANY BOOKINGS CALL PLEASE 7976668442"],
  ["English available cab offer", "ONE-WAY CAB AVAILABLE INDORE TO BHOPAL Vehicle ERTIGA Free and available today at 6 PM. If any one-way booking is available contact 6262526152"],
  ["vehicle available despite Required keyword", "REQUIRED vehicle available Jaipur to Delhi Innova Crysta 9876543210"],
  ["Gadi uplabdh hai", "Jaipur se Delhi Ertiga gadi uplabdh hai 9876543210"],
  ["Gadi khali ja rahi", "Gadi khali ja rahi hai Jaipur se Delhi Ertiga 9876543210"],
  ["Hindi vehicle availability", "गाड़ी खाली जा रही है जयपुर से दिल्ली 9876543210"],
  ["English vehicle available", "Vehicle Available Jaipur to Delhi Innova Crysta 9414212892"],
  ["Gadi uplabdh Hindi transliteration", "Jaipur to Delhi Innova gadi uplabdh hai 9414212892"],
  ["khali ja rahi transliteration", "Innova Crysta Jaipur se Delhi khali ja rahi hai 9414212892"]
];
for (const [label,message] of availabilityCases) {
  assert.equal(production.isWhatsAppAvailableVehicleMessage(message), true, label);
  assert.equal(production.isWhatsAppDutyRequestMessage(message), false, label + " must not be treated as a duty request");
  assert.equal(production.parseWhatsAppDutyForAutoPublish(message).complete, false, label + " must never auto-publish");
}

const complete = production.parseWhatsAppDutyForAutoPublish(
  "REQUIRED\nINNOVA CRYSTA\nPickup: Ranthambore\nDrop: Delhi Airport\nDate: 04/12/2026\nTime: 7:30 AM\nContact Number: 9414212892"
);
assert.equal(complete.isDutyRequest,true);
assert.equal(complete.complete,true);
assert.equal(complete.pickupCity,"Ranthambore");
assert.equal(complete.dropCity,"Delhi Airport");
assert.equal(complete.vehicleType,"Innova Crysta");
assert.equal(complete.dutyDate,"2026-12-04");
assert.equal(complete.dutyTime,"07:30");
assert.equal(complete.contactPhone,"9414212892");

const withoutVehicle = production.parseWhatsAppDutyForAutoPublish(
  "REQUIRED\nPickup: Jaipur\nDrop: Kota\nDate: 04/12/2026\nTime: 10:00 AM\nContact: 9876543210"
);
assert.equal(withoutVehicle.complete,true,"The five mandated fields are enough; vehicle is optional");
assert.equal(withoutVehicle.vehicleType,"Not Specified");
assert.equal(withoutVehicle.tripType,"one_way");

const hindi = production.parseWhatsAppDutyForAutoPublish(
  "गाड़ी चाहिए\nPickup: Jaipur\nDrop: Delhi\nVehicle: Ertiga\nDate: 04/12/2026\nTime: 06:30pm\nMobile: 9876543210"
);
assert.equal(hindi.complete,true);
assert.equal(hindi.dutyTime,"18:30");

const dutyAvailable = production.parseWhatsAppDutyForAutoPublish(
  "Duty available Jaipur to Delhi date 04/12/2026 time 7:30 AM contact 9414212892"
);
assert.equal(dutyAvailable.isDutyRequest,true,"Duty available must not be confused with available vehicle");
assert.equal(dutyAvailable.complete,true);
assert.equal(dutyAvailable.pickupCity,"Jaipur");
assert.equal(dutyAvailable.dropCity,"Delhi");

const sikar = production.parseWhatsAppDutyForAutoPublish(
  "Sikar to Jaisalmer\nOne way\nInnova Crysta\nDate 04/12/2026\nTime 5.00am kl mrng me\nCall 9001520070"
);
assert.equal(sikar.complete,true);
assert.equal(sikar.pickupCity.toLowerCase(),"sikar");
assert.equal(sikar.dropCity.toLowerCase(),"jaisalmer");
assert.equal(sikar.dutyTime,"05:00");

const urgentNow = new Date("2026-12-03T14:45:00.000Z");
const urgent = production.parseWhatsAppDutyForAutoPublish(
  "URGENT GADI CHAHIYE\nPickup: Jaipur\nDrop: Kota\nContact: 9876543210","",urgentNow
);
assert.equal(urgent.isUrgentRequest,true);
assert.equal(urgent.complete,true);
assert.equal(urgent.dutyDate,"2026-12-03");
assert.equal(urgent.dutyTime,"20:45","Urgent missing time is +30 minutes in India-local time");

const urgentOnlyDateMissing = production.parseWhatsAppDutyForAutoPublish(
  "URGENT vehicle required\nPickup: Jaipur\nDrop: Kota\nTime: 11:00 PM\nContact: 9876543210","",urgentNow
);
assert.equal(urgentOnlyDateMissing.dutyDate,"2026-12-03");
assert.equal(urgentOnlyDateMissing.dutyTime,"23:00","Never overwrite an existing time");

const urgentOnlyTimeMissing = production.parseWhatsAppDutyForAutoPublish(
  "GADI ABHI CHAHIYE\nPickup: Jaipur\nDrop: Kota\nDate: 04/12/2026\nContact: 9876543210","",urgentNow
);
assert.equal(urgentOnlyTimeMissing.dutyDate,"2026-12-04");
assert.equal(urgentOnlyTimeMissing.dutyTime,"20:45");

const incompleteCases = [
  ["missing date", "REQUIRED INNOVA CRYSTA\nPickup: Ranthambore\nDrop: Delhi Airport\nTime: 7:30 AM\nContact: 9414212892"],
  ["missing time", "REQUIRED INNOVA CRYSTA\nPickup: Ranthambore\nDrop: Delhi Airport\nDate: 04/12/2026\nContact: 9414212892"],
  ["missing contact", "REQUIRED INNOVA CRYSTA\nPickup: Ranthambore\nDrop: Delhi Airport\nDate: 04/12/2026\nTime: 7:30 AM"],
  ["missing pickup", "REQUIRED INNOVA CRYSTA\nDrop: Delhi Airport\nDate: 04/12/2026\nTime: 7:30 AM\nContact: 9414212892"],
  ["no clear route", "VEHICLE REQUIRED Innova Crysta for 04/12/2026 at 7:30 AM Contact 9414212892"],
  ["two possible contacts", "REQUIRED INNOVA CRYSTA\nPickup: Ranthambore\nDrop: Delhi Airport\nDate: 04/12/2026\nTime: 7:30 AM\nContact: 9414212892 / 9001677060"],
  ["urgent missing pickup", "URGENT GADI CHAHIYE\nDrop: Delhi\nContact: 9001520070"]
];
for (const [label,message] of incompleteCases) {
  assert.equal(production.parseWhatsAppDutyForAutoPublish(message,"",urgentNow).complete,false,label);
}
assert.equal(production.getIndiaDutyTimeDefaults(urgentNow,30).dutyTime,"20:45");

assert(source.includes('function isWhatsAppDutyImportEnabled()'));
assert(source.indexOf('function isWhatsAppDutyImportEnabled()') < source.indexOf('const pool = new Pool'));
assert(source.includes('process.env.WHATSAPP_DUTY_IMPORT_ENABLED || "false"'));
assert(source.includes('CREATE TABLE IF NOT EXISTS admin_whatsapp_duties'));
assert(source.includes('source_message_hash TEXT NOT NULL UNIQUE'));
assert(source.includes('ON CONFLICT(source_message_hash) DO NOTHING'));
assert(source.includes('ON CONFLICT (source_identity_key) WHERE source_identity_key IS NOT NULL DO NOTHING'));
assert(source.includes('async function autoPublishWhatsAppInboxDuty(id)'));
assert(source.includes('async function autoPublishWhatsAppInboxDutyImpl(id)'));
assert(source.includes('async function processWhatsAppDutyRetries()'));
assert(source.includes('setInterval(() => { void processWhatsAppDutyRetries(); },60000)'));
assert(source.includes('status IN (\'received\',\'pending_review\',\'failed\')'));
assert(source.includes('app.post("/api/admin/whatsapp-duties", requireAdmin'));
assert(source.includes('app.get("/api/admin/whatsapp-duties", requireAdmin'));
assert(source.includes('app.post("/api/admin/whatsapp-duties/:id/publish"'));
assert(source.includes('app.post("/api/duties/import/whatsapp", requireAuth'));
assert(source.includes('if (!dutyDate)'));
assert(source.includes('if (!dutyTime)'));
assert(source.includes('async function notifyWhatsAppAdminUser(title, body, extraData = {})'));
assert(source.includes('await notifyWhatsAppAdminUser(adminNotice.title,adminNotice.body,{status:"published"})'));

const publishStart=source.indexOf('app.post("/api/admin/whatsapp-duties/:id/publish"');
const publishEnd=source.indexOf('// Distance is only accepted',publishStart);
const publishRoute=source.slice(publishStart,publishEnd);
assert(publishRoute.includes("extractIndianMobile(b.contactPhone)"));
assert(publishRoute.includes("isWhatsAppAvailableVehicleMessage(item.raw_message)"));
assert(publishRoute.includes("source_identity_key"));
assert(source.includes("((duty_date + duty_time) AT TIME ZONE 'Asia/Kolkata') <= (now() - INTERVAL '30 minutes')"));
assert(source.includes("created_at <= now() - INTERVAL '1 hour'"));
assert(source.includes("auto_booked_at=COALESCE(auto_booked_at,now())"));
console.log("WhatsApp duty import parser, safe filtering, required fields, urgent fallback, retry, deduplication and existing lifecycle checks passed.");
