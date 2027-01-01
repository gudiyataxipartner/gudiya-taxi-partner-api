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
  section("function hasWhatsAppPickupDropLabels(value) {", "\nfunction cleanWhatsAppPosterName", "WhatsApp classifiers"),
  section("function getIndiaDutyTimeDefaults(now = new Date(), offsetMinutes = 30) {", "\nasync function autoPublishWhatsAppInboxDuty", "WhatsApp parser")
].join("\n");

const production = new Function(
  helpers +
  "\nreturn {hasWhatsAppPickupDropLabels,isWhatsAppAvailableVehicleMessage,isWhatsAppDutyRequestMessage,isWhatsAppPendingReviewMessage,isWhatsAppMultiMessageNotification,splitWhatsAppNotificationMessages,isWhatsAppAdvertisementMessage,getWhatsAppInboxMessageType,getWhatsAppInboxInitialStatus,parseWhatsAppDutyForAutoPublish,formatWhatsAppDutyTimeAmPm,isPickCabStructuredBooking,getIndiaDutyTimeDefaults};"
)();

const now = new Date("2026-12-10T12:00:00Z"); // 17:30 IST

function assertDefaultSchedule(parsed, referenceTime, dateMode, timeMode) {
  const defaults = production.getIndiaDutyTimeDefaults(referenceTime, 30);
  const expectedDate = dateMode === "today" ? defaults.todayDate :
    dateMode === "future" ? defaults.todayDate : dateMode;
  const expectedTime = timeMode === "future" ? defaults.futureTime : timeMode;
  assert.equal(parsed.dutyDate, expectedDate);
  assert.equal(parsed.dutyTime, expectedTime);
}

// Empty/free vehicle supply announcements are excluded from duty review and publishing.
const availabilityMessages=["Vehicle available Jaipur to Delhi Innova 9414212892","Gadi uplabdh hai Jaipur to Delhi 9414212892","Gadi khali ja rahi hai Jaipur to Delhi 9414212892","गाड़ी खाली जा रही है जयपुर से दिल्ली 9414212892","AVAILABLE AVAILABLE Mandawa to Jaipur Airport Taxi Ertiga One way drop Today Time 11:00 9414213750","Current free Ertiga in Delhi but exchange only","उज्जैन से ओंकारेश्वर न्यू अर्टिग खाली आ रही है कोई वन वे हो तो संपर्क करें । 7828478292"];
for(const m of availabilityMessages){assert.equal(production.isWhatsAppAvailableVehicleMessage(m),true,m);assert.equal(production.isWhatsAppDutyRequestMessage(m),false,m);assert.equal(production.getWhatsAppInboxMessageType(m),"available_vehicle",m);assert.equal(production.getWhatsAppInboxInitialStatus(m),"ignored",m);assert.equal(production.isWhatsAppPendingReviewMessage(m),false,m);}
assert.equal(production.getWhatsAppInboxInitialStatus("Hello everyone"),"ignored");

// Common OCR typo "t0" is normalized to "to"; a complete urgent requirement auto-publishes.
const t0UrgentRoute = "Required Sedan ---urgent Jaipur t0 puskar drop Please contact 9414212892";
assert.equal(production.getWhatsAppInboxMessageType(t0UrgentRoute), "duty");
assert.equal(production.getWhatsAppInboxInitialStatus(t0UrgentRoute), "pending");
const t0UrgentParsed = production.parseWhatsAppDutyForAutoPublish(t0UrgentRoute, "", now);
assert.equal(t0UrgentParsed.pickupCity.toLowerCase(), "jaipur");
assert.equal(t0UrgentParsed.dropCity.toLowerCase(), "puskar");
assert.equal(t0UrgentParsed.vehicleType, "Sedan");
assert.equal(t0UrgentParsed.complete, true, JSON.stringify(t0UrgentParsed));

// An incomplete route + vehicle + booking/drop request must remain Pending Review.
const incompleteBookingNoContact = "Booking Booking\\nPickup: Ujjain Sindhi Colony\\nDrop: Ujjain Dashara Maidan then Indore Palasia drop\\nVehicle requirement: Dzire taxi";
assert.equal(production.getWhatsAppInboxMessageType(incompleteBookingNoContact), "duty");
assert.equal(production.getWhatsAppInboxInitialStatus(incompleteBookingNoContact), "pending");

// Passenger "Request Request" templates and route names with attached digits are genuine duties.
const passengerRequest = "Request Request \\n\\n📍Bhilwara to Delhi📍\\n\\nRound trip\\n\\nToday pickup time 10:00 AM\\n\\nPayment 11600+Toll\\n\\nInterested candidates WhatsApp me 7425995087";
assert.equal(production.getWhatsAppInboxMessageType(passengerRequest), "duty");
assert.equal(production.getWhatsAppInboxInitialStatus(passengerRequest), "pending");
assert.equal(production.parseWhatsAppDutyForAutoPublish(passengerRequest, "", now).complete, true);
const passengerRequestNoContact = passengerRequest.replace(/7425995087/, "");
assert.equal(production.getWhatsAppInboxMessageType(passengerRequestNoContact), "duty");
assert.equal(production.getWhatsAppInboxInitialStatus(passengerRequestNoContact), "pending");
// If the duty text has no contact, the actual WhatsApp sender number is used.
const passengerRequestWithSenderFallback = production.parseWhatsAppDutyForAutoPublish(
  passengerRequestNoContact, "9876543210", now
);
assert.equal(passengerRequestWithSenderFallback.contactPhone, "9876543210");
assert.equal(passengerRequestWithSenderFallback.complete, true, JSON.stringify(passengerRequestWithSenderFallback));
const numberedCityRoute = "Amritsar to Kharar2000 drop 7347633650";
assert.equal(production.getWhatsAppInboxMessageType(numberedCityRoute), "duty");
assert.equal(production.parseWhatsAppDutyForAutoPublish(numberedCityRoute, "", now).complete, true);


 // Regression cases reproduced from today's real Pending Review inbox.
 const punctuatedLabels = "Booking booking\nPick up. Maheshwar\nDrop. Indore airport\nVehicle. Sedan\nAmount. 1700\nTime. turant\nContact. 9827055730";
 const punctuatedLabelsParsed = production.parseWhatsAppDutyForAutoPublish(punctuatedLabels, "", now);
 assert.equal(punctuatedLabelsParsed.pickupCity, "Maheshwar");
 assert.equal(punctuatedLabelsParsed.dropCity, "Indore airport");
 assert.equal(punctuatedLabelsParsed.vehicleType, "Sedan");
 assert.equal(punctuatedLabelsParsed.complete, true, JSON.stringify(punctuatedLabelsParsed));

 const underscoredRoute = "REQUIRED REQUIRED\nKHATU____TO______JAIPUR\nERTIGA_____READY\nONE WAY TRIP\n8432351882";
 const underscoredRouteParsed = production.parseWhatsAppDutyForAutoPublish(underscoredRoute, "", now);
 assert.equal(underscoredRouteParsed.pickupCity.toLowerCase(), "khatu");
 assert.equal(underscoredRouteParsed.dropCity.toLowerCase(), "jaipur");
 assert.equal(underscoredRouteParsed.vehicleType, "Ertiga");
 assert.equal(underscoredRouteParsed.complete, true, JSON.stringify(underscoredRouteParsed));

 const multiDayItinerary = "Ayodhya se naimesharan stay kal naimesharan local next day lucknow drop\n3 din ka kaam hai\n12 seater chahiye\nPement 15000\n9559203761";
 const multiDayItineraryParsed = production.parseWhatsAppDutyForAutoPublish(multiDayItinerary, "", now);
 assert.equal(multiDayItineraryParsed.pickupCity.toLowerCase(), "ayodhya");
 assert.equal(multiDayItineraryParsed.dropCity.toLowerCase(), "lucknow");
 assert.equal(multiDayItineraryParsed.dutyDate, "2026-12-11");
 assert.equal(multiDayItineraryParsed.complete, true, JSON.stringify(multiDayItineraryParsed));

 const crossMidnightNow = new Date("2026-12-10T18:15:00Z"); // 23:45 IST
 const crossMidnightBooking = production.parseWhatsAppDutyForAutoPublish(
   "REQUIRED SEDAN\nPickup: Jaipur\nDrop: Delhi\nContact: 9414212892", "", crossMidnightNow
 );
 const crossMidnightDefaults = production.getIndiaDutyTimeDefaults(crossMidnightNow, 30);
 assert.equal(crossMidnightBooking.dutyDate, crossMidnightDefaults.todayDate);
 assert.equal(crossMidnightBooking.dutyTime, crossMidnightDefaults.futureTime);
 assert.equal(crossMidnightBooking.dutyDate, "2026-12-10");
 assert.equal(crossMidnightBooking.dutyTime, "00:15");

const bitcoinInvestmentSpam = [
  "INDIA BITCOIN TRADING INVESTMENT COMPANY",
  "This platform has really helped many people during this pandemic; people have invested and are making good profits",
  "Join WhatsApp Group Chat",
  "Invest Rs.2,500 and get Rs.25,000",
  "Invest Rs.3,500 and get Rs.35,000",
  "Profit in 2 hours of trading",
  "No scam. Totally genuine."
].join("\n");
assert.equal(production.isWhatsAppAdvertisementMessage(bitcoinInvestmentSpam), true);
assert.equal(production.isWhatsAppDutyRequestMessage(bitcoinInvestmentSpam), false);
assert.equal(production.getWhatsAppInboxMessageType(bitcoinInvestmentSpam), "other");
assert.equal(production.getWhatsAppInboxInitialStatus(bitcoinInvestmentSpam), "ignored");
const parsedBitcoinPromotion = production.parseWhatsAppDutyForAutoPublish(bitcoinInvestmentSpam, "+2349030377713", now);
assert.equal(parsedBitcoinPromotion.isDutyRequest, false);
assert.equal(parsedBitcoinPromotion.complete, false);

// A multi-chat Android notification is never treated as one duty, even when
// its combined body contains booking text, routes, vehicles and phone numbers.
const bundledBody = [
  "~ Ramesh @ Jaipur Travel Group: Booking Jaipur se Delhi Innova 9414212892",
  "~ Cito Support @ Taxi Group: कोई एडवांस कमीशन नहीं – बिना खर्च के शुरू करें कमाई",
  "~ Ajju @ Ujjain Cabs: इंदौर एयरपोर्ट पर डिजायर टैक्सी तैयार 8770745514"
].join("\n");
assert.equal(production.isWhatsAppMultiMessageNotification("16 messages from 6 chats", bundledBody), true);
assert.equal(production.isWhatsAppMultiMessageNotification("30 messages from 7 chats", "Any body"), true);
assert.equal(production.isWhatsAppMultiMessageNotification("Jaipur Taxi Group", bundledBody), true);
assert.equal(production.isWhatsAppMultiMessageNotification("Jaipur Taxi Group", "Booking Jaipur to Delhi Sedan 9414212892"), false);
const splitBundle = production.splitWhatsAppNotificationMessages("16 messages from 6 chats", "WhatsApp", "9876543210", bundledBody);
assert.equal(splitBundle[0].senderPhone, "9876543210");
assert.equal(splitBundle.length, 3);
assert.equal(splitBundle[0].groupName, "Jaipur Travel Group");
assert.equal(splitBundle[0].senderName, "Ramesh");
assert.match(splitBundle[0].message, /Jaipur se Delhi Innova/);
assert.equal(production.getWhatsAppInboxMessageType(splitBundle[0].message), "duty");
assert.equal(production.getWhatsAppInboxMessageType(splitBundle[1].message), "other");
assert.equal(production.getWhatsAppInboxMessageType(splitBundle[2].message), "other");
const unsplittableBundle = production.splitWhatsAppNotificationMessages("30 messages from 7 chats", "WhatsApp", "", "Any body");
assert.equal(unsplittableBundle[0].unparsedBundle, true);
// Complete, explicit route-based requirements are eligible for auto-publish.
const validMessages = [
  "REQUIRED INNOVA CRYSTA\nPickup: Jaipur\nDrop: Delhi\nDate: 11/12/2026\nTime: 8:00 AM\nContact: 9414212892",
  "Gadi chahiye\nPickup: Jaipur\nDrop: Ajmer\nDate: 11/12/2026\nTime: 9:30 AM\nContact: 9414213267",
  "Duty uplabdh hai\nPickup: Jaipur\nDrop: Kota\nVehicle: Ertiga\nDate: 11/12/2026\nTime: 8:15 AM\nContact: 9414212892",
  "Booking booking\nPickup: Burhanpur\nDrop: Indore\nVehicle: Sedan\nDate: 11/12/2026\nTime: 10:00 AM\nContact: 9414212892"
];
for (const message of validMessages) {
  assert.equal(production.isWhatsAppDutyRequestMessage(message), true, message);
  assert.equal(production.isWhatsAppAvailableVehicleMessage(message), false, message);
  const parsed = production.parseWhatsAppDutyForAutoPublish(message, "", now);
  assert.equal(parsed.complete, true, JSON.stringify({message,parsed}));
  assert.equal(parsed.dutyDate, "2026-12-11");
}
assert.equal(production.parseWhatsAppDutyForAutoPublish(validMessages[2], "", now).tripType, "one_way");
 
