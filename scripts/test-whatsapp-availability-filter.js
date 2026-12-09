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
  section("function extractIndianMobile(value) {", "\n\n// Shared canonical message hashing", "Indian mobile helpers"),
  section("function normalizeWhatsAppMessageForDedup(value) {", "\nfunction createWhatsAppSourceMessageHash", "WhatsApp normalizer"),
  section("function isWhatsAppAvailableVehicleMessage(value) {", "\nfunction cleanWhatsAppPosterName", "WhatsApp message classifiers"),
  section("function getIndiaDutyTimeDefaults(now = new Date(), offsetMinutes = 30) {", "\nfunction parseWhatsAppDutyForAutoPublish", "India-local urgent time defaults"),
  section('function parseWhatsAppDutyForAutoPublish(raw, senderPhone = "", now = new Date()) {', '\nasync function autoPublishWhatsAppInboxDuty', 'WhatsApp auto parser'),
  section('function enrichWhatsAppAdminReviewText(row) {', '\napp.get("/api/admin/whatsapp-duties"', 'Admin Pending Review response enrichment'),
].join("\n");

const production = new Function(
  helpers +
  "\nreturn {isWhatsAppAvailableVehicleMessage,isWhatsAppPromotionalMessage,isWhatsAppDutyRequestMessage,parseWhatsAppDutyForAutoPublish,enrichWhatsAppAdminReviewText,getIndiaDutyTimeDefaults,extractUniqueIndianMobiles};"
)();

const availabilityCases = [
  {
    label: "Vehicle offer #1014: Ertiga available for anyone with a passenger",
    expected: true,
    message: "Khandwa se Indore ke liye Ertiga gadi mil jayegi jiski bhai sawari Ho sampark Karen tatkal 6261086773",
  },
  {
    label: "Empty Ertiga coming in from Indore to Ujjain, booking sought",
    expected: true,
    message: "Indore se Ujjain new model Ertiga gadi Khali a rahi hai koi booking ho to turant sampark Karen 7222983054",
  },
  {
    label: "Empty car coming with a future booking request",
    expected: true,
    message: "Available Avilable Avilable One Way Ertiga with carrier Dhar To Indore raat 8 baje khali gadi aaye gi koi booking ho to sampark 9926778041",
  },
  {
    label: "Empty Dzire going to Srinagar, passenger sought",
    expected: true,
    message: "Dzire jammu se srinagar khali ja rhi hai kisi bai k pass svari ho toh please contact me 6006738168",
  },
  {
    label: "Hycross availability advert asking for bookings",
    expected: true,
    message: "AVAILABLE AVAILABLE READY ONE WAY 3 HYCROOS 1 URBANIA UDAIPUR TO AHMEDABAD ANY BOOKINGS CALL PLEASE 7976668442",
  },
  {
    label: "English free-and-available cab offer",
    expected: true,
    message: "ONE-WAY CAB AVAILABLE INDORE TO BHOPAL Vehicle ERTIGA Free and available today at 6 PM. If any one-way booking is available contact 6262526152",
  },
  {
    label: "Vehicle available is ignored even when Required also appears",
    expected: true,
    message: "REQUIRED vehicle available Jaipur to Delhi Innova Crysta 9876543210",
  },
  {
    label: "Gadi uplabdh hai is ignored",
    expected: true,
    message: "Jaipur se Delhi Ertiga gadi uplabdh hai 9876543210",
  },
  {
    label: "Gadi khali ja rahi hai is ignored",
    expected: true,
    message: "Gadi khali ja rahi hai Jaipur se Delhi Ertiga 9876543210",
  },
  {
    label: "Hindi gadi khali ja rahi hai is ignored",
    expected: true,
    message: "गाड़ी खाली जा रही है जयपुर से दिल्ली 9876543210",
  },
  {
    label: "Vehicle available phrase must be ignored",
    expected: true,
    message: "Vehicle Available Jaipur to Delhi Innova Crysta 9414212892",
  },
  {
    label: "Gadi uplabdh hai must be ignored",
    expected: true,
    message: "Jaipur to Delhi Innova gadi uplabdh hai 9414212892",
  },
  {
    label: "Gadi khali ja rahi hai must be ignored",
    expected: true,
    message: "Innova Crysta Jaipur se Delhi khali ja rahi hai 9414212892",
  },
  {
    label: "Duty available is not vehicle availability",
    expected: false,
    message: "Duty available Jaipur to Delhi date 04/12/2026 time 7:30 AM contact 9414212892",
  },
  {
    label: "Required Innova Crysta is a genuine request",
    expected: false,
    message: "REQUIRED INNOVA CRYSTA RANTHAMBORE TO DELHI AIRPORT TIME 7:30 AM CONTACT NUMBER 9414212892",
  },
  {
    label: "Need Small Car is a genuine request",
    expected: false,
    message: "Need Small Car Mohali Airport To Mandi gobindgarh 10 PM 7973407913",
  },
  {
    label: "Real Jd_tours REQUIRED Innova Crysta request must not be ignored",
    expected: false,
    message: "REQUIRED\\nJAIPUR...TO....KOTA..DROP\\nINNOVA......CRYSTA\\nTIME...SUBAH...10..BAJE\\nKOI GADI HOTO CALL ME\\n9929233805",
  },
  {
    label: "Booking Booking route request remains eligible",
    expected: false,
    message: "Booking Booking Bhilai to Raipur round trip Dzire Tatkal Contact 9244137353",
  },
  {
    label: "Booking with scheduled Mumbai to Vadodara duty remains eligible",
    expected: false,
    message: "Booking booking Mumbai to Vadodara Swift Dzire 4/12/2026 Subah 9:00 baje Kisi Ko chahie to call 7622940891",
  },
];

