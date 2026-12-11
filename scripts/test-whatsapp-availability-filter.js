const assert = require("node:assert/strict");
const fs = require("node:fs");
const source = fs.readFileSync("src/server.js", "utf8");
function section(startText, endText, label) {
  const start = source.indexOf(startText);
  const end = source.indexOf(endText, start);
  assert(start >= 0 && end > start, label + " must exist in src/server.js");
  return source.slice(start, end);
}
const helpers = [
  section("function extractIndianMobile(value) {", "\n\n// Shared canonical message hashing", "mobile helpers"),
  section("function normalizeWhatsAppMessageForDedup(value) {", "\nfunction createWhatsAppSourceMessageHash", "normalizer"),
  section("function isWhatsAppAvailableVehicleMessage(value) {", "\nfunction cleanWhatsAppPosterName", "WhatsApp classifiers"),
  section("function getIndiaDutyTimeDefaults(now = new Date(), offsetMinutes = 30) {", "\nasync function autoPublishWhatsAppInboxDuty", "WhatsApp parser")
].join("\n");
const production = new Function(helpers + "\nreturn {isWhatsAppAvailableVehicleMessage,isWhatsAppDutyRequestMessage,isWhatsAppPendingReviewMessage,parseWhatsAppDutyForAutoPublish};")();
const now = new Date("2026-12-10T12:00:00Z");

const availabilityMessages = [
  "Vehicle available Jaipur to Delhi Innova 9414212892",
  "Gadi uplabdh hai Jaipur to Delhi 9414212892",
  "Gadi khali ja rahi hai Jaipur to Delhi 9414212892",
  "गाड़ी खाली जा रही है जयपुर से दिल्ली 9414212892",
  "AVAILABLE AVAILABLE\nMandawa to Jaipur Airport\nTaxi Ertiga\nOne way drop\nToday\nTime 11:00\n9414213750",
  "Available Available\nGadi Innova Crysta\nUdaipur to Jaipur\n9 pm\nKoi Booking ho to call 9001581167",
  "Current free Ertiga in Delhi but exchange only"
];
for (const message of availabilityMessages) {
  assert.equal(production.isWhatsAppAvailableVehicleMessage(message), true, message);
  assert.equal(production.isWhatsAppDutyRequestMessage(message), false, message);
}

const validMessages = [
  "REQUIRED INNOVA CRYSTA\nPickup: Jaipur\nDrop: Delhi\nDate: 11/12/2026\nTime: 8:00 AM\nContact: 9414212892",
  "Gadi chahiye\nPickup: Jaipur\nDrop: Ajmer\nDate: 11/12/2026\nTime: 9:30 AM\nContact: 9414213267",
  "Duty uplabdh hai\nPickup: Jaipur\nDrop: Kota\nVehicle: Ertiga\nDate: 11/12/2026\nTime: 8:15 AM\nContact: 9414212892",
  "Booking booking\nPickup: Burhanpur\nDrop: Indore\nVehicle: Sedan\nDate: 11/12/2026\nTime: 10:00 AM\nContact: 9414212892"
];
for (const message of validMessages) {
  assert.equal(production.isWhatsAppDutyRequestMessage(message), true, message);
  const parsed = production.parseWhatsAppDutyForAutoPublish(message, "", now);
  assert.equal(parsed.complete, true, JSON.stringify({message,parsed}));
  assert.equal(parsed.dutyDate, "2026-12-11");
}



assert.equal(production.parseWhatsAppDutyForAutoPublish(validMessages[2], "", now).tripType, "one_way");

// Real incoming booking message: "tu" is commonly used for "to" in WhatsApp routes.
const bookingTuRoute = "Booking booking \n\nUjjain tu Indore round trip \n\nErtiga \n\nAmount 2000 \n\nTime turant \n\nMo. 7024405432";
const bookingTuNow = new Date("2026-12-11T10:58:25Z");
assert.equal(production.isWhatsAppPendingReviewMessage(bookingTuRoute), false);
assert.equal(production.isWhatsAppDutyRequestMessage(bookingTuRoute), true);
const bookingTuParsed = production.parseWhatsAppDutyForAutoPublish(bookingTuRoute, "", bookingTuNow);
assert.equal(bookingTuParsed.complete, true, JSON.stringify(bookingTuParsed));
assert.equal(bookingTuParsed.pickupCity.toLowerCase(), "ujjain");
assert.equal(bookingTuParsed.dropCity.toLowerCase(), "indore");
assert.equal(bookingTuParsed.vehicleType, "Ertiga");
assert.equal(bookingTuParsed.tripType, "round_trip");
assert.equal(bookingTuParsed.contactPhone, "7024405432");