const dottedSikarRoute = "REQUIRED. REQUIRED\n\nSIKAR. SE. DELHI\n\nSEDAN. 8AM\n\nKTC CABS BIKANER\n9352790033";
assert.equal(production.getWhatsAppInboxMessageType(dottedSikarRoute), "duty");
const dottedSikarParsed = production.parseWhatsAppDutyForAutoPublish(dottedSikarRoute, "", now);
assert.equal(dottedSikarParsed.pickupCity, "SIKAR");
assert.equal(dottedSikarParsed.dropCity, "DELHI");
assert.equal(dottedSikarParsed.vehicleType, "Sedan");
assert.equal(dottedSikarParsed.complete, true, JSON.stringify(dottedSikarParsed));

const routeVehicleNoKeyword = "Chandigarh airport to Ludhiana Ertiga car with carrier Current current Call me 7082227873";
assert.equal(production.isWhatsAppDutyRequestMessage(routeVehicleNoKeyword), true);
const routeVehicleParsed = production.parseWhatsAppDutyForAutoPublish(routeVehicleNoKeyword, "", now);
assert.equal(routeVehicleParsed.pickupCity, "Chandigarh airport");
assert.equal(routeVehicleParsed.dropCity, "Ludhiana");
assert.equal(routeVehicleParsed.complete, true, JSON.stringify(routeVehicleParsed));

const dizaireParsed = production.parseWhatsAppDutyForAutoPublish("Subah 7 baje 3 din ke liye Dizaire chahiye Pendra jayegi 7772015080", "", now);
assert.equal(dizaireParsed.vehicleType, "Dzire");
assert.equal(dizaireParsed.pickupCity, "");
assert.equal(dizaireParsed.complete, false, JSON.stringify(dizaireParsed));
const atigaParsed = production.parseWhatsAppDutyForAutoPublish("Indore booking booking booking pickup Hawa Bangla Road round-trip Atiga urgent call 9993508381", "", now);
assert.equal(atigaParsed.vehicleType, "Ertiga");
assert.equal(atigaParsed.complete, false, JSON.stringify(atigaParsed));


// Production false-negative: leading "Drop" is a route label, not part of the pickup.
const saharanpurFalseNegative = "Drop Saharanpur to\nZirakpur(pb) Ertiga W/C 1:00pm any interest call\n8929001483\nAmmy gaba";
const saharanpurParsed = production.parseWhatsAppDutyForAutoPublish(saharanpurFalseNegative, "", now);
assert.equal(saharanpurParsed.complete, true, JSON.stringify(saharanpurParsed));
assert.match(saharanpurParsed.pickupCity, /Saharanpur/i);
assert.match(saharanpurParsed.dropCity, /Zirakpur/i);
assert.equal(saharanpurParsed.dutyTime, "13:00");
const incompleteRouteReview = "Jaipur to Khatu Salasar Balaji 2 days trip Sedan car Time 5 baje";
assert.equal(production.getWhatsAppInboxInitialStatus(incompleteRouteReview), "pending");

// A 24-hour WhatsApp clock is stored canonically and interpreted as AM/PM
// before publication. Midnight, noon, afternoon, and late-night boundaries
// must never be shifted by 12 hours.
const twentyFourHourCases = [
  ["00:15", "00:15", "12:15 AM"],
  ["09:00", "09:00", "09:00 AM"],
  ["12:00", "12:00", "12:00 PM"],
  ["13:05", "13:05", "01:05 PM"],
  ["18:30", "18:30", "06:30 PM"],
  ["21:20", "21:20", "09:20 PM"],
  ["23:59", "23:59", "11:59 PM"]
];
for (const [input, stored, display] of twentyFourHourCases) {
  const message = "TAXI REQUIRED\nPickup: Jaipur\nDrop: Delhi\nVehicle: Sedan\nOne Way\nDate: 11/12/2026\nTime: " +
    input + "\nContact: 9414212892";
  const parsed = production.parseWhatsAppDutyForAutoPublish(
    message, "", new Date("2026-12-10T12:00:00Z")
  );
  assert.equal(parsed.complete, true, JSON.stringify({input,parsed}));
  assert.equal(parsed.dutyTime, stored, input + " canonical 24-hour storage");
  assert.equal(parsed.dutyTimeAmPm, display, input + " AM/PM interpretation");
}

// Dotted 24-hour format is supported only after a Time label.
const dotted24Hour = production.parseWhatsAppDutyForAutoPublish(
  "TAXI REQUIRED\nPickup: Jaipur\nDrop: Delhi\nVehicle: Sedan\nOne Way\nDate: 11/12/2026\nTIME 21.20\nContact: 9414212892",
  "", new Date("2026-12-10T12:00:00Z")
);
assert.equal(dotted24Hour.complete, true, JSON.stringify(dotted24Hour));
assert.equal(dotted24Hour.dutyTime, "21:20");
assert.equal(dotted24Hour.dutyTimeAmPm, "09:20 PM");

// Invalid/unreadable clock values receive the same India-local +30-minute fallback.
for (const invalidTime of ["24:00", "25:10", "09:75"]) {
  const message = "TAXI REQUIRED\nPickup: Jaipur\nDrop: Delhi\nVehicle: Sedan\nOne Way\nDate: 11/12/2026\nTime: " +
    invalidTime + "\nContact: 9414212892";
  const parsed = production.parseWhatsAppDutyForAutoPublish(
    message, "", new Date("2026-12-10T12:00:00Z")
  );
  assert.equal(parsed.complete, true, JSON.stringify(parsed));
  assert.equal(parsed.invalidDutyTime, false, invalidTime);
  assert.equal(parsed.dutyTime, production.getIndiaDutyTimeDefaults(new Date("2026-12-10T12:00:00Z"), 30).futureTime, invalidTime + " uses default");
}


// Some groups concatenate the TIME label and value without a space.
const compactTimeLabelBooking = ": TAXI REQUIRED\n(ONE WAY)\nGURUGRAM TO JAIPUR\nDATE 12-12-2026\nTIME09:00 AM\nSADAN\nLOVE GURJAR\nJAIPUR\n+917073750434";
const compactTimeLabelParsed = production.parseWhatsAppDutyForAutoPublish(
  compactTimeLabelBooking, "", new Date("2026-12-11T15:20:00Z")
);
assert.equal(compactTimeLabelParsed.complete, true, JSON.stringify(compactTimeLabelParsed));
assert.equal(compactTimeLabelParsed.pickupCity, "GURUGRAM");
assert.equal(compactTimeLabelParsed.dropCity, "JAIPUR");
assert.equal(compactTimeLabelParsed.dutyDate, "2026-12-12");
assert.equal(compactTimeLabelParsed.dutyTime, "09:00");
assert.equal(compactTimeLabelParsed.contactPhone, "7073750434");


// "tu" is commonly used for "to". Missing schedule fields get India-local defaults.
const bookingTuRoute = "Booking booking \n\nUjjain tu Indore round trip \n\nErtiga \n\nAmount 2000 \n\nTime turant \n\nMo. 7024405432";
const bookingTuNow = new Date("2026-12-11T10:58:25Z");
assert.equal(production.isWhatsAppDutyRequestMessage(bookingTuRoute), true);
const bookingTuParsed = production.parseWhatsAppDutyForAutoPublish(bookingTuRoute, "", bookingTuNow);
assert.equal(bookingTuParsed.complete, true, JSON.stringify(bookingTuParsed));
assert.equal(bookingTuParsed.pickupCity.toLowerCase(), "ujjain");
assert.equal(bookingTuParsed.dropCity.toLowerCase(), "indore");
assert.equal(bookingTuParsed.vehicleType, "Ertiga");
assert.equal(bookingTuParsed.tripType, "round_trip");
assert.equal(bookingTuParsed.contactPhone, "7024405432");
assertDefaultSchedule(bookingTuParsed, bookingTuNow, "today", "future");

// A booking with an empty-driver note remains a genuine duty request.
const bookingWithEmptyDriverNote = "Booking Booking\nBOOKING ONE WAY\nsitamarhi To Muzaffarpur station\nCab Type : sedan\nFARE :\nTIME : 06:00Am\nDATE :12-12-2026\ncall : 8368718578\nNOTE - आवश्यकता अनुसार AC भी चलाना हैं ।\nजिस भाई का गाड़ी उस रूट में खाली जा रहा है उसी ड्राइवर भाई के लिए ये ड्यूटी है";
const bookingWithEmptyDriverNoteNow = new Date("2026-12-11T11:04:00Z");
assert.equal(production.isWhatsAppAvailableVehicleMessage(bookingWithEmptyDriverNote), false);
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

// Multiple acceptable vehicle models and Hindi labels are parsed.
const alternativeVehicle = "Required required\nVehicle sedan or ertica\nLucknow to delhi\nDate 12/12/2026\nTime 4:30pm\nOne way drop\nContact 8968956199";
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
assertDefaultSchedule(hindiDropTypoParsed, new Date("2026-12-11T07:00:00Z"), "today", "18:30");
assert.equal(hindiDropTypoParsed.contactPhone, "9928698163");

// "Pickup ___ ... Drop ___ *Place*" formats with leading emojis and bold
// markers count as labels. The example's time is already past on receipt.
const multiSeparatorHindi = "Requirements 🙏*\n\n🏘️ Pickup   ___ पचपदरा,\n🛣️ Drop ______ * Jodhpur*\n🚕 Taxi ____ Ertiga इनोवा l कोई गाड़ी gadi ,only डीजल\nगाड़ी खाली जा रही हो तो कॉल करें\nTrip one-way\nTime 05:45 PM\n11//12//2026\n8852001112";
const multiSeparatorParsed = production.parseWhatsAppDutyForAutoPublish(
  multiSeparatorHindi, "", new Date("2026-12-11T12:39:10Z")
);
assert.equal(production.hasWhatsAppPickupDropLabels(multiSeparatorHindi), true);
assert.equal(production.isWhatsAppAvailableVehicleMessage(multiSeparatorHindi), false);
assert.equal(production.isWhatsAppDutyRequestMessage(multiSeparatorHindi), true);
assert.equal(multiSeparatorParsed.pickupCity, "पचपदरा");
assert.equal(multiSeparatorParsed.dropCity, "Jodhpur");
assert.equal(multiSeparatorParsed.vehicleType, "Any Vehicle");
assert.equal(multiSeparatorParsed.tripType, "one_way");
assert.equal(multiSeparatorParsed.dutyDate, "2026-12-11");
assert.equal(multiSeparatorParsed.dutyTime, "17:45");
assert.equal(multiSeparatorParsed.contactPhone, "8852001112");
assert.equal(multiSeparatorParsed.complete, true); // date/time do not block a complete duty

// Screen-captured real duties: via-stop route, round trip loop and same-city
// multi-day route. These should auto-publish once all required fields are present.
const shekhawatVia = "REQURIED \nONE WAY\n\nजयपुर से खाटू श्याम जी होते हुए अजमेर ड्रॉप है \n\nकल सुबह 9 बजे कोई अर्टिगा खाली जा रही है तो प्लीज कॉल मी\n\n9649663693\nटीनू यादव";
const shekhawatParsed = production.parseWhatsAppDutyForAutoPublish(
  shekhawatVia, "", new Date("2026-12-11T12:39:10Z")
);
assert.equal(production.isWhatsAppAvailableVehicleMessage(shekhawatVia), false);
assert.equal(shekhawatParsed.pickupCity, "जयपुर");
assert.equal(shekhawatParsed.dropCity, "अजमेर");
assert.equal(shekhawatParsed.vehicleType, "Ertiga");
assert.equal(shekhawatParsed.tripType, "one_way");
assert.equal(shekhawatParsed.dutyDate, "2026-12-12");
assert.equal(shekhawatParsed.dutyTime, "09:00");
assert.equal(shekhawatParsed.contactPhone, "9649663693");
assert.equal(shekhawatParsed.complete, true, JSON.stringify(shekhawatParsed));

const khandelaRoundTrip = "Required \n\nRound trip \n\nCab sedan desire \n\nKhandela to Jaipur to Khandela\nTomorrow morning 8 bj \n Per kilometer 9 rupaye\n\nRahul Dhaka\n9571938885";
const khandelaParsed = production.parseWhatsAppDutyForAutoPublish(
  khandelaRoundTrip, "", new Date("2026-12-11T12:39:10Z")
);
assert.equal(khandelaParsed.pickupCity, "Khandela");
assert.equal(khandelaParsed.dropCity, "Jaipur");
assert.equal(khandelaParsed.vehicleType, "Dzire");
assert.equal(khandelaParsed.tripType, "round_trip");
assert.equal(khandelaParsed.dutyDate, "2026-12-12");
assert.equal(khandelaParsed.dutyTime, "08:00");
assert.equal(khandelaParsed.contactPhone, "9571938885");
assert.equal(khandelaParsed.complete, true, JSON.stringify(khandelaParsed));