for (const test of availabilityCases) {
  const actual = production.isWhatsAppAvailableVehicleMessage(test.message);
  assert.equal(actual, test.expected, test.label + " (actual=" + actual + ")");
  if (actual) assert.equal(production.isWhatsAppDutyRequestMessage(test.message), false,
    test.label + " must never enter Pending Review or auto-publish");
  console.log((actual ? "IGNORED" : "DUTY-ELIGIBLE") + " — " + test.label);
}

// Advertising/marketing copy must never be interpreted as a route duty, even
// when a model, route, date, time, or contact number appears in the same text.
const promotionalMessages = [
  {
    label: "CABZZY booking-post/direct-connect promotion that caused Duty 2050",
    message: "CABZZY – Booking Post Karo, Driver Direct Connect Karo!\\nInnova Crysta\\nJaipur to Delhi\\nDate: 09/12/2026\\nTime: 11:41 AM\\nContact: 9414212892"
  },
  {
    label: "App download/install advertisement",
    message: "Download our Gudiya Taxi Partner App, install now and register today."
  },
  {
    label: "Membership offer advertisement with join CTA",
    message: "Special membership offer. Join now and refer and earn!"
  },
  {
    label: "Hindi app promotion",
    message: "हमारा ऐप डाउनलोड करें और अभी रजिस्टर करें। ड्राइवर से सीधे जुड़ें।"
  }
];
for (const test of promotionalMessages) {
  assert.equal(production.isWhatsAppPromotionalMessage(test.message), true, test.label);
  assert.equal(production.isWhatsAppDutyRequestMessage(test.message), false,
    test.label + " must be ignored, not Pending Review or auto-published");
  const parsed = production.parseWhatsAppDutyForAutoPublish(test.message, "9414212892");
  assert.equal(parsed.isPromotional, true, test.label + " must retain promotional classification");
  assert.equal(parsed.isDutyRequest, false, test.label + " must not be parsed as a duty");
  assert.equal(parsed.complete, false, test.label + " must never be complete/publishable");
  console.log("IGNORED PROMOTION — " + test.label);
}
const genuineCabDutyDoesNotMatchPromo = "PREMIUM CAB DUTY\\nVehicle: Sedan\\nPickup: Shimla\\nDrop: Jalandhar\\nReporting Time: 09:00 AM\\nDate: 10/12/2026\\nSAM: 8146483947";
assert.equal(production.isWhatsAppPromotionalMessage(genuineCabDutyDoesNotMatchPromo), false,
  "A genuine structured Premium Cab Duty must not be blocked as an advertisement");

// Ordinary group conversation must not clutter the duty Pending Review inbox.
const ordinaryGroupMessages = [
  "Good morning everyone",
  "Thank you bhai",
  "Payment received, thanks",
  "Admin please check the group",
  "Meeting kal 5 baje hai"
];
for (const message of ordinaryGroupMessages) {
  assert.equal(production.isWhatsAppDutyRequestMessage(message), false,
    "Ordinary group chat must be ignored instead of entering Pending Review: " + message);
}
assert.equal(production.isWhatsAppDutyRequestMessage("Good morning 9876543210"), false,
  "A phone number by itself must not turn ordinary chat into a duty lead");
console.log("IGNORED — ordinary group conversation and phone-only messages");

// A route with schedule/contact details is a duty candidate even when vehicle type
// is missing; it must be visible in Pending Review, never auto-published.
const routeMissingVehicle =
  "Pickup: Jaipur\nDrop: Delhi\nDate: 04/12/2026\nTime: 7:30 AM\nContact: 9414212892";
const routeMissingVehicleParsed = production.parseWhatsAppDutyForAutoPublish(routeMissingVehicle);
assert.equal(routeMissingVehicleParsed.isDutyRequest, true,
  "Structured route/date/time/contact without vehicle must be a reviewable duty candidate");
assert.equal(routeMissingVehicleParsed.complete, false,
  "A duty without vehicle type must remain in Pending Review");
assert.equal(routeMissingVehicleParsed.vehicleType, "");
console.log("PENDING REVIEW — structured duty with missing vehicle type");

const completeRequest =
  "REQUIRED\nINNOVA CRYSTA\nPickup: Ranthambore\nDrop: Delhi Airport\nDate: 04/12/2026\nTime: 7:30 AM\nContact Number: 9414212892";
const parsedComplete = production.parseWhatsAppDutyForAutoPublish(completeRequest);
assert.equal(parsedComplete.isDutyRequest, true, "Explicit REQUIRED vehicle request must be recognized");
const optionalTripRequest =
  "REQUIRED INNOVA CRYSTA\nPickup: Jaipur\nDrop: Delhi\nDate: 04/12/2026\nTime: 7:30 AM\nContact: 9414212892";
const optionalTripParsed = production.parseWhatsAppDutyForAutoPublish(optionalTripRequest);
assert.equal(optionalTripParsed.complete, true,
  "Trip Type may be omitted when Pickup, Drop, Date, Time, Vehicle and Contact are present");
assert.equal(optionalTripParsed.tripType, "one_way",
  "Trip Type omission must default to ONE WAY and must not block auto-publish");
const explicitRoundTrip = production.parseWhatsAppDutyForAutoPublish(optionalTripRequest + "\nTrip Type: Round Trip");
assert.equal(explicitRoundTrip.complete, true);
assert.equal(explicitRoundTrip.tripType, "round_trip");
const invalidExplicitTrip = production.parseWhatsAppDutyForAutoPublish(optionalTripRequest + "\nTrip Type: Multi City");
assert.equal(invalidExplicitTrip.complete, true,
  "An unsupported Trip Type must not block auto-publish");
assert.equal(invalidExplicitTrip.tripType, "one_way",
  "An unsupported or conflicting Trip Type must safely default to ONE WAY");