// A complete booking must not be mistaken for an availability advert just
// because the note says the assigned driver's car is empty on that route.
const bookingWithEmptyDriverNote = "Booking Booking\nBOOKING ONE WAY\nsitamarhi To Muzaffarpur station\nCab Type : sedan\nFARE :\nTIME : 06:00Am\nDATE :12-12-2026\ncall : 8368718578\nNOTE - आवश्यकता अनुसार AC भी चलाना हैं ।\nजिस भाई का गाड़ी उस रूट में खाली जा रहा है उसी ड्राइवर भाई के लिए ये ड्यूटी है";
const bookingWithEmptyDriverNoteNow = new Date("2026-12-11T11:04:00Z");
assert.equal(production.isWhatsAppAvailableVehicleMessage(bookingWithEmptyDriverNote), false);
assert.equal(production.isWhatsAppPendingReviewMessage(bookingWithEmptyDriverNote), false);
assert.equal(production.isWhatsAppDutyRequestMessage(bookingWithEmptyDriverNote), true);
const bookingWithEmptyDriverNoteParsed = production.parseWhatsAppDutyForAutoPublish(
  bookingWithEmptyDriverNote, "", bookingWithEmptyDriverNoteNow
);
assert.equal(bookingWithEmptyDriverNoteParsed.complete, true, JSON.stringify(bookingWithEmptyDriverNoteParsed));
assert.equal(bookingWithEmptyDriverNoteParsed.pickupCity.toLowerCase(), "sitamarhi");
assert.equal(bookingWithEmptyDriverNoteParsed.dropCity.toLowerCase(), "muzaffarpur station");
assert.equal(bookingWithEmptyDriverNoteParsed.vehicleType, "Sedan");
assert.equal(bookingWithEmptyDriverNoteParsed.tripType, "one_way");
assert.equal(bookingWithEmptyDriverNoteParsed.dutyDate, "2026-12-12");
assert.equal(bookingWithEmptyDriverNoteParsed.dutyTime, "06:00");
assert.equal(bookingWithEmptyDriverNoteParsed.contactPhone, "8368718578");

// Real formats recovered from WhatsApp entries that were previously ignored.
const alternativeVehicle = "Required required\nVehicle sedan or ertica\nLucknow to delhi\nTime 4:30pm\nOne way drop\nContact 8968956199";
const alternativeVehicleParsed = production.parseWhatsAppDutyForAutoPublish(alternativeVehicle, "", new Date("2026-12-11T07:00:00Z"));
assert.equal(alternativeVehicleParsed.complete, true, JSON.stringify(alternativeVehicleParsed));
assert.equal(alternativeVehicleParsed.vehicleType, "Any Vehicle");

const hindiLabelRoute = "Required 🙏 Required \n🏠 Pickup ---- dungargarh \nKhatu shyam \nDrop ----- jaipur airport \nCab ---ertiga only \nTrip ----one way \nDate --- 12/12/2026 \nTime morning 6 am \n9610730639";
const hindiLabelParsed = production.parseWhatsAppDutyForAutoPublish(hindiLabelRoute, "", new Date("2026-12-11T07:00:00Z"));
assert.equal(hindiLabelParsed.complete, true, JSON.stringify(hindiLabelParsed));
assert.equal(hindiLabelParsed.pickupCity.toLowerCase(), "dungargarh");
assert.equal(hindiLabelParsed.dropCity.toLowerCase(), "jaipur airport");

