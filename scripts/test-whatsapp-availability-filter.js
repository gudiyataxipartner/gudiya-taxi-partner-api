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
  "\nreturn {isWhatsAppAvailableVehicleMessage,isWhatsAppPromotionalMessage,isWhatsAppDutyRequestMessage,isWhatsAppDriverRecruitmentMessage,isWhatsAppSupplyOfferMessage,isWhatsAppNonPassengerMessage,isExplicitWhatsAppPassengerDemand,parseWhatsAppDutyForAutoPublish,enrichWhatsAppAdminReviewText,getIndiaDutyTimeDefaults,extractUniqueIndianMobiles};"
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

// Regression cases from the false bookings 2480, 2483, 2489 and 2504.
// All must be excluded before any manual/automatic publish path.
const falseBookingMessages = [
  {
    label: "Driver recruitment with salary/licence requirements (former #2483)",
    message: "ड्राइवर की आवश्यकता है. जयपुर-दिल्ली रूट. Ertiga/Sedan. कमर्शियल लाइसेंस, अनुभवी, फिक्स सैलरी + ट्रिप भत्ता और रहने की सुविधा. संपर्क 9828867999"
  },
  {
    label: "Vehicle/service availability and extra-drop promotion (former #2489)",
    message: "Urbania Going to MT Mumbai pick up 10/12/2026 Tomorrow Evening 05:00pm. Please call any extra drop. Crysta With Career, Kia Carens, Tempo Traveller. Available in Pune Local & Outstation & Pune & Mumbai Drop Pick Up Extra booking call. 8888851448"
  },
  {
    label: "Conditional offer to provide a drop rather than a passenger request (former #2504)",
    message: "Dobhi barhi हजारीबाग से रांची का droping हो तो मुझे दे सकते हैं ABUA TOUR AND TRAVLES 7004793657 xl6"
  },
  {
    label: "Fare offer for drivers returning empty (former #2480)",
    message: "Booking Booking Patna Local Vehicle sedan Date 10-12-2026 Time 10 AM Rate 1500+10 k Average fuel REFERENCE REQUIRED यह भाड़ा वैसे ड्राइवर भाइयों के लिए है जो वापसी में खाली जा रहे है या उधर से उनके पास बुकिंग हो। 9102029693"
  }
];
for (const test of falseBookingMessages) {
  assert.equal(production.isWhatsAppNonPassengerMessage(test.message), true, test.label);
  assert.equal(production.isWhatsAppDutyRequestMessage(test.message), false,
    test.label + " must not enter pending/auto-publish as a passenger request");
  const parsed = production.parseWhatsAppDutyForAutoPublish(test.message);
  assert.equal(parsed.complete, false, test.label + " must never auto-publish");
}
assert.equal(production.isExplicitWhatsAppPassengerDemand(
  "REQUIRED INNOVA CRYSTA\nPickup: Jaipur\nDrop: Delhi\nDate: 10/12/2026\nTime: 8:00 AM\nContact: 9414212892"
), true, "A clear REQUIRED vehicle request must remain eligible");
console.log("FALSE BOOKING REGRESSION — all four previously misclassified source-message patterns are blocked");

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

const testNow = new Date("2026-12-03T14:45:00.000Z");
const urgentMissingDateAndTime =
  "URGENT GADI CHAHIYE\nPickup: Jaipur\nDrop: Kota\nVehicle: Ertiga\nContact: 9876543210";
const urgentMissingBoth = production.parseWhatsAppDutyForAutoPublish(urgentMissingDateAndTime, "", testNow);
assert.equal(urgentMissingBoth.isDutyRequest, true);
assert.equal(urgentMissingBoth.isPassengerDemand, true);
assert.equal(urgentMissingBoth.isUrgentRequest, true);
assert.equal(urgentMissingBoth.urgentAutoScheduled, false);
assert.equal(urgentMissingBoth.dutyDate, "");
assert.equal(urgentMissingBoth.dutyTime, "");
assert.equal(urgentMissingBoth.complete, false,
  "Urgent request without explicit Date and Time must stay Pending Review");

const urgentWithOnlyTime =
  "URGENT vehicle required\nPickup: Jaipur\nDrop: Kota\nVehicle: Ertiga\nTime: 11:00 PM\nContact: 9876543210";
const urgentMissingDate = production.parseWhatsAppDutyForAutoPublish(urgentWithOnlyTime, "", testNow);
assert.equal(urgentMissingDate.isPassengerDemand, true);
assert.equal(urgentMissingDate.complete, false);
assert.equal(urgentMissingDate.dutyDate, "");
assert.equal(urgentMissingDate.dutyTime, "23:00");