assert.equal(parsedComplete.complete, true, "All six required details must auto-publish");
assert.equal(parsedComplete.pickupCity, "Ranthambore");
assert.equal(parsedComplete.dropCity, "Delhi Airport");
assert.equal(parsedComplete.vehicleType, "Innova Crysta");
assert.equal(parsedComplete.dutyDate, "2026-12-04");
assert.equal(parsedComplete.dutyTime, "07:30");
assert.equal(parsedComplete.contactPhone, "9414212892");
console.log("AUTO-PUBLISH — complete REQUIRED message with pickup/drop/date/time/mobile/vehicle");

const hindiRequest =
  "गाड़ी चाहिए\nPickup: Jaipur\nDrop: Delhi\nVehicle: Ertiga\nDate: 04/12/2026\nTime: 06:30pm\nMobile: 9876543210";
assert.equal(production.parseWhatsAppDutyForAutoPublish(hindiRequest).complete, true,
  "Hindi gadi chahiye message with all details must auto-publish");
console.log("AUTO-PUBLISH — Hindi गाड़ी चाहिए message with all six details");

// The currently installed Admin APK parses message_text rather than sender_phone.
// Verify the backend adds a review-only contact hint when the message itself has
// no number, and normalizes separately labelled route fields for the old parser.
const pendingWithoutInlinePhone =
  "REQUIRED\nPickup: Jaipur\nDrop: Delhi\nVehicle: Ertiga\nDate: 05/12/2026\nTime: 10:30 AM";
const enrichedPending = production.enrichWhatsAppAdminReviewText({
  message_text: pendingWithoutInlinePhone,
  sender_phone: "9414212892"
});
assert.match(enrichedPending, /Jaipur to Delhi/i,
  "Separate Pickup/Drop fields must be normalized into a route the installed APK can parse");
assert.match(enrichedPending, /Contact Number: 9414212892/,
  "A valid sender number must be surfaced when the message has no contact number");
assert.doesNotMatch(enrichedPending, /Trip Type:/i,
  "Server response enrichment must not add a Trip Type field");
const twoPhonesMessage =
  "REQUIRED Ertiga Jaipur to Delhi 05/12/2026 10:30 AM 9414212892 9876543210";
const twoPhonesParsed = production.parseWhatsAppDutyForAutoPublish(twoPhonesMessage, "9123456789");
assert.equal(twoPhonesParsed.complete, true,
  "Multiple valid phone numbers must not prevent auto-publish");
assert.equal(twoPhonesParsed.contactPhone, "9414212892",
  "First valid mobile number in the message must be selected over later numbers and sender phone");
const twoPhonesEnriched = production.enrichWhatsAppAdminReviewText({
  message_text: twoPhonesMessage,
  sender_phone: "9123456789"
});
assert.match(twoPhonesEnriched, /9414212892/,
  "The server must retain the first valid mobile selected from a multi-number duty");
assert.doesNotMatch(twoPhonesEnriched, /9876543210|9123456789/,
  "Alternative mobile numbers must be masked in the installed APK review response");
const inlineRouteWithSchedule = production.parseWhatsAppDutyForAutoPublish(twoPhonesMessage, "9123456789");
assert.equal(inlineRouteWithSchedule.pickupCity, "Jaipur");
assert.equal(inlineRouteWithSchedule.dropCity, "Delhi",
  "Date, time and phone values must not be absorbed into the Drop city");
assert.equal(
  production.enrichWhatsAppAdminReviewText({message_text:"Good morning group",sender_phone:"9414212892"}),
  "Good morning group",
  "Ordinary chat must not receive synthetic duty details"
);
console.log("ADMIN COMPATIBILITY — normalized Pending Review route and contact hints without APK changes");

assert.ok(source.includes("await autoPublishWhatsAppInboxDuty(item.id, parsed"),
  "Opening the existing Pending Review inbox must retry complete pending duties server-side");

const requiredWithoutVehicle =
  "REQUIRED\nPickup: Jaipur\nDrop: Kota\nDate: 04/12/2026\nTime: 10:00 AM\nContact: 9876543210";
const requiredWithoutVehicleParsed = production.parseWhatsAppDutyForAutoPublish(requiredWithoutVehicle);
assert.equal(requiredWithoutVehicleParsed.isDutyRequest, true,
  "REQUIRED keyword with pickup/drop must be recognized without requiring a vehicle model");
assert.equal(requiredWithoutVehicleParsed.complete, false,
  "A duty without a concrete vehicle type must remain in Pending Review");
assert.equal(requiredWithoutVehicleParsed.vehicleType, "");
assert.equal(requiredWithoutVehicleParsed.tripType, "one_way");
console.log("PENDING REVIEW — REQUIRED message without vehicle type");

const gadiChahiye =
  "Gadi chahiye\nPickup: Jaipur\nDrop: Kota\nDate: 04/12/2026\nTime: 10:00 AM\nContact: 9876543210";
assert.equal(production.parseWhatsAppDutyForAutoPublish(gadiChahiye).complete, false,
  "Gadi chahiye without a concrete vehicle type must remain Pending Review");

const dutyUplabdh =
  "Duty uplabdh hai\nPickup: Jaipur\nDrop: Kota\nDate: 04/12/2026\nTime: 10:00 AM\nContact: 9876543210";
const dutyUplabdhParsed = production.parseWhatsAppDutyForAutoPublish(dutyUplabdh);
assert.equal(production.isWhatsAppAvailableVehicleMessage(dutyUplabdh), false,
  "Duty uplabdh hai is a duty lead, not a vehicle-available advertisement");
assert.equal(dutyUplabdhParsed.isDutyRequest, true);
assert.equal(dutyUplabdhParsed.complete, false,
  "Duty uplabdh hai without a vehicle type must remain Pending Review");
console.log("PENDING REVIEW — duty keyword recognized; vehicle type remains mandatory");