const retroMultiDay = "REQUIRED\nAjmer to Ajmer\nTime 10.00AM\nDate Tomorrow\nCab CRYSTA\nTrip 4 Day Trip\nCall +91 9929233000";
const retroParsed = production.parseWhatsAppDutyForAutoPublish(
  retroMultiDay, "", new Date("2026-12-11T12:39:10Z")
);
assert.equal(retroParsed.pickupCity, "Ajmer");
assert.equal(retroParsed.dropCity, "Ajmer");
assert.equal(retroParsed.vehicleType, "Innova Crysta");
assert.equal(retroParsed.tripType, "local_booking");
assert.equal(retroParsed.dutyDate, "2026-12-12");
assert.equal(retroParsed.dutyTime, "10:00");
assert.equal(retroParsed.contactPhone, "9929233000");
assert.equal(retroParsed.complete, true, JSON.stringify(retroParsed));

// Missing pickup/drop/contact keep a duty pending. Missing date/time use defaults.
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

const pickCabStructuredBooking = [
  "😊New Booking Available in PickCab Partner Application",
  "",
  "Pickup:- Nashik",
  "Drop:- Indore",
  "Trip Type:- ONEWAY",
  "Vehicle:- Sedan",
  "Pickup Time:- 2026-12-12, 7:00 AM",
  "Rate :- ₹ 9800",
  "Call :- 9262953331",
  "",
  "Message:- 9800 and toll tax",
  "commission 1000",
  "neat and clean cab",
  "",
  "!! IMPORTANT",
  "पहले बुकिंग प्राप्त करने के लिए, अभी मोबाइल📱 एप्लीकेशन डाउनलोड करें",
  "https://play.google.com/store/apps/details?id=com.pickcab.partner"
].join("\n");
assert.equal(production.isPickCabStructuredBooking(pickCabStructuredBooking), true);
assert.equal(production.isWhatsAppAvailableVehicleMessage(pickCabStructuredBooking), false);
assert.equal(production.isWhatsAppDutyRequestMessage(pickCabStructuredBooking), true);
const pickCabParsed = production.parseWhatsAppDutyForAutoPublish(
  pickCabStructuredBooking, "", new Date("2026-12-11T16:50:00Z")
);
assert.equal(pickCabParsed.complete, true, JSON.stringify(pickCabParsed));
assert.equal(pickCabParsed.pickupCity, "Nashik");
assert.equal(pickCabParsed.dropCity, "Indore");
assert.equal(pickCabParsed.vehicleType, "Sedan");
assert.equal(pickCabParsed.tripType, "one_way");
assert.equal(pickCabParsed.dutyDate, "2026-12-12");
assert.equal(pickCabParsed.dutyTime, "07:00");
assert.equal(pickCabParsed.dutyTimeAmPm, "07:00 AM");
assert.equal(pickCabParsed.contactPhone, "9262953331");

// Recent examples that were incorrectly marked Ignored must be recognized as
// duty requests. Missing date/time receive defaults; missing contact stays Pending Review.
const jodhpurBikaner = "जोधपुर से बीकानेर के लिए अभी एक छोटी गाड़ी चाहिए वन साइड बुकिंग का संपर्क करें..\n\n9413334478";
const jodhpurBikanerParsed = production.parseWhatsAppDutyForAutoPublish(
  jodhpurBikaner, "", new Date("2026-12-12T05:43:00Z")
);
assert.equal(production.isWhatsAppDutyRequestMessage(jodhpurBikaner), true);
assert.equal(production.isWhatsAppAvailableVehicleMessage(jodhpurBikaner), false);
assert.equal(jodhpurBikanerParsed.pickupCity, "जोधपुर");
assert.equal(jodhpurBikanerParsed.dropCity, "बीकानेर");
assert.equal(jodhpurBikanerParsed.contactPhone, "9413334478");
assertDefaultSchedule(jodhpurBikanerParsed, new Date("2026-12-12T05:43:00Z"), "today", "future");
assert.equal(jodhpurBikanerParsed.complete, true, JSON.stringify(jodhpurBikanerParsed));

const thewaDelhi = "Thewa, Dehradun Uttarakhand\n\nTo\n\nDrop - Mata mandir safdarjung enclave Delhi\n\n12 pm Din m\n\nErtiga with carrier\n\nCall me 8950803600";
const thewaDelhiParsed = production.parseWhatsAppDutyForAutoPublish(
  thewaDelhi, "", new Date("2026-12-12T05:43:00Z")
);
assert.equal(thewaDelhiParsed.pickupCity, "Thewa, Dehradun Uttarakhand");
assert.equal(thewaDelhiParsed.dropCity, "Mata mandir safdarjung enclave Delhi");
assert.equal(thewaDelhiParsed.vehicleType, "Ertiga");
assertDefaultSchedule(thewaDelhiParsed, new Date("2026-12-12T05:43:00Z"), "today", "12:00");
assert.equal(thewaDelhiParsed.dutyTime, "12:00");
assert.equal(thewaDelhiParsed.contactPhone, "8950803600");
assert.equal(thewaDelhiParsed.complete, true, JSON.stringify(thewaDelhiParsed));

const omkareshwarIndore = "Booking booking Omkareshwar se Indore airport road Dzire\n8839872187";
const omkareshwarParsed = production.parseWhatsAppDutyForAutoPublish(
  omkareshwarIndore, "", new Date("2026-12-12T05:43:00Z")
);
assert.equal(omkareshwarParsed.pickupCity, "Omkareshwar");
assert.equal(omkareshwarParsed.dropCity, "Indore airport road");
assert.equal(omkareshwarParsed.vehicleType, "Dzire");
assertDefaultSchedule(omkareshwarParsed, new Date("2026-12-12T05:43:00Z"), "today", "future");
assert.equal(omkareshwarParsed.contactPhone, "8839872187");
assert.equal(omkareshwarParsed.complete, true, JSON.stringify(omkareshwarParsed));

const gujaratiRoute = "REQUIRED.\n\nગાધીનગર થી ધોરાજી\n\nસેડાન\n\n૧૦:૦૦વાગે અત્યારે\n\nANIRUDH CAB\nMO.7600091313";
const gujaratiParsed = production.parseWhatsAppDutyForAutoPublish(
  gujaratiRoute, "", new Date("2026-12-12T05:43:00Z")
);
assert.equal(gujaratiParsed.pickupCity, "ગાધીનગર");
assert.equal(gujaratiParsed.dropCity, "ધોરાજી");
assert.equal(gujaratiParsed.vehicleType, "Sedan");
assert.equal(gujaratiParsed.dutyDate, production.getIndiaDutyTimeDefaults(new Date("2026-12-12T05:43:00Z"), 30).todayDate); // no date: use India today
assert.equal(gujaratiParsed.dutyTime, "22:00"); // next 10 PM occurrence after the current 11 AM
assert.equal(gujaratiParsed.contactPhone, "7600091313");
assert.equal(gujaratiParsed.complete, true, JSON.stringify(gujaratiParsed));

const ciazAvailable = "Available\nMaruti CIAZ\nJaipur 200fot per 11:00AM\nfree hogi koi Kishangarh Ajmer drop ho to call me\nM.9784267535";
assert.equal(production.isWhatsAppAvailableVehicleMessage(ciazAvailable), true);
assert.equal(production.isWhatsAppDutyRequestMessage(ciazAvailable), false);

const incompleteRequest = "Requirement Ertiga Jaipur se Delhi drop one way ready me chahie";
assert.equal(production.isWhatsAppDutyRequestMessage(incompleteRequest), true);
const incompleteParsed = production.parseWhatsAppDutyForAutoPublish(
  incompleteRequest, "", new Date("2026-12-12T05:43:00Z")
);
assert.equal(incompleteParsed.complete, false);
assert.equal(incompleteParsed.pickupCity, "Jaipur");
assert.equal(incompleteParsed.dropCity, "Delhi");
assert.equal(incompleteParsed.contactPhone, "");

// A bare "3.00 baje" received at 11:52 AM means the next occurrence,
// 3:00 PM today, not 3:00 AM and not tomorrow.
const jaipurKota = "Jaipur to kota\nOne way Ertika\nPickup sikar road sai hai\n3.00 baje\nMukesh Kumar meena\n9694525650";
const jaipurKotaParsed = production.parseWhatsAppDutyForAutoPublish(
  jaipurKota, "", new Date("2026-12-12T06:22:00Z")
);
assert.equal(production.isWhatsAppDutyRequestMessage(jaipurKota), true);
assert.equal(jaipurKotaParsed.pickupCity, "Jaipur");
assert.equal(jaipurKotaParsed.dropCity, "kota");
assert.equal(jaipurKotaParsed.vehicleType, "Ertiga");
assert.equal(jaipurKotaParsed.dutyDate, production.getIndiaDutyTimeDefaults(new Date("2026-12-12T06:22:00Z"), 30).todayDate);
assert.equal(jaipurKotaParsed.dutyTime, "15:00");
assert.equal(jaipurKotaParsed.dutyTimeAmPm, "03:00 PM");
assert.equal(jaipurKotaParsed.contactPhone, "9694525650");
assert.equal(jaipurKotaParsed.complete, true, JSON.stringify(jaipurKotaParsed));

const sujanagadJaipur = "Sujanagad se jaipur drop 7seetr gadi arjent";
const sujanagadParsed = production.parseWhatsAppDutyForAutoPublish(
  sujanagadJaipur, "", new Date("2026-12-12T06:22:00Z")
);
assert.equal(production.isWhatsAppDutyRequestMessage(sujanagadJaipur), true);
assert.equal(sujanagadParsed.pickupCity, "Sujanagad");
assert.equal(sujanagadParsed.dropCity, "jaipur");
assert.equal(sujanagadParsed.complete, false);
assert.equal(sujanagadParsed.contactPhone, "");

const incompleteRoundTrip = "booking booking booking, Atiga taxi Private दोनों चलेगी इंदौर विधु नगर के पास राउंड ट्रिप बाक़ी जानकारी कौल पर लें urgent chahiye call 9993508381";
assert.equal(production.isWhatsAppDutyRequestMessage(incompleteRoundTrip), true);
const incompleteRoundTripParsed = production.parseWhatsAppDutyForAutoPublish(incompleteRoundTrip, "", new Date("2026-12-12T06:22:00Z"));
assert.equal(incompleteRoundTripParsed.complete, false, JSON.stringify(incompleteRoundTripParsed));

// Multi-stop destinations should retain cities, not fall back to placeholders.
const multiStopDestination = "BOOKING AVAILABLE\n32 SEATER BUS\nTalegaon To Mahabaleshwar + Pratapgad\nReturn Trip\nDate: 18/12/2026\nMorning 6:00 AM\nContact: 9823332535";
const multiStopDestinationParsed = production.parseWhatsAppDutyForAutoPublish(multiStopDestination, "", now);
assert.equal(multiStopDestinationParsed.pickupCity, "Talegaon");
assert.equal(multiStopDestinationParsed.dropCity, "Mahabaleshwar Pratapgad");
assert.equal(multiStopDestinationParsed.complete, true, JSON.stringify(multiStopDestinationParsed));

const noRouteButValidLead = "Required Innova Crysta urgent, contact 9414212892";
const noRouteParsed = production.parseWhatsAppDutyForAutoPublish(noRouteButValidLead, "", now);
assert.equal(noRouteParsed.isDutyRequest, true);
assert.equal(noRouteParsed.pickupCity, "");
assert.equal(noRouteParsed.dropCity, "");
assert.equal(noRouteParsed.complete, false, JSON.stringify(noRouteParsed));



assert.equal(noVehicleParsed.complete, true);
assert.equal(noVehicleParsed.vehicleType, "Any Vehicle");

const noDateWithExplicitTime = "REQUIRED INNOVA CRYSTA\nPickup: Jaipur\nDrop: Delhi\nTime: 8:00 PM\nContact: 9414212892";
const noDateParsed = production.parseWhatsAppDutyForAutoPublish(noDateWithExplicitTime, "", now);
assert.equal(noDateParsed.complete, true);
assert.equal(noDateParsed.dutyDate, production.getIndiaDutyTimeDefaults(now, 30).todayDate);
assert.equal(noDateParsed.dutyTime, "20:00");

const pastTimeWithoutDate = "REQUIRED INNOVA CRYSTA\nPickup: Jaipur\nDrop: Delhi\nTime: 7:00 AM\nContact: 9414212892";
const pastTimeWithoutDateParsed = production.parseWhatsAppDutyForAutoPublish(
  pastTimeWithoutDate, "", new Date("2026-12-11T10:36:30Z")
);
assert.equal(pastTimeWithoutDateParsed.complete, true);
assert.equal(pastTimeWithoutDateParsed.dutyDate, production.getIndiaDutyTimeDefaults(new Date("2026-12-11T10:36:30Z"), 30).todayDate);
assert.equal(pastTimeWithoutDateParsed.dutyTime, "07:00");