const urgentWithOnlyDate =
  "URGENT Gadi chahiye\nPickup: Jaipur\nDrop: Kota\nVehicle: Ertiga\nDate: 04/12/2026\nContact: 9876543210";
const urgentMissingTime = production.parseWhatsAppDutyForAutoPublish(urgentWithOnlyDate, "", testNow);
assert.equal(urgentMissingTime.isPassengerDemand, true);
assert.equal(urgentMissingTime.complete, false);
assert.equal(urgentMissingTime.dutyDate, "2026-12-04");
assert.equal(urgentMissingTime.dutyTime, "");

const explicitUrgentComplete = production.parseWhatsAppDutyForAutoPublish(
  "URGENT vehicle required\nPickup: Jaipur\nDrop: Kota\nVehicle: Ertiga\nDate: 04/12/2026\nTime: 11:00 PM\nContact: 9876543210",
  "", testNow
);
assert.equal(explicitUrgentComplete.isPassengerDemand, true);
assert.equal(explicitUrgentComplete.isUrgentRequest, true);
assert.equal(explicitUrgentComplete.urgentAutoScheduled, false,
  "An explicit schedule must never be overwritten with a fabricated time");
assert.equal(explicitUrgentComplete.dutyDate, "2026-12-04");
assert.equal(explicitUrgentComplete.dutyTime, "23:00");
assert.equal(explicitUrgentComplete.complete, true);

const nonUrgentMissingDate =
  "REQUIRED INNOVA CRYSTA\nPickup: Jaipur\nDrop: Kota\nTime: 10:00 AM\nContact: 9876543210";
const nonUrgentDateParsed = production.parseWhatsAppDutyForAutoPublish(nonUrgentMissingDate, "", testNow);
assert.equal(nonUrgentDateParsed.complete, false);
assert.equal(nonUrgentDateParsed.dutyDate, "");
assert.equal(nonUrgentDateParsed.dutyTime, "10:00");

const nonUrgentMissingTime =
  "REQUIRED INNOVA CRYSTA\nPickup: Jaipur\nDrop: Kota\nDate: 04/12/2026\nContact: 9876543210";
const nonUrgentTimeParsed = production.parseWhatsAppDutyForAutoPublish(nonUrgentMissingTime, "", testNow);
assert.equal(nonUrgentTimeParsed.complete, false);
assert.equal(nonUrgentTimeParsed.dutyDate, "2026-12-04");
assert.equal(nonUrgentTimeParsed.dutyTime, "");

const urgentVehicleAvailable =
  "URGENT Vehicle Available Innova from Jaipur to Delhi 9876543210";
assert.equal(production.isWhatsAppAvailableVehicleMessage(urgentVehicleAvailable), true);
assert.equal(production.parseWhatsAppDutyForAutoPublish(urgentVehicleAvailable, "", testNow).complete, false,
  "Vehicle availability must be ignored even if urgent words are present");
console.log("FAIL-CLOSED SCHEDULE — urgent requests missing Date or Time remain Pending Review; no synthetic schedule");
 
const premiumCabDutyMessage =
  "🚖✨ GURU JI TRAVELS ✨🚖\n💎 PREMIUM CAB DUTY 💎\nVehicle: Sedan\nPickup: Shimla\nDrop: Jalandhar\nReporting Time: 09:00 AM\nSAM: 8146483947";
assert.equal(production.isWhatsAppDutyRequestMessage(premiumCabDutyMessage), true,
  "Structured PREMIUM CAB DUTY must be retained for Admin review");
const premiumCabDutyParsed = production.parseWhatsAppDutyForAutoPublish(premiumCabDutyMessage);
assert.equal(premiumCabDutyParsed.isDutyRequest, true);
assert.equal(premiumCabDutyParsed.isPassengerDemand, false);
assert.equal(premiumCabDutyParsed.complete, false,
  "A generic duty title without an explicit passenger/vehicle requirement or date must not auto-publish");
console.log("PENDING REVIEW — structured duty without explicit passenger-demand wording");

const sikarJaisalmerMessage =
  "Sikar to Jaisalmer\nOne way\nInnova Crysta\nTime 5.00am kl mrng me\nCall 9001520070";
assert.equal(production.isWhatsAppDutyRequestMessage(sikarJaisalmerMessage), true,
  "A route + one-way + vehicle + time message remains reviewable");
const sikarJaisalmerParsed = production.parseWhatsAppDutyForAutoPublish(sikarJaisalmerMessage);
assert.equal(sikarJaisalmerParsed.isDutyRequest, true);
assert.equal(sikarJaisalmerParsed.isPassengerDemand, false);
assert.equal(sikarJaisalmerParsed.complete, false,
  "A route listing without explicit demand and Date must remain Pending Review");