const testNow = new Date("2026-12-03T14:45:00.000Z"); // 8:15 PM India time
const urgentSlot = production.getIndiaDutyTimeDefaults(testNow, 30);
const urgentMissingDateAndTime =
  "URGENT GADI CHAHIYE\nPickup: Jaipur\nDrop: Kota\nVehicle: Ertiga\nContact: 9876543210";
const urgentMissingBoth = production.parseWhatsAppDutyForAutoPublish(
  urgentMissingDateAndTime, "", testNow
);
assert.equal(urgentMissingBoth.isUrgentRequest, true);
assert.equal(urgentMissingBoth.urgentAutoScheduled, true);
assert.equal(urgentMissingBoth.dutyDate, urgentSlot.futureDate);
assert.equal(urgentMissingBoth.dutyTime, urgentSlot.futureTime);
assert.equal(urgentMissingBoth.complete, true,
  "A genuine duty missing both Date and Time must auto-publish as urgent");

const gadiAbhiChahiye =
  "Gadi abhi chahiye\nPickup: Jaipur\nDrop: Kota\nVehicle: Ertiga\nContact: 9876543210";
const urgentAbhi = production.parseWhatsAppDutyForAutoPublish(gadiAbhiChahiye, "", testNow);
assert.equal(urgentAbhi.isUrgentRequest, true);
assert.equal(urgentAbhi.urgentAutoScheduled, true);
assert.equal(urgentAbhi.dutyDate, urgentSlot.futureDate);
assert.equal(urgentAbhi.dutyTime, urgentSlot.futureTime);
assert.equal(urgentAbhi.complete, true,
  "Gadi abhi chahiye with valid route, vehicle and mobile must auto-publish");

const urgentWithExistingTime =
  "URGENT vehicle required\nPickup: Jaipur\nDrop: Kota\nVehicle: Ertiga\nTime: 11:00 PM\nContact: 9876543210";
const urgentOnlyDateMissing = production.parseWhatsAppDutyForAutoPublish(urgentWithExistingTime, "", testNow);
assert.equal(urgentOnlyDateMissing.urgentAutoScheduled, true);
assert.equal(urgentOnlyDateMissing.dutyDate, urgentSlot.futureDate);
assert.equal(urgentOnlyDateMissing.dutyTime, urgentSlot.futureTime);
assert.equal(urgentOnlyDateMissing.complete, true,
  "When either Date or Time is missing, use one fresh urgent schedule");

const urgentWithExistingDate =
  "URGENT Gadi chahiye\nPickup: Jaipur\nDrop: Kota\nVehicle: Ertiga\nDate: 04/12/2026\nContact: 9876543210";
const urgentOnlyTimeMissing = production.parseWhatsAppDutyForAutoPublish(urgentWithExistingDate, "", testNow);
assert.equal(urgentOnlyTimeMissing.urgentAutoScheduled, true);
assert.equal(urgentOnlyTimeMissing.dutyDate, urgentSlot.futureDate);
assert.equal(urgentOnlyTimeMissing.dutyTime, urgentSlot.futureTime);
assert.equal(urgentOnlyTimeMissing.complete, true);

const urgentWithCompleteSchedule =
  "URGENT\nPickup: Jaipur\nDrop: Kota\nVehicle: Ertiga\nDate: 04/12/2026\nTime: 11:00 PM\nContact: 9876543210";
const explicitUrgentComplete = production.parseWhatsAppDutyForAutoPublish(
  urgentWithCompleteSchedule, "", testNow
);
assert.equal(explicitUrgentComplete.isUrgentRequest, true);
assert.equal(explicitUrgentComplete.urgentAutoScheduled, true,
  "An explicit URGENT marker must replace even a complete existing schedule");
assert.equal(explicitUrgentComplete.dutyDate, urgentSlot.futureDate);
assert.equal(explicitUrgentComplete.dutyTime, urgentSlot.futureTime);
assert.equal(explicitUrgentComplete.complete, true);

const turantWithCompleteSchedule =
  "TURANT GADI CHAHIYE\nPickup: Jaipur\nDrop: Delhi\nVehicle: Innova Crysta\nDate: 10/12/2026\nTime: 06:00 AM\nContact: 9414212892";
const explicitTurantComplete = production.parseWhatsAppDutyForAutoPublish(
  turantWithCompleteSchedule, "", testNow
);
assert.equal(explicitTurantComplete.isUrgentRequest, true);
assert.equal(explicitTurantComplete.urgentAutoScheduled, true,
  "A TURANT marker must schedule a complete duty 30 minutes ahead");
assert.equal(explicitTurantComplete.dutyDate, urgentSlot.futureDate);
assert.equal(explicitTurantComplete.dutyTime, urgentSlot.futureTime);
assert.equal(explicitTurantComplete.complete, true);

const nonUrgentMissingDate =
  "REQUIRED INNOVA CRYSTA\nPickup: Jaipur\nDrop: Kota\nTime: 10:00 AM\nContact: 9876543210";
const nonUrgentDateParsed = production.parseWhatsAppDutyForAutoPublish(nonUrgentMissingDate, "", testNow);
assert.equal(nonUrgentDateParsed.isUrgentRequest, true,
  "A genuine duty missing one part of its schedule is treated as urgent");
assert.equal(nonUrgentDateParsed.dutyDate, urgentSlot.futureDate);
assert.equal(nonUrgentDateParsed.dutyTime, urgentSlot.futureTime);
assert.equal(nonUrgentDateParsed.complete, true);

const nonUrgentMissingTime =
  "REQUIRED INNOVA CRYSTA\nPickup: Jaipur\nDrop: Kota\nDate: 04/12/2026\nContact: 9876543210";
const nonUrgentTimeParsed = production.parseWhatsAppDutyForAutoPublish(nonUrgentMissingTime, "", testNow);
assert.equal(nonUrgentTimeParsed.isUrgentRequest, true);
assert.equal(nonUrgentTimeParsed.dutyDate, urgentSlot.futureDate);
assert.equal(nonUrgentTimeParsed.dutyTime, urgentSlot.futureTime);
assert.equal(nonUrgentTimeParsed.complete, true);