const hindiDropTypo = "REQUIRED REQUIRED\n6:30.p.m\nInnova crysta\nJaipur se ajmer dirop Hai Koi Khali ja rahi ho to call me\n9928698163";
const hindiDropTypoParsed = production.parseWhatsAppDutyForAutoPublish(hindiDropTypo, "", new Date("2026-12-11T07:00:00Z"));
assert.equal(hindiDropTypoParsed.complete, true, JSON.stringify(hindiDropTypoParsed));
assert.equal(hindiDropTypoParsed.pickupCity.toLowerCase(), "jaipur");
assert.equal(hindiDropTypoParsed.dropCity.toLowerCase(), "ajmer");
assert.equal(hindiDropTypoParsed.dutyTime, "18:30");
const dottedMeridiem = "REQUIRED REQUIRED\n6:30.p.m\nInnova crysta\nJaipur se ajmer dirop Hai Koi Khali ja rahi ho to call me\n9928698163";
assert.equal(production.parseWhatsAppDutyForAutoPublish(dottedMeridiem, "", new Date("2026-12-11T07:00:00Z")).dutyTime, "18:30");

assert.equal(
  production.isWhatsAppPendingReviewMessage("Available available new Hyundai Aura Indore annpurna per free hai Bhopal ki booking ho to call Karen 6267223863"),
  true
);
assert.equal(production.parseWhatsAppDutyForAutoPublish("Booking booking Raipur to Puri\nKia 7 seater 3.pm", "", new Date("2026-12-11T07:00:00Z")).dutyTime, "15:00");


// A genuine duty message must never be discarded merely because one field
// cannot yet be parsed. Keep incomplete duty requests recoverable in Pending Review.
const handlerStart = source.indexOf('app.post("/api/admin/whatsapp-duties"');
const handlerEnd = source.indexOf('app.get("/api/admin/whatsapp-duties"', handlerStart);
assert(handlerStart >= 0 && handlerEnd > handlerStart, "WhatsApp intake handler must exist");
const intakeHandler = source.slice(handlerStart, handlerEnd);
assert(
  intakeHandler.includes('const initialStatus = pendingReviewMessage || isDutyRequest ? "pending" : "ignored";'),
  "Genuine but incomplete duty requests must remain in Pending Review instead of being ignored"
);
assert(
  !intakeHandler.includes("UPDATE admin_whatsapp_duties SET status='ignored',reviewed_at=now() WHERE id=$1 AND status='pending'"),
  "Auto-publish failures must not discard WhatsApp duty messages"
);
const incompleteExamples = [
  "Required required\nVehicle sedan or ertica\nLucknow to delhi\nTime 4:30pm\nOne way drop\nContact 8968956199",
  "Booking booking\nRaipur to Puri\nKia 7 seater 3.pm",
  "We need 2 ertiga wc at 3 pm from jammu to dharamsala drop plz call 9814575000\nWe need tempo traveller 12 seater at 2 pm from jammu to dharamshala drop plz call"
];
for (const message of incompleteExamples) {
  assert.equal(production.isWhatsAppPendingReviewMessage(message), false, message);
  assert.equal(production.isWhatsAppDutyRequestMessage(message), true, message);
  // A not-yet-complete genuine request is retained for Admin review, never ignored.
}
const availabilityReview = "Available Available Innova Jaipur to Delhi 9414212892";
assert.equal(production.isWhatsAppPendingReviewMessage(availabilityReview), true);
const irrelevantLink = "Join my WhatsApp group https://chat.whatsapp.com/example";
assert.equal(production.isWhatsAppPendingReviewMessage(irrelevantLink), false);
const genericSolicitation = "Koi booking ho to batana 9414212892";
assert.equal(production.isWhatsAppPendingReviewMessage(genericSolicitation), false);


// Real Hindi WhatsApp duty example: route suffix "ka drop" must not hide the city.
// The spaced mobile number is the message contact; absent schedule uses India-local defaults.
const hindiDropDemand = "सीकर से दिल्ली का ड्रॉप है अभी तुरंत सेडान गाड़ी का किसी भाई को चाहिए तो तुरंत कॉल करें 9694 302843";
const hindiDropNow = new Date("2026-12-11T07:23:01Z");
assert.equal(production.isWhatsAppPendingReviewMessage(hindiDropDemand), false);
assert.equal(production.isWhatsAppDutyRequestMessage(hindiDropDemand), true);
const hindiDropParsed = production.parseWhatsAppDutyForAutoPublish(hindiDropDemand, "", hindiDropNow);
assert.equal(hindiDropParsed.complete, true, JSON.stringify(hindiDropParsed));
assert.equal(hindiDropParsed.pickupCity, "सीकर");
assert.equal(hindiDropParsed.dropCity, "दिल्ली");
assert.equal(hindiDropParsed.vehicleType, "Sedan");
assert.equal(hindiDropParsed.tripType, "one_way");
assert.equal(hindiDropParsed.contactPhone, "9694302843");
assert.equal(hindiDropParsed.dutyDate, "2026-12-11");
assert.equal(hindiDropParsed.dutyTime, "13:23");