const noTimeWithExplicitDate = "REQUIRED INNOVA CRYSTA\nPickup: Jaipur\nDrop: Delhi\nDate: 11/12/2026\nContact: 9414212892";
const noTimeParsed = production.parseWhatsAppDutyForAutoPublish(noTimeWithExplicitDate, "", now);
assert.equal(noTimeParsed.complete, true);
assert.equal(noTimeParsed.dutyDate, "2026-12-11");
assert.equal(noTimeParsed.dutyTime, production.getIndiaDutyTimeDefaults(now, 30).futureTime);

const urgentMissingSchedule = "URGENT GADI CHAHIYE\nPickup: Jaipur\nDrop: Delhi\nVehicle: Ertiga\nContact: 9414212892";
const urgentParsed = production.parseWhatsAppDutyForAutoPublish(urgentMissingSchedule, "", now);
assert.equal(urgentParsed.isUrgentRequest, true);
assert.equal(urgentParsed.complete, true);
assertDefaultSchedule(urgentParsed, now, "today", "future");

// Explicit relative dates are supported; absent dates and times use India-local defaults.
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

const afterIndiaMidnight = new Date("2026-12-11T18:40:00Z");
assertRelativeDutyDate("today", "2026-12-12", afterIndiaMidnight);
assertRelativeDutyDate("tomorrow", "2026-12-13", afterIndiaMidnight);
assertRelativeDutyDate("parson", "2026-12-14", afterIndiaMidnight);

const explicitDateWins = "REQUIRED INNOVA CRYSTA\nPickup: Jaipur\nDrop: Delhi\nDate: 14/12/2026 (tomorrow)\nTime: 8:00 AM\nContact: 9414212892";
assert.equal(production.parseWhatsAppDutyForAutoPublish(explicitDateWins, "", now).dutyDate, "2026-12-14");

const stale = "REQUIRED INNOVA CRYSTA\nPickup: Jaipur\nDrop: Delhi\nDate: 10/12/2026\nTime: 8:00 AM\nContact: 9414212892";
assert.equal(production.parseWhatsAppDutyForAutoPublish(stale, "", now).complete, true);


const multiStopBooking = "Booking\nJaipur Salasar Churu Jaipur drop round trip\nDesire ya Aura top model\nFull day\nUrgent\nShri Gaytri Mata tour and travels Churu\n7340629004";
assert.equal(production.isWhatsAppAvailableVehicleMessage(multiStopBooking), false);
assert.equal(production.isWhatsAppDutyRequestMessage(multiStopBooking), true);
assert.equal(
  production.parseWhatsAppDutyForAutoPublish(multiStopBooking, "", new Date("2026-12-12T05:43:00Z")).complete,
  false
);

const multiRoute = "REQUIRED Ertiga\nJaipur to Delhi\nAjmer to Jaipur\nDate: 11/12/2026\nTime: 8:00 AM\nContact: 9414212892";
assert.equal(production.parseWhatsAppDutyForAutoPublish(multiRoute, "", now).complete, false);

const multiVehicle = "REQUIRED Innova Crysta or Ertiga\nPickup: Jaipur\nDrop: Delhi\nDate: 11/12/2026\nTime: 8:00 AM\nContact: 9414212892";
const multiVehicleParsed = production.parseWhatsAppDutyForAutoPublish(multiVehicle, "", now);
assert.equal(multiVehicleParsed.complete, true);
assert.equal(multiVehicleParsed.vehicleType, "Any Vehicle");

const appAd = "CABZZY Booking Post Karo Driver Direct Connect Karo\nInnova Crysta\nJaipur to Delhi\nDate 11/12/2026\nTime 8:00 AM\nContact 9414212892";
assert.equal(production.parseWhatsAppDutyForAutoPublish(appAd, "", now).complete, false);

// Commercial website advertisements are ignored even when they include a contact number.
const googleWebsitePromotion = "📷 अब गूगल से भी बुकिंग आएगी\\n\\nअपने बिजनेस की वेबसाइट बनाएं केवल 999/- Only \\n\\nअधिक जानकारी के लिए संपर्क करें 👇\\n9506210890";
assert.equal(production.isWhatsAppDutyRequestMessage(googleWebsitePromotion), false);
assert.equal(production.getWhatsAppInboxMessageType(googleWebsitePromotion), "other");
assert.equal(production.getWhatsAppInboxInitialStatus(googleWebsitePromotion), "ignored");

// Broad taxi-company brochures without a passenger route are promotions, not duties.
const allIndiaTaxiBrochure = [
  "KOLYASKA HOSPITALITY AND TOURISM",
  "Reliable taxi service for a single traveller to large groups",
  "All major tourist destinations across Uttar Pradesh",
  "Sedan, SUV and Tempo Traveller available",
  "For booking and details contact our office"
].join("\n");
assert.equal(production.isWhatsAppAdvertisementMessage(allIndiaTaxiBrochure), true);
assert.equal(production.isWhatsAppDutyRequestMessage(allIndiaTaxiBrochure), false);
assert.equal(production.getWhatsAppInboxMessageType(allIndiaTaxiBrochure), "available_vehicle");
assert.equal(production.getWhatsAppInboxInitialStatus(allIndiaTaxiBrochure), "ignored");
// A real route remains a duty even when the sender is a taxi company.
const taxiCompanyRoute = "Reliable Taxi Service\nPickup: Jaipur\nDrop: Delhi\nVehicle: Sedan\nContact: 9414212892";
assert.equal(production.isWhatsAppDutyRequestMessage(taxiCompanyRoute), true);

// A future Google-booking promise alone is also an advertisement, not a trip request.
const googleBookingPromotion = "अब गूगल से भी बुकिंग आएगी";
assert.equal(production.isWhatsAppDutyRequestMessage(googleBookingPromotion), false);
assert.equal(production.getWhatsAppInboxMessageType(googleBookingPromotion), "other");
assert.equal(production.getWhatsAppInboxInitialStatus(googleBookingPromotion), "ignored");


// WhatsApp group announcements that promote the app must never become trips.
// A URL containing "taxi" is not a vehicle request, and "सभी भाइयों से निवेदन है"
// is a group appeal, not a pickup-to-drop route.
const appPromotionMessage = "📷 🚨 सबसे पहले Booking पानी है? तो App डाउनलोड करें! 🚖\n\nसभी भाइयों से निवेदन है 🙏\n\nअब नई All India One Way और Round Trip Bookings लगभग 10 मिनट बाद ही WhatsApp Groups में शेयर होंगी।\n\n⏳ 10 मिनट पहले Booking पाने का मौका न गंवाएं!\n\n📲 आज ही App डाउनलोड करें।\nhttps://play.google.com/store/apps/details?id=com.taxi.call_taxi_partner\n📲 I phone user download now\nhttps://apps.apple.com/in/app/gora-cabs/id6840905228\n📌 Whatsapp chanal all india\nhttps://whatsapp.com/channel/0029VbDwXMVGk1FpeB05Fo3Q\n🎥 Youtube Link\nhttps://youtube.com/@gorataxipartner\n🖇️ WhatsApp community\nhttps://chat.whatsapp.com/KInGBxSqAoOCn0qyXOSRE5\n🆔 Instagram\nhttps://www.instagram.com/gorataxi.india\nHelpline - 9694991963\n@all";
assert.equal(production.isWhatsAppDutyRequestMessage(appPromotionMessage), false);
assert.equal(production.getWhatsAppInboxMessageType(appPromotionMessage), "other");
assert.equal(production.getWhatsAppInboxInitialStatus(appPromotionMessage), "ignored");
assert.equal(production.isWhatsAppPendingReviewMessage(appPromotionMessage), false);

const genericGroupAppeal = "सभी भाइयों से निवेदन है 🙏\nअब नई One Way और Round Trip Bookings 10 मिनट बाद शेयर होंगी।\nHelpline 9694991963";
assert.equal(production.isWhatsAppDutyRequestMessage(genericGroupAppeal), false);
assert.equal(production.getWhatsAppInboxInitialStatus(genericGroupAppeal), "ignored");

// A real trip remains a duty even when an app-promotion footer is appended.
const realDutyWithAppFooter = "REQUIRED\nPickup: Jaipur\nDrop: Delhi\nVehicle: Innova\nOne Way Drop\nDate: 15/12/2026\nTime: 8:00 AM\nContact: 9414212892\nआज ही App डाउनलोड करें https://play.google.com/store/apps/details?id=com.taxi.call_taxi_partner";
assert.equal(production.isWhatsAppDutyRequestMessage(realDutyWithAppFooter), true);
assert.equal(production.getWhatsAppInboxMessageType(realDutyWithAppFooter), "duty");

// Hindi "से <destination> ड्रॉप <vehicle>" must not leak trailing details into the city.
const hindiDropBooking = "Booking Booking\n\nउज्जैन से ॐकारेश्वर ड्रॉप स्विफ्ट डिजायर करियर वाली चाहिए कल सुबह 08:00 बजे पिक अप ।\n\nभाड़ा - 1800/- मात्र\n\nसंपर्क करें -\n+91 7828346937\n(ट्रैवल तांगा टूरिज्म उज्जैन)";
assert.equal(production.getWhatsAppInboxMessageType(hindiDropBooking), "duty");
const hindiDropParsed = production.parseWhatsAppDutyForAutoPublish(hindiDropBooking, "", now);
assert.equal(hindiDropParsed.pickupCity, "उज्जैन");
assert.equal(hindiDropParsed.dropCity, "ओंकारेश्वर");
assert.equal(hindiDropParsed.vehicleType, "Dzire");
assert.equal(hindiDropParsed.tripType, "one_way");
assert.equal(hindiDropParsed.dutyDate, "2026-12-11");
assert.equal(hindiDropParsed.dutyTime, "08:00");
assert.equal(hindiDropParsed.payoutRupees, "1800");
assert.equal(hindiDropParsed.contactPhone, "7828346937");
assert.equal(hindiDropParsed.complete, true, JSON.stringify(hindiDropParsed));

// A natural-language booking with a route embedded after its written date.
const embeddedMukteshwarBooking = "Koi bhai Mukteshwar (kumaon wala) ka rehne wala jiske pass dezire ya aura ho ek booking h 24 December ki Mukteshwar to dehradun.....jo bhi bhai Mukteshwar ka ho iss no. M call krein 7060366830";
assert.equal(production.getWhatsAppInboxMessageType(embeddedMukteshwarBooking), "duty");
const embeddedMukteshwarParsed = production.parseWhatsAppDutyForAutoPublish(embeddedMukteshwarBooking, "", now);
assert.equal(embeddedMukteshwarParsed.pickupCity, "Mukteshwar");
assert.equal(embeddedMukteshwarParsed.dropCity, "dehradun");
assert.equal(embeddedMukteshwarParsed.vehicleType, "Any Vehicle");
assert.equal(embeddedMukteshwarParsed.dutyDate, "2026-12-24");
assert.equal(embeddedMukteshwarParsed.contactPhone, "7060366830");
assert.equal(embeddedMukteshwarParsed.complete, true, JSON.stringify(embeddedMukteshwarParsed));

// Hindi booking and vehicle-need messages must remain valid duty requests.
const hindiBookingDuty = "बुकिंग\\nJaipur se Delhi drop\\nInnova\\nकल सुबह 8 बजे\\n9414212892";
assert.equal(production.isWhatsAppDutyRequestMessage(hindiBookingDuty), true);
assert.equal(production.getWhatsAppInboxMessageType(hindiBookingDuty), "duty");
const hindiChahiyeDuty = "जयपुर से दिल्ली के लिए इनोवा चाहिए\\nकल सुबह 8 बजे\\n9414212892";
assert.equal(production.isWhatsAppDutyRequestMessage(hindiChahiyeDuty), true);
assert.equal(production.getWhatsAppInboxMessageType(hindiChahiyeDuty), "duty");

// A genuine request stays eligible even if an advertising footer is appended.
const dutyWithWebsiteFooter = googleWebsitePromotion + "\\nजयपुर से दिल्ली के लिए इनोवा चाहिए";
assert.equal(production.isWhatsAppDutyRequestMessage(dutyWithWebsiteFooter), true);

const spacedRequiredDuty = "🇷 🇪 🇶 🇺 🇮 🇷 🇪 🇩\nवनवे ड्रॉप ट्रिप\nONLY SEDAN\nरतनगढ टू चितोडगढ ड्रॉप\nPick up time - 9:00AM\nPickup Date - 12/12/2026\n9667076240\n9414086258";
assert.equal(production.isWhatsAppDutyRequestMessage(spacedRequiredDuty), true);
const spacedRequiredParsed = production.parseWhatsAppDutyForAutoPublish(spacedRequiredDuty, "", new Date("2026-12-11T08:00:00Z"));
assert.equal(spacedRequiredParsed.complete, true, JSON.stringify(spacedRequiredParsed));
assert.ok(["9667076240","9414086258"].includes(spacedRequiredParsed.contactPhone));