const sikarJaisalmerCompleteMessage =
  "Sikar to Jaisalmer\nOne way\nInnova Crysta\nDate 04/12/2026\nTime 5.00am kl mrng me\nCall 9001520070";
const sikarJaisalmerCompleteParsed = production.parseWhatsAppDutyForAutoPublish(sikarJaisalmerCompleteMessage);
assert.equal(sikarJaisalmerCompleteParsed.isDutyRequest, true);
assert.equal(sikarJaisalmerCompleteParsed.complete, false,
  "A complete-looking route offer without explicit passenger demand is not auto-published");
assert.equal(sikarJaisalmerCompleteParsed.pickupCity.toLowerCase(), "sikar");
assert.equal(sikarJaisalmerCompleteParsed.dropCity.toLowerCase(), "jaisalmer");
assert.equal(sikarJaisalmerCompleteParsed.vehicleType, "Innova Crysta");
assert.equal(sikarJaisalmerCompleteParsed.tripType, "one_way");
assert.equal(sikarJaisalmerCompleteParsed.dutyDate, "2026-12-04");
assert.equal(sikarJaisalmerCompleteParsed.dutyTime, "05:00");
assert.equal(sikarJaisalmerCompleteParsed.contactPhone, "9001520070");
console.log("PENDING REVIEW — complete route data without an explicit demand phrase");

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
assert.equal(production.parseWhatsAppDutyForAutoPublish(dutyAvailableRequest).complete, false,
  "Duty uplabdh hai is a duty lead, but must be reviewed rather than auto-published without explicit demand");
console.log("AUTO-PUBLISH — Duty uplabdh hai keyword recognized");

const urgentNow = new Date("2026-12-03T15:00:00.000Z");
const urgentBothMissing =
  "URGENT GADI CHAHIYE\nJaipur to Delhi\nVehicle: Ertiga\nContact 9414212892";
const urgentBothParsed = production.parseWhatsAppDutyForAutoPublish(urgentBothMissing, "", urgentNow);
assert.equal(urgentBothParsed.isUrgentRequest, true);
assert.equal(urgentBothParsed.complete, false);
assert.equal(urgentBothParsed.dutyDate, "");
assert.equal(urgentBothParsed.dutyTime, "");

const urgentDateOnlyMissing =
  "GADI ABHI CHAHIYE\nJaipur to Delhi\nVehicle: Ertiga\nTime 9:30 PM\nCall 9001520070";
const urgentDateParsed = production.parseWhatsAppDutyForAutoPublish(urgentDateOnlyMissing, "", urgentNow);
assert.equal(urgentDateParsed.complete, false);
assert.equal(urgentDateParsed.dutyDate, "");
assert.equal(urgentDateParsed.dutyTime, "21:30");

const urgentTimeOnlyMissing =
  "URGENT GADI CHAHIYE\nJaipur to Delhi\nVehicle: Ertiga\nDate 04/12/2026\nCall 9001520070";
const urgentTimeParsed = production.parseWhatsAppDutyForAutoPublish(urgentTimeOnlyMissing, "", urgentNow);
assert.equal(urgentTimeParsed.complete, false);
assert.equal(urgentTimeParsed.dutyDate, "2026-12-04");
assert.equal(urgentTimeParsed.dutyTime, "");

const urgentStillMissingPickup =
  "URGENT GADI CHAHIYE\nDrop: Delhi\nCall 9001520070";
assert.equal(production.parseWhatsAppDutyForAutoPublish(urgentStillMissingPickup, "", urgentNow).complete, false,
  "Urgent exception must not invent Pickup, Drop, Date, Time or Contact");
console.log("PENDING REVIEW — urgent messages cannot invent missing route or schedule fields");

const manualPublishStart = source.indexOf('app.post("/api/admin/whatsapp-duties/:id/publish"');
const manualPublishEnd = source.indexOf("// Distance is only accepted", manualPublishStart);
assert(manualPublishStart >= 0 && manualPublishEnd > manualPublishStart,
  "Manual WhatsApp publish API route must exist");
const manualPublishRoute = source.slice(manualPublishStart, manualPublishEnd);
assert(!manualPublishRoute.includes("isWhatsAppDutyRequestMessage("),
  "Manual reviewed duties must not be blocked by the WhatsApp keyword classifier");