const missingFields = [
  "REQUIRED INNOVA CRYSTA\nDrop: Delhi\nDate: 11/12/2026\nTime: 8:00 AM\nContact: 9414212892",
  "REQUIRED INNOVA CRYSTA\nPickup: Jaipur\nDate: 11/12/2026\nTime: 8:00 AM\nContact: 9414212892",
  "REQUIRED INNOVA CRYSTA\nPickup: Jaipur\nDrop: Delhi\nDate: 11/12/2026\nTime: 8:00 AM"
];
for (const message of missingFields) {
  assert.equal(production.isWhatsAppDutyRequestMessage(message), true);
  assert.equal(production.parseWhatsAppDutyForAutoPublish(message, "", now).complete, false, message);
}
const noVehicle = "Gadi chahiye\nPickup: Jaipur\nDrop: Ajmer\nDate: 11/12/2026\nTime: 9:30 AM\nContact: 9414213267";
const noVehicleParsed = production.parseWhatsAppDutyForAutoPublish(noVehicle, "", now);
assert.equal(noVehicleParsed.complete, true);
assert.equal(noVehicleParsed.vehicleType, "Any Vehicle");

const noDateWithExplicitTime = "REQUIRED INNOVA CRYSTA\nPickup: Jaipur\nDrop: Delhi\nTime: 8:00 PM\nContact: 9414212892";
const noDateParsed = production.parseWhatsAppDutyForAutoPublish(noDateWithExplicitTime, "", now);
assert.equal(noDateParsed.complete, true);
assert.equal(noDateParsed.dutyDate, "2026-12-10");

const pastTimeWithoutDate = "REQUIRED INNOVA CRYSTA\nPickup: Jaipur\nDrop: Delhi\nTime: 7:00 AM\nContact: 9414212892";
// Received at 4:06 PM India time: today 7 AM has passed, so schedule tomorrow 7 AM.
const pastTimeWithoutDateParsed = production.parseWhatsAppDutyForAutoPublish(
  pastTimeWithoutDate, "", new Date("2026-12-11T10:36:30Z")
);
assert.equal(pastTimeWithoutDateParsed.complete, true, JSON.stringify(pastTimeWithoutDateParsed));
assert.equal(pastTimeWithoutDateParsed.dutyDate, "2026-12-12");
assert.equal(pastTimeWithoutDateParsed.dutyTime, "07:00");


const noTimeWithExplicitDate = "REQUIRED INNOVA CRYSTA\nPickup: Jaipur\nDrop: Delhi\nDate: 10/12/2026\nContact: 9414212892";
const noTimeParsed = production.parseWhatsAppDutyForAutoPublish(noTimeWithExplicitDate, "", now);
assert.equal(noTimeParsed.complete, true);
assert.equal(noTimeParsed.dutyTime, "18:00");

const urgentMissingSchedule = "URGENT GADI CHAHIYE\nPickup: Jaipur\nDrop: Delhi\nVehicle: Ertiga\nContact: 9414212892";
const urgentParsed = production.parseWhatsAppDutyForAutoPublish(urgentMissingSchedule, "", now);
// The existing India-local fallback is intentional: missing date = today,
// and missing time = 30 minutes ahead. Keep this behavior covered by regression tests.
assert.equal(urgentParsed.complete, true);
assert.equal(urgentParsed.dutyDate, "2026-12-10");
assert.equal(urgentParsed.dutyTime, "18:00");
assert.equal(urgentParsed.dutyTime, "18:00");