const urgentVehicleAvailable =
  "URGENT Vehicle Available Innova from Jaipur to Delhi 9876543210";
assert.equal(production.isWhatsAppAvailableVehicleMessage(urgentVehicleAvailable), true);
assert.equal(production.parseWhatsAppDutyForAutoPublish(urgentVehicleAvailable, "", testNow).complete, false,
  "Vehicle availability must be ignored even if urgent words are present");
console.log("URGENT AUTO-PUBLISH — same-day date and India-local now+30 minutes; normal missing fields stay pending");


const premiumCabDutyMessage =
  "🚖✨ GURU JI TRAVELS ✨🚖\n💎 PREMIUM CAB DUTY 💎\nVehicle: Sedan\nPickup: Shimla\nDrop: Jalandhar\nReporting Time: 09:00 AM\nSAM: 8146483947";
assert.equal(production.isWhatsAppDutyRequestMessage(premiumCabDutyMessage), true,
  "Structured PREMIUM CAB DUTY with vehicle, pickup, drop, time and one contact must be reviewable");
const premiumCabDutyParsed = production.parseWhatsAppDutyForAutoPublish(premiumCabDutyMessage);
assert.equal(premiumCabDutyParsed.isDutyRequest, true,
  "Structured PREMIUM CAB DUTY must be classified as a duty request");
assert.equal(premiumCabDutyParsed.complete, true,
  "Structured PREMIUM CAB DUTY with route, vehicle, time and contact must auto-publish using urgent schedule when Date is absent");
assert.equal(premiumCabDutyParsed.urgentAutoScheduled, true);
console.log("AUTO-PUBLISH — structured PREMIUM CAB DUTY with missing Date uses urgent schedule");

const sikarJaisalmerMessage =
  "Sikar to Jaisalmer\nOne way\nInnova Crysta\nTime 5.00am kl mrng me\nCall 9001520070";
assert.equal(production.isWhatsAppDutyRequestMessage(sikarJaisalmerMessage), true,
  "A clear route + one-way + vehicle + time + one contact must be recognized without REQUIRED wording");
const sikarJaisalmerParsed = production.parseWhatsAppDutyForAutoPublish(sikarJaisalmerMessage);
assert.equal(sikarJaisalmerParsed.isDutyRequest, true);
assert.equal(sikarJaisalmerParsed.complete, true,
  "Sikar to Jaisalmer with a missing date must auto-publish as an urgent duty");
assert.equal(sikarJaisalmerParsed.urgentAutoScheduled, true);
console.log("AUTO-PUBLISH — Sikar to Jaisalmer missing-date duty is urgent");

const sikarJaisalmerCompleteMessage =
  "Sikar to Jaisalmer\nOne way\nInnova Crysta\nDate 04/12/2026\nTime 5.00am kl mrng me\nCall 9001520070";
const sikarJaisalmerCompleteParsed = production.parseWhatsAppDutyForAutoPublish(sikarJaisalmerCompleteMessage);
assert.equal(sikarJaisalmerCompleteParsed.isDutyRequest, true,
  "The complete Sikar-Jaisalmer message must be recognized without a REQUIRED keyword");
assert.equal(sikarJaisalmerCompleteParsed.complete, true,
  "The complete Sikar-Jaisalmer message with Date must be eligible for auto-publish");
assert.equal(sikarJaisalmerCompleteParsed.pickupCity.toLowerCase(), "sikar");
assert.equal(sikarJaisalmerCompleteParsed.dropCity.toLowerCase(), "jaisalmer");
assert.equal(sikarJaisalmerCompleteParsed.vehicleType, "Innova Crysta");
assert.equal(sikarJaisalmerCompleteParsed.tripType, "one_way");
assert.equal(sikarJaisalmerCompleteParsed.dutyDate, "2026-12-04");
assert.equal(sikarJaisalmerCompleteParsed.dutyTime, "05:00");
assert.equal(sikarJaisalmerCompleteParsed.contactPhone, "9001520070");
console.log("AUTO-PUBLISH ELIGIBLE — complete Sikar to Jaisalmer structured duty");


const noVehicleTypeRequest =
  "REQUIRED\nPickup: Jaipur\nDrop: Delhi\nDate: 04/12/2026\nTime: 7:30 AM\nContact: 9414212892";
const noVehicleTypeParsed = production.parseWhatsAppDutyForAutoPublish(noVehicleTypeRequest);
assert.equal(noVehicleTypeParsed.complete, false,
  "Vehicle type is mandatory; a missing vehicle must remain Pending Review");
assert.equal(noVehicleTypeParsed.vehicleType, "");
assert.equal(noVehicleTypeParsed.tripType, "one_way");
console.log("PENDING REVIEW — missing vehicle type; Trip Type remains optional");

const gadiChahiyeRequest =
  "Gadi chahie\nPickup: Jaipur\nDrop: Delhi\nDate: 04/12/2026\nTime: 8:00 AM\nContact: 9414212892";
assert.equal(production.parseWhatsAppDutyForAutoPublish(gadiChahiyeRequest).complete, false,
  "Gadi chahie without a vehicle type must remain Pending Review");
console.log("AUTO-PUBLISH — Gadi chahie keyword recognized");

const dutyAvailableRequest =
  "Duty uplabdh hai\nPickup: Jaipur\nDrop: Delhi\nVehicle: Ertiga\nDate: 04/12/2026\nTime: 8:15 AM\nContact: 9414212892";
assert.equal(production.isWhatsAppDutyRequestMessage(dutyAvailableRequest), true,
  "Duty uplabdh hai must be recognized as a duty keyword");