assert(manualPublishRoute.includes("isWhatsAppNonPassengerMessage("),
  "Manual reviewed duties must block recruitment, supply-offer, availability and promotion source messages");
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
assert.equal(production.isWhatsAppDutyRequestMessage(jdToursRequest), true);
const jdToursParsed = production.parseWhatsAppDutyForAutoPublish(jdToursRequest);
assert.equal(jdToursParsed.isPassengerDemand, true);
assert.equal(jdToursParsed.complete, false,
  "REQUIRED request with no explicit Date must remain Pending Review");
assert.equal(jdToursParsed.pickupCity, "JAIPUR");
assert.equal(jdToursParsed.dropCity, "KOTA");
assert.equal(jdToursParsed.vehicleType, "Innova Crysta");
assert.equal(jdToursParsed.urgentAutoScheduled, false);

const abbreviatedSadanRequest =
  "Req req req sadan Agra to Delhi drop time morning 7 am mobile no 9414212892";
assert.equal(production.isWhatsAppDutyRequestMessage(abbreviatedSadanRequest), true);
const parsedAbbreviatedSadan = production.parseWhatsAppDutyForAutoPublish(abbreviatedSadanRequest);
assert.equal(parsedAbbreviatedSadan.isDutyRequest, true);
assert.equal(parsedAbbreviatedSadan.isPassengerDemand, true);
assert.equal(parsedAbbreviatedSadan.complete, false,
  "Abbreviated request without explicit Date must remain Pending Review");
assert.equal(parsedAbbreviatedSadan.urgentAutoScheduled, false);

const missingDateRequest =
  "REQUIRED INNOVA CRYSTA\nPickup: Ranthambore\nDrop: Delhi Airport\nTime: 7:30 AM\nContact: 9414212892";
const parsedMissingDate = production.parseWhatsAppDutyForAutoPublish(missingDateRequest);
assert.equal(parsedMissingDate.complete, false,
  "A missing Date must not be fabricated to auto-publish");
assert.equal(parsedMissingDate.dutyDate, "");
assert.equal(parsedMissingDate.dutyTime, "07:30");
assert.equal(parsedMissingDate.urgentAutoScheduled, false);
console.log("PENDING REVIEW — explicit request missing Date/Time is never auto-scheduled");

const incompleteCases = [
  {
    label: "Missing both date and time remains Pending Review",
    expected: false,
    message: "REQUIRED INNOVA CRYSTA\nPickup: Ranthambore\nDrop: Delhi Airport\nContact: 9414212892",
  },
  {
    label: "Missing time remains Pending Review",
    expected: false,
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
    label: "Multiple valid contact mobiles use the first number when all required details exist",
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
  assert.equal(parsed.urgentAutoScheduled, false, "No imported message may receive an invented date/time");
  console.log((test.expected ? "AUTO-PUBLISH" : "PENDING/IGNORED") + " — " + test.label);
}

const arrowRouteDuty =
  "URGENT INNOVA CRYSTA REQUIRED\nJaipur ➡ Delhi\nTime: 7 PM\nContact: 9876543210";
assert.equal(production.isWhatsAppDutyRequestMessage(arrowRouteDuty), true,
  "Arrow-separated route duty messages must enter Pending Review");
assert.equal(production.parseWhatsAppDutyForAutoPublish(arrowRouteDuty).complete, false,
  "Arrow-separated urgent route without explicit Date must remain Pending Review");

const hyphenRouteDuty =
  "Innova Crysta required Jaipur - Delhi 7 PM 9876543210";
assert.equal(production.isWhatsAppDutyRequestMessage(hyphenRouteDuty), true,
  "Hyphen-separated route duty messages must be retained");
assert.equal(production.parseWhatsAppDutyForAutoPublish(hyphenRouteDuty).complete, false,
  "Hyphen-separated route without explicit Date must remain Pending Review");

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

assert(source.includes("Never fabricate date/time"),
  "The parser must explicitly keep missing Date/Time in Pending Review");
assert(source.includes("isExplicitWhatsAppPassengerDemand(source.message_text)"),
  "Automatic publish must re-check explicit passenger demand from the original WhatsApp message");
assert(source.includes("isWhatsAppNonPassengerMessage(inbox.rows[0].message_text)"),
  "Manual publish must block recruitment, service-offer and advertising messages");
assert(!source.includes("const sourceScheduleIncomplete = !parsed.dutyDate || !parsed.dutyTime"),
  "The old automatic date/time fabrication fallback must be removed");
assert(source.includes("contactPhone: messagePhones[0] || extractIndianMobile(senderPhone) ||"),
  "Multiple contact numbers must select the first unique valid number");
console.log("Expiry, Admin notification, direct-import and driver-push guards verified.");
console.log("WhatsApp import: strict passenger-demand, explicit schedule and optional Trip Type checks passed.");