// Relative booking dates follow the India-local calendar date at message receipt.
function assertRelativeDutyDate(word, expected, referenceTime = now) {
  const message = "REQUIRED INNOVA CRYSTA\nPickup: Jaipur\nDrop: Delhi\nDate: " + word +
    "\nTime: 8:00 PM\nContact: 9414212892";
  const parsed = production.parseWhatsAppDutyForAutoPublish(message, "", referenceTime);
  assert.equal(parsed.complete, true, JSON.stringify({word,parsed}));
  assert.equal(parsed.dutyDate, expected, word);
}
for (const word of ["today", "aaj", "आज"]) assertRelativeDutyDate(word, "2026-12-10");
for (const word of ["tomorrow", "kal", "cal", "कल"]) assertRelativeDutyDate(word, "2026-12-11");
for (const word of ["parson", "parso", "परसों", "day after tomorrow"]) assertRelativeDutyDate(word, "2026-12-12");

// Cross-midnight Asia/Kolkata check: at 00:10 IST, today is already the new date.
const afterIndiaMidnight = new Date("2026-12-11T18:40:00Z");
assertRelativeDutyDate("today", "2026-12-12", afterIndiaMidnight);
assertRelativeDutyDate("tomorrow", "2026-12-13", afterIndiaMidnight);
assertRelativeDutyDate("parson", "2026-12-14", afterIndiaMidnight);

// An explicit numeric date always takes priority over relative words.
const explicitDateWins = "REQUIRED INNOVA CRYSTA\nPickup: Jaipur\nDrop: Delhi\nDate: 14/12/2026 (tomorrow)\nTime: 8:00 AM\nContact: 9414212892";
assert.equal(production.parseWhatsAppDutyForAutoPublish(explicitDateWins, "", now).dutyDate, "2026-12-14");


const stale = "REQUIRED INNOVA CRYSTA\nPickup: Jaipur\nDrop: Delhi\nDate: 10/12/2026\nTime: 8:00 AM\nContact: 9414212892";
assert.equal(production.parseWhatsAppDutyForAutoPublish(stale, "", now).complete, false);

const multiRoute = "REQUIRED Ertiga\nJaipur to Delhi\nAjmer to Jaipur\nDate: 11/12/2026\nTime: 8:00 AM\nContact: 9414212892";
assert.equal(production.parseWhatsAppDutyForAutoPublish(multiRoute, "", now).complete, false);

const multiVehicle = "REQUIRED Innova Crysta or Ertiga\nPickup: Jaipur\nDrop: Delhi\nDate: 11/12/2026\nTime: 8:00 AM\nContact: 9414212892";
const multiVehicleParsed = production.parseWhatsAppDutyForAutoPublish(multiVehicle, "", now);
assert.equal(multiVehicleParsed.complete, true);
assert.equal(multiVehicleParsed.vehicleType, "Any Vehicle");

const appAd = "CABZZY Booking Post Karo Driver Direct Connect Karo\nInnova Crysta\nJaipur to Delhi\nDate 11/12/2026\nTime 8:00 AM\nContact 9414212892";
assert.equal(production.parseWhatsAppDutyForAutoPublish(appAd, "", now).complete, false);

const spacedRequiredDuty = "🇷 🇪 🇶 🇺 🇮 🇷 🇪 🇩\nवनवे ड्रॉप ट्रिप\nONLY SEDAN\nरतनगढ टू चितोडगढ ड्रॉप\nPick up time - 9:00AM\nPickup Date - 12/12/2026\n9667076240\n9414086258";
assert.equal(production.isWhatsAppDutyRequestMessage(spacedRequiredDuty), true);
const spacedRequiredParsed = production.parseWhatsAppDutyForAutoPublish(spacedRequiredDuty, "", new Date("2026-12-11T08:00:00Z"));
assert.equal(spacedRequiredParsed.complete, true, JSON.stringify(spacedRequiredParsed));
assert.ok(["9667076240","9414086258"].includes(spacedRequiredParsed.contactPhone));

const supply = "Ek new model Swift Dzire permit Aaj Raat 1:00 baje Delhi airport per free ho rahi hai\nKisi bhai ke pass Delhi se Bareilly ka koi kam ho to sampark Karen 8057419981";
assert.equal(production.isWhatsAppAvailableVehicleMessage(supply), true);
assert.equal(production.parseWhatsAppDutyForAutoPublish(supply, "", now).complete, false);

assert(!source.includes("ignoredCandidates"));
assert(!source.includes("const recover = await pool.query("));
assert(source.includes("ON CONFLICT DO NOTHING"));
console.log("WhatsApp import safety regression tests passed.");
