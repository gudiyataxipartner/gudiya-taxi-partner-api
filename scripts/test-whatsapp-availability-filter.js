const assert = require("node:assert/strict");
const fs = require("node:fs");

const source = fs.readFileSync("src/server.js", "utf8");
const start = source.indexOf("function isWhatsAppAvailableVehicleMessage(value) {");
const end = source.indexOf("\nfunction cleanWhatsAppPosterName", start);
assert(start >= 0 && end > start, "Availability classifier must exist in server.js");

const normalizeStart = source.indexOf("function normalizeWhatsAppMessageForDedup(value) {");
const normalizeEnd = source.indexOf("\\nfunction createWhatsAppSourceMessageHash", normalizeStart);
assert(normalizeStart >= 0 && normalizeEnd > normalizeStart, "Production normalizer must exist");
const classifier = new Function(
  source.slice(normalizeStart, normalizeEnd) + "\\n" +
  source.slice(start, end) + "\\nreturn isWhatsAppAvailableVehicleMessage;"
)();

const cases = [
  {
    label: "Latest false post #1014: vehicle will be available for anyone with a passenger",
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
    label: "Required Innova Crysta is a real duty request",
    expected: false,
    message: "REQUIRED INNOVA CRYSTA RANTHAMBORE TO DELHI AIRPORT TIME 7:30 AM CONTACT NUMBER 9414212892",
  },
  {
    label: "Need Small Car is a real duty request",
    expected: false,
    message: "Need Small Car Mohali Airport To Mandi gobindgarh 10 PM 7973407913",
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

for (const test of cases) {
  const actual = classifier(test.message);
  assert.equal(actual, test.expected, test.label + " (actual=" + actual + ")");
  console.log((actual ? "BLOCKED" : "ALLOWED") + " — " + test.label);
}
console.log("WhatsApp availability classifier: " + cases.length + " cases passed.");