const supply = "Ek new model Swift Dzire permit Aaj Raat 1:00 baje Delhi airport per free ho rahi hai\nKisi bhai ke pass Delhi se Bareilly ka koi kam ho to sampark Karen 8057419981";
assert.equal(production.isWhatsAppAvailableVehicleMessage(supply), true);
assert.equal(production.parseWhatsAppDutyForAutoPublish(supply, "", now).complete, false);

const twoVehicleRequest = "PICKUP PICKUP PICKUP PICKUP\nNEED ETIOS DEZIRE\nJAMMU TO PATIALA\nTIME CURRENT\nNEAT AND CLEAN CAB\nANYONE INTERESTED CAN CALL\nSHERRY NAGRA\n6280543021";
const twoVehicleParsed = production.parseWhatsAppDutyForAutoPublish(
  twoVehicleRequest, "", new Date("2026-12-11T12:40:00Z")
);
assert.equal(twoVehicleParsed.pickupCity, "JAMMU");
assert.equal(twoVehicleParsed.dropCity, "PATIALA");
assert.equal(twoVehicleParsed.vehicleType, "Any Vehicle");
assertDefaultSchedule(twoVehicleParsed, new Date("2026-12-11T12:40:00Z"), "today", "future");
assert.equal(twoVehicleParsed.contactPhone, "6280543021");
assert.equal(twoVehicleParsed.complete, true, JSON.stringify(twoVehicleParsed));

const hyphenatedRouteRequest = "NEED ERTIGA W/C\nTIME 4 P.m\nJAMMU - UNA\n91150-23023";
const hyphenatedRouteParsed = production.parseWhatsAppDutyForAutoPublish(
  hyphenatedRouteRequest, "", new Date("2026-12-11T12:40:00Z")
);
assert.equal(hyphenatedRouteParsed.pickupCity, "JAMMU");
assert.equal(hyphenatedRouteParsed.dropCity, "UNA");
assert.equal(hyphenatedRouteParsed.vehicleType, "Ertiga");
assert.equal(hyphenatedRouteParsed.dutyDate, production.getIndiaDutyTimeDefaults(new Date("2026-12-11T12:40:00Z"), 30).todayDate);
assert.equal(hyphenatedRouteParsed.dutyTime, "16:00");
assert.equal(hyphenatedRouteParsed.complete, true, JSON.stringify(hyphenatedRouteParsed));

const dottedToRequest = "Required Sadan Jaipur to. Udaipur 9057828261";
const dottedToParsed = production.parseWhatsAppDutyForAutoPublish(
  dottedToRequest, "", new Date("2026-12-11T12:40:00Z")
);
assert.equal(dottedToParsed.pickupCity, "Jaipur");
assert.equal(dottedToParsed.dropCity, "Udaipur");
assert.equal(dottedToParsed.vehicleType, "Sedan");
assertDefaultSchedule(dottedToParsed, new Date("2026-12-11T12:40:00Z"), "today", "future");
assert.equal(dottedToParsed.complete, true, JSON.stringify(dottedToParsed));

const multiRouteVehicleOffer = "SEDAN DZIRE AVAILABLE FOR BOOKING\nAvailable Routes:\n1. Sonpur to Siwan\n2. Sonpur to Gopalganj\nअगर इन रूटों पर किसी को गाड़ी की जरूरत हो तो संपर्क करें। 7091207699";
assert.equal(production.isWhatsAppAvailableVehicleMessage(multiRouteVehicleOffer), true);
assert.equal(production.isWhatsAppDutyRequestMessage(multiRouteVehicleOffer), false);
// A real Booking Available header still wins when an additional route-list heading is present.
const bookingAvailableWithRoutesHeader = "BOOKING AVAILABLE\nAvailable Routes:\nPickup: Jaipur\nDrop: Delhi\nVehicle: Sedan\nContact: 9414212892";
assert.equal(production.isWhatsAppAvailableVehicleMessage(bookingAvailableWithRoutesHeader), false);
assert.equal(production.isWhatsAppDutyRequestMessage(bookingAvailableWithRoutesHeader), true);
assert.equal(production.isWhatsAppDutyRequestMessage(multiRouteVehicleOffer), false);

const hindiVehicleSupply = "खंडवा से इंदौर छोड़ने की सवारी या भाड़ा है तो संपर्क करो अभी से लेकर सुबह 10:00 बजे तक के छोटी गाड़ी मिल जाएगी 9329601112";
assert.equal(production.isWhatsAppAvailableVehicleMessage(hindiVehicleSupply), true);
assert.equal(production.isWhatsAppDutyRequestMessage(hindiVehicleSupply), false);

const readyDzireSupply = "Khandwa se Indore ya Ujjain ka drop ho to sampark kare Dzire redy khadi hai 8839872187";
assert.equal(production.isWhatsAppAvailableVehicleMessage(readyDzireSupply), true);
assert.equal(production.isWhatsAppDutyRequestMessage(readyDzireSupply), false);

const hindiSpellingNeed = "बुकिंग बुकिंग\nराउ मऊ टोल के पास से उज्जैन ड्रॉप sedan गाड़ी चाइये अर्जेंट\nराउ के पास वाले कॉल करें\n62614027281";
assert.equal(production.isWhatsAppAvailableVehicleMessage(hindiSpellingNeed), false);
assert.equal(production.isWhatsAppDutyRequestMessage(hindiSpellingNeed), true);

const romanSpellingNeed = "Chahie chahie\nTempo Traveller 17 set\nJaisalmer se Jodhpur\nM.8619752796";
assert.equal(production.isWhatsAppAvailableVehicleMessage(romanSpellingNeed), false);
assert.equal(production.isWhatsAppDutyRequestMessage(romanSpellingNeed), true);

const scheduledPickupRequest = "किसी भाई की गाड़ी कल दिन में 1:00 बजे परी चौक हो तो संपर्क कर सकते हैं परी चौक से दिल्ली चिड़ियाघर आना जाना है 1:00 बजे पिकअप है शाम को 5 और 6 के बीच में गाड़ी फ्री हो जाएगी छोटी गाड़ी वाले ही संपर्ककरें 7310845213";
assert.equal(production.isWhatsAppAvailableVehicleMessage(scheduledPickupRequest), false);
assert.equal(production.isWhatsAppDutyRequestMessage(scheduledPickupRequest), true);

// Grouped notifications are split per chat; ads/supply-only messages are handled independently.
const intakeStart=source.indexOf('app.post("/api/admin/whatsapp-duties"');
const intakeEnd=source.indexOf('app.get("/api/admin/whatsapp-duties"',intakeStart);
assert(intakeStart>=0&&intakeEnd>intakeStart);
const intake=source.slice(intakeStart,intakeEnd);
assert(intake.includes("splitWhatsAppNotificationMessages(groupName, senderName, senderPhone, message)"));
assert(intake.includes("for (const item of notificationMessages)"));
assert(intake.includes("const initialStatus = item.unparsedBundle ? \"pending\" : getWhatsAppInboxInitialStatus(individualMessage);"));
assert(intake.includes("const parsed = !item.unparsedBundle"));
assert(intake.includes("slice(0, 50000)"));
const retryStart=source.indexOf("async function retryPendingWhatsAppDutyRows()");
const retryEnd=source.indexOf("function startWhatsAppPendingRetryScheduler()",retryStart);
assert(retryStart>0&&retryEnd>retryStart);
const retry=source.slice(retryStart,retryEnd);
assert(retry.includes('const messageType = getWhatsAppInboxMessageType(row.message_text);'));
assert(retry.includes('if (messageType === "available_vehicle") continue;'));
assert(source.includes('app.post("/api/admin/whatsapp-duties/:id/publish-available"'));
assert(!source.includes("autoPublishWhatsAppAvailableVehicle"));
assert(!source.includes("parseWhatsAppAvailableVehicle"));
assert(!source.includes("ignoredCandidates"));
assert(!source.includes("const recover = await pool.query("));
assert(source.includes("ON CONFLICT DO NOTHING"));

// Regression: emoji-arrow route separators and "Vehicle Type ... READY" in a
// BOOKING BOOKING post describe a real requirement, not a vehicle supply ad.
const puneIgatpuriReady = [
  "🚘 BOOKING BOOKING 🚘",
  "💥 ONE WAY DROP 💥",
  "👉 पुणे ➡️ इगतपुरी",
  "🚗 Vehicle Type: Ertiga",
  "⏰ Time: Urgent",
  "✨ Jay Ambe Tours & Travels ✨",
  "👤 Chetan Bhavsar",
  "📞 97675 57755"
].join("\n");
assert.equal(production.isWhatsAppAvailableVehicleMessage(puneIgatpuriReady), false);
assert.equal(production.isWhatsAppDutyRequestMessage(puneIgatpuriReady), true);
const puneIgatpuriParsed = production.parseWhatsAppDutyForAutoPublish(
  puneIgatpuriReady, "", new Date("2026-12-12T07:22:00Z")
);
assert.equal(puneIgatpuriParsed.pickupCity, "पुणे");
assert.equal(puneIgatpuriParsed.dropCity, "इगतपुरी");
assert.equal(puneIgatpuriParsed.vehicleType, "Ertiga");
assert.equal(puneIgatpuriParsed.tripType, "one_way");
assertDefaultSchedule(puneIgatpuriParsed, new Date("2026-12-12T07:22:00Z"), "today", "future");
assert.equal(puneIgatpuriParsed.contactPhone, "9767557755");
assert.equal(puneIgatpuriParsed.complete, true, JSON.stringify(puneIgatpuriParsed));

// "Any small car empty on this route, call" is a passenger-side requirement.
const delhiKishangarhAnyCar = "दिल्ली एयरपोर्ट से किशनगढ़ डरोप पर कोई छोटी गाड़ी खाली हो तो कॉल करें 9636303049 रुद टैक्सी सर्विस मुकेश बना किशनगढ़";
assert.equal(production.isWhatsAppAvailableVehicleMessage(delhiKishangarhAnyCar), false);
assert.equal(production.isWhatsAppDutyRequestMessage(delhiKishangarhAnyCar), true);
const delhiKishangarhParsed = production.parseWhatsAppDutyForAutoPublish(
  delhiKishangarhAnyCar, "", new Date("2026-12-12T07:22:00Z")
);
assert.equal(delhiKishangarhParsed.pickupCity, "दिल्ली एयरपोर्ट");
assert.equal(delhiKishangarhParsed.dropCity, "किशनगढ़");
assert.equal(delhiKishangarhParsed.vehicleType, "Any Vehicle");
assertDefaultSchedule(delhiKishangarhParsed, new Date("2026-12-12T07:22:00Z"), "today", "future");
assert.equal(delhiKishangarhParsed.contactPhone, "9636303049");
assert.equal(delhiKishangarhParsed.complete, true, JSON.stringify(delhiKishangarhParsed));

// Genuine request with no phone must be kept for Pending Review, never Ignored.
const travellerNoPhone = "Traveller gadi chahie 24 seater Bhilai se manpat jaane ke liye 24 tarikh ko jana hai";
assert.equal(production.isWhatsAppAvailableVehicleMessage(travellerNoPhone), false);
assert.equal(production.isWhatsAppDutyRequestMessage(travellerNoPhone), true);
assert.equal(
  production.parseWhatsAppDutyForAutoPublish(travellerNoPhone, "", new Date("2026-12-12T07:22:00Z")).complete,
  false
);

// Structured app booking with route and schedule but no contact is retained for review.
const rydeNoContact = "Vehicle Requirement - Ryde Booking Service\nPickup: Ujjain\nDrop: Omkareshwar\nDate: 12-12-2026\nTime: 12:20 PM\nCar Type: SUV (ERTIGA/RUMION)\nTrip Type: One Way\nBooking Price: 2200";
assert.equal(production.isWhatsAppAvailableVehicleMessage(rydeNoContact), false);
assert.equal(production.isWhatsAppDutyRequestMessage(rydeNoContact), true);
assert.equal(
  production.parseWhatsAppDutyForAutoPublish(rydeNoContact, "", new Date("2026-12-12T07:22:00Z")).complete,
  false
);

// Genuine supply ads continue to be ignored.
const multipleRouteSupply = "Maruti Ertiga Available in Lakhisarai\nLakhisarai to Patna\nLakhisarai to Hajipur\nKoi Booking ho to call kare\n7061966553, 8789714075";
assert.equal(production.isWhatsAppAvailableVehicleMessage(multipleRouteSupply), true);
assert.equal(production.isWhatsAppDutyRequestMessage(multipleRouteSupply), false);
const freeDzireSupply = "Free Free free\nCar -Sedan Dzire\nLocation -Pink city Jaipur\nTime -2pm Today\nKisi bhai k pass Gurgaon Delhi ka Drop ho to plz contact kre\nContact no-7042359420";
assert.equal(production.isWhatsAppAvailableVehicleMessage(freeDzireSupply), true);
assert.equal(production.isWhatsAppDutyRequestMessage(freeDzireSupply), false);