assert.equal(production.parseWhatsAppDutyForAutoPublish(dutyAvailableRequest).complete, true,
  "Duty uplabdh hai with mandatory details and no Trip Type must auto-publish");
console.log("AUTO-PUBLISH — Duty uplabdh hai keyword recognized");

const urgentNow = new Date("2026-12-03T15:00:00.000Z"); // 20:30 Asia/Kolkata
const urgentNowSlot = production.getIndiaDutyTimeDefaults(urgentNow, 30);
const urgentBothMissing =
  "URGENT GADI CHAHIYE\nJaipur to Delhi\nVehicle: Ertiga\nContact 9414212892";
const urgentBothParsed = production.parseWhatsAppDutyForAutoPublish(urgentBothMissing, "", urgentNow);
assert.equal(urgentBothParsed.isUrgentRequest, true);
assert.equal(urgentBothParsed.complete, true);
assert.equal(urgentBothParsed.dutyDate, urgentNowSlot.futureDate);
assert.equal(urgentBothParsed.dutyTime, urgentNowSlot.futureTime);
console.log("AUTO-PUBLISH — urgent duty without Date and Time");

const urgentDateOnlyMissing =
  "GADI ABHI CHAHIYE\nJaipur to Delhi\nVehicle: Ertiga\nTime 9:30 PM\nCall 9001520070";
const urgentDateParsed = production.parseWhatsAppDutyForAutoPublish(urgentDateOnlyMissing, "", urgentNow);
assert.equal(urgentDateParsed.complete, true);
assert.equal(urgentDateParsed.dutyDate, urgentNowSlot.futureDate);
assert.equal(urgentDateParsed.dutyTime, urgentNowSlot.futureTime);
console.log("AUTO-PUBLISH — urgent duty without Date");

const urgentTimeOnlyMissing =
  "URGENT GADI CHAHIYE\nJaipur to Delhi\nVehicle: Ertiga\nDate 04/12/2026\nCall 9001520070";
const urgentTimeParsed = production.parseWhatsAppDutyForAutoPublish(urgentTimeOnlyMissing, "", urgentNow);
assert.equal(urgentTimeParsed.complete, true);
assert.equal(urgentTimeParsed.dutyDate, urgentNowSlot.futureDate);
assert.equal(urgentTimeParsed.dutyTime, urgentNowSlot.futureTime);
console.log("AUTO-PUBLISH — urgent duty without Time");

const urgentStillMissingPickup =
  "URGENT GADI CHAHIYE\nDrop: Delhi\nCall 9001520070";
assert.equal(production.parseWhatsAppDutyForAutoPublish(urgentStillMissingPickup, "", urgentNow).complete, false,
  "Urgent exception must not invent Pickup, Drop or Contact");
console.log("PENDING REVIEW — urgent exception does not invent Pickup/Drop/Contact");

const manualPublishStart = source.indexOf('app.post("/api/admin/whatsapp-duties/:id/publish"');
const manualPublishEnd = source.indexOf("// Distance is only accepted", manualPublishStart);
assert(manualPublishStart >= 0 && manualPublishEnd > manualPublishStart,
  "Manual WhatsApp publish API route must exist");
const manualPublishRoute = source.slice(manualPublishStart, manualPublishEnd);
assert(!manualPublishRoute.includes("isWhatsAppDutyRequestMessage("),
  "Manual reviewed duties must not be blocked by the WhatsApp keyword classifier");
assert(manualPublishRoute.includes("isWhatsAppAvailableVehicleMessage("),
  "Manual reviewed duties must still block availability-only vehicle advertisements");
assert(manualPublishRoute.includes("isWhatsAppPromotionalMessage("),
  "Manual reviewed duties must reject promotional source messages even when an Admin supplies route fields");
assert(manualPublishRoute.includes("if (!pickup || !drop || !vehicle"),
  "Manual reviewed duties must still require Pickup, Drop and Vehicle");
assert(manualPublishRoute.includes('const requestedTripType = String(b.tripType || "").trim()') &&
       manualPublishRoute.includes('? requestedTripType : "one_way"'),
  "Manual reviewed duties must accept blank Trip Type and default to ONE WAY");
assert(manualPublishRoute.includes('if (!dutyTime)') && manualPublishRoute.includes('if (!dutyDate)'),
  "Manual reviewed duties must still require Date and Time");
assert(manualPublishRoute.includes("extractIndianMobile(b.contactPhone)"),
  "Manual reviewed duties must accept the contact number entered in Admin");
console.log("MANUAL PUBLISH — no keyword gate; all required fields and availability guard remain");

const pauseHelperStart=source.indexOf("function isWhatsAppDutyImportEnabled()");
const pauseHelperEnd=source.indexOf("const pool = new Pool",pauseHelperStart);
assert(pauseHelperStart>=0&&pauseHelperEnd>pauseHelperStart,
  "WhatsApp import pause feature flag must exist before API routes");
const pauseHelper=source.slice(pauseHelperStart,pauseHelperEnd);
assert(pauseHelper.includes("WHATSAPP_DUTY_IMPORT_ENABLED")&&pauseHelper.includes('"false"'),
  "WhatsApp import pause must be controlled by the server environment flag");

const adminInboxStart=source.indexOf('app.post("/api/admin/whatsapp-duties",');
const adminInboxEnd=source.indexOf('app.get("/api/admin/whatsapp-duties"',adminInboxStart);
assert(adminInboxStart>=0&&adminInboxEnd>adminInboxStart,"Admin WhatsApp inbox route must exist");
const adminInboxRoute=source.slice(adminInboxStart,adminInboxEnd);
assert(adminInboxRoute.includes("if (!isWhatsAppDutyImportEnabled())"),
  "Admin notification import must stop when the pause flag is off");
