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

const stale = "REQUIRED INNOVA CRYSTA\nPickup: Jaipur\nDrop: Delhi\nDate: 10/12/2026\nTime: 8:00 AM\nContact: 9414212892";
assert.equal(production.parseWhatsAppDutyForAutoPublish(stale, "", now).complete, false);

const multiRoute = "REQUIRED Ertiga\nJaipur to Delhi\nAjmer to Jaipur\nDate: 11/12/2026\nTime: 8:00 AM\nContact: 9414212892";
assert.equal(production.parseWhatsAppDutyForAutoPublish(multiRoute, "", now).complete, false);

const multiVehicle = "REQUIRED Innova Crysta or Ertiga\nPickup: Jaipur\nDrop: Delhi\nDate: 11/12/2026\nTime: 8:00 AM\nContact: 9414212892";
assert.equal(production.parseWhatsAppDutyForAutoPublish(multiVehicle, "", now).complete, false);

const appAd = "CABZZY Booking Post Karo Driver Direct Connect Karo\nInnova Crysta\nJaipur to Delhi\nDate 11/12/2026\nTime 8:00 AM\nContact 9414212892";
assert.equal(production.parseWhatsAppDutyForAutoPublish(appAd, "", now).complete, false);

const supply = "Ek new model Swift Dzire permit Aaj Raat 1:00 baje Delhi airport per free ho rahi hai\nKisi bhai ke pass Delhi se Bareilly ka koi kam ho to sampark Karen 8057419981";
assert.equal(production.isWhatsAppAvailableVehicleMessage(supply), true);
assert.equal(production.parseWhatsAppDutyForAutoPublish(supply, "", now).complete, false);

assert(!source.includes("ignoredCandidates"));
assert(!source.includes("const recover = await pool.query("));
assert(source.includes("ON CONFLICT DO NOTHING"));
console.log("WhatsApp import safety regression tests passed.");