// Regression: available cars posted as supply offers must be ignored even when
// the text says "if anyone needs a car", while passenger-side empty-car requests
// must remain genuine duty requests.
const bhopalAvailableDzire = "🚖 AVAILABLE – AVAILABLE – AVAILABLE 🚖\n🚘 NEW MODEL DZIRE 4+1 SEATER\nभोपाल रानी कमलापति रेलवे स्टेशन पर गाड़ी तैयार खड़ी है।\nONE WAY DROP SERVICE\n1. भोपाल ➡️ देवास\n2. भोपाल ➡️ इंदौर\n3. भोपाल ➡️ उज्जैन\nजिस किसी भाई को गाड़ी की आवश्यकता हो, तुरंत संपर्क करें।\n9098136697";
assert.equal(production.isWhatsAppAvailableVehicleMessage(bhopalAvailableDzire), true);
assert.equal(production.isWhatsAppDutyRequestMessage(bhopalAvailableDzire), false);

const ujjainReadyDzireSupply = "New Dzire ujjain hari fatak pr reddy khadi h indore ka drop ho to bataye 8959999956";
assert.equal(production.isWhatsAppAvailableVehicleMessage(ujjainReadyDzireSupply), true);
assert.equal(production.isWhatsAppDutyRequestMessage(ujjainReadyDzireSupply), false);

// Explicit Route labels must take precedence over unrelated "X to Y" app headers.
const expressFoodRoute = "EXPRESS FOOD to BSNL Store | SAFAR MITRA\nBOOKING BOOKING\nDate: 12-12-2026\nTime: 11:30 PM\nRoute: Samastipur To Bahera\nAmount:?\nVehicle: SUV (one way)\nContact number 9843765666";
const expressFoodParsed = production.parseWhatsAppDutyForAutoPublish(
  expressFoodRoute, "", new Date("2026-12-12T12:26:00Z")
);
assert.equal(expressFoodParsed.pickupCity, "Samastipur");
assert.equal(expressFoodParsed.dropCity, "Bahera");
assert.equal(expressFoodParsed.vehicleType, "SUV");
assert.equal(expressFoodParsed.tripType, "one_way");
assert.equal(expressFoodParsed.dutyDate, "2026-12-12");
assert.equal(expressFoodParsed.dutyTime, "23:30");
assert.equal(expressFoodParsed.complete, true, JSON.stringify(expressFoodParsed));

// A combined Pickup line can contain both cities and the word "Drop".
const combinedPickupRoute = "BOOKING BOOKING\nVehicle: New Sedan\nPickup: Patna Bakarganj To Kolkata Airport Drop.\nDate: 13/12/2026\nTime: 06:00 AM\nContact: 8877602182";
const combinedPickupParsed = production.parseWhatsAppDutyForAutoPublish(
  combinedPickupRoute, "", new Date("2026-12-12T12:26:00Z")
);
assert.equal(combinedPickupParsed.pickupCity, "Patna Bakarganj");
assert.equal(combinedPickupParsed.dropCity, "Kolkata Airport");
assert.equal(combinedPickupParsed.dutyDate, "2026-12-13");
assert.equal(combinedPickupParsed.dutyTime, "06:00");
assert.equal(combinedPickupParsed.complete, true, JSON.stringify(combinedPickupParsed));

// The word "Drop" in a destination label must not conflict with ROUND TRIP.
const roundTripWithDropLabel = "BOOKING REQUIRED\nCAR SEDAN\nPICKUP: PUNE SWARGATE\nDROP: WARDHA\nROUND TRIP 2 DAY'S\nTIME: 9.30 PM\nCONTACT: 8530472526";
const roundTripWithDropParsed = production.parseWhatsAppDutyForAutoPublish(
  roundTripWithDropLabel, "", new Date("2026-12-12T12:26:00Z")
);
assert.equal(roundTripWithDropParsed.pickupCity, "PUNE SWARGATE");
assert.equal(roundTripWithDropParsed.dropCity, "WARDHA");
assert.equal(roundTripWithDropParsed.tripType, "round_trip");
assert.equal(roundTripWithDropParsed.complete, true, JSON.stringify(roundTripWithDropParsed));

// "Indore mein kisi ki Artika khali ho ... Ujjain ka drop" is a request,
// not a vehicle-availability offer.
const indoreUjjainEmptyArtika = "Indore mein kisi ki artika Khali ho to call karo Ujjain ka drop hai 7974737573";
assert.equal(production.isWhatsAppAvailableVehicleMessage(indoreUjjainEmptyArtika), false);
assert.equal(production.isWhatsAppDutyRequestMessage(indoreUjjainEmptyArtika), true);
const indoreUjjainParsed = production.parseWhatsAppDutyForAutoPublish(
  indoreUjjainEmptyArtika, "", new Date("2026-12-12T12:26:00Z")
);
assert.equal(indoreUjjainParsed.pickupCity, "Indore");
assert.equal(indoreUjjainParsed.dropCity, "Ujjain");
assert.equal(indoreUjjainParsed.complete, true, JSON.stringify(indoreUjjainParsed));


// Urgent Hindi demand must not be discarded because the message also says
// "जो भी भाई उपलब्ध हों". It is a passenger requirement, not a supply ad.
const urgentHindiInnova = "🚘 इनोवा क्रिस्टा की अर्जेंट आवश्यकता\nकल सुबह 1:00 बजे मंडावा से दिल्ली खान मार्केट के लिए इनोवा क्रिस्टा चाहिए।\nकिराया: ₹6,000/-\nजो भी भाई उपलब्ध हों, कृपया संपर्क करें।\nअजय चौधरी\n7296993346";
assert.equal(production.isWhatsAppAvailableVehicleMessage(urgentHindiInnova), false);
assert.equal(production.isWhatsAppDutyRequestMessage(urgentHindiInnova), true);
const urgentHindiInnovaParsed = production.parseWhatsAppDutyForAutoPublish(
  urgentHindiInnova, "", new Date("2026-12-12T12:30:00Z")
);
assert.equal(urgentHindiInnovaParsed.pickupCity, "मंडावा");
assert.equal(urgentHindiInnovaParsed.dropCity, "दिल्ली खान मार्केट");
assert.equal(urgentHindiInnovaParsed.dutyDate, "2026-12-13");
assert.equal(urgentHindiInnovaParsed.dutyTime, "01:00");
assert.equal(urgentHindiInnovaParsed.complete, true, JSON.stringify(urgentHindiInnovaParsed));

// Gujarati "બુકિંગ / અર્જન્ટ / Ahmedabad ટુ Rajkot" is a real booking request.
const gujaratiBookingRequest = "🙋 બુકિંગ 🙋\n🚖. Ertiga .w.c\n⏰. અર્જન્ટ\nઅમદાવાદ ટુ રાજકોટ\nહુસેન મેમણ\n9712412142";
assert.equal(production.isWhatsAppAvailableVehicleMessage(gujaratiBookingRequest), false);
assert.equal(production.isWhatsAppDutyRequestMessage(gujaratiBookingRequest), true);
const gujaratiBookingParsed = production.parseWhatsAppDutyForAutoPublish(
  gujaratiBookingRequest, "", new Date("2026-12-12T12:30:00Z")
);
assert.equal(gujaratiBookingParsed.pickupCity, "અમદાવાદ");
assert.equal(gujaratiBookingParsed.dropCity, "રાજકોટ");
assert.equal(gujaratiBookingParsed.vehicleType, "Ertiga");
assert.equal(gujaratiBookingParsed.complete, true, JSON.stringify(gujaratiBookingParsed));

// A real vehicle request without a route remains Pending Review, not Ignored.
const needVolvoCoach = "Need Volvo\n50 seater\nPh 7340833859\nJaggu airline";
assert.equal(production.isWhatsAppAvailableVehicleMessage(needVolvoCoach), false);
assert.equal(production.isWhatsAppDutyRequestMessage(needVolvoCoach), true);
const needVolvoCoachParsed = production.parseWhatsAppDutyForAutoPublish(
  needVolvoCoach, "", new Date("2026-12-12T12:30:00Z")
);
assert.equal(needVolvoCoachParsed.pickupCity, "");
assert.equal(needVolvoCoachParsed.dropCity, "");
assert.equal(needVolvoCoachParsed.complete, false, JSON.stringify(needVolvoCoachParsed));

// Local spelling "doper" also means afternoon: 01:00 must be 13:00.
const doperAfternoonBooking = "REQUIRED SEDAN\nPickup: Jaipur\nDrop: Ajmer\nDate: 31/12/2026\nTime: Aaj doper ko 01:00 baje\nContact: 9414212892";
const doperAfternoonParsed = production.parseWhatsAppDutyForAutoPublish(
  doperAfternoonBooking, "", new Date("2026-12-31T06:50:00Z")
);
assert.equal(doperAfternoonParsed.complete, true, JSON.stringify(doperAfternoonParsed));
assert.equal(doperAfternoonParsed.dutyTime, "13:00");
assert.equal(doperAfternoonParsed.dutyTimeAmPm, "01:00 PM");

// Hindi afternoon wording must keep 5:10 PM as 17:10, not 05:10 AM.
const hindiAfternoonBooking = "बुकिंग सूचना\nदिनांक: 12-12-2026\nरिपोर्टिंग समय: दोपहर 5:10 बजे\nवाहन: स्विफ्ट डिजायर\nरूट : उज्जैन जंतर मंतर→ इंदौर बड़ा गणपति ड्रॉप\nबुकिंग राशि: 800/-\nसंपर्क नंबर 8305357150";
const hindiAfternoonParsed = production.parseWhatsAppDutyForAutoPublish(
  hindiAfternoonBooking, "", new Date("2026-12-12T11:25:00Z")
);
assert.equal(hindiAfternoonParsed.pickupCity, "उज्जैन जंतर मंतर");
assert.equal(hindiAfternoonParsed.dropCity, "इंदौर बड़ा गणपति");
assert.equal(hindiAfternoonParsed.vehicleType, "Dzire");
assert.equal(hindiAfternoonParsed.dutyTime, "17:10");
assert.equal(hindiAfternoonParsed.dutyTimeAmPm, "05:10 PM");
assert.equal(hindiAfternoonParsed.complete, true, JSON.stringify(hindiAfternoonParsed));


// A parenthetical destination area is part of the drop city and must not leave
// an otherwise complete Jaipur-to-Delhi booking stuck in Pending Review.
const parentheticalDestination = "TAXI REQUIRED\n(One - WAY)\nJaipur to Delhi (nangloi)\nDATE 12-12-2026\nNew sedan 07:00pM\n9571317243";
const parentheticalParsed = production.parseWhatsAppDutyForAutoPublish(
  parentheticalDestination, "", new Date("2026-12-12T12:30:00Z")
);
assert.equal(parentheticalParsed.pickupCity, "Jaipur");
assert.equal(parentheticalParsed.dropCity, "Delhi nangloi");
assert.equal(parentheticalParsed.dutyTime, "19:00");
assert.equal(parentheticalParsed.complete, true, JSON.stringify(parentheticalParsed));

// "Need Volvo 50 seater" is a real incomplete request, so keep it for review.
const needVolvo = "Need Volvo\n50 seater\nPh 7340833859";
const needVolvoParsed = production.parseWhatsAppDutyForAutoPublish(
  needVolvo, "", new Date("2026-12-12T12:30:00Z")
);
assert.equal(needVolvoParsed.vehicleType, "Volvo");
assert.equal(needVolvoParsed.isDutyRequest, true);
assert.equal(needVolvoParsed.complete, false, JSON.stringify(needVolvoParsed));

// Evening 6:30 must stay 18:30, never 06:30 AM.
const eveningSixThirty = "Required required\nPickup: Jaipur Airport\nDrop: Jodhpur\nOnly Innova Crysta\nTime: शाम 6:30 बजे\nContact: 8890519157";
const eveningSixThirtyParsed = production.parseWhatsAppDutyForAutoPublish(
  eveningSixThirty, "", new Date("2026-12-12T11:25:00Z")
);
assert.equal(eveningSixThirtyParsed.dutyTime, "18:30");
assert.equal(eveningSixThirtyParsed.dutyTimeAmPm, "06:30 PM");
assert.equal(eveningSixThirtyParsed.complete, true, JSON.stringify(eveningSixThirtyParsed));

// Tomorrow/Morning hints and the default schedule use India-local time.
const tomorrowMorning = production.parseWhatsAppDutyForAutoPublish(
  "Required Sedan\nPickup: Jaipur\nDrop: Delhi\nTomorrow Morning 8:00 AM\nContact: 9414212892", "", now
);
assert.equal(tomorrowMorning.dutyDate, "2026-12-11");
assert.equal(tomorrowMorning.dutyTime, "08:00");
assert.equal(tomorrowMorning.complete, true, JSON.stringify(tomorrowMorning));
const morningOnly = production.parseWhatsAppDutyForAutoPublish(
  "Required Sedan\nPickup: Jaipur\nDrop: Delhi\nMorning\nContact: 9414212892", "", now
);
assert.equal(morningOnly.dutyDate, production.getIndiaDutyTimeDefaults(now, 30).todayDate);
assert.equal(morningOnly.dutyTime, "09:00");
assert.equal(morningOnly.complete, true, JSON.stringify(morningOnly));
const tomorrowNoTime = production.parseWhatsAppDutyForAutoPublish(
  "Required Sedan\nPickup: Jaipur\nDrop: Delhi\nTomorrow\nContact: 9414212892", "", now
);
assert.equal(tomorrowNoTime.dutyDate, "2026-12-11");
assert.equal(tomorrowNoTime.dutyTime, production.getIndiaDutyTimeDefaults(now, 30).futureTime);