assert(adminInboxRoute.indexOf("if (!isWhatsAppDutyImportEnabled())")<adminInboxRoute.indexOf("INSERT INTO admin_whatsapp_duties"),
  "Paused notifications must be discarded before they are written to the inbox");
assert(adminInboxRoute.includes("isWhatsAppPromotionalMessage(message)"),
  "Promotional WhatsApp messages must be stored as ignored, never as pending duty candidates");
assert(adminInboxRoute.includes("duplicate: true")&&adminInboxRoute.includes("paused: true"),
  "Paused notifications must be acknowledged quietly so the installed Admin APK does not retry or show HTTP errors");

assert(manualPublishRoute.includes("if (!isWhatsAppDutyImportEnabled())"),
  "Manual publish API must be disabled while WhatsApp duty import is paused");

const directImportStart=source.indexOf('app.post("/api/duties/import/whatsapp"');
const directImportEnd=source.indexOf('app.post("/api/duties"',directImportStart);
assert(directImportStart>=0&&directImportEnd>directImportStart,"Direct WhatsApp duty import route must exist");
const directImportRoute=source.slice(directImportStart,directImportEnd);
assert(directImportRoute.includes("if (!isWhatsAppDutyImportEnabled())"),
  "Direct WhatsApp import API must also be disabled while paused");
assert(directImportRoute.includes("isWhatsAppPromotionalMessage(message)"),
  "Direct WhatsApp import must discard promotional messages before duty parsing");
console.log("WHATSAPP IMPORT PAUSE — Admin inbox, auto-publish, manual publish and direct import are blocked");





const jdToursRequest =
  "REQUIRED\\nJAIPUR...TO....KOTA..DROP\\nINNOVA......CRYSTA\\nTIME...SUBAH...10..BAJE\\nKOI GADI HOTO CALL ME\\n9929233805";
assert.equal(production.isWhatsAppDutyRequestMessage(jdToursRequest), true,
  "REQUIRED header and Innova Crysta must be classified as a genuine duty request");
const jdToursParsed = production.parseWhatsAppDutyForAutoPublish(jdToursRequest);
assert.equal(jdToursParsed.complete, true,
  "A genuine Jd_tours duty without a complete schedule must auto-publish as urgent");
assert.equal(jdToursParsed.pickupCity, "JAIPUR",
  "Escaped notification line breaks must not become part of the pickup city");
assert.equal(jdToursParsed.dropCity, "KOTA");
assert.equal(jdToursParsed.vehicleType, "Innova Crysta",
  "Dotted Innova Crysta spelling must normalize to one vehicle type");
assert.equal(jdToursParsed.urgentAutoScheduled, true);
console.log("AUTO-PUBLISH — Jd_tours REQUIRED duty without date uses urgent schedule");


const abbreviatedSadanRequest =
  "Req req req sadan Agra to Delhi drop time morning 7 am mobile no 9414212892";
assert.equal(production.isWhatsAppDutyRequestMessage(abbreviatedSadanRequest), true,
  "Abbreviated Req + Sadan wording must be recognized as a genuine vehicle request");
const parsedAbbreviatedSadan = production.parseWhatsAppDutyForAutoPublish(abbreviatedSadanRequest);
assert.equal(parsedAbbreviatedSadan.isDutyRequest, true);
assert.equal(parsedAbbreviatedSadan.complete, true,
  "A recognized abbreviated duty with missing date must be auto-published as urgent");
assert.equal(parsedAbbreviatedSadan.urgentAutoScheduled, true);
console.log("AUTO-PUBLISH — abbreviated Req + Sadan request with missing date");


const missingDateRequest =
  "REQUIRED INNOVA CRYSTA\nPickup: Ranthambore\nDrop: Delhi Airport\nTime: 7:30 AM\nContact: 9414212892";
const parsedMissingDate = production.parseWhatsAppDutyForAutoPublish(missingDateRequest);
assert.equal(parsedMissingDate.complete, true,
  "A missing date must be converted into an urgent auto-publish schedule");
const actualUrgentSlot = production.getIndiaDutyTimeDefaults(new Date(), 30);
assert.equal(parsedMissingDate.dutyDate, actualUrgentSlot.futureDate);
assert.equal(parsedMissingDate.dutyTime, actualUrgentSlot.futureTime);
assert.equal(parsedMissingDate.urgentAutoScheduled, true);
console.log("AUTO-PUBLISH — missing date is assigned a fresh urgent India-time schedule");

const incompleteCases = [
  {
    label: "Missing both date and time is auto-published as urgent",
    expected: true,
    requiresUrgent: true,
    message: "REQUIRED INNOVA CRYSTA\nPickup: Ranthambore\nDrop: Delhi Airport\nContact: 9414212892",
  },
  {
    label: "Missing time is auto-published as urgent",
    expected: true,
    requiresUrgent: true,
    message: "REQUIRED INNOVA CRYSTA\nPickup: Ranthambore\nDrop: Delhi Airport\nDate: 04/12/2026\nContact: 9414212892",
  },
  {
    label: "Missing mobile remains Pending Review",
    expected: false,
    message: "REQUIRED INNOVA CRYSTA\nPickup: Ranthambore\nDrop: Delhi Airport\nDate: 04/12/2026\nTime: 7:30 AM",
  },
  {
    label: "Missing pickup remains Pending Review",
    expected: false,
    message: "REQUIRED INNOVA CRYSTA\nDrop: Delhi Airport\nDate: 04/12/2026\nTime: 7:30 AM\nContact: 9414212892",
  },
  {
    label: "Unclear pickup/drop remains Pending Review",
    expected: false,
    message: "VEHICLE REQUIRED Innova Crysta for 04/12/2026 at 7:30 AM Contact 9414212892",
  },
  {
    label: "Unrelated message without duty markers remains ignored",
    expected: false,
    message: "Good evening team, meeting at Jaipur tomorrow at 9 AM.",
  },
  {
    label: "Multiple valid contact mobiles use the first number",
    expected: true,
    message: "REQUIRED INNOVA CRYSTA\nPickup: Ranthambore\nDrop: Delhi Airport\nDate: 04/12/2026\nTime: 7:30 AM\nContact: 9414212892 / 9001677060",
    contact: "9414212892",
  },
  {
    label: "Available vehicle remains blocked, not auto-published",
    expected: false,
    message: "Ertiga is available from Jaipur to Delhi, call 9414212892. Need any booking.",
  },
];

