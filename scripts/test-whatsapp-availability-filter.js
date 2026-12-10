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
  section("function getIndiaDutyTimeDefaults(now = new Date(), offsetMinutes = 30) {", "\nasync function autoPublishWhatsAppInboxDuty", "parser")
].join("\n");
const production = new Function(helpers + "\nreturn {isWhatsAppAvailableVehicleMessage,isWhatsAppDutyRequestMessage,parseWhatsAppDutyForAutoPublish};")();
const excluded = [
  "Vehicle available Jaipur to Delhi Innova 9414212892",
  "Gadi uplabdh hai Jaipur to Delhi 9414212892",
  "Gadi khali ja rahi hai Jaipur to Delhi 9414212892",
  "गाड़ी खाली जा रही है जयपुर से दिल्ली 9414212892"
];
for (const message of excluded) {
  assert.equal(production.isWhatsAppAvailableVehicleMessage(message), true, message);
  assert.equal(production.isWhatsAppDutyRequestMessage(message), false, message);
}
const completeMessages = [
  "REQUIRED INNOVA CRYSTA\nPickup: Jaipur\nDrop: Delhi\nDate: 11/12/2026\nTime: 8:00 AM\nContact: 9414212892",
  "Gadi chahiye\nPickup: Jaipur\nDrop: Ajmer\nDate: 11/12/2026\nTime: 9:30 AM\nContact: 9414212892",
  "Duty uplabdh hai\nPickup: Jaipur\nDrop: Kota\nVehicle: Ertiga\nDate: 11/12/2026\nTime: 8:15 AM\nContact: 9414212892",
  "Booking booking\nPickup: Burhanpur\nDrop: Indore\nVehicle: Sedan\nDate: 11/12/2026\nTime: 10:00 AM\nContact: 9414212892"
];
for (const message of completeMessages) {
  assert.equal(production.isWhatsAppDutyRequestMessage(message), true, message);
  const parsed = production.parseWhatsAppDutyForAutoPublish(message);
  assert.equal(parsed.complete, true, JSON.stringify({message,parsed}));
  assert.equal(parsed.dutyDate, "2026-12-11");
  assert.equal(parsed.contactPhone, "9414212892");
}
assert.equal(production.parseWhatsAppDutyForAutoPublish(completeMessages[2]).tripType, "one_way");
const missingFieldCases = [
  "REQUIRED INNOVA CRYSTA\nDrop: Delhi\nDate: 11/12/2026\nTime: 8:00 AM\nContact: 9414212892",
  "REQUIRED INNOVA CRYSTA\nPickup: Jaipur\nDate: 11/12/2026\nTime: 8:00 AM\nContact: 9414212892",
  "REQUIRED INNOVA CRYSTA\nPickup: Jaipur\nDrop: Delhi\nTime: 8:00 AM\nContact: 9414212892",
  "REQUIRED INNOVA CRYSTA\nPickup: Jaipur\nDrop: Delhi\nDate: 11/12/2026\nContact: 9414212892",
  "REQUIRED INNOVA CRYSTA\nPickup: Jaipur\nDrop: Delhi\nDate: 11/12/2026\nTime: 8:00 AM"
];
for (const message of missingFieldCases) {
  assert.equal(production.isWhatsAppDutyRequestMessage(message), true, message);
  assert.equal(production.parseWhatsAppDutyForAutoPublish(message).complete, false, message);
}
const noVehicle = "Gadi chahiye\nPickup: Jaipur\nDrop: Ajmer\nDate: 11/12/2026\nTime: 9:30 AM\nContact: 9414212892";
const noVehicleParsed = production.parseWhatsAppDutyForAutoPublish(noVehicle);
assert.equal(noVehicleParsed.complete, true);
assert.equal(noVehicleParsed.vehicleType, "Any Vehicle");
const multipleModels = "REQUIRED Innova Crysta or Ertiga\nPickup: Jaipur\nDrop: Delhi\nDate: 11/12/2026\nTime: 8:00 AM\nContact: 9414212892";
const multipleParsed = production.parseWhatsAppDutyForAutoPublish(multipleModels);
assert.equal(multipleParsed.complete, true);
assert.equal(multipleParsed.vehicleType, "Any Vehicle");
const urgentMissingSchedule = "URGENT GADI CHAHIYE\nPickup: Jaipur\nDrop: Delhi\nVehicle: Ertiga\nContact: 9414212892";
const urgentParsed = production.parseWhatsAppDutyForAutoPublish(urgentMissingSchedule);
assert.equal(urgentParsed.complete, false);
assert.equal(urgentParsed.dutyDate, "");
assert.equal(urgentParsed.dutyTime, "");
const inboxStart = source.indexOf('app.post("/api/admin/whatsapp-duties",');
const inboxEnd = source.indexOf('app.get("/api/admin/whatsapp-duties"', inboxStart);
const directStart = source.indexOf('app.post("/api/duties/import/whatsapp"');
const directEnd = source.indexOf('app.post("/api/duties"', directStart);
assert(inboxStart >= 0 && inboxEnd > inboxStart);
assert(directStart >= 0 && directEnd > directStart);
assert(!source.slice(inboxStart,inboxEnd).includes("isWhatsAppPromotionalMessage("));
assert(!source.slice(directStart,directEnd).includes("isWhatsAppPromotionalMessage("));
assert(source.includes("const recover = await pool.query("));
assert(!source.includes("!parsed.multipleBookingCandidate"));
console.log("WhatsApp import regression checks passed.");