// Hindi vehicle names must preserve the exact requested model.
const hindiInnovaCrysta = "इनोवा क्रिस्टा की अर्जेंट आवश्यकता\nकल सुबह 1:00 बजे मंडावा से दिल्ली खान मार्केट के लिए इनोवा क्रिस्टा चाहिए।\n7296993346";
const hindiInnovaParsed = production.parseWhatsAppDutyForAutoPublish(
  hindiInnovaCrysta, "", new Date("2026-12-12T12:30:00Z")
);
assert.equal(hindiInnovaParsed.vehicleType, "Innova Crysta");
// Screenshot duty: Hindi route/date and afternoon 2 PM; plus older multi-line route with expired date.
const kishan=["छोटी गाड़ी चाहिए","किशनगढ़ से दिल्ली","एयरपोर्ट जाकर एक मेंबर को पिकअप करना है नियर बाय एयरपोर्ट के पास होटल ड्राप करना है","नीट एंड क्लीन गाड़ी चाहिए","दिनांक 14 दिसंबर को दोपहर 2:00 बजे किशनगढ़ से दिल्ली","कॉन्टेक्ट 9001234471"].join("\n");
const kp=production.parseWhatsAppDutyForAutoPublish(kishan,"",new Date("2026-12-12T14:50:00Z"));
assert.equal(kp.pickupCity,"किशनगढ़");assert.equal(kp.dropCity,"दिल्ली");assert.equal(kp.vehicleType,"Small Car");assert.equal(kp.dutyDate,"2026-12-14");assert.equal(kp.dutyTime,"14:00");assert.equal(kp.dutyTimeAmPm,"02:00 PM");assert.equal(kp.contactPhone,"9001234471");assert.equal(kp.complete,true,JSON.stringify(kp));
const separate="Requirement sedan\n\nJodhpur\n\nTo\n\nHanumangarh drop\n\nTime 11:00am\n\nDate 13/11/26\n\n7568546058\nTinku singh";
const sp=production.parseWhatsAppDutyForAutoPublish(separate,"",new Date("2026-12-12T14:50:00Z"));
assert.equal(sp.pickupCity,"Jodhpur");assert.equal(sp.dropCity,"Hanumangarh");assert.equal(sp.complete,true);
// "Booking Available" and "Available Booking" are booking requests, not supply ads.
const bookingAvailableCases = [
  "BOOKING AVAILABLE\nPickup: Jaipur\nDrop: Delhi\nVehicle: Sedan\nContact: 9414212892",
  "AVAILABLE BOOKING\nPickup: Jaipur\nDrop: Ajmer\nVehicle: Ertiga\nContact: 9414213267",
  "बुकिंग अवेलेबल\nPickup: Jaipur\nDrop: Delhi\nVehicle: Sedan\nContact: 9414212892",
  "अवेलेबल बुकिंग\nPickup: Jaipur\nDrop: Kota\nVehicle: Sedan\nContact: 9414213267",
  "BOOKING\nAVAILABLE\nPickup: Jaipur\nDrop: Delhi\nVehicle: Sedan\nContact: 9414212892",
  "AVAILABLE\nBOOKING\nPickup: Jaipur\nDrop: Ajmer\nVehicle: Ertiga\nContact: 9414213267"
];
for (const message of bookingAvailableCases) {
  assert.equal(production.isWhatsAppAvailableVehicleMessage(message), false, message);
  assert.equal(production.isWhatsAppDutyRequestMessage(message), true, message);
  assert.equal(production.getWhatsAppInboxMessageType(message), "duty", message);
  const parsed = production.parseWhatsAppDutyForAutoPublish(message, "", now);
  assert.equal(parsed.complete, true, JSON.stringify({message,parsed}));
  assertDefaultSchedule(parsed, now, "today", "future");
}

// "Required" alone is still a duty lead: retain it for review instead of ignoring it.
assert.equal(production.isWhatsAppDutyRequestMessage("REQUIRED"), true);
assert.equal(production.getWhatsAppInboxMessageType("REQUIRED"), "duty");
assert.equal(production.getWhatsAppInboxInitialStatus("REQUIRED"), "pending");
const bareRequired = production.parseWhatsAppDutyForAutoPublish("REQUIRED", "", now);
assert.equal(bareRequired.isDutyRequest, true);
assert.equal(bareRequired.dutyDate, "");
assert.equal(bareRequired.dutyTime, "");
assert.equal(bareRequired.complete, false);

// A Required demand must not be reclassified as an available/free vehicle offer.
const requiredDespiteAvailable = "REQUIRED VEHICLE AVAILABLE\nPickup: Jaipur\nDrop: Delhi\nContact: 9414212892";
assert.equal(production.isWhatsAppAvailableVehicleMessage(requiredDespiteAvailable), false);
assert.equal(production.isWhatsAppDutyRequestMessage(requiredDespiteAvailable), true);
assert.equal(production.getWhatsAppInboxMessageType(requiredDespiteAvailable), "duty");



// Operational safety: availability-only vehicle offers are ignored, while genuine duty requests auto-publish or remain Pending Review.
const adminWhatsAppIntake = section(
  'app.post("/api/admin/whatsapp-duties"',
  '\napp.get("/api/admin/whatsapp-duties"',
  "Admin WhatsApp intake"
);
assert(adminWhatsAppIntake.includes("splitWhatsAppNotificationMessages(groupName, senderName, senderPhone, message)"));
assert(adminWhatsAppIntake.includes('const message = String(req.body.message || req.body.messageText || "").trim().slice(0, 50000)'));
assert(adminWhatsAppIntake.includes("for (const item of notificationMessages)"));
assert(adminWhatsAppIntake.includes('item.unparsedBundle ? "other" : getWhatsAppInboxMessageType(individualMessage)'));
assert(adminWhatsAppIntake.includes('item.unparsedBundle ? "pending" : getWhatsAppInboxInitialStatus(individualMessage)'));
assert(adminWhatsAppIntake.includes("summary.autoPublishedCount"));
assert(!adminWhatsAppIntake.includes('if (messageType === "available_vehicle") {'));
assert(adminWhatsAppIntake.includes('if (parsed?.complete && messageType !== "available_vehicle")'));
const directWhatsAppIntake = section(
  'app.post("/api/duties/import/whatsapp"',
  '\napp.post("/api/duties", requireAuth',
  "direct WhatsApp duty import"
);
assert(directWhatsAppIntake.includes('messageType === "other" || messageType === "available_vehicle"'));
assert(directWhatsAppIntake.includes("await ensureWhatsAppDutySchema()"));
assert(directWhatsAppIntake.includes("INSERT INTO duties("));

// Pending Review retries are one-shot at startup and event-triggered after a failed
// auto-publish; they must not hold Neon awake with a permanent 30-second poll.
const pendingRetryScheduler = section(
  "function startWhatsAppPendingRetryScheduler()",
  "\n// Duty lifecycle and membership housekeeping run on a low-frequency 6-hour maintenance cycle.",
  "Pending Review retry scheduler"
);
assert(!pendingRetryScheduler.includes("setInterval"));
assert(pendingRetryScheduler.includes("void retryPendingWhatsAppDutyRows()"));
assert(source.includes("function scheduleWhatsAppPendingRetryOnce"));

// Duty expiry still runs on demand when the app reads duties; background maintenance
// is deliberately low frequency to let Neon suspend between real app activity.
const maintenanceScheduler = section(
  "function startDutyAutoBookingScheduler()",
  "\nasync function startServerWithDatabaseRetry()",
  "maintenance scheduler"
);
assert(maintenanceScheduler.includes("6 * 60 * 60 * 1000"));
assert(source.includes("async function ensureExpiredDutiesBooked()"));

// Every retention delete/redaction archives the full source row transactionally first.
const dutyRetentionCleanup = section(
  "async function cleanupOldTerminalDutiesIfDue()",
  "\nlet dutyExpiryOnDemandPromise",
  "duty retention cleanup"
);
const inboxRetentionCleanup = section(
  "async function cleanupWhatsAppInboxHistoryIfDue()",
  "\nasync function getLatestMembershipGlobalResetAt()",
  "WhatsApp retention cleanup"
);
assert(dutyRetentionCleanup.includes("INSERT INTO admin_data_archive"));
for (const linkedTable of [
  "duty_events",
  "duty_reports",
  "member_ratings",
  "user_favorite_duties",
  "admin_whatsapp_duty_inbox",
  "duplicate_duty_alerts",
  "member_reports",
  "whatsapp_duty_imports"
]) {
  assert(dutyRetentionCleanup.includes("SELECT '" + linkedTable + "'"), "linked records must be archived: " + linkedTable);
}
assert(inboxRetentionCleanup.includes("INSERT INTO admin_data_archive"));
assert(source.includes('admin_data_archive: "SELECT * FROM admin_data_archive ORDER BY archived_at DESC, id DESC"'));
assert(fs.readFileSync("schema.sql", "utf8").includes("CREATE TABLE IF NOT EXISTS admin_data_archive"));

// Promotional automotive-service campaigns must never become taxi duties.
const autoServiceAd = "हिंद एकता परिवार टैक्सी यूनियन के सहयोग से भव्य निःशुल्क कार हेल्थ चेकअप कैंप!\n24 दिसंबर से 31 दिसंबर तक इंजन ऑयल और कूलेंट मुफ्त। डिजायर सर्विस मात्र ₹2,199, अर्टिगा ₹2,499। सर्विस बुकिंग 7471111132";
assert.equal(production.isWhatsAppAdvertisementMessage(autoServiceAd), true);
assert.equal(production.isWhatsAppDutyRequestMessage(autoServiceAd), false);
assert.equal(production.getWhatsAppInboxMessageType(autoServiceAd), "other");
assert.equal(production.getWhatsAppInboxInitialStatus(autoServiceAd), "ignored");

// Commercial fleet-leasing/rental advertisements must never be imported as duties.
const vehicleRentalPromotions = [
  "🚘 अपनी गाड़ी आज ही किराये पर लगवाएं!\nNELPORA PVT. LTD. के साथ जुड़कर अपनी गाड़ी को महीने के किराये पर लगवाएं।\n1 साल का एग्रीमेंट\nहर महीने निश्चित किराया\nआसान रजिस्ट्रेशन प्रक्रिया\nSedan | Ertiga | SUV | Innova\nWhatsApp: 919235380389",
  "Own vehicle monthly rental offer. One year agreement, fixed monthly rent, register your car today. Call 9235380389"
];
for (const message of vehicleRentalPromotions) {
  assert.equal(production.isWhatsAppDutyRequestMessage(message), false, message);
  assert.equal(production.getWhatsAppInboxMessageType(message), "other", message);
  assert.equal(production.getWhatsAppInboxInitialStatus(message), "ignored", message);
  assert.equal(production.isWhatsAppPendingReviewMessage(message), false, message);
}
const genuineRentalBooking = "Required Innova for Jaipur to Delhi\nPickup: Jaipur\nDrop: Delhi\nDate: 25/12/2026\nTime: 8:00 AM\nContact: 9414212892";
assert.equal(production.isWhatsAppDutyRequestMessage(genuineRentalBooking), true);
assert.equal(production.getWhatsAppInboxMessageType(genuineRentalBooking), "duty");


// Actual WhatsApp screenshot formats: pickup spelling variants, wrapped routes,
// same-city local/multi-day trips, dotted clocks, past time and ambiguous AM/PM.
const pikupTomorrow = production.parseWhatsAppDutyForAutoPublish(
  "Messeges -- Required. Required 🙏\nPikup -------- Mathura\nDrop -------- Jaipur\nTaxi -------- Sedan\nTrip -------- one way taxi\nTime -------- 8 Am Tomorrow morning\nTrinetra travel agency Jaipur\nLokesh Saini\n9521450149",
  "", new Date("2026-12-25T10:00:00Z")
);
assert.equal(pikupTomorrow.pickupCity, "Mathura");
assert.equal(pikupTomorrow.dropCity, "Jaipur");
assert.equal(pikupTomorrow.dutyDate, "2026-12-26");
assert.equal(pikupTomorrow.dutyTime, "08:00");
assert.equal(pikupTomorrow.complete, true, JSON.stringify(pikupTomorrow));