for (const test of incompleteCases) {
  const parsed = production.parseWhatsAppDutyForAutoPublish(test.message);
  assert.equal(parsed.complete, test.expected, test.label);
  if (test.contact) assert.equal(parsed.contactPhone, test.contact, "Multiple numbers must select the first valid contact");
  if (test.requiresUrgent) {
    assert.equal(parsed.urgentAutoScheduled, true, test.label + " must use urgent auto-scheduling");
    assert.equal(parsed.isUrgentRequest, true, test.label + " must be marked urgent");
  }
  console.log((test.expected ? "AUTO-PUBLISH" : "PENDING/IGNORED") + " — " + test.label);
}

const arrowRouteDuty =
  "URGENT INNOVA CRYSTA REQUIRED\nJaipur ➡ Delhi\nTime: 7 PM\nContact: 9876543210";
assert.equal(production.isWhatsAppDutyRequestMessage(arrowRouteDuty), true,
  "Arrow-separated route duty messages must enter Pending Review");
assert.equal(production.parseWhatsAppDutyForAutoPublish(arrowRouteDuty).complete, true,
  "Arrow-separated route with urgent schedule must be auto-publishable");

const hyphenRouteDuty =
  "Innova Crysta required Jaipur - Delhi 7 PM 9876543210";
assert.equal(production.isWhatsAppDutyRequestMessage(hyphenRouteDuty), true,
  "Hyphen-separated route duty messages must be retained");
assert.equal(production.parseWhatsAppDutyForAutoPublish(hyphenRouteDuty).complete, true,
  "Hyphen-separated route with missing date must use urgent schedule");

const labelledRouteWithoutColons =
  "Vehicle required: Ertiga\nPickup Jaipur\nDrop Delhi\nDate 06/12/2026\nTime 8:30 AM\nContact 9876543210";
assert.equal(production.isWhatsAppDutyRequestMessage(labelledRouteWithoutColons), true,
  "Vehicle duty with pickup/drop labels must be retained");
assert.equal(production.parseWhatsAppDutyForAutoPublish(labelledRouteWithoutColons).complete, true,
  "Pickup/drop label duty must be publishable");

// The existing expiry policy is intentionally unchanged.
assert(source.includes("((duty_date + duty_time) AT TIME ZONE 'Asia/Kolkata') <= (now() - INTERVAL '30 minutes')"),
  "Scheduled duty expiry must remain pickup date/time + 30 minutes");
assert(source.includes("created_at <= now() - INTERVAL '1 hour'"),
  "Unscheduled published duties must retain the one-hour auto-book rule");
assert(source.includes("auto_booked_at=COALESCE(auto_booked_at,now())"),
  "Auto-book timestamp must remain idempotent");
assert(source.includes('INSERT INTO admin_notifications(title,body,kind)'),
  "WhatsApp events must create Admin notifications");
assert(source.includes('"नई WhatsApp ड्यूटी"'),
  "Published duties must retain driver push notifications");
assert(source.includes("async function notifyWhatsAppAdminUser(title, body, extraData = {})"),
  "WhatsApp events must have an Admin-device push notification path");
assert(source.includes("await notifyWhatsAppAdminUser(title, body, extraData)"),
  "Admin notifications must trigger the configured Admin user's push");
const publishStart = source.indexOf('app.post("/api/admin/whatsapp-duties/:id/publish"');
const publishEnd = source.indexOf('\n\n// Distance is only accepted', publishStart);
assert(publishStart >= 0 && publishEnd > publishStart, "Admin WhatsApp publish endpoint must exist");
const publishRoute = source.slice(publishStart, publishEnd);
assert(publishRoute.includes("if (!dutyDate)"),
  "Manual publishing must reject a missing date");
assert(publishRoute.includes("if (!dutyTime)"),
  "Manual publishing must keep time mandatory so incomplete records stay Pending Review");

const directStart = source.indexOf('app.post("/api/duties/import/whatsapp"');
const directEnd = source.indexOf('\n\napp.post("/api/duties"', directStart);
assert(directStart >= 0 && directEnd > directStart, "Direct WhatsApp import route must exist");
const directRoute = source.slice(directStart, directEnd);
assert(directRoute.includes("const parsed = parseWhatsAppDutyForAutoPublish(message, senderPhone)"),
  "Direct WhatsApp imports must use the same strict parser");
assert(directRoute.includes("if (!parsed.complete)"),
  "Incomplete direct imports must not publish");
assert(directRoute.includes("pendingReview: true"),
  "Incomplete direct imports must enter Pending Review");
assert(directRoute.includes("recordWhatsAppAdminNotification("),
  "Direct WhatsApp imports must notify Admin for pending and published messages");

assert(source.includes("const sourceScheduleIncomplete = !parsed.dutyDate || !parsed.dutyTime"),
  "A missing Date or Time must invoke the urgent schedule fallback");
assert(source.includes("const urgentSlot = getIndiaDutyTimeDefaults(now, 30)"),
  "Urgent fallback must use India-local current time plus 30 minutes");
assert(source.includes("contactPhone: messagePhones[0] || extractIndianMobile(senderPhone) ||"),
  "Multiple contact numbers must select the first unique valid number");
console.log("Expiry, Admin notification, direct-import and driver-push guards verified.");
console.log("WhatsApp import: multi-number, urgent schedule and optional Trip Type checks passed.");