const pikapToday = production.parseWhatsAppDutyForAutoPublish(
  "Required Required\nPikap- gudha ponk (jhunjhunu)\nDrop — delhi nangloi\nTaxi — Sedan\nTrip — one way\nAmount — 00/- All inclusive\nDate 25-12-2026\nTime - 6:00pm\nJitendra Singh\n8502013671",
  "", new Date("2026-12-25T10:00:00Z")
);
assert.equal(pikapToday.pickupCity, "gudha ponk (jhunjhunu)");
assert.equal(pikapToday.dropCity, "delhi nangloi");
assert.equal(pikapToday.dutyTime, "18:00");
assert.equal(pikapToday.complete, true, JSON.stringify(pikapToday));

const urgentPikup = production.parseWhatsAppDutyForAutoPublish(
  "Required Required\nPikup -------- Abu road Mount Abu\nDrop -------- Chittorgarh\nTaxi -------- Ertiga\nTime -------- urgent\n9521450149",
  "", new Date("2026-12-25T10:05:00Z")
);
assert.equal(urgentPikup.pickupCity, "Abu road Mount Abu");
assert.equal(urgentPikup.dropCity, "Chittorgarh");
assertDefaultSchedule(urgentPikup, new Date("2026-12-25T10:05:00Z"), "today", "future");
assert.equal(urgentPikup.complete, true, JSON.stringify(urgentPikup));

const splitRouteCurrent = production.parseWhatsAppDutyForAutoPublish(
  "pickup pickup\nErtiga car Delhi\nMahipalpur to\nJammu\nTime current\n9878063382",
  "", new Date("2026-12-25T10:05:00Z")
);
assert.equal(splitRouteCurrent.pickupCity, "Mahipalpur");
assert.equal(splitRouteCurrent.dropCity, "Jammu");
assertDefaultSchedule(splitRouteCurrent, new Date("2026-12-25T10:05:00Z"), "today", "future");
assert.equal(splitRouteCurrent.complete, true, JSON.stringify(splitRouteCurrent));

const dottedSubah = production.parseWhatsAppDutyForAutoPublish(
  "Required Required Required\nJaipur to jaipur\nSame day\nCAB TYPE Innova Crysta\nTIME Subh 8.45\nMO.: 7976331828",
  "", new Date("2026-12-25T10:05:00Z")
);
assert.equal(dottedSubah.tripType, "local_booking");
assert.equal(dottedSubah.dutyDate, production.getIndiaDutyTimeDefaults(new Date("2026-12-25T10:05:00Z"), 30).todayDate);
assert.equal(dottedSubah.dutyTime, "08:45");
assert.equal(dottedSubah.complete, true, JSON.stringify(dottedSubah));

const sameCityMultiDay = production.parseWhatsAppDutyForAutoPublish(
  "REQUIRED REQUIRED\nJODHPUR TO JODHPUR Vehicle: Innova Crysta\nDuration: 4 Days\nReporting: Tomorrow Morning\nCall: 9649121213",
  "", new Date("2026-12-25T10:05:00Z")
);
assert.equal(sameCityMultiDay.tripType, "local_booking");
assert.equal(sameCityMultiDay.dutyDate, "2026-12-26");
assert.equal(sameCityMultiDay.dutyTime, "09:00");
assert.equal(sameCityMultiDay.complete, true, JSON.stringify(sameCityMultiDay));

const aajRaatTwoAm = production.parseWhatsAppDutyForAutoPublish(
  "Req req req\nDelhi to Agra drop\nErtiga with carrier\n2 am aaj raat\nCall 8077343532",
  "", new Date("2026-12-25T10:02:00Z")
);
assert.equal(aajRaatTwoAm.dutyDate, "2026-12-26");
assert.equal(aajRaatTwoAm.dutyTime, "02:00");
assert.equal(aajRaatTwoAm.complete, true, JSON.stringify(aajRaatTwoAm));

const ambiguousEightAtFivePm = production.parseWhatsAppDutyForAutoPublish(
  "Required Sedan\nPickup Jaipur\nDrop Delhi\nDate 25-12-2026\nTime 8:00\nContact 9414212892",
  "", new Date("2026-12-25T11:30:00Z")
);
assert.equal(ambiguousEightAtFivePm.dutyTime, "20:00");
assert.equal(ambiguousEightAtFivePm.complete, true, JSON.stringify(ambiguousEightAtFivePm));

const explicitPastMorning = production.parseWhatsAppDutyForAutoPublish(
  "Required Sedan\nPickup Jaipur\nDrop Delhi\nDate 25-12-2026\nTime 8:00 AM\nContact 9414212892",
  "", new Date("2026-12-25T10:00:00Z")
);
assert.equal(explicitPastMorning.dutyDate, "2026-12-25");
assert.equal(explicitPastMorning.dutyTime, "08:00");
assert.equal(explicitPastMorning.complete, true, JSON.stringify(explicitPastMorning));


const completeDutyWithoutSchedule = production.parseWhatsAppDutyForAutoPublish(
  "REQUIRED INNOVA CRYSTA\nPickup: Jaipur\nDrop: Delhi\nContact: 9414212892",
  "", new Date("2026-12-25T10:00:00Z")
);
assert.equal(completeDutyWithoutSchedule.complete, true, JSON.stringify(completeDutyWithoutSchedule));
assertDefaultSchedule(completeDutyWithoutSchedule, new Date("2026-12-25T10:00:00Z"), "today", "future");


// Passenger-side route requests may append the passenger count after the destination.
// Example: "Indore se Omkareshwar 1 sawari hai, koi khali gadi ja rahi ho?"
const onePassengerRoute = "Booking booking Indore se Omkareshwar 1 sawari hai koi khali gadi ja rahi ho to sampark Karen\\n8889088602";
const onePassengerParsed = production.parseWhatsAppDutyForAutoPublish(onePassengerRoute, "", now);
assert.equal(production.isWhatsAppDutyRequestMessage(onePassengerRoute), true);
assert.equal(production.isWhatsAppAvailableVehicleMessage(onePassengerRoute), false);
assert.equal(onePassengerParsed.pickupCity, "Indore");
assert.equal(onePassengerParsed.dropCity, "Omkareshwar");
assertDefaultSchedule(onePassengerParsed, now, "today", "future");
assert.equal(onePassengerParsed.complete, true, JSON.stringify(onePassengerParsed));


const manualPublishRoute = section(
  'app.post("/api/admin/whatsapp-duties/:id/publish"',
  'app.post("/api/admin/whatsapp-duties/:id/publish-available"',
  "manual WhatsApp publish endpoint"
);
assert.equal(manualPublishRoute.includes("ड्यूटी का समय नहीं मिला"), false);
assert.equal(manualPublishRoute.includes("ड्यूटी की तारीख नहीं मिली"), false);
assert.equal(/if\s*\(!dutyTime\)/.test(manualPublishRoute), false);
assert.equal(/if\s*\(!dutyDate\)/.test(manualPublishRoute), false);
assert.match(manualPublishRoute, /const dutyDate = validDutyDate \? rawDutyDate : scheduleDefaults\.todayDate/);
assert.match(manualPublishRoute, /const dutyTime = validDutyTime \? rawDutyTime : scheduleDefaults\.futureTime/);


const sameCityRoundTripWithoutSchedule = production.parseWhatsAppDutyForAutoPublish(
  ["Required Innova Crysta", "Jaisalmer se Jaisalmer round trip", "Contact 9521450149"].join("\n"),
  "", new Date("2026-12-25T10:00:00Z")
);
assert.equal(sameCityRoundTripWithoutSchedule.pickupCity, "Jaisalmer");
assert.equal(sameCityRoundTripWithoutSchedule.dropCity, "Jaisalmer");
assert.equal(sameCityRoundTripWithoutSchedule.tripType, "round_trip");
assertDefaultSchedule(sameCityRoundTripWithoutSchedule, new Date("2026-12-25T10:00:00Z"), "today", "future");
assert.equal(sameCityRoundTripWithoutSchedule.complete, true, JSON.stringify(sameCityRoundTripWithoutSchedule));


const spacedPickupRoundTrip = [
  "round trip",
  "pick up   Delhi Noida",
  "Jhunjhunu Rani Sati Mata",
  "Salasar Balaji",
  "Khatu Shyam Ji",
  "drop  Delhi Noida",
  "Sedan",
  "Contact number 6376125377"
].join("\n");
assert.equal(production.hasWhatsAppPickupDropLabels(spacedPickupRoundTrip), true);
assert.equal(production.getWhatsAppInboxMessageType(spacedPickupRoundTrip), "duty");
const spacedPickupParsed = production.parseWhatsAppDutyForAutoPublish(
  spacedPickupRoundTrip, "", new Date("2026-12-25T12:00:00Z")
);
assert.equal(spacedPickupParsed.pickupCity, "Delhi Noida");
assert.equal(spacedPickupParsed.dropCity, "Delhi Noida");
assert.equal(spacedPickupParsed.vehicleType, "Sedan");
assert.equal(spacedPickupParsed.tripType, "round_trip");
assert.equal(spacedPickupParsed.contactPhone, "6376125377");
assertDefaultSchedule(spacedPickupParsed, new Date("2026-12-25T12:00:00Z"), "today", "future");
assert.equal(spacedPickupParsed.complete, true, JSON.stringify(spacedPickupParsed));


// A non-transport health-product wholesale/retail advertisement can contain
// "सामग्री से निर्मित", which must never become a pickup-to-drop route.
const wellnessProductAdvertisement = [
  "✦ फौलादी ताकत",
  "फौलादी माजून और गोली",
  "100% प्राकृतिक सामग्री से निर्मित",
  "पुरुषों के स्वास्थ्य और तंदुरुस्ती के लिए",
  "शारीरिक ऊर्जा और स्फूर्ति बनाए रखने में सहायक",
  "थोक और रिटेलर में प्राप्त करने के लिए आज ही संपर्क करें",
  "कॉल करें: 9999999999"
].join("\n");
assert.equal(production.isWhatsAppAdvertisementMessage(wellnessProductAdvertisement), true);
assert.equal(production.isWhatsAppDutyRequestMessage(wellnessProductAdvertisement), false);
assert.equal(production.getWhatsAppInboxMessageType(wellnessProductAdvertisement), "other");
assert.equal(production.getWhatsAppInboxInitialStatus(wellnessProductAdvertisement), "ignored");
const parsedWellnessAdvertisement = production.parseWhatsAppDutyForAutoPublish(
  wellnessProductAdvertisement, "", now
);
assert.equal(parsedWellnessAdvertisement.isDutyRequest, false);
assert.equal(parsedWellnessAdvertisement.complete, false);

// Missing date/time defaults are India-local; 24-hour clocks are surfaced as AM/PM.
const exactNoSchedule = production.parseWhatsAppDutyForAutoPublish(
  "REQUIRED INNOVA CRYSTA\nPickup: Jaipur\nDrop: Delhi\nContact: 9414212892", "", now
);
assertDefaultSchedule(exactNoSchedule, now, "today", "future");
assert.equal(exactNoSchedule.dutyTimeAmPm, "06:00 PM");

const explicit21Twenty = production.parseWhatsAppDutyForAutoPublish(
  "REQUIRED SEDAN\nPickup: Jaipur\nDrop: Delhi\nTime: 21:20\nContact: 9414212892", "", now
);
assert.equal(explicit21Twenty.dutyDate, production.getIndiaDutyTimeDefaults(now, 30).todayDate);
assert.equal(explicit21Twenty.dutyTime, "21:20");
assert.equal(explicit21Twenty.dutyTimeAmPm, "09:20 PM");

const explicit13Hundred = production.parseWhatsAppDutyForAutoPublish(
  "REQUIRED SEDAN\nPickup: Jaipur\nDrop: Delhi\nTime: 13:00\nContact: 9414212892", "", now
);
assert.equal(explicit13Hundred.dutyTime, "13:00");
assert.equal(explicit13Hundred.dutyTimeAmPm, "01:00 PM");
 
// A city name containing the letters "am" (Amritsar) must not force an AM clock.
const amritsarAmbiguousClock = production.parseWhatsAppDutyForAutoPublish(
  "REQUIRED\nPickup: Amritsar\nDrop: Delhi\nVehicle: Sedan\nTime: 2:00 baje\nContact: 9414212892",
  "", new Date("2027-01-01T07:18:30Z") // 12:48:30 PM IST
);
assert.equal(amritsarAmbiguousClock.complete, true, JSON.stringify(amritsarAmbiguousClock));
assert.equal(amritsarAmbiguousClock.dutyTime, "14:00");
assert.equal(amritsarAmbiguousClock.dutyTimeAmPm, "02:00 PM");

const afterIndiaMidnightDefault = production.parseWhatsAppDutyForAutoPublish(
  "REQUIRED SEDAN\nPickup: Jaipur\nDrop: Delhi\nContact: 9414212892",
  "", new Date("2026-12-10T18:40:00Z") // 00:10 IST on Dec 11
);
assert.equal(afterIndiaMidnightDefault.dutyDate, "2026-12-11");
assert.equal(afterIndiaMidnightDefault.dutyTime, "00:40");
assert.equal(afterIndiaMidnightDefault.dutyTimeAmPm, "12:40 AM");

console.log("WhatsApp import safety regression tests passed.");
