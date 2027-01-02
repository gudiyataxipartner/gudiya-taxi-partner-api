process.on("uncaughtException", (err) =>
  console.error("FATAL STARTUP ERROR:", err.stack || err)
);
process.on("unhandledRejection", (err) =>
  console.error("UNHANDLED STARTUP ERROR:", err)
);
require("dotenv").config();
const express = require("express");
const helmet = require("helmet");
const cors = require("cors");
const rateLimit = require("express-rate-limit");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");
const bcrypt = require("bcryptjs");
const firebaseAdmin = require("firebase-admin");

const port = Number(process.env.PORT || 8080);
const app = express();
// Start listening immediately so Render detects the web service before DB setup.
const httpServer = app.listen(port, "0.0.0.0", () => {
  console.log(`Gudiya Taxi Partner API listening on ${port}`);
});
httpServer.on("error", (error) => {
  console.error("HTTP SERVER STARTUP ERROR:", error.stack || error);
});
// Render terminates public traffic at its reverse proxy; trust the nearest proxy hop.
app.set("trust proxy", 1);
const dutyEventClients = new Set();
function broadcastDutyUpdate() {
  const payload = 'event: duty-update\ndata: {"type":"duties-changed"}\n\n';
  for (const client of dutyEventClients) {
    try {
      client.write(payload);
    } catch (_) {
      dutyEventClients.delete(client);
    }
  }
}
function isWhatsAppDutyImportEnabled() {
  const value = String(process.env.WHATSAPP_DUTY_IMPORT_ENABLED ?? "true").trim().toLowerCase();
  return !["0", "false", "off", "no", "paused", "disabled"].includes(value);
}
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl:
    process.env.DATABASE_SSL === "true" ? { rejectUnauthorized: true } : false,
  // The API is shared by Driver, Vendor and Admin clients. Dashboard, analytics
  // and WhatsApp review can run concurrently, so do not leave pg's default
  // 10-client pool as a bottleneck behind Neon's transaction pooler.
  max: 20,
  idleTimeoutMillis: 90_000,
  connectionTimeoutMillis: 20_000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
});

// Log only the database target, never credentials. This distinguishes a stale
// Render DATABASE_URL hostname from a Neon compute wake-up or authentication issue.
const databaseTargetDiagnostic = (() => {
  const value = String(process.env.DATABASE_URL || "");
  const match = value.match(/^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^:/?]+)(?::(\d+))?(\/[^?]*)?/i);
  const host = match?.[1] || "";
  return {
    configured: Boolean(value),
    host: host || "unparseable",
    port: match?.[2] || "5432",
    database: match?.[3] ? match[3].replace(/^\//, "") : "unknown",
    pooled: host.includes("-pooler"),
    sslEnabled: process.env.DATABASE_SSL === "true",
    sslmode: value.match(/[?&]sslmode=([^&]+)/)?.[1] || "implicit",
    admin: {
      enabled: !["0", "false", "off", "no", "disabled"].includes(String(process.env.ADMIN_ENABLED ?? "true").trim().toLowerCase()),
      usernameConfigured: String(process.env.ADMIN_USERNAME || "").trim().length >= 3,
      passwordConfigured: String(process.env.ADMIN_PASSWORD || "").length >= 12,
      jwtConfigured: String(process.env.JWT_SECRET || "").length >= 32,
    },
  };
})();
console.info("PostgreSQL connection target (credentials redacted):", JSON.stringify(databaseTargetDiagnostic));
// node-postgres emits pool-level errors when an idle database socket is dropped.
// Handle and recycle those stale clients instead of surfacing an uncaught process error.
pool.on("error", (error) => {
  console.error("PostgreSQL idle client disconnected; pool will replace it:", error.message);
});

// Lazy, additive schema setup for WhatsApp duty metadata. Existing rows are preserved.
let whatsappDutySchemaPromise = null;
async function ensureWhatsAppDutySchema() {
  if (!whatsappDutySchemaPromise) {
    whatsappDutySchemaPromise = (async () => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock($1)", [741029317]);
        await client.query("ALTER TABLE duties ADD COLUMN IF NOT EXISTS source_type TEXT");
        await client.query("ALTER TABLE duties ADD COLUMN IF NOT EXISTS source_group TEXT");
        await client.query("ALTER TABLE duties ADD COLUMN IF NOT EXISTS source_poster_name TEXT");
        await client.query("ALTER TABLE duties ADD COLUMN IF NOT EXISTS source_poster_phone TEXT");
        await client.query("ALTER TABLE duties ADD COLUMN IF NOT EXISTS source_message_hash TEXT");
        await client.query("CREATE UNIQUE INDEX IF NOT EXISTS duties_source_message_hash_unique ON duties(source_message_hash) WHERE source_message_hash IS NOT NULL");
        await client.query("CREATE INDEX IF NOT EXISTS duties_whatsapp_missing_date_autobook_idx ON duties(created_at,id) WHERE source_type='whatsapp' AND duty_date IS NULL AND status IN ('open','accepted')");
        await client.query("COMMIT");
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch (_) {}
        throw error;
      } finally { client.release(); }
    })().catch((error) => { whatsappDutySchemaPromise = null; throw error; });
  }
  return whatsappDutySchemaPromise;
}
 
// Lazy, additive schema setup for WhatsApp availability posts. Existing marketplace rows are preserved.
let whatsappAvailableVehicleSchemaPromise = null;
async function ensureWhatsAppAvailableVehicleSchema() {
  if (!whatsappAvailableVehicleSchemaPromise) {
    whatsappAvailableVehicleSchemaPromise = (async () => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock($1)", [741029319]);
        await client.query("ALTER TABLE available_vehicles ADD COLUMN IF NOT EXISTS source_type TEXT");
        await client.query("ALTER TABLE available_vehicles ADD COLUMN IF NOT EXISTS source_group TEXT");
        await client.query("ALTER TABLE available_vehicles ADD COLUMN IF NOT EXISTS source_poster_name TEXT");
        await client.query("ALTER TABLE available_vehicles ADD COLUMN IF NOT EXISTS source_poster_phone TEXT");
        await client.query("ALTER TABLE available_vehicles ADD COLUMN IF NOT EXISTS source_message_hash TEXT");
        await client.query("CREATE UNIQUE INDEX IF NOT EXISTS available_vehicles_source_message_hash_unique ON available_vehicles(source_message_hash) WHERE source_message_hash IS NOT NULL");
        await client.query("COMMIT");
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch (_) {}
        throw error;
      } finally { client.release(); }
    })().catch((error) => { whatsappAvailableVehicleSchemaPromise = null; throw error; });
  }
  return whatsappAvailableVehicleSchemaPromise;
}

// Legacy referral codes remain valid after switching the displayed code to the user's mobile number.
let referralCodeAliasSchemaPromise = null;
async function ensureReferralCodeAliasSchema() {
  if (!referralCodeAliasSchemaPromise) {
    referralCodeAliasSchemaPromise = (async () => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock($1)", [741029318]);
        await client.query(`
          CREATE TABLE IF NOT EXISTS referral_code_aliases (
            code TEXT PRIMARY KEY,
            user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now()
          )
        `);
        await client.query("CREATE INDEX IF NOT EXISTS referral_code_aliases_user_id_idx ON referral_code_aliases(user_id)");
        await client.query("COMMIT");
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch (_) {}
        throw error;
      } finally {
        client.release();
      }
    })().catch((error) => {
      referralCodeAliasSchemaPromise = null;
      throw error;
    });
  }
  return referralCodeAliasSchemaPromise;
}

// Firebase Admin credentials must be stored as a Render secret, never committed to GitHub.
// FIREBASE_SERVICE_ACCOUNT_JSON accepts the complete service-account JSON string.
// FIREBASE_SERVICE_ACCOUNT_BASE64 is an optional fallback for multiline-secret formatting.
let firebaseMessaging = null;
let firebasePushSetupError = "FIREBASE_SERVICE_ACCOUNT_JSON is missing";
try {
  const rawServiceAccount = String(
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON ||
      (process.env.FIREBASE_SERVICE_ACCOUNT_BASE64
        ? Buffer.from(process.env.FIREBASE_SERVICE_ACCOUNT_BASE64, "base64").toString("utf8")
        : "")
  ).trim();
  if (rawServiceAccount) {
    const serviceAccount = JSON.parse(rawServiceAccount);
    if (!serviceAccount.project_id || !serviceAccount.client_email || !serviceAccount.private_key) {
      throw new Error("Service-account JSON is missing project_id, client_email or private_key");
    }
    serviceAccount.private_key = String(serviceAccount.private_key).replace(/\\n/g, "\n");
    if (!firebaseAdmin.apps.length) {
      firebaseAdmin.initializeApp({
        credential: firebaseAdmin.credential.cert(serviceAccount),
        projectId: serviceAccount.project_id,
      });
    }
    firebaseMessaging = firebaseAdmin.messaging();
    firebasePushSetupError = "";
    console.log("Firebase Admin initialized for project:", serviceAccount.project_id);
  } else {
    console.error("PUSH NOTIFICATIONS DISABLED:", firebasePushSetupError);
  }
} catch (error) {
  firebasePushSetupError = error.message || "Firebase Admin initialization failed";
  console.error("PUSH NOTIFICATIONS DISABLED:", firebasePushSetupError);
}

async function sendPushToUserIds(userIds, title, body, extraData = {}) {
  // Users who have not completed BOTH membership and role-required document verification
  // may receive only a generic new-duty alert. They must not receive other push details.
  if (!Array.isArray(userIds) || !userIds.length) {
    console.warn("Push skipped: no eligible recipient users.", String(title || ""));
    return;
  }
  if (!firebaseMessaging) {
    console.warn("Push skipped: Firebase Admin is not configured.", firebasePushSetupError);
    return;
  }
  try {
    const ids = [...new Set(userIds.map(String).filter((id) => /^\d+$/.test(id)))];
    if (!ids.length) {
      console.warn("Push skipped: recipient user IDs are not valid.", String(title || ""));
      return;
    }
    const access = await pool.query(
      `SELECT u.id,
        (
          CASE
            WHEN u.role_mode='driver' THEN lower(trim(COALESCE(u.driver_verification,'')))='approved'
            WHEN u.role_mode='vendor' THEN lower(trim(COALESCE(u.vendor_verification,'')))='approved'
            WHEN u.role_mode='both' THEN lower(trim(COALESCE(u.driver_verification,'')))='approved'
              AND lower(trim(COALESCE(u.vendor_verification,'')))='approved'
            ELSE false
          END
        ) AS documents_verified,
        (
          COALESCE(o.status, CASE WHEN EXISTS (
            SELECT 1 FROM subscriptions s
            WHERE s.user_id=u.id
              AND lower(trim(s.status))='active'
              AND s.current_period_end>now()
              AND (
                s.provider IN ('referral_reward','admin_extension','admin_paid_as_admin')
                OR (s.provider='manual_upi' AND s.provider_payment_id IS NOT NULL
                    AND length(trim(s.provider_payment_id))>0)
              )
          ) THEN 'paid' ELSE 'unpaid' END)='paid'
        ) AS membership_paid
      FROM users u
      LEFT JOIN admin_membership_overrides o ON o.user_id=u.id
      WHERE u.id = ANY($1::bigint[]) AND u.account_deleted_at IS NULL`,
      [ids]
    );
    const fullyEligible = new Set();
    const restricted = new Set();
    for (const row of access.rows) {
      if (row.documents_verified === true && row.membership_paid === true) fullyEligible.add(String(row.id));
      else restricted.add(String(row.id));
    }

    const isNewDuty = String(extraData?.type || "") === "new_duty";
    const restrictedIds = isNewDuty ? [...restricted] : [];
    const fullIds = [...fullyEligible];
    if (!fullIds.length && !restrictedIds.length) {
      console.log("Push skipped: all recipients are restricted for this notification type.", String(extraData?.type || ""));
      return;
    }

    const dispatchGroups = [];
    if (fullIds.length) dispatchGroups.push({
      ids: fullIds, title: String(extraData?.type || "") === "new_duty"
        ? "गुड़िया टैक्सी पार्टनर पर नई ड्यूटी" : title, body
    });
    if (restrictedIds.length) dispatchGroups.push({
      ids: restrictedIds,
      title: "गुड़िया टैक्सी पार्टनर पर नई ड्यूटी",
      body: "नई ड्यूटी आई है। देखने के लिए ऐप खोलें।"
    });

    for (const group of dispatchGroups) {
      const found = await pool.query(
        "SELECT token FROM push_tokens WHERE user_id = ANY($1::bigint[])",
        [group.ids]
      );
      const tokens = found.rows.map((row) => row.token).filter(Boolean);
      console.log("Push dispatch check:", JSON.stringify({
        title: String(group.title || ""), recipientUsers: group.ids.length, registeredTokens: tokens.length,
        restrictedDutyOnly: group.ids === restrictedIds
      }));
      if (!tokens.length) {
        console.warn("Push skipped: no registered FCM tokens for recipient count:", group.ids.length);
        continue;
      }
      for (let i = 0; i < tokens.length; i += 500) {
        const batch = tokens.slice(i, i + 500);
        const data = Object.fromEntries(
          Object.entries({
            ...(group.ids === restrictedIds ? { type: "new_duty", dutyId: extraData?.dutyId } : extraData),
            title: group.title, body: group.body
          }).filter(([, value]) => value !== undefined)
            .map(([key, value]) => [key, String(value ?? "")])
        );
        const result = await firebaseMessaging.sendEachForMulticast({
          tokens: batch,
          notification: { title: String(group.title), body: String(group.body) },
          data,
          android: {
            priority: "high",
            notification: { channelId: "gudiya_updates", sound: "default" }
          }
        });
        const invalid = [];
        result.responses.forEach((response, index) => {
          if (!response.success) {
            console.error("FCM send failed for one token:", response.error?.code || response.error?.message || "unknown error");
            if ([
              "messaging/registration-token-not-registered",
              "messaging/invalid-registration-token"
            ].includes(response.error?.code)) invalid.push(batch[index]);
          }
        });
        console.log("FCM batch completed: " + result.successCount + " sent, " + result.failureCount + " failed.");
        if (invalid.length) {
          await pool.query("DELETE FROM push_tokens WHERE token = ANY($1::text[])", [invalid]);
        }
      }
    }
  } catch (error) {
    console.error("Push notification send failed:", error.stack || error.message);
  }
}
app.disable("x-powered-by");
app.use(helmet());
app.use(
  cors({
    // This is a JWT-authenticated API used by the Android app, WebView and web
    // clients. CORS is not an authentication boundary; every protected route
    // still requires the user's bearer token. Reflect the requesting origin so
    // Android WebView variants (including appassets/file origins) can reach it.
    origin: true,
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    optionsSuccessStatus: 204,
  })
);
app.use(express.json({ limit: "25mb" }));
app.use(
  rateLimit({
    windowMs: 60_000,
    limit: 120,
    standardHeaders: true,
    legacyHeaders: false,
  })
);
 
// Neon Free databases can auto-suspend after idle time. Wake them safely before
// DB-backed API handlers. This preflight is read-only; it never retries a write.
function isTransientDatabaseConnectionError(error) {
  const message = String(error?.message || "").toLowerCase();
  const code = String(error?.code || "");
  return (
    /timeout exceeded when trying to connect|connection terminated unexpectedly|server closed the connection unexpectedly|connection refused|connection reset|socket hang up|econnreset|etimedout|econnrefused/.test(message) ||
    ["08000","08001","08003","08006","57P01","57P02","57P03","53300"].includes(code)
  );
}

async function queryWhatsAppInboxInsertWithRetry(sql, values) {
  const delays = [1000, 2500, 5000];
  let lastError = null;
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      return await pool.query(sql, values);
    } catch (error) {
      lastError = error;
      if (!isTransientDatabaseConnectionError(error) || attempt === delays.length) throw error;
      console.warn("WhatsApp inbox insert hit a transient database connection error; retrying idempotent message hash:", JSON.stringify({
        attempt: attempt + 1,
        message: error.message || "Unknown database connection error"
      }));
      await new Promise(resolve => setTimeout(resolve, delays[attempt]));
    }
  }
  throw lastError;
}
app.use(async (req, res, next) => {
  // These endpoints either perform their own health query or do not need Postgres.
  // Admin login validates configured credentials and signs a JWT; the audit write is best-effort,
  // so a sleeping Neon database must never block an administrator from signing in.
  if (["/live", "/health", "/api/app-version", "/api/admin/app-version", "/admin-ui", "/api/admin/auth/login", "/api/admin/auth/refresh"].includes(req.path)) {
    return next();
  }

  // Render and Neon can both cold-start. The HTTP listener comes up before
  // initializeDatabase() finishes, so an immediate Admin dashboard request
  // must wait for the schema-ready flag instead of racing the startup migration.
  if (!databaseReady) {
    const databaseReadyDeadline = Date.now() + 80_000;
    while (!databaseReady && Date.now() < databaseReadyDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    if (!databaseReady) {
      return res
        .status(503)
        .set("Retry-After", "5")
        .json({ error: "Database is still starting. Please retry shortly." });
    }
  }

  const delays = [1000, 2500];
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await pool.query("SELECT 1");
      return next();
    } catch (error) {
      lastError = error;
      if (!isTransientDatabaseConnectionError(error)) return next(error);
      console.warn(
        "Database connection is waking; retrying safe connection check:",
        JSON.stringify({
          attempt: attempt + 1,
          message: error.message,
          pool: {
            total: pool.totalCount,
            idle: pool.idleCount,
            waiting: pool.waitingCount,
            max: 20,
          },
        })
      );
      if (attempt < delays.length) {
        await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
      }
    }
  }
  console.error("Database is not ready after safe connection retries:", lastError?.message || "unknown");
  return res
    .status(503)
    .set("Retry-After", "5")
    .json({ error: "Database is waking up. Please try again in a few seconds." });
});

// Public version metadata for the Android app. It reads the latest published
// GitHub Release so every future APK release automatically updates the gate.
const GUDIYA_LATEST_RELEASE_API =
  "https://api.github.com/repos/gudiyataxipartner/gudiya-taxi-partner/releases/latest";
let appReleaseCache = null;
let appReleaseCacheUntil = 0;
let appReleaseFetchInFlight = null;

async function getPublishedAppVersionInfo() {
  if (appReleaseCache && Date.now() < appReleaseCacheUntil) return appReleaseCache;
  if (appReleaseFetchInFlight) return appReleaseFetchInFlight;
  appReleaseFetchInFlight = (async () => {
    const response = await fetch(GUDIYA_LATEST_RELEASE_API, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "Gudiya-Taxi-Partner-Android-App",
      },
      signal: AbortSignal.timeout(7000),
    });
    if (!response.ok) throw new Error("Latest app release is temporarily unavailable");
    const release = await response.json();
    const releaseLines = String(release.body || "").split(String.fromCharCode(10)).map((line) => line.trim());
    const getReleaseField = (label) => {
      const prefix = label.toLowerCase();
      const line = releaseLines.find((item) => item.toLowerCase().startsWith(prefix));
      return line ? line.slice(label.length).trim() : "";
    };
    const latestVersion = getReleaseField("Version:");
    // Keep the currently installed 1.3.14 app supported until a new app update is explicitly approved.
    const minimumSupportedVersion = "1.3.14";
    const isValidVersion = (value) => {
      const parts = String(value || "").split(".");
      return parts.length >= 2 && parts.length <= 4 &&
        parts.every((part) => part !== "" && Number.isSafeInteger(Number(part)) && Number(part) >= 0);
    };
    const apk = Array.isArray(release.assets)
      ? release.assets.find((asset) => asset.name === "gudiya-taxi-partner.apk")
      : null;
    if (!isValidVersion(latestVersion) || !isValidVersion(minimumSupportedVersion) || !apk?.browser_download_url) {
      throw new Error("Latest app release metadata is incomplete");
    }
    const result = {
      latestVersion,
      minimumSupportedVersion,
      apkUrl: apk.browser_download_url,
      releaseUrl: String(release.html_url || "https://github.com/gudiyataxipartner/gudiya-taxi-partner/releases/latest"),
    };
    appReleaseCache = result;
    appReleaseCacheUntil = Date.now() + 5 * 60 * 1000;
    return result;
  })();
  try {
    return await appReleaseFetchInFlight;
  } finally {
    appReleaseFetchInFlight = null;
  }
}

app.get("/api/app-version", async (_req, res) => {
  try {
    const info = await getPublishedAppVersionInfo();
    res.set("Cache-Control", "public, max-age=60, stale-while-revalidate=240");
    return res.json(info);
  } catch (error) {
    console.error("Android app version check failed:", error.message);
    return res.status(503).set("Cache-Control", "no-store").json({
      error: "App update information is temporarily unavailable",
    });
  }
});

// Public version metadata for the Admin Android app update prompt.
// The endpoint only exposes the latest published Admin APK release information.
const GUDIYA_ADMIN_LATEST_RELEASE_API =
  "https://api.github.com/repos/gudiyataxipartner/gudiya-taxi-partner-admin/releases/latest";
let adminReleaseCache = null;
let adminReleaseCacheUntil = 0;
let adminReleaseFetchInFlight = null;

async function getPublishedAdminAppVersionInfo() {
  // The Admin repository is private. This version floor keeps Admin updates
  // discoverable even when Render still has older environment metadata.
  const minimumRelease = {
    latestVersion: "1.1.38",
    apkUrl: "https://github.com/gudiyataxipartner/gudiya-taxi-partner-admin/releases/download/admin-v1.1.38/Gudiya-Taxi-Partner-Admin-release.apk",
    releaseUrl: "https://github.com/gudiyataxipartner/gudiya-taxi-partner-admin/releases/tag/admin-v1.1.38",
  };
  const configuredVersion = String(process.env.GUDIYA_ADMIN_APP_LATEST_VERSION || "").trim();
  const configuredApkUrl = String(process.env.GUDIYA_ADMIN_APP_APK_URL || "").trim();
  const configuredReleaseUrl = String(process.env.GUDIYA_ADMIN_APP_RELEASE_URL || "").trim();
  const parseVersion = (value) => {
    const parts = String(value || "").split(".");
    if (parts.length < 2 || parts.length > 4 ||
        parts.some(part => part === "" || !Number.isSafeInteger(Number(part)) || Number(part) < 0)) return null;
    return parts.map(Number);
  };
  const compareVersions = (left, right) => {
    const a = parseVersion(left), b = parseVersion(right);
    if (!a || !b) return -1;
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const av = a[i] || 0, bv = b[i] || 0;
      if (av !== bv) return av - bv;
    }
    return 0;
  };

  // Honor a configured future release, but never allow stale 1.1.17 metadata
  // to hide the published 1.1.18 Admin APK from installed Admin apps.
  if (
    compareVersions(configuredVersion, minimumRelease.latestVersion) >= 0 &&
    configuredApkUrl.startsWith("https://github.com/") &&
    configuredReleaseUrl.startsWith("https://github.com/")
  ) {
    const result = {
      latestVersion: configuredVersion,
      apkUrl: configuredApkUrl,
      releaseUrl: configuredReleaseUrl,
    };
    adminReleaseCache = result;
    adminReleaseCacheUntil = Date.now() + 5 * 60 * 1000;
    return result;
  }

  adminReleaseCache = minimumRelease;
  adminReleaseCacheUntil = Date.now() + 5 * 60 * 1000;
  return minimumRelease;
}

// Admin WebView UI is shipped with the API service itself.
// This avoids fetching a release asset from the private Admin repository without credentials.
const GUDIYA_ADMIN_UI_FILE = path.join(__dirname, "admin-ui.html");
app.get("/admin-ui", (_req, res) => {
  try {
    const html = fs.readFileSync(GUDIYA_ADMIN_UI_FILE, "utf8");
    if (html.length < 1000 || !html.toLowerCase().includes("<html") ||
        !/Admin Control Center|Gudiya Taxi Partner/i.test(html)) {
      throw new Error("Bundled Admin UI did not pass HTML content validation");
    }
    res.removeHeader("Content-Security-Policy");
    return res.type("html").set("Cache-Control", "no-store, max-age=0").send(html);
  } catch (error) {
    console.error("Bundled Admin UI could not be served:", error.message);
    return res.status(503).type("text/plain").set("Cache-Control", "no-store")
      .send("Admin UI is temporarily unavailable. Please reopen the Admin app.");
  }
});

app.get("/api/admin/app-version", async (_req, res) => {
  try {
    const info = await getPublishedAdminAppVersionInfo();
    return res.set("Cache-Control", "public, max-age=60, stale-while-revalidate=240").json(info);
  } catch (error) {
    console.error("Admin Android app version check failed:", error.message);
    return res.status(503).set("Cache-Control", "no-store").json({
      error: "Admin app update information is temporarily unavailable",
    });
  }
});

function requireConfig() {
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32)
    throw new Error(
      "JWT_SECRET must be configured with at least 32 characters"
    );
}
function normalizePhone(phone) {
  const p = String(phone || "").replace(/\D/g, "");
  if (!/^[6-9]\d{9}$/.test(p))
    throw Object.assign(
      new Error("Enter a valid 10-digit Indian mobile number"),
      { status: 400 }
    );
  return p;
}
function requireAuth(req, res, next) {
  try {
    requireConfig();
    const token = (req.get("authorization") || "").replace(/^Bearer\s+/i, "");
    if (!token) return res.status(401).json({ error: "Login required" });
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    pool
      .query(
        `SELECT s.id, s.user_id, s.device_id, s.revoked_at, u.phone, u.name, u.role_mode, u.driver_verification, u.vendor_verification
      FROM device_sessions s JOIN users u ON u.id=s.user_id WHERE s.id=$1`,
        [decoded.sid]
      )
      .then((r) => {
        if (!r.rowCount || r.rows[0].revoked_at)
          return res
            .status(401)
            .json({ error: "Session expired. Please log in again." });
        req.auth = r.rows[0];
        pool
          .query("UPDATE device_sessions SET last_seen_at=now() WHERE id=$1", [
            decoded.sid,
          ])
          .catch(() => {});
        next();
      })
      .catch(next);
  } catch (e) {
    res.status(e.status || 401).json({ error: e.message || "Invalid session" });
  }
}
// Enforce one active login per user in PostgreSQL, including databases that already
// contain multiple active sessions from older/racing logins. Keep the migration lazy
// so it runs safely after the database is ready and before the first user login.
let singleActiveDeviceSessionSchemaPromise = null;
async function ensureSingleActiveDeviceSessionSchema() {
  if (!singleActiveDeviceSessionSchemaPromise) {
    singleActiveDeviceSessionSchemaPromise = (async () => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        // Serialize this one-time migration across all API instances.
        await client.query("SELECT pg_advisory_xact_lock($1)", [741029341]);
        await client.query(`
          WITH ranked_active_sessions AS (
            SELECT id,
                   ROW_NUMBER() OVER (
                     PARTITION BY user_id
                     ORDER BY last_seen_at DESC, created_at DESC, id DESC
                   ) AS session_rank
            FROM device_sessions
            WHERE revoked_at IS NULL
          )
          UPDATE device_sessions AS sessions
             SET revoked_at=now()
            FROM ranked_active_sessions AS ranked
           WHERE sessions.id=ranked.id
             AND ranked.session_rank > 1
             AND sessions.revoked_at IS NULL
        `);
        // This is the final database-level guarantee, not just an app-side check.
        await client.query(
          "CREATE UNIQUE INDEX IF NOT EXISTS device_sessions_one_active_per_user " +
          "ON device_sessions(user_id) WHERE revoked_at IS NULL"
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    })().catch((error) => {
      singleActiveDeviceSessionSchemaPromise = null;
      throw error;
    });
  }
  return singleActiveDeviceSessionSchemaPromise;
}

// Live duty updates (SSE) avoid frequent polling from the Android app.
app.get("/api/duties/events", requireAuth, (req, res) => {
  res.status(200);
  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();
  res.write('event: duty-update\ndata: {"type":"connected"}\n\n');
  dutyEventClients.add(res);
  const heartbeat = setInterval(() => {
    try {
      res.write(": keep-alive\n\n");
    } catch (_) {}
  }, 20000);
  req.on("close", () => {
    clearInterval(heartbeat);
    dutyEventClients.delete(res);
  });
});

// Admin username/password login. Configure ADMIN_USERNAME, ADMIN_PASSWORD and JWT_SECRET
// as private environment variables on Render; never hard-code credentials in source code.
const adminLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: "Too many login attempts. Please try again in 15 minutes.",
  },
});

app.post("/api/admin/auth/login", adminLoginLimiter, async (req, res) => {
  try {
    const configuredUsername = String(process.env.ADMIN_USERNAME || "").trim();
    const configuredPassword = process.env.ADMIN_PASSWORD || "";
    const jwtSecret = process.env.JWT_SECRET || "";
    const username = String(req.body?.username || "");
    const password = String(req.body?.password || "");

    const safeEqual = (a, b) => {
      const aa = Buffer.from(String(a));
      const bb = Buffer.from(String(b));
      return (
        aa.length === bb.length &&
        aa.length > 0 &&
        crypto.timingSafeEqual(aa, bb)
      );
    };

    const adminEnabled = !["0", "false", "off", "no", "disabled"].includes(
      String(process.env.ADMIN_ENABLED ?? "true").trim().toLowerCase()
    );
    if (
      !adminEnabled ||
      configuredUsername.length < 3 ||
      configuredPassword.length < 12 ||
      jwtSecret.length < 32
    ) {
      return res
        .status(503)
        .json({ error: "Admin login is not configured on the server." });
    }
    if (
      !safeEqual(username, configuredUsername) ||
      !safeEqual(password, configuredPassword)
    ) {
      return res.status(401).json({ error: "Username या Password गलत है।" });
    }

    const token = jwt.sign(
      { admin: true, purpose: "admin-session", username: configuredUsername },
      jwtSecret,
      { expiresIn: "365d", issuer: "gudiya-taxi-partner-admin" }
    );
    pool
      .query(
        `INSERT INTO audit_log(action,subject_type,subject_id,details)
       VALUES('admin_login','admin',$1,$2)`,
        [
          configuredUsername,
          JSON.stringify({
            ip: String(
              req.headers["x-forwarded-for"] || req.socket.remoteAddress || ""
            ).slice(0, 120),
            userAgent: String(req.headers["user-agent"] || "").slice(0, 300),
          }),
        ]
      )
      .catch((error) =>
        console.error("Could not record admin login:", error.message)
      );
    return res.json({ token, expiresIn: 31536000, username: configuredUsername });
  } catch (error) {
    console.error("Admin login failed:", error.message);
    return res
      .status(500)
      .json({ error: "Admin login failed. Please try again." });
  }
});

function isAdminAccessEnabled() {
  return !["0", "false", "off", "no", "disabled"].includes(
    String(process.env.ADMIN_ENABLED ?? "true").trim().toLowerCase()
  ) && String(process.env.ADMIN_USERNAME || "").trim().length >= 3;
}

const adminRefreshLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
});

app.post("/api/admin/auth/refresh", adminRefreshLimiter, (req, res) => {
  if (!isAdminAccessEnabled()) {
    return res.status(403).json({ error: "Admin access is disabled." });
  }
  const authorization = req.get("authorization") || "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  if (!match) return res.status(401).json({ error: "Admin session missing." });
  try {
    const decoded = jwt.verify(match[1], process.env.JWT_SECRET || "", {
      issuer: "gudiya-taxi-partner-admin",
    });
    const configuredUsername = String(process.env.ADMIN_USERNAME || "").trim();
    if (
      decoded?.admin !== true ||
      decoded?.purpose !== "admin-session" ||
      !decoded?.username ||
      String(decoded.username) !== configuredUsername
    ) {
      return res.status(403).json({ error: "Admin access is no longer authorized." });
    }
    const token = jwt.sign(
      { admin: true, purpose: "admin-session", username: configuredUsername },
      process.env.JWT_SECRET,
      { expiresIn: "365d", issuer: "gudiya-taxi-partner-admin" }
    );
    return res.json({ token, expiresIn: 31536000, username: configuredUsername });
  } catch (error) {
    return res.status(401).json({ error: "Admin session expired. Please log in again." });
  }
});

function requireAdmin(req, res, next) {
  if (!isAdminAccessEnabled()) {
    return res.status(403).json({ error: "Admin access is disabled." });
  }
  const authorization = req.get("authorization") || "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  if (match) {
    try {
      const decoded = jwt.verify(match[1], process.env.JWT_SECRET || "", {
        issuer: "gudiya-taxi-partner-admin",
      });
      if (
        decoded?.admin === true &&
        decoded?.purpose === "admin-session" &&
        decoded?.username &&
        String(decoded.username) === String(process.env.ADMIN_USERNAME || "").trim()
      ) {
        req.admin = { username: decoded.username };
        return next();
      }
    } catch (_) {
      // Continue to legacy API-key validation for backward compatibility.
    }
  }

  const expected = process.env.ADMIN_API_KEY;
  const supplied = req.get("x-admin-key") || "";
  if (
    !expected ||
    expected.length < 32 ||
    !supplied ||
    supplied.length !== expected.length ||
    !crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))
  ) {
    return res.status(403).json({ error: "Admin access denied" });
  }
  next();
}

// Stable Admin reporting routes, registered immediately after authentication.
function adminCsvCell(value) {
  const text = String(value == null ? "" : value);
  const safe = /^[\s]*[=+\-@]/.test(text) ? "'" + text : text;
  return '"' + safe.replace(/"/g, '""') + '"';
}

function adminSendCsv(res, filename, headers, rows) {
  const lines = [
    headers.map(adminCsvCell).join(","),
    ...rows.map((row) => row.map(adminCsvCell).join(",")),
  ];
  res.set("Content-Type", "text/csv; charset=utf-8");
  res.set("Content-Disposition", 'attachment; filename="' + filename + '"');
  res.set("Cache-Control", "no-store");
  res.send("\uFEFF" + lines.join("\r\n"));
}

app.get("/api/admin/activity", requireAdmin, async (req, res, next) => {
  try {
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
    const result = await pool.query(
      "SELECT id,action,subject_type,subject_id,details,created_at " +
      "FROM audit_log ORDER BY created_at DESC LIMIT $1",
      [limit]
    );
    res.json({ activities: result.rows, events: result.rows });
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/security/sessions", requireAdmin, async (_req, res, next) => {
  try {
    const result = await pool.query(
      "SELECT ds.user_id,u.name,u.phone,ds.device_id,ds.created_at,ds.last_seen_at,ds.revoked_at " +
      "FROM device_sessions ds JOIN users u ON u.id=ds.user_id " +
      "ORDER BY ds.last_seen_at DESC NULLS LAST LIMIT 300"
    );
    res.json({ sessions: result.rows });
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/backup/export", requireAdmin, async (_req, res, next) => {
  try {
    const tables = {};
    const queries = {
      users: "SELECT id,name,phone,role_mode,driver_verification,vendor_verification,referral_code,referred_by_user_id,referral_qualified_at,created_at FROM users ORDER BY id",
      duties: "SELECT * FROM duties ORDER BY id",
      subscriptions: "SELECT * FROM subscriptions ORDER BY id",
      membership_payment_requests: "SELECT * FROM membership_payment_requests ORDER BY id",
      driver_documents: "SELECT id,user_id,document_type,status,reviewer_note,created_at,reviewed_at FROM driver_documents ORDER BY id",
      device_sessions: "SELECT id,user_id,device_id,created_at,last_seen_at,revoked_at FROM device_sessions ORDER BY id",
      audit_log: "SELECT * FROM audit_log ORDER BY id",
      referral_reward_events: "SELECT * FROM referral_reward_events ORDER BY id",
      admin_membership_overrides: "SELECT * FROM admin_membership_overrides ORDER BY user_id",
      admin_notifications: "SELECT * FROM admin_notifications ORDER BY id",
      admin_data_archive: "SELECT * FROM admin_data_archive ORDER BY archived_at DESC, id DESC",
    };
    for (const [table, query] of Object.entries(queries)) {
      const exists = await pool.query("SELECT to_regclass($1) AS name", ["public." + table]);
      if (!exists.rows[0] || !exists.rows[0].name) continue;
      const result = await pool.query(query);
      tables[table] = result.rows;
    }
    const data = {
      createdAt: new Date().toISOString(),
      type: "logical-json-export",
      warning: "Sensitive admin export. Store securely. This is not a managed PostgreSQL backup.",
      tables,
    };
    const day = new Date().toISOString().slice(0, 10);
    res.set("Content-Disposition", 'attachment; filename="gudiya-admin-backup-' + day + '.json"');
    res.set("Cache-Control", "no-store");
    res.type("application/json").send(JSON.stringify(data));
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/export/users.csv", requireAdmin, async (_req, res, next) => {
  try {
    const result = await pool.query(
      "SELECT u.id,u.name,u.phone,u.role_mode,u.driver_verification,u.vendor_verification,u.created_at, " +
      "COALESCE(o.status,CASE WHEN EXISTS(SELECT 1 FROM subscriptions s WHERE s.user_id=u.id " +
      "AND s.status='active' AND s.current_period_end>now() " +
      "AND (s.provider IN ('referral_reward','admin_extension','admin_paid_as_admin') OR " +
      "(s.provider='manual_upi' AND s.provider_payment_id IS NOT NULL))) " +
      "THEN 'paid' ELSE 'unpaid' END) AS membership_status " +
      "FROM users u LEFT JOIN admin_membership_overrides o ON o.user_id=u.id " +
      "ORDER BY u.created_at DESC LIMIT 10000"
    );
    adminSendCsv(res, "gudiya-users.csv",
      ["ID","Name","Phone","Role","Driver Verification","Vendor Verification","Joined","Membership"],
      result.rows.map(x => [x.id,x.name,x.phone,x.role_mode,x.driver_verification,x.vendor_verification,x.created_at,x.membership_status]));
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/export/duties.csv", requireAdmin, async (_req, res, next) => {
  try {
    const result = await pool.query(
      "SELECT d.id,d.pickup_city,d.drop_city,d.vehicle_type,d.trip_type,d.duty_date,d.duty_time, " +
      "d.status,d.payout_paise,u.name,u.phone,d.created_at FROM duties d " +
      "JOIN users u ON u.id=d.user_id ORDER BY d.created_at DESC LIMIT 10000"
    );
    adminSendCsv(res, "gudiya-duties.csv",
      ["Duty ID","Pickup","Drop","Vehicle","Trip","Date","Time","Status","Payout Rupees","Posted By","Phone","Created"],
      result.rows.map(x => [x.id,x.pickup_city,x.drop_city,x.vehicle_type,x.trip_type,x.duty_date,x.duty_time,x.status,x.payout_paise==null?"":Number(x.payout_paise)/100,x.name,x.phone,x.created_at]));
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/export/referrals.csv", requireAdmin, async (_req, res, next) => {
  try {
    const result = await pool.query(
      "SELECT r.id AS referred_user_id,r.name AS referred_name,r.phone AS referred_phone, " +
      "r.referral_code AS referred_code,p.name AS referrer_name,p.phone AS referrer_phone, " +
      "p.referral_code AS referrer_code, " +
      "CASE WHEN r.referral_qualified_at IS NULL THEN 'pending' ELSE 'successful' END AS referral_status, " +
      "r.referral_qualified_at,r.created_at FROM users r " +
      "LEFT JOIN users p ON p.id=r.referred_by_user_id " +
      "WHERE r.referred_by_user_id IS NOT NULL ORDER BY r.created_at DESC LIMIT 10000"
    );
    adminSendCsv(res, "gudiya-referrals.csv",
      ["Referred User ID","Referred Name","Referred Phone","Referred Code","Referrer Name","Referrer Phone","Referrer Code","Status","Qualified At","Joined"],
      result.rows.map(x => [x.referred_user_id,x.referred_name,x.referred_phone,x.referred_code,x.referrer_name,x.referrer_phone,x.referrer_code,x.referral_status,x.referral_qualified_at,x.created_at]));
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/export/activity.csv", requireAdmin, async (_req, res, next) => {
  try {
    const result = await pool.query(
      "SELECT action,subject_type,subject_id,details,created_at " +
      "FROM audit_log ORDER BY created_at DESC LIMIT 10000"
    );
    adminSendCsv(res, "gudiya-admin-activity.csv",
      ["Action","Subject Type","Subject ID","Details","Created"],
      result.rows.map(x => [x.action,x.subject_type,x.subject_id,typeof x.details==="string"?x.details:JSON.stringify(x.details),x.created_at]));
  } catch (error) {
    next(error);
  }
});

// WhatsApp Admin inbox: additive schema; does not alter existing duty/user tables.
let whatsappInboxSchemaReady = false;
async function ensureWhatsAppInboxSchema() {
  if (whatsappInboxSchemaReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS admin_whatsapp_duties (
      id BIGSERIAL PRIMARY KEY,
      group_name TEXT NOT NULL,
      sender_name TEXT,
      sender_phone TEXT,
      message_text TEXT NOT NULL,
      message_hash TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','published','ignored')),
      duty_id BIGINT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      reviewed_at TIMESTAMPTZ
    )
  `);
  await pool.query("CREATE INDEX IF NOT EXISTS admin_whatsapp_duties_retention_idx ON admin_whatsapp_duties(status, created_at)");
  whatsappInboxSchemaReady = true;
}



// Retain actionable history, but age out old ignored rows and archive old published message bodies.
// Pending rows and published duties are never deleted; duty_id/message_hash links remain intact.
let lastWhatsAppInboxCleanupAt = 0;
async function cleanupWhatsAppInboxHistoryIfDue() {
  const nowMs = Date.now();
  if (lastWhatsAppInboxCleanupAt && nowMs - lastWhatsAppInboxCleanupAt < 24 * 60 * 60 * 1000) return;
  await ensureWhatsAppInboxSchema();
  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query("BEGIN");
    transactionOpen = true;
    const lock = await client.query("SELECT pg_try_advisory_xact_lock($1) AS locked", [741029329]);
    if (!lock.rows[0]?.locked) {
      await client.query("ROLLBACK");
      transactionOpen = false;
      return;
    }

    // Archive complete source rows inside this transaction before deleting ignored history.
    const currentInboxIgnored = await client.query(`
      WITH rows_to_archive AS (
        SELECT * FROM admin_whatsapp_duties
        WHERE status='ignored' AND created_at < now() - INTERVAL '30 days'
        FOR UPDATE
      ),
      archived_rows AS (
        INSERT INTO admin_data_archive(source_table, source_record_id, archive_reason, record_data)
        SELECT 'admin_whatsapp_duties', src.id::text, 'ignored-row-retention-30d', to_jsonb(src)
        FROM rows_to_archive src
        ON CONFLICT (source_table, source_record_id, archive_reason)
        DO UPDATE SET record_data=EXCLUDED.record_data, archived_at=now()
        RETURNING source_record_id
      )
      DELETE FROM admin_whatsapp_duties target
      USING archived_rows archived
      WHERE target.id::text=archived.source_record_id
      RETURNING target.id
    `);
    // Published message bodies are archived before the live inbox copy is redacted.
    const currentInboxArchived = await client.query(`
      WITH rows_to_archive AS (
        SELECT * FROM admin_whatsapp_duties
        WHERE status='published'
          AND created_at < now() - INTERVAL '90 days'
          AND message_text <> '[Original WhatsApp message archived after 90 days]'
        FOR UPDATE
      ),
      archived_rows AS (
        INSERT INTO admin_data_archive(source_table, source_record_id, archive_reason, record_data)
        SELECT 'admin_whatsapp_duties', src.id::text, 'published-message-redaction-90d', to_jsonb(src)
        FROM rows_to_archive src
        ON CONFLICT (source_table, source_record_id, archive_reason)
        DO UPDATE SET record_data=EXCLUDED.record_data, archived_at=now()
        RETURNING source_record_id
      )
      UPDATE admin_whatsapp_duties target
      SET message_text='[Original WhatsApp message archived after 90 days]',
          sender_name=NULL,
          sender_phone=NULL
      FROM archived_rows archived
      WHERE target.id::text=archived.source_record_id
      RETURNING target.id
    `);

    // Older import tables are retained for compatibility. Archive before applying the same retention rules.
    const legacyIgnored = await client.query(`
      WITH rows_to_archive AS (
        SELECT * FROM whatsapp_duty_imports
        WHERE status='ignored' AND created_at < now() - INTERVAL '30 days'
        FOR UPDATE
      ),
      archived_rows AS (
        INSERT INTO admin_data_archive(source_table, source_record_id, archive_reason, record_data)
        SELECT 'whatsapp_duty_imports', src.id::text, 'ignored-row-retention-30d', to_jsonb(src)
        FROM rows_to_archive src
        ON CONFLICT (source_table, source_record_id, archive_reason)
        DO UPDATE SET record_data=EXCLUDED.record_data, archived_at=now()
        RETURNING source_record_id
      )
      DELETE FROM whatsapp_duty_imports target
      USING archived_rows archived
      WHERE target.id::text=archived.source_record_id
      RETURNING target.id
    `);
    const legacyArchived = await client.query(`
      WITH rows_to_archive AS (
        SELECT * FROM whatsapp_duty_imports
        WHERE status='published'
          AND created_at < now() - INTERVAL '90 days'
          AND message_text <> '[Original WhatsApp message archived after 90 days]'
        FOR UPDATE
      ),
      archived_rows AS (
        INSERT INTO admin_data_archive(source_table, source_record_id, archive_reason, record_data)
        SELECT 'whatsapp_duty_imports', src.id::text, 'published-message-redaction-90d', to_jsonb(src)
        FROM rows_to_archive src
        ON CONFLICT (source_table, source_record_id, archive_reason)
        DO UPDATE SET record_data=EXCLUDED.record_data, archived_at=now()
        RETURNING source_record_id
      )
      UPDATE whatsapp_duty_imports target
      SET message_text='[Original WhatsApp message archived after 90 days]',
          sender_name='',
          sender_phone=''
      FROM archived_rows archived
      WHERE target.id::text=archived.source_record_id
      RETURNING target.id
    `);
    const olderInboxIgnored = await client.query(`
      WITH rows_to_archive AS (
        SELECT * FROM admin_whatsapp_duty_inbox
        WHERE status='ignored' AND created_at < now() - INTERVAL '30 days'
        FOR UPDATE
      ),
      archived_rows AS (
        INSERT INTO admin_data_archive(source_table, source_record_id, archive_reason, record_data)
        SELECT 'admin_whatsapp_duty_inbox', src.id::text, 'ignored-row-retention-30d', to_jsonb(src)
        FROM rows_to_archive src
        ON CONFLICT (source_table, source_record_id, archive_reason)
        DO UPDATE SET record_data=EXCLUDED.record_data, archived_at=now()
        RETURNING source_record_id
      )
      DELETE FROM admin_whatsapp_duty_inbox target
      USING archived_rows archived
      WHERE target.id::text=archived.source_record_id
      RETURNING target.id
    `);
    const olderInboxArchived = await client.query(`
      WITH rows_to_archive AS (
        SELECT * FROM admin_whatsapp_duty_inbox
        WHERE status='published'
          AND created_at < now() - INTERVAL '90 days'
          AND message_text <> '[Original WhatsApp message archived after 90 days]'
        FOR UPDATE
      ),
      archived_rows AS (
        INSERT INTO admin_data_archive(source_table, source_record_id, archive_reason, record_data)
        SELECT 'admin_whatsapp_duty_inbox', src.id::text, 'published-message-redaction-90d', to_jsonb(src)
        FROM rows_to_archive src
        ON CONFLICT (source_table, source_record_id, archive_reason)
        DO UPDATE SET record_data=EXCLUDED.record_data, archived_at=now()
        RETURNING source_record_id
      )
      UPDATE admin_whatsapp_duty_inbox target
      SET message_text='[Original WhatsApp message archived after 90 days]',
          sender_name=NULL,
          sender_phone=NULL
      FROM archived_rows archived
      WHERE target.id::text=archived.source_record_id
      RETURNING target.id
    `);

    await client.query("COMMIT");
    transactionOpen = false;
    lastWhatsAppInboxCleanupAt = Date.now();
    const removed = currentInboxIgnored.rowCount + legacyIgnored.rowCount + olderInboxIgnored.rowCount;
    const archived = currentInboxArchived.rowCount + legacyArchived.rowCount + olderInboxArchived.rowCount;
    if (removed || archived) {
      console.info("WhatsApp notification history cleanup completed:", JSON.stringify({
        ignoredRowsDeleted: removed,
        publishedMessagesArchived: archived,
        pendingRowsPreserved: true,
        publishedDutiesPreserved: true,
        archiveTable: "admin_data_archive"
      }));
    } else {
      console.info("WhatsApp notification history cleanup checked; no records have reached the 30/90-day retention limits.");
    }
  } catch (error) {
    if (transactionOpen) await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function getLatestMembershipGlobalResetAt() {
  const result = await pool.query(
    "SELECT MAX(scheduled_at) AS reset_at FROM membership_global_reset_events WHERE executed_at IS NOT NULL"
  );
  return result.rows[0]?.reset_at || null;
}

async function hasActiveMembership(userId) {
  // One authoritative membership decision for both membership UI and duty details.
  // After the scheduled global reset, only Admin overrides changed after the cutoff are authoritative.
  const resetAt = await getLatestMembershipGlobalResetAt();
  const override = await pool.query(
    `SELECT lower(trim(status)) AS status
       FROM admin_membership_overrides
      WHERE user_id=$1
        AND ($2::timestamptz IS NULL OR updated_at > $2::timestamptz)
      ORDER BY updated_at DESC NULLS LAST
      LIMIT 1`,
    [userId, resetAt]
  );
  if (override.rowCount) {
    const status = String(override.rows[0].status || "").trim().toLowerCase();
    return status === "paid" || status === "active";
  }

  // Admin extensions and referral rewards are server-issued.
  // Manual UPI membership is valid only after Admin verification saved a transaction ID.
  const subscription = await pool.query(
    `SELECT 1
       FROM subscriptions
      WHERE user_id=$1
        AND lower(trim(status))='active'
        AND current_period_end IS NOT NULL
        AND current_period_end > now()
        AND (
          lower(trim(provider)) IN ('admin_extension','admin_paid_as_admin','referral_reward')
          OR (
            lower(trim(provider))='manual_upi'
            AND provider_payment_id IS NOT NULL
            AND length(trim(provider_payment_id)) > 0
          )
        )
      ORDER BY current_period_end DESC
      LIMIT 1`,
    [userId]
  );
  if (subscription.rowCount > 0) return true;

  // Safety fallback: an explicitly Admin-approved UPI request is authoritative
  // even if an older deployment missed creating its matching subscription row.
  // Its approved plan remains valid only for the plan duration from review time.
  const approvedPayment = await pool.query(
    `SELECT 1
       FROM membership_payment_requests
      WHERE user_id=$1
        AND lower(trim(status))='approved'
        AND reviewed_at IS NOT NULL
        AND plan_months > 0
        AND ($2::timestamptz IS NULL OR reviewed_at > $2::timestamptz)
        AND reviewed_at + (plan_months::text || ' months')::interval > now()
      ORDER BY reviewed_at DESC
      LIMIT 1`,
    [userId, resetAt]
  );
  return approvedPayment.rowCount > 0;
}

async function qualifyReferralIfEligible(client, userId) {
  const result = await client.query(
    `UPDATE users
       SET referral_qualified_at=now(), updated_at=now()
     WHERE id=$1 AND referral_qualified_at IS NULL
       AND first_paid_membership_at IS NOT NULL
       AND (
         (role_mode='driver' AND driver_verification='approved')
         OR (role_mode='vendor' AND vendor_verification='approved')
         OR (role_mode='both' AND driver_verification='approved' AND vendor_verification='approved')
       )
     RETURNING referred_by_user_id`,
    [userId]
  );
  if (!result.rowCount || !result.rows[0].referred_by_user_id) return;
  const referrerId = result.rows[0].referred_by_user_id;
  const count = await client.query(
    `SELECT COUNT(*)::int AS total FROM users
     WHERE referred_by_user_id=$1 AND referral_qualified_at IS NOT NULL`,
    [referrerId]
  );
  const total = Number(count.rows[0].total || 0);
  const milestones =
    total >= 50
      ? [
          { milestone: 15, months: 1 },
          { milestone: 50, months: 2 },
        ]
      : total >= 15
      ? [{ milestone: 15, months: 1 }]
      : [];
  for (const reward of milestones) {
    const claimed = await client.query(
      `INSERT INTO referral_reward_events(referrer_user_id,milestone,months_awarded)
       VALUES($1,$2,$3) ON CONFLICT(referrer_user_id,milestone) DO NOTHING
       RETURNING id`,
      [referrerId, reward.milestone, reward.months]
    );
    if (!claimed.rowCount) continue;
    const subscription = await client.query(
      `INSERT INTO subscriptions(user_id,provider,plan_months,amount_rupees,status,current_period_end)
       VALUES($1,'referral_reward',NULL,NULL,'active',
         GREATEST(now(), COALESCE(
           (SELECT MAX(current_period_end) FROM subscriptions
            WHERE user_id=$1 AND status='active'
              AND provider IN ('manual_upi','referral_reward')), now()
         )) + ($2::integer * interval '1 month'))
       RETURNING id`,
      [referrerId, reward.months]
    );
    await client.query(
      `UPDATE referral_reward_events SET subscription_id=$3 WHERE referrer_user_id=$1 AND milestone=$2`,
      [referrerId, reward.milestone, subscription.rows[0].id]
    );
    await client.query(
      `INSERT INTO audit_log(action,subject_type,subject_id,details)
       VALUES('referral_reward_issued','user',$1,$2)`,
      [
        String(referrerId),
        JSON.stringify({
          milestone: reward.milestone,
          monthsAdded: reward.months,
          qualifiedReferrals: total,
        }),
      ]
    );
  }
}

function extractIndianMobile(value) {
  return extractUniqueIndianMobiles(value)[0] || null;
}

function extractUniqueIndianMobiles(value) {
  // WhatsApp posts commonly format Indian mobiles as 9166 409252,
  // 772-399-1141, or +91 91664 09252. Accept separators inside the
  // ten-digit subscriber number, but never accept a partial/11+ digit match.
  const matches = String(value || "").matchAll(
    /(?<!\d)(?:\+?91[\s-]?)?([6-9](?:[\s-]?\d){9})(?![\s-]?\d)/g
  );
  const phones = [...matches]
    .map((match) => match[1].replace(/\D/g, ""))
    .filter((phone) => /^[6-9]\d{9}$/.test(phone));
  return [...new Set(phones)];
}


// Shared canonical message hashing remains the first-line guard for exact re-imports.
function normalizeWhatsAppMessageForDedup(value) {
  return String(value || "")
    .normalize("NFKC")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    // Correct a common WhatsApp OCR/typing typo in route separators: "t0" means "to".
    .replace(/\bt0\b/giu, "to")
    // Normalize emoji arrows used as city-to-city route separators.
    .replace(/[➡➝➞⟶]\uFE0F?/gu, "→")
    // WhatsApp may render REQUIRED as separated regional-indicator letters.
    .replace(/🇷\s*🇪\s*🇶\s*🇺\s*🇮\s*🇷\s*🇪\s*🇩/gu, "required")
    .toLocaleLowerCase("en-IN")
    .replace(/\s+/g, " ")
    .trim();
}
function createWhatsAppSourceMessageHash(message, contactPhone) {
  const normalizedMessage = normalizeWhatsAppMessageForDedup(message);
  const normalizedPhone = String(contactPhone || "").replace(/\D/g, "").slice(-10);
  return crypto.createHash("sha256")
    .update("gudiya-whatsapp-duty|" + normalizedMessage + "|" + normalizedPhone)
    .digest("hex");
}

// One stable WhatsApp identity shared by inbox publishing and direct duty imports.
// Ignore group names, forwarding footers, emoji, punctuation and formatting so the
// same duty copied to several groups still has one identity.
function createWhatsAppDutyIdentityKey(duty, contactPhone) {
  const normalizePart = (value) => String(value || "")
    .normalize("NFKC")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .toLocaleLowerCase("en-IN")
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const phone = String(contactPhone || "").replace(/\D/g, "").slice(-10);
  const pickup = normalizePart(duty?.pickupCity || duty?.pickup || "");
  const drop = normalizePart(duty?.dropCity || duty?.drop || "");
  const vehicle = normalizePart(duty?.vehicleType || duty?.vehicle || "");
  const trip = normalizePart(duty?.tripType || duty?.trip || "");
  const date = String(duty?.dutyDate || duty?.date || "").trim();
  const rawTime = String(duty?.dutyTime || duty?.time || "").trim();
  const timeMatch = rawTime.match(/^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/);
  const time = timeMatch ? timeMatch[1] + ":" + timeMatch[2] + ":" + (timeMatch[3] || "00") : "";
  const dateCheck = date ? new Date(date + "T00:00:00.000Z") : null;
  const validDate = !date || (
    /^20\d{2}-\d{2}-\d{2}$/.test(date) &&
    dateCheck &&
    !Number.isNaN(dateCheck.getTime()) &&
    dateCheck.toISOString().slice(0, 10) === date
  );
  const validTime = !rawTime || !!timeMatch;
  if (!/^[6-9]\d{9}$/.test(phone) || !pickup || !drop || !vehicle ||
      !["one way", "round trip", "local booking"].includes(trip) ||
      !validDate || !validTime) return null;
  // Empty date/time are intentional: unscheduled duties also need deduplication.
  // Their existing one-hour auto-book + 48-hour cleanup rules bound the lifetime
  // of this identity, so a later fresh duty can be posted after normal cleanup.
  return JSON.stringify([
    "gudiya-whatsapp-duty-v1", phone, pickup, drop, vehicle, trip, date, time
  ]);
}

// Availability advertisements are not duty requests. Keep these out of both
// auto-import and the Admin publish endpoint, even when they contain a route.
// Availability advertisements are always ignored before duty-keyword matching.
function hasWhatsAppPickupDropLabels(value) {
  const message = String(value || "").split(/\r?\n/)
    // WhatsApp labels are often preceded by location/road emojis.
    .map(line => line.replace(/^\s*[^\p{L}\p{N}]+/u, "").trim())
    .join("\n");
  const pickup = /\b(?:pick[\s_-]*up|pikup|pikap|pickap)(?:\s+(?:city|location))?\s*[_:=\-–—.]*\s*[*_]*\s*[\p{L}\p{N}]/imu.test(message);
  const drop = /\b(?:drop(?:ping)?|destination)(?:\s+(?:city|location))?\s*[_:=\-–—.]*\s*[*_]*\s*[\p{L}\p{N}]/imu.test(message);
  return pickup && drop;
}

// Availability posts are not duties. Genuine requirements/bookings that ask
// for a vehicle which is already going empty must still be treated as demand.
function isPickCabStructuredBooking(value) {
  const message = normalizeWhatsAppMessageForDedup(value);
  if (!/\bnew\s+booking\s+available\s+in\s+pickcab\s+partner\s+application\b/i.test(message)) return false;
  const hasRoute = hasWhatsAppPickupDropLabels(message);
  const hasTripType = /\btrip\s*type\s*[:=-]/i.test(message);
  const hasVehicle = /\bvehicle\s*[:=-]/i.test(message);
  const hasPickupTime = /\bpickup\s*time\s*[:=-]/i.test(message);
  const hasDate = /\b20\d{2}[-/.]\d{1,2}[-/.]\d{1,2}\b|\b\d{1,2}[-/.]\d{1,2}[-/.]20\d{2}\b/i.test(message);
  const hasClock = /\b(?:[01]?\d|2[0-3])[:.][0-5]\d\s*(?:a\.?m\.?|p\.?m\.?)?\b/i.test(message);
  const hasPhone = extractUniqueIndianMobiles(message).length > 0;
  return hasRoute && hasTripType && hasVehicle && hasPickupTime && hasDate && hasClock && hasPhone;
}

function isWhatsAppBookingAvailableRequest(value) {
  // Match the booking/available wording on the same notification line. The
  // normalized full message collapses line breaks, which can accidentally join
  // "AVAILABLE FOR BOOKING" with the next "Available Routes" heading.
  const lines = String(value || "")
    .normalize("NFKC")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .split(/\r?\n/)
    .map(line => line.trim().replace(/[:：-]+$/, "").trim());
  const sameLine = /(?:\bbooking[ \t]+(?:is[ \t]+)?available\b|\bavailable[ \t]+booking\b|बुकिंग[ \t]*(?:है[ \t]*)?(?:अवेलेबल|उपलब्ध)|(?:अवेलेबल|उपलब्ध)[ \t]*बुकिंग)/iu;
  if (lines.some(line => sameLine.test(line))) return true;
  for (let i = 0; i < lines.length - 1; i++) {
    if (/^(?:booking|बुकिंग)$/iu.test(lines[i]) &&
        /^(?:is[ \t]+)?(?:available|अवेलेबल|उपलब्ध)$/iu.test(lines[i + 1])) return true;
    if (/^(?:available|अवेलेबल|उपलब्ध)$/iu.test(lines[i]) &&
        /^(?:booking|बुकिंग)$/iu.test(lines[i + 1])) return true;
  }
  return false;
}

function isWhatsAppAvailableVehicleMessage(value) {
  const message = normalizeWhatsAppMessageForDedup(value);
  if (!message) return false;
  const explicitBookingAvailable = isWhatsAppBookingAvailableRequest(value);
  // "Available Routes" is a supply-list heading. It is not the phrase
  // "Available Booking"; keep the route-list advertisement as supply unless
  // an explicit Booking Available / Available Booking signal is on its own line.
  if (/\bavailable\s+routes\b/i.test(message) && !explicitBookingAvailable) return true;
  // PickCab's "New Booking Available" wrapper is a real booking notification,
  // not an advertisement, when all booking fields and a contact are present.
  if (isPickCabStructuredBooking(message)) return false;
  // These phrases explicitly describe a booking, not an available vehicle offer.
  if (explicitBookingAvailable) return false;

  const hasLabeledRoute = hasWhatsAppPickupDropLabels(message);
  const hasRoute =
    hasLabeledRoute ||
    /(?:^|[^\p{L}\p{N}])[\p{L}][\p{L}\p{M} .'-]{1,45}\s+(?:to|tu|से|se|टू|->|→|➜)\s+[\p{L}][\p{L}\p{M} .'-]{1,65}(?=\s|$|[,;])/iu.test(message);
  const hasRequirement = /\b(?:required|reqd|req|requirement|requirements|need|needed|requried)\b/i.test(message);
  const explicitVehicleNeed =
    /\b(?:gaadi|gadi|vehicle|car|cab|taxi)\s*(?:chahiye|chahie|chaahiye|chiye|chhiye|chhie|chaiye|chayie|required|needed|ki\s+zarurat)\b/i.test(message) ||
    /\b(?:sedan|sadan|sedaan|suv|ertiga|ertica|ertika|artiga|dzire|desire|dezire|innova|crysta|tampu|tampo|tempo|traveller|urbania|eeco|etios)\s*(?:chahiye|chahie|chaahiye|chiye|chhiye|chhie|chaiye|chayie|needed|required)\b/i.test(message) ||
    /(?:गाड़ी|गाड़ी|गाडी|वाहन|कार|टैक्सी).{0,40}(?:चाहिए|चाहिये|चाइये|चिये|आवश्यकता|जरूरत)|(?:चाहिए|चाहिये|चाइये|चिये|आवश्यकता|जरूरत).{0,40}(?:गाड़ी|गाड़ी|गाडी|वाहन|कार|टैक्सी)/i.test(message);
  const explicitBookingDemand = /\b(?:booking\s+booking|booking\s+required|duty\s+required|requirements?)\b/i.test(message);

  const hasPhone = extractUniqueIndianMobiles(message).length > 0;
  const vehicleSupplyAnnouncement =
    /^(?:[^\p{L}\p{N}]*)(?:available|free|ready|reddy)(?:\s*[-–—|:]\s*(?:available|free|ready|reddy))*/iu.test(message) &&
    /\b(?:vehicle|car|cab|taxi|innova|crysta|ertiga|ertica|dzire|sedan|suv|swift|tempo|traveller)\b|गाड़ी|गाड़ी|गाडी|कार|टैक्सी/i.test(message);
  const parkedVehicleSupply =
    /\b(?:ready|reddy|redy)\s+(?:(?:me|mein)\s+)?(?:khadi|khada)\s*(?:hai|h|he)?\b/i.test(message) &&
    !hasRequirement &&
    !explicitBookingDemand;
  const explicitUrgentVehicleDemand =
    hasPhone &&
    /(?:innova|crysta|ertiga|dzire|sedan|suv|गाड़ी|गाड़ी|गाडी|इनोवा).{0,28}(?:urgent|urgently|अर्जेंट|अर्जन्ट|तुरंत|तत्काल).{0,24}(?:need|required|आवश्यकता|जरूरत|चाहिए|चाहिये)/i.test(message);
  const explicitPickupSchedule =
    hasPhone &&
    /\b(?:pickup|reporting)\b|पिकअप|रिपोर्टिंग/i.test(message) &&
    /\b(?:round[\s-]*trip|one[\s-]*way|drop)\b|आना.?जाना|ड्रॉप/i.test(message) &&
    /\b(?:today|tomorrow|kal|aaj|date|time|\d{1,2}[:.]\d{2})\b|आज|कल|समय|तारीख/i.test(message);
  // A dated, contactable same-day passenger pickup/return is a demand even if
  // the note says the car will become free later in the evening.
  const scheduledPassengerPickup =
    hasPhone &&
    /पिकअप/i.test(message) &&
    /आना.?जाना/i.test(message) &&
    /कल|आज|tomorrow|today|\d{1,2}[:.]\d{2}/i.test(message);
  const availableRoutesOffer =
    /\bavailable\s+routes\b|\b(?:vehicle|car|cab|taxi|sedan|dzire|dizire|ertiga)\s+available\s+for\s+(?:booking|hire)\b/i.test(message) ||
    /(?:अगर|यदि|if).{0,65}(?:किसी|anyone).{0,65}(?:गाड़ी|गाड़ी|गाडी|कार|booking|drop).{0,35}(?:जरूरत|चाहिए|चाहिये|need|booking हो)/i.test(message);

  // A direct urgent vehicle requirement wins over generic "available" wording.
  if (explicitUrgentVehicleDemand) return false;
  // Explicit availability headlines and "ready/khadi" supply posts are offers,
  // not passenger requests. Do not let "if anyone needs a car" wording turn them
  // into Pending Review entries.
  if (vehicleSupplyAnnouncement && !hasRequirement && !explicitBookingDemand) return true;
  if (parkedVehicleSupply) return true;
  // These signals take priority over a note such as "any car going empty, call".
  // A timed, contactable pickup/round-trip request is demand, not a supply ad.
  if (availableRoutesOffer && !hasRequirement && !explicitPickupSchedule) return true;
  // "कोई छोटी गाड़ी खाली हो तो कॉल करें" is often a passenger-side request
  // for a car on a stated route, not a vehicle supply advertisement.
  const anyVehicleNeededForRoute =
    hasPhone &&
    /(?:कोई|किसी).{0,35}(?:छोटी|गाड़ी|गाड़ी|गाडी|कार|vehicle|car|cab|artika|ertiga|dzire|innova)/i.test(message) &&
    /(?:खाली\s*(?:हो|है)|चाहिए|चाहिये|चाइये|जरूरत|need)/i.test(message) &&
    /(?:ड्रॉप|डरोप|drop|कॉल|call|संपर्क)/i.test(message);
  if (anyVehicleNeededForRoute) return false;
  if (scheduledPassengerPickup) return false;
  if (hasRoute && (hasRequirement || explicitVehicleNeed || explicitBookingDemand || explicitPickupSchedule)) return false;

  const dutyAvailable = /\b(?:duty|trip)\s+(?:is\s+)?(?:available|uplabdh)\b|(?:ड्यूटी|काम)\s*(?:उपलब्ध|मिल रही)\s*(?:है)?/i.test(message);
  if (dutyAvailable) return false;

  const vehicle = /\b(?:vehicle|car|cab|taxi|gaadi|gadi|hyundai|aura|innova|crysta|hycross|ertiga|ertica|ertika|artiga|atiga|dzire|dizire|dizaire|dizair|drize|desire|dezire|swift|sedan|sadan|sedaan|hatchback|suv|tempo|tampu|tampo|traveller|urbania|eeco|etios|bolero|tavera|xylo|carens|bus|wagonr|alto|celerio|scorpio|fortuner|xuv|thar|kia|ciaz)\b|गाड़ी|गाड़ी|गाडी|वाहन|कार|टैक्सी|अर्टिगा|आर्टिगा|आटिगा|डिजायर|डिज़ायर|स्विफ्ट|इनोवा|क्रिस्टा|सेडान/i;
  const available = /\b(?:available|uplabdh|khali|khaali|empty|vacant|free|ready|redy|parked|standing)\b|(?:उपलब्ध|खाली|फ्री|अवेलेबल|अवैलेबल|रेडी|खड़ी|खड़ी|खड़ा|मिल\s+(?:जाएगी|जाएगा|जाए)) /i;

  // A requirement keyword takes priority over a generic "available/free" word.
  // Explicit supply/availability posts are ignored, not placed in Pending Review.
  return !hasRequirement && !explicitBookingDemand && (
    (vehicle.test(message) && available.test(message)) ||
    /(?:गाड़ी|गाड़ी|गाडी|वाहन|कार|टैक्सी)\s*(?:उपलब्ध|खाली|फ्री)\s*(?:है|जा रही|आ रही)?/i.test(message)
  );
}

function isUrgentWhatsAppDutyRequest(value) {
  const message = normalizeWhatsAppMessageForDedup(value);
  const urgency = /\b(?:urgent|urgently|immediate|immediately|asap|right\s+now|now|abhi|turant|tatkal|tatkaal|jaldi|foran)\b|अभी|तुरंत|तत्काल|फौरन|जल्दी|अर्जेंट/i.test(message);
  const vehicleNeed =
    /\b(?:gaadi|gadi|vehicle|car|cab|taxi|innova|crysta|ertiga|dzire|sedan|suv|tampu|tampo|tempo)\b.{0,45}\b(?:(?:abhi|urgent|urgently|immediate|turant|jaldi)\s+)?(?:chahiye|chahie|chaahiye|chiye|chhiye|chhie|required|needed|need)\b/i.test(message) ||
    /\b(?:urgent|urgently|immediate|immediately|asap|abhi|now|turant|tatkal|jaldi)\b.{0,45}\b(?:gaadi|gadi|vehicle|car|cab|taxi|innova|crysta|ertiga|dzire|sedan|suv|tampu|tampo|tempo)\b/i.test(message) ||
    /(?:गाड़ी|गाड़ी|गाडी|वाहन|कार|टैक्सी).{0,40}(?:(?:अभी|तुरंत|जल्दी|फौरन)\s*)?(?:चाहिए|चाहिये)|(?:अभी|तुरंत|जल्दी|फौरन).{0,40}(?:गाड़ी|गाड़ी|गाडी|वाहन|कार|टैक्सी).{0,20}(?:चाहिए|चाहिये)?/i.test(message);
  return urgency && vehicleNeed && !isWhatsAppAvailableVehicleMessage(message);
}

function isWhatsAppCommercialVehiclePromotion(value) {
  const message = normalizeWhatsAppMessageForDedup(value)
    .replace(/(?:https?:\/\/|www\.)\S+/giu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!message) return false;

  // Vehicle-owner acquisition / rental advertisements are not passenger or driver duty leads.
  // Keep this deliberately tied to commercial rental/contract language so ordinary trip
  // requests mentioning rent or a vehicle are not rejected.
  const vehicleOffer =
    /(?:अपनी|अपना|मेरी|हमारी)\s*(?:गाड़ी|गाड़ी|गाडी|कार|vehicle|car)|\b(?:your|my|our)\s+(?:car|vehicle|taxi|cab)\b/i.test(message);
  const rentalOrAttachment =
    /(?:किराये\s*पर\s*(?:लगवाएं|लगवाने|देने|चलाने|दे)|महीने\s*के\s*किराये|monthly\s+rent|fixed\s+monthly\s+rent|put\s+(?:your|my|our)\s+(?:car|vehicle)\s+on\s+rent|attach\s+(?:your|my|our)\s+(?:car|vehicle)|vehicle\s+attachment)/i.test(message);
  const contractOrIncomePitch =
    /(?:1\s*year\s*(?:agreement|contract)|एक\s*साल\s*(?:का\s*)?एग्रीमेंट|हर\s*महीने\s*निश्चित\s*किराया|निश्चित\s*मासिक\s*किराया|अपनी\s*गाड़ी\s*से\s*कमाई|earn\s+(?:from|with)\s+(?:your|my|our)\s+(?:car|vehicle)|easy\s+registration|आसान\s*रजिस्ट्रेशन)/i.test(message);
  const recruitmentOrSalesCall =
    /(?:आज\s*ही\s*संपर्क\s*करें|contact\s+us\s+today|register\s+now|रजिस्ट्रेशन\s*कराएं)/i.test(message);

  return vehicleOffer && (rentalOrAttachment || (contractOrIncomePitch && recruitmentOrSalesCall));
}

function isWhatsAppFinancialInvestmentPromotion(value) {
  const message = normalizeWhatsAppMessageForDedup(value)
    .replace(/(?:https?:\/\/|www\.)\S+/giu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!message) return false;

  // Financial / crypto sales pitches are never taxi duties. Require a clear
  // investment topic plus a money solicitation or promised return so ordinary
  // passenger duties mentioning a bank/company are unaffected.
  const investmentTopic =
    /\b(?:bitcoin|crypto(?:currency)?|forex|stock\s+market|share\s+market|trading|investment|invest(?:ed|ing)?|investor|profit|profits|returns?|roi)\b|निवेश|बिटकॉइन|क्रिप्टो|ट्रेडिंग|मुनाफा|रिटर्न/iu.test(message);
  if (!investmentTopic) return false;

  const moneySolicitation =
    /(?:₹|\brs\.?|\binr\b)\s*[\d,]+/iu.test(message) &&
    /\b(?:invest|investment|invested|trading|profit|profits|return|returns|get|earn|earning)\b|निवेश|मुनाफा|कमाई/iu.test(message);
  const unrealisticReturnPromise =
    /\b(?:profit|profits|return|returns|earnings?)\b.{0,65}\b(?:in|within)\s*\d+\s*(?:seconds?|minutes?|mins?|hours?|hrs?|days?)\b|\b(?:double|triple|guaranteed|assured|risk[- ]free|10x|100x)\b.{0,55}\b(?:money|investment|profit|return|income)\b|पैसे?\s*(?:दोगुना|तीन गुना)|\d+\s*घंटे\s*में\s*(?:मुनाफा|कमाई|रिटर्न)/iu.test(message);

  return moneySolicitation || unrealisticReturnPromise;
}


function isWhatsAppAdvertisementMessage(value) {
  const message = normalizeWhatsAppMessageForDedup(value)
    .replace(/(?:https?:\/\/|www\.)\S+/giu, " ").replace(/\s+/g, " ").trim();
  if (!message) return false;
  const automotiveServiceCampaign =
    /(?:car|vehicle|taxi|गाड़ी|गाड़ी|गाडी|वाहन).{0,45}(?:health\s*check|check\s*up|service|servicing|workshop)|(?:health\s*check|check\s*up|service\s*camp|कार\s*हेल्थ|हेल्थ\s*चेक|वाहन\s*चेकअप|इंजन\s*ऑयल|कूलेंट|वर्कशॉप|सर्विस\s*कैंप|सर्विस\s*ऑफर)/iu.test(message) &&
    /(?:\bfree\b|complimentary|discount|special\s+(?:service\s+)?offer|service\s+offer|camp|₹\s*[\d,]+|निःशुल्क|मुफ्त|मुफ़्त|मात्र|छूट|विशेष\s+सुविधा|ऑफर|कैंप)/iu.test(message);
  const explicitAdCopy =
    /(?:\badvertisement\b|\bpromotional\s+message\b|\bsponsored\s+post\b|\bpromotion\b|\bpromotional\b|विज्ञापन|प्रचार\s+संदेश|प्रमोशनल\s+ऑफर)/iu.test(message) &&
    /(?:contact|call|register|visit|book\s+now|join\s+now|आज\s+ही\s+संपर्क|रजिस्ट्रेशन|संपर्क\s+करें|जुड़ें)/iu.test(message);
  // General taxi-company brochures are not individual passenger duties. They
  // describe broad coverage or group capacity without a specific pickup/drop.
  const broadTravelServiceCampaign =
    /(?:\b(?:reliable|trusted|professional|premium)\s+(?:taxi|cab)\s+services?\b|\bhospitality\s+and\s+tourism\b|विश्वसनीय\s*टैक्सी\s*सेवा)/iu.test(message) &&
    /(?:\b(?:single|solo)\s+(?:travell?er|passenger)\b|\b(?:large|big)\s+groups?\b|\ball\s+(?:the\s+)?major\s+tourist\s+destinations?\b|\btourist\s+destinations?\b|पर्यटन\s+स्थलों|यात्रियों\s+से\s+लेकर)/iu.test(message) &&
    !hasWhatsAppPickupDropLabels(message) &&
    !/\b(?:pickup|pick\s*up|drop)\s*[:=]/iu.test(message);
  // Wholesale/retail product promotions can contain Hindi "से" phrases such as
  // "प्राकृतिक सामग्री से निर्मित", which the route parser may mistake for pickup/drop.
  // Ignore clear health/product sales copy only when no taxi/transport context exists.
  const nonTransportRetailProductCampaign =
    /(?:\b(?:wholesale|retailers?|distributors?|dealers?|products?|supplements?|herbal|medicine|capsules?|tablets?)\b|थोक|रिटेलर|रिटेल|उत्पाद(?:ों)?|माजून|गोली|दवा|औषधि)/iu.test(message) &&
    /(?:प्राकृतिक सामग्री|स्वास्थ्य|तंदुरुस्ती|पुरुषों|महिलाओं|वैवाहिक जीवन|ऊर्जा|स्फूर्ति|वजन|शक्ति|\bwellness\b|\bhealth\b|\benergy\b|\bvitality\b|\bnutrition\b)/iu.test(message) &&
    /(?:\b(?:wholesale|retail|sell|selling|purchase|buy|order|contact|call|distributor|dealer)\b|थोक|रिटेलर|रिटेल|प्राप्त करने|संपर्क|कॉल|ऑर्डर|खरीद|बिक्री)/iu.test(message) &&
    !/(?:\b(?:taxi|cab|vehicle|car|driver|booking|pickup|drop|trip|duty|innova|ertiga|dzire|sedan|suv|tempo|traveller)\b|गाड़ी|गाड़ी|गाडी|वाहन|कार|टैक्सी|ड्राइवर|बुकिंग|ड्यूटी|पिकअप|ड्रॉप|यात्रा|राउंड\s*ट्रिप)/iu.test(message);
  return isWhatsAppFinancialInvestmentPromotion(value) || automotiveServiceCampaign || explicitAdCopy || broadTravelServiceCampaign || nonTransportRetailProductCampaign;
}

function isWhatsAppDutyRequestMessage(value) {
  const message = normalizeWhatsAppMessageForDedup(value)
    // URLs are metadata, not evidence that the message asks for a taxi.
    // Otherwise a promotional app link containing "taxi" can make a PSA look like a vehicle request.
    .replace(/(?:https?:\/\/|www\.)\S+/giu, " ")
    // Generic group appeals are not pickup/drop routes.
    .replace(/सभी\s+(?:भाइयों|साथियों|दोस्तों)\s+से\s+(?:निवेदन|अनुरोध)\s+(?:है)?/giu, " ")
    .replace(/([^\s])\s*[.,;:]\s*(?:se|to|tu|से|થી|टु|टू)\s*[.,;:]?(?=\s|$)/giu, "$1 to ")
    .replace(/\s+/g, " ")
    .trim();
  if (!message || isWhatsAppAvailableVehicleMessage(value)) return false;
  if (isWhatsAppAdvertisementMessage(value)) return false;
  // Never auto-publish commercial offers asking owners to rent/attach their own vehicles.
  if (isWhatsAppCommercialVehiclePromotion(value)) return false;
  // Recognize clear commercial website-making promotions, not ordinary taxi duties.
  // This guard is narrow: website + business + create/build + explicit advertised price.
  const isWebsitePromotion =
    /(?:website|वेबसाइट)/i.test(message) &&
    /(?:business|बिजनेस|व्यवसाय)/i.test(message) &&
    /(?:बनाएं|बनाइए|बनाए|बनाओ|banaye|banaiye|create|develop)/i.test(message) &&
    /(?:केवल|सिर्फ|मात्र|only)\s*(?:₹|rs\.?|inr)?\s*\d{2,6}/i.test(message);
  const futureGoogleBookingPromise =
    /(?:google|गूगल).{0,40}(?:bookings?|बुकिंग).{0,30}(?:will\s+(?:come|arrive)|are\s+coming|आएगी|आएगा|आएंगे|आएंगी|मिलेगी|मिलेंगे)/i.test(message);
  const explicitDutyNeed =
    /\b(?:required|requirement|need|needed|booking\s+booking|booking\s+required|duty\s+required)\b|बुकिंग\s*(?:चाहिए|चाहिये|चाइये)|(?:गाड़ी|गाड़ी|गाडी|वाहन|कार|टैक्सी|vehicle|car|cab|taxi|innova|ertiga|dzire|sedan).{0,45}(?:चाहिए|चाहिये|चाइये|चिये|chahiye|chahie|required|needed)|(?:चाहिए|चाहिये|चाइये|चिये).{0,45}(?:गाड़ी|गाड़ी|गाडी|वाहन|कार|टैक्सी|vehicle|car|cab|taxi|innova|ertiga|dzire|sedan)/i.test(message) ||
    /(?:चाहिए|चाहिये|चाइये|चिये|chahiye|chahie)/i.test(message) ||
    isWhatsAppBookingAvailableRequest(value) ||
    /^(?:[^\p{L}\p{N}]*)(?:booking|bookings|बुकिंग|બુકિંગ)(?=$|[^\p{L}\p{N}])/iu.test(message);

  // Referral/invite advertisements can look like a route because "Taxi Partner से जुड़ें"
  // contains the same Hindi connector used in real route posts. Reject those promotional
  // calls to action, but preserve a clear vehicle/booking requirement.
  const appReferralPromotion =
    /\b(?:referral\s*code|referral\s*id|invite\s*code)\b|रेफरल\s*(?:कोड|आईडी)/i.test(message) &&
    /\b(?:join|joining|invite|invited|sign[\s-]*up|signup|download\s+app|app\s+download)\b|जुड़ने|जुड़ें|जुडने|आमंत्रित|डाउनलोड\s*ऐप/i.test(message);

  // Another app's generated booking alert is not a transferable Gudiya duty when
  // the recipient is told to open that app to claim it and no poster contact exists.
  const externalAppOnlyBooking =
    /\b(?:gora\s+taxi\s+partner|gora\s+taxi)\b/i.test(message) &&
    /time\s*(?:&|and)\s*date.{0,35}\bapp\b|booking.{0,80}\bapp\b.{0,25}(?:kholo|open|jao|खोलें|खोलो|जाओ)|\bapp\b.{0,25}(?:mein|में)\s*(?:jao|जाओ|खोलें|खोलो)/i.test(message) &&
    extractUniqueIndianMobiles(message).length === 0;

  if ((isWebsitePromotion || futureGoogleBookingPromise || appReferralPromotion || externalAppOnlyBooking) && !explicitDutyNeed) return false;
  if (isPickCabStructuredBooking(message)) return true;
  // Promotional app/group advertisements are not duty requests.
  if (/\b(?:booking\s+post\s+karo|driver\s+direct\s+connect|direct\s+connect\s+karo)\b/i.test(message)) return false;

  // "Booking Available", "Available Booking", and "Required" are explicit
  // duty leads. Incomplete leads stay in Pending Review instead of being ignored.
  const requiredLead = /\b(?:required|reqd|req|requirement|requirements|requried)\b|रिक्वायर्ड|रिक्वायरमेंट|જરૂર|જોઈએ/i.test(message);
  if (isWhatsAppBookingAvailableRequest(value) || requiredLead) return true;

  const hasVehicle = /\b(?:vehicle|car|cab|taxi|gaadi|gadi|volvo|kia|hyundai|aura|innova|crysta|hycross|ertiga|ertica|ertika|artiga|atiga|dzire|dizaire|dizair|drize|desire|dezire|swift|sedan|sadan|sedaan|hatchback|suv|tempo|tampu|tampo|traveller|urbania|eeco|etios|bolero|tavera|xylo|carens|bus|wagonr|alto|celerio|scorpio|fortuner|xuv|thar)\b|गाड़ी|गाड़ी|गाडी|वाहन|कार|टैक्सी|अर्टिगा|आर्टिगा|आटिगा|डिजायर|डिज़ायर|स्विफ्ट|इनोवा|क्रिस्टा|सेडान/i.test(message);
  const requiredKeyword = /\b(?:required|reqd|req|requirement|requirements|need|needed|requried)\b|જરૂર|જોઈએ/i.test(message);
  const vehicleWanted =
    /\b(?:gaadi|gadi|vehicle|car|cab|taxi)\s*(?:chahiye|chahie|chaahiye|chiye|chhiye|chhie|needed|required|ki\s+zarurat)\b/i.test(message) ||
    /\b(?:sedan|sadan|sedaan|suv|ertiga|ertica|ertika|artiga|atiga|dzire|dizaire|dizair|drize|desire|dezire|innova|crysta|tampu|tampo|tempo|traveller|urbania|eeco|etios)\s*(?:chahiye|chahie|chaahiye|chiye|chhiye|chhie|chaiye|chayie|needed|required)\b/i.test(message) ||
    /(?:सेडान|डिजायर|डिज़ायर|अर्टिगा|आर्टिगा|आटिगा|इनोवा).{0,20}(?:चाहिए|चाहिये)/i.test(message) ||
    /\b(?:chahiye|chahie|chaahiye|chiye|chhiye|chhie|needed|required)\b.{0,35}\b(?:gaadi|gadi|vehicle|car|cab|taxi|innova|crysta|ertiga|dzire|sedan|suv|tempo|tampu)\b/i.test(message) ||
    /(?:गाड़ी|गाड़ी|गाडी|वाहन|कार|टैक्सी).{0,40}(?:चाहिए|चाहिये|चाइये|चिये|आवश्यकता|जरूरत)|(?:चाहिए|चाहिये|चाइये|चिये|आवश्यकता|जरूरत).{0,40}(?:गाड़ी|गाड़ी|गाडी|वाहन|कार|टैक्सी)/i.test(message);
  const dutyAvailable = /\b(?:duty|trip|booking)\s+(?:is\s+)?(?:available|uplabdh)\b|\b(?:duty|trip)\s+mil\s+(?:rahi|rhi)\s+hai\b|(?:ड्यूटी|काम)\s*(?:उपलब्ध|मिल रही)\s*(?:है)?/i.test(message);
  const structuredRoute =
    hasWhatsAppPickupDropLabels(message) ||
    /(?:^|[^\p{L}\p{N}])[\p{L}][\p{L}\p{M} .'-]{1,45}(?:\s+(?:to\.?|tu|से|se|થી|ટુ|ટૂ|टू)\s+|\s*(?:->|→|➜)\s*)[\p{L}][\p{L}\p{M}\p{N} .'-]{1,65}(?=\s|$|[,;]|[^\p{L}\p{N}])/iu.test(message);
  // Route + recognizable vehicle + contact is a duty lead without needing a format keyword.
  // Supply/availability announcements have already been filtered above.
  const routeVehicleContactLead = structuredRoute && hasVehicle && extractUniqueIndianMobiles(message).length > 0;
  const typoVehicleLead = /\b(?:atiga|dizaire|dizair|drize)\b/i.test(message) && extractUniqueIndianMobiles(message).length > 0 && /\b(?:booking|duty|drop|pickup|round[\s-]*trip|urgent|need|required)\b|चाहिए|चाहिये|बुकिंग/i.test(message);
  const requiredDuty = requiredKeyword && (hasVehicle || structuredRoute || /\bduty\b/i.test(message));
  const bookingDuty = /\b(?:booking|bookings)\b|બુકિંગ|बुकિંગ/i.test(message) && structuredRoute;
  // Passenger-side "Request Request" templates can be complete bookings even
  // when they omit a vehicle model; missing contact details keep them in review.
  const passengerRequestRoute =
    structuredRoute &&
    /\brequest\s+request\b|\btrip\s+request\b/i.test(message) &&
    /\b(?:round[\s-]*trip|one[\s-]*way|pickup|pick\s*up|reporting|payment)\b/i.test(message);
  // Multi-stop booking requests must be retained for manual route review, not ignored.
  const bookingTripIntent =
    /\b(?:booking|bookings)\b/i.test(message) &&
    hasVehicle &&
    extractUniqueIndianMobiles(message).length > 0 &&
    /\b(?:round[\s-]*trip|return(?:\s+trip)?|one[\s-]*way|one[\s-]*side|drop)\b|राउंड\s*ट्रिप|वन\s*वे|वन\s*साइड|ड्रॉप/i.test(message);
  const explicitRouteTripRequest =
    structuredRoute &&
    (hasVehicle || extractUniqueIndianMobiles(message).length > 0) &&
    /\b(?:one[\s-]*way|one[\s-]*side|round[\s-]*trip|return(?:\s+trip)?|local|drop)\b|राउंड\s*ट्रिप|वन\s*वे|वन\s*साइड|ड्रॉप/i.test(message);
  // Keep incomplete but clearly genuine route/vehicle requests for manual review,
  // including posts that omit a contact number or use a shortened booking template.
  const incompleteRouteDutyLead =
    structuredRoute && hasVehicle &&
    /\b(?:booking|bookings|drop|dropping|pickup|pick\s*up|duty|trip|urgent|requirement|required|need|needed)\b|बुकिंग|ड्रॉप|पिकअप|ड्यूटी|जरूरत|चाहिए|चाहिये/i.test(message);
  const urgentRouteVehicleRequest =
    structuredRoute &&
    /\b(?:urgent|urgently|arjent|arjnt|turant|tatkal|immediate|asap)\b|अर्जेंट|अर्जन्ट|તાત્કાલિક|અર્જન્ટ|તુરંત|तुरंत|तत्काल/i.test(message) &&
    /\b(?:gaadi|gadi|vehicle|car|cab|taxi|seater|ertika|ertiga|dzire|sedan|suv)\b|गाड़ी|गाड़ी|गाडी|टैक्सी|सीटर/i.test(message);
  const urgentDuty = isUrgentWhatsAppDutyRequest(message);
  const routeLead = structuredRoute && extractUniqueIndianMobiles(message).length === 1 &&
    /\b(?:drop|dropping|booking|bookings)\b|ड्रॉप|बुकिंग/i.test(message);
  const structuredDuty = structuredRoute &&
    extractUniqueIndianMobiles(message).length === 1 &&
    (/\b(?:date|time|reporting|one[\s-]*way|round[\s-]*trip|local)\b/i.test(message) ||
      /\b\d{1,2}[\/.-]\d{1,2}[\/.-]20\d{2}\b|\b\d{1,2}[:.]\d{2}\s*(?:am|pm)\b/i.test(message));
  const scheduledPassengerPickup =
    structuredRoute &&
    extractUniqueIndianMobiles(message).length === 1 &&
    /पिकअप/i.test(message) &&
    /आना.?जाना/i.test(message) &&
    /कल|आज|tomorrow|today|\d{1,2}[:.]\d{2}/i.test(message);
  const anyVehicleRequestedForRoute =
    structuredRoute &&
    extractUniqueIndianMobiles(message).length > 0 &&
    /(?:कोई|किसी).{0,35}(?:छोटी|गाड़ी|गाड़ी|गाडी|कार|vehicle|car|cab)/i.test(message) &&
    /(?:खाली\s*(?:हो|है)|चाहिए|चाहिये|चाइये|जरूरत|need)/i.test(message) &&
    /(?:ड्रॉप|डरोप|drop|कॉल|call|संपर्क)/i.test(message);
  const emptyVehicleDropRequest =
    extractUniqueIndianMobiles(message).length > 0 &&
    /(?:kisi|koi)\s+(?:ki|ka|ke)?\s*(?:artika|ertiga|ertica|innova|dzire|sedan|suv|gadi|gaadi|vehicle|car|cab)[\s\S]{0,35}?khali\s+(?:ho|hai|h)\b/i.test(message) &&
    /\bdrop\b/i.test(message);

  return requiredDuty || bookingDuty || bookingTripIntent || passengerRequestRoute || explicitRouteTripRequest || incompleteRouteDutyLead || urgentRouteVehicleRequest || anyVehicleRequestedForRoute || vehicleWanted || dutyAvailable || urgentDuty || routeLead ||
    scheduledPassengerPickup || emptyVehicleDropRequest || routeVehicleContactLead || typoVehicleLead || (hasVehicle && structuredDuty);
}
function isWhatsAppMultiMessageNotification(groupName, messageText) {
  const title = String(groupName || "").trim();
  const body = String(messageText || "");
  // Android/WhatsApp may combine unread messages from several chats into one
  // notification. Never parse that bundle as one booking or publish it.
  if (/\b\d{1,4}\s+messages?\s+from\s+\d{1,4}\s+chats?\b/i.test(title)) return true;
  if (/^\d{1,4}\s+messages?$/i.test(title)) return true;
  const senderBlocks = body.match(/(?:^|\r?\n)\s*~\s*[^@\r\n]{1,100}\s*@\s*[^:\r\n]{1,160}:/g) || [];
  return senderBlocks.length > 1;
}
function splitWhatsAppNotificationMessages(groupName, senderName, senderPhone, message) {
  const original = String(message || "").replace(/\r\n?/g, "\n");
  const base = {
    groupName: String(groupName || "").trim().slice(0, 180),
    senderName: String(senderName || "").trim().slice(0, 180),
    senderPhone: String(senderPhone || "").replace(/\D/g, "").slice(-10),
    message: original.trim().slice(0, 5000),
    unparsedBundle: false
  };
  if (!isWhatsAppMultiMessageNotification(groupName, original)) return [base];
  const headerPattern = /(?:^|\n)\s*~\s*([^@\r\n]{1,100}?)\s*@\s*([^:\r\n]{1,160}?):[ \t]*/g;
  const headers = [...original.matchAll(headerPattern)];
  if (headers.length < 2) return [{ ...base, senderPhone: "", unparsedBundle: true }];
  const messages = [];
  for (let i = 0; i < headers.length; i++) {
    const header = headers[i];
    const start = header.index + header[0].length;
    const end = i + 1 < headers.length ? headers[i + 1].index : original.length;
    const text = original.slice(start, end)
      .replace(/\n?\[Multiple WhatsApp messages in one notification; manual review required\]\s*$/i, "")
      .trim().slice(0, 5000);
    if (!text) continue;
    messages.push({
      groupName: String(header[2] || "").trim().slice(0, 180) || base.groupName,
      senderName: String(header[1] || "").trim().slice(0, 180) || base.senderName,
      // Preserve a valid notification-level sender phone when available. Some
      // WhatsApp notification bundles do not expose each participant's number.
      senderPhone: base.senderPhone,
      message: text,
      unparsedBundle: false
    });
  }
  return messages.length > 1 ? messages : [{ ...base, senderPhone: "", unparsedBundle: true }];
}

function getWhatsAppInboxMessageType(value) {
  const message = normalizeWhatsAppMessageForDedup(value);
  if (!message) return "other";
  // Genuine passenger/duty intent takes priority over generic availability wording.
  if (isWhatsAppDutyRequestMessage(message)) return "duty";
  if (isWhatsAppAvailableVehicleMessage(message)) return "available_vehicle";
  return "other";
}
function getWhatsAppInboxInitialStatus(value) {
  const message = normalizeWhatsAppMessageForDedup(value);
  if (!message) return "ignored";
  if (isWhatsAppAdvertisementMessage(value) || isWhatsAppCommercialVehiclePromotion(value)) return "ignored";
  const messageType = getWhatsAppInboxMessageType(value);
  if (messageType === "duty") return "pending";
  // Empty/free vehicle supply offers are no longer a separate review branch.
  // Genuine duty requests remain pending when they cannot be auto-published.
  if (messageType === "available_vehicle") return "ignored";

  const standalonePromotion =
    /(?:google|गूगल).{0,40}(?:bookings?|बुकिंग).{0,30}(?:will\s+(?:come|arrive)|are\s+coming|आएगी|आएगा|आएंगे|आएंगी|मिलेगी|मिलेंगे)/i.test(message) ||
    /(?:website|वेबसाइट)/i.test(message) &&
      /(?:business|बिजनेस|व्यवसाय)/i.test(message) &&
      /(?:बनाएं|बनाइए|बनाए|बनाओ|banaye|banaiye|create|develop)/i.test(message) &&
      /(?:केवल|सिर्फ|मात्र|only)\s*(?:₹|rs\.?|inr)?\s*\d{2,6}/i.test(message) ||
    /\b(?:app|application)\b.{0,70}\b(?:download|install)\b|\bapp\b.{0,70}डाउनलोड|डाउनलोड.{0,70}\bapp\b|डाउनलोड\s*ऐप|ऐप.{0,70}डाउनलोड/i.test(message) ||
    /\b(?:booking\s+post\s+karo|driver\s+direct\s+connect|direct\s+connect\s+karo)\b/i.test(message);
  if (standalonePromotion) return "ignored";

  const routeText = message
    .replace(/सभी\s+(?:भाइयों|साथियों|दोस्तों)\s+से\s+(?:निवेदन|अनुरोध)\s+(?:है)?/giu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const hasRoute =
    hasWhatsAppPickupDropLabels(routeText) ||
    (
      /(?:^|[^\p{L}\p{N}])[\p{L}][\p{L}\p{M} .'-]{1,45}\s+(?:to\.?|tu|से|se|થી|ટુ|ટૂ|टू|->|→|➜)\s+[\p{L}][\p{L}\p{M} .'-]{1,65}(?=\s|$|[,;])/iu.test(routeText) &&
      !/(?:google|गूगल)\s+(?:se|से)\s+(?:bhi|भी)/iu.test(routeText)
    );
  const hasVehicle =
    /\b(?:vehicle|car|cab|taxi|gaadi|gadi|volvo|kia|hyundai|aura|innova|crysta|hycross|ertiga|ertica|ertika|artiga|atiga|dzire|dizaire|dizair|drize|desire|dezire|swift|sedan|suv|tempo|traveller|urbania|eeco|etios|bolero|tavera|xylo|carens|bus|wagonr|alto|celerio|scorpio|fortuner|xuv|thar)\b|गाड़ी|गाड़ी|गाडी|वाहन|कार|टैक्सी|अर्टिगा|डिजायर|इनोवा|सेडान/i.test(routeText);
  const hasDutyIntent =
    /\b(?:pickup|pick\s*up|drop|dropping|booking|booked|required|reqd|requirement|need|needed|duty|trip|round[\s-]*trip|one[\s-]*way|local|urgent)\b|ड्रॉप|पिकअप|बुकिंग|रिक्वायर्ड|चाहिए|चाहिये|जरूरत|आवश्यकता|ड्यूटी|यात्रा|राउंड\s*ट्रिप/i.test(routeText);
  const hasContact = extractUniqueIndianMobiles(routeText).length > 0;

  if (hasRoute && (hasVehicle || hasDutyIntent || hasContact)) return "pending";
  if (hasVehicle && hasDutyIntent) return "pending";
  return "ignored";
}
function isWhatsAppPendingReviewMessage(value) {
  return getWhatsAppInboxInitialStatus(value) === "pending";
}

function cleanWhatsAppPosterName(value) {
  let name = String(value || "").trim();
  if (!name) return null;
  const groupHeader = name.match(/\(\s*\d+\s+messages?\s*\)\s*:\s*~?\s*(.+)$/i);
  if (groupHeader && groupHeader[1].trim()) {
    name = groupHeader[1].trim();
  } else {
    const tilde = name.lastIndexOf("~");
    if (tilde >= 0 && name.slice(tilde + 1).trim()) name = name.slice(tilde + 1).trim();
  }
  name = name.replace(/^[\s"'“”‘’]+|[\s"'“”‘’]+$/g, "").trim();
  name = name.replace(/\s*[·|,]?\s*(?:\+?91[\s-]?)?[6-9]\d{9}\s*$/, "").trim();
  return name || null;
}

function getWhatsAppPosterName(value, groupName) {
  const name = cleanWhatsAppPosterName(value);
  const group = String(groupName || "").trim();
  if (!name || (group && name.toLocaleLowerCase() === group.toLocaleLowerCase())) return null;
  return name.slice(0, 180);
}
// Prevent a phone number embedded in free-text private fields from bypassing
// the membership contact gate when the rest of a duty is visible to unpaid users.
function redactIndianMobileNumbers(value) {
  if (typeof value !== "string" || !value) return value;
  return value.replace(
    /(^|[^\d])(?:(?:\+?91|0)[\s-]?)?[6-9](?:[\s-]?\d){9}(?!\d)/g,
    "$1[Contact detail membership users ke liye available hai]"
  );
}
function privateDuty(d) {
  return {
    id: d.id,
    pickupCity: d.pickup_city,
    dropCity: d.drop_city,
    vehicleType: d.vehicle_type,
    tripType: d.trip_type || "one_way",
    dutyDate: d.duty_date,
    dutyTime: d.duty_time,
    dutyTimeDisplay: formatWhatsAppDutyTimeAmPm(String(d.duty_time || "").slice(0,8)) || d.duty_time,
    distanceKm: d.distance_km,
    distanceLabel: d.distance_label,
    rolePostedAs: d.role_posted_as,
    createdAt: d.created_at_ist || d.created_at,
    // Expired is an internal lifecycle state; user-facing duty cards show it as BOOKED.
    status: d.status === "expired" ? "booked" : d.status,
    detailsAvailable: false,
    isOwner: d.is_owner === true,
    acceptedByMe: d.accepted_by_me === true,
  };
}
// Liveness is intentionally independent of Postgres so Render keep-alive probes do not
// consume Neon Free compute hours. Use /health for database readiness checks.
app.get("/live", (_req, res) => {
  res.json({ ok: true, service: "gudiya-taxi-partner-api", database: "not_checked" });
});

app.get("/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ ok: true, service: "gudiya-taxi-partner-api" });
  } catch (_e) {
    res.status(503).json({ ok: false, error: "database_unavailable" });
  }
});

// Password-based authentication: no OTP. Phone numbers are not verified in this mode.
app.post(
  "/api/auth/password/register",
  rateLimit({ windowMs: 15 * 60_000, limit: 8 }),
  async (req, res, next) => {
    try {
      const phone = normalizePhone(req.body.phone);
      const name = String(req.body.name || "")
        .trim()
        .slice(0, 100);
      const password = String(req.body.password || "");
      const role = String(req.body.roleMode || "both");
      const deviceId = String(req.body.deviceId || "").trim();
      const referralCode = String(req.body.referralCode || "")
        .trim()
        .toUpperCase();
      if (referralCode && !/^[A-Z0-9]{6,16}$/.test(referralCode))
        return res.status(400).json({ error: "Referral Code सही नहीं है" });
      if (name.length < 2)
        return res.status(400).json({ error: "अपना नाम भरें" });
      if (password.length < 8 || password.length > 72)
        return res
          .status(400)
          .json({ error: "पासवर्ड कम से कम 8 अक्षरों का होना चाहिए" });
      if (!["driver", "vendor", "both"].includes(role))
        return res.status(400).json({ error: "भूमिका सही चुनें" });
      if (deviceId.length < 8 || deviceId.length > 200)
        return res.status(400).json({ error: "डिवाइस ID सही नहीं है" });
      requireConfig();
      await ensureReferralCodeAliasSchema();
      const passwordHash = await bcrypt.hash(password, 12);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const existing = await client.query(
          "SELECT id FROM users WHERE phone=$1",
          [phone]
        );
        if (existing.rowCount) {
          await client.query("ROLLBACK");
          return res.status(409).json({
            error: "इस मोबाइल नंबर का अकाउंट पहले से है। लॉगिन करें।",
          });
        }
        let referrerId = null;
        if (referralCode) {
          const referrer = await client.query(
            "SELECT id FROM users WHERE referral_code=$1 UNION ALL SELECT user_id AS id FROM referral_code_aliases WHERE code=$1 LIMIT 1",
            [referralCode]
          );
          if (!referrer.rowCount) {
            await client.query("ROLLBACK");
            return res.status(400).json({
              error: "Referral Code नहीं मिला। कृपया सही Code डालें।",
            });
          }
          referrerId = referrer.rows[0].id;
        }
        // Phone numbers are normalized to a unique 10-digit Indian mobile number above.
        // The referral_code unique index guarantees one code per account.
        const ownReferralCode = "GTP" + phone;
        const created = await client.query(
          `INSERT INTO users(phone,name,role_mode,password_hash,referral_code,referred_by_user_id)
           VALUES($1,$2,$3,$4,$5,$6)
           RETURNING id,phone,name,role_mode,driver_verification,vendor_verification,referral_code`,
          [phone, name, role, passwordHash, ownReferralCode, referrerId]
        );
        const user = created.rows[0];
        const sid = crypto.randomUUID();
        await client.query(
          "INSERT INTO device_sessions(id,user_id,device_id) VALUES($1,$2,$3)",
          [sid, user.id, deviceId]
        );
        await client.query("COMMIT");
        const token = jwt.sign(
          { sub: String(user.id), sid },
          process.env.JWT_SECRET,
          { expiresIn: "30d", issuer: "gudiya-taxi-partner-api" }
        );
        return res
          .status(201)
          .json({ token, user, sessionPolicy: "one-active-device" });
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    } catch (e) {
      next(e);
    }
  }
);
app.post(
  "/api/auth/password/login",
  rateLimit({ windowMs: 15 * 60_000, limit: 10 }),
  async (req, res, next) => {
    try {
      const phone = normalizePhone(req.body.phone);
      const password = String(req.body.password || "");
      const deviceId = String(req.body.deviceId || "").trim();
      if (
        !password ||
        password.length > 72 ||
        deviceId.length < 8 ||
        deviceId.length > 200
      )
        return res
          .status(400)
          .json({ error: "मोबाइल, पासवर्ड और डिवाइस जानकारी सही भरें" });
      requireConfig();
      const found = await pool.query(
        "SELECT id,phone,name,role_mode,driver_verification,vendor_verification,password_hash FROM users WHERE phone=$1",
        [phone]
      );
      if (
        !found.rowCount ||
        !found.rows[0].password_hash ||
        !(await bcrypt.compare(password, found.rows[0].password_hash))
      )
        return res.status(401).json({ error: "मोबाइल नंबर या पासवर्ड गलत है" });
      const user = found.rows[0];
      delete user.password_hash;
      // Ensure legacy duplicate sessions are cleaned up and the unique database
      // constraint exists before creating any new user session.
      await ensureSingleActiveDeviceSessionSchema();
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        // Concurrent logins for the same account must run one after another.
        // Locking the user row closes the race between revoking and inserting sessions.
        await client.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [user.id]);
        await client.query(
          "UPDATE device_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL",
          [user.id]
        );
        await client.query("DELETE FROM push_tokens WHERE user_id=$1", [
          user.id,
        ]);
        const sid = crypto.randomUUID();
        await client.query(
          "INSERT INTO device_sessions(id,user_id,device_id) VALUES($1,$2,$3)",
          [sid, user.id, deviceId]
        );
        await client.query("COMMIT");
        const token = jwt.sign(
          { sub: String(user.id), sid },
          process.env.JWT_SECRET,
          { expiresIn: "30d", issuer: "gudiya-taxi-partner-api" }
        );
        return res.json({ token, user, sessionPolicy: "one-active-device" });
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    } catch (e) {
      next(e);
    }
  }
);

app.get("/api/me", requireAuth, (req, res) =>
  res.json({
    user: {
      id: req.auth.user_id,
      phone: req.auth.phone,
      name: req.auth.name,
      roleMode: req.auth.role_mode,
      driverVerification: req.auth.driver_verification,
      vendorVerification: req.auth.vendor_verification,
    },
  })
);
app.patch("/api/me", requireAuth, async (req, res, next) => {
  try {
    const name = String(req.body.name || "")
      .trim()
      .slice(0, 100);
    const role = String(req.body.roleMode || "both");
    if (!["driver", "vendor", "both"].includes(role))
      return res.status(400).json({ error: "Invalid role mode" });
    const r = await pool.query(
      `UPDATE users SET name=$1, role_mode=$2, updated_at=now() WHERE id=$3
      RETURNING id,phone,name,role_mode,driver_verification,vendor_verification`,
      [name, role, req.auth.user_id]
    );
    res.json({ user: r.rows[0] });
  } catch (e) {
    next(e);
  }
});
app.post("/api/push/register-token", requireAuth, async (req, res, next) => {
  try {
    const token = String(req.body.token || "").trim();
    if (token.length < 20 || token.length > 4096 || /\\s/.test(token)) {
      return res.status(400).json({ error: "Invalid push token" });
    }
    await pool.query(
      `INSERT INTO push_tokens(token,user_id,created_at,last_seen_at)
      VALUES($1,$2,now(),now())
      ON CONFLICT(token) DO UPDATE SET user_id=EXCLUDED.user_id,last_seen_at=now()`,
      [token, req.auth.user_id]
    );
    console.log("FCM device token registered successfully.");
    return res.json({ ok: true, registered: true });
  } catch (e) {
    next(e);
  }
});

app.get("/api/push/status", requireAuth, async (req, res, next) => {
  try {
    const result = await pool.query(
      "SELECT count(*)::int AS token_count FROM push_tokens WHERE user_id=$1",
      [req.auth.user_id]
    );
    const tokenCount = Number(result.rows[0]?.token_count || 0);
    const registered = tokenCount > 0;
    return res.json({
      enabled: Boolean(firebaseMessaging),
      registered,
      tokenCount,
      message: !firebaseMessaging
        ? "Backend पर Firebase Admin configuration उपलब्ध नहीं है।"
        : !registered
          ? "इस अकाउंट का FCM token रजिस्टर नहीं है। ऐप दोबारा खोलकर लॉगिन करें।"
          : "Push notification configuration तैयार है।",
    });
  } catch (e) {
    next(e);
  }
});

app.post("/api/auth/logout", requireAuth, async (req, res, next) => {
  try {
    await pool.query(
      "UPDATE device_sessions SET revoked_at=now() WHERE id=$1",
      [req.auth.id]
    );
    await pool.query("DELETE FROM push_tokens WHERE user_id=$1", [
      req.auth.user_id,
    ]);
    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

// Driver document uploads are encrypted before being stored in PostgreSQL.
// The encryption key is derived from the configured high-entropy JWT_SECRET.
function encryptDocument(value) {
  requireConfig();
  const key = crypto
    .createHash("sha256")
    .update(
      (process.env.DOCUMENT_ENCRYPTION_KEY || process.env.JWT_SECRET) +
        "|taxi-mitra-documents-v1"
    )
    .digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(value), "utf8"),
    cipher.final(),
  ]);
  return JSON.stringify({
    v: 1,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: encrypted.toString("base64"),
  });
}
function decryptDocument(value) {
  requireConfig();
  const blob = JSON.parse(value);
  const key = crypto
    .createHash("sha256")
    .update(
      (process.env.DOCUMENT_ENCRYPTION_KEY || process.env.JWT_SECRET) +
        "|taxi-mitra-documents-v1"
    )
    .digest();
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(blob.iv, "base64")
  );
  decipher.setAuthTag(Buffer.from(blob.tag, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(blob.data, "base64")),
    decipher.final(),
  ]);
}
app.post("/api/driver-verification", requireAuth, async (req, res, next) => {
  try {
    const category = String(req.body.category || "driver");
    const role = req.auth.role_mode;
    if (category === "driver" && !["driver", "both"].includes(role))
      return res
        .status(403)
        .json({ error: "इस अकाउंट में ड्राइवर भूमिका नहीं है" });
    if (category === "vendor" && !["vendor", "both"].includes(role))
      return res
        .status(403)
        .json({ error: "इस अकाउंट में वेंडर भूमिका नहीं है" });
    if (category === "both" && role !== "both")
      return res.status(403).json({
        error:
          "सभी दस्तावेज़ों के लिए ड्राइवर और वेंडर दोनों भूमिका वाला अकाउंट जरूरी है",
      });
    if (!["driver", "vendor", "both"].includes(category))
      return res.status(400).json({ error: "सत्यापन का प्रकार सही नहीं है" });
    const docs = Array.isArray(req.body.documents) ? req.body.documents : [];
    if (!docs.length || docs.length > 4)
      return res
        .status(400)
        .json({ error: "सत्यापन के लिए जरूरी दस्तावेज़ जोड़ें" });
    const allowed =
      category === "driver"
        ? new Set(["driving_licence", "vehicle_rc", "aadhaar"])
        : category === "vendor"
        ? new Set(["vendor_aadhaar"])
        : new Set([
            "driving_licence",
            "vehicle_rc",
            "aadhaar",
            "vendor_aadhaar",
          ]);
    const seen = new Set();
    const normalized = [];
    for (const d of docs) {
      const type = String(d.documentType || "");
      const mime = String(d.mimeType || "");
      const filename = String(d.fileName || "document").slice(0, 120);
      const base64 = String(d.dataBase64 || "");
      if (!allowed.has(type) || seen.has(type))
        return res
          .status(400)
          .json({ error: "दस्तावेज़ का प्रकार सही नहीं है या दोहराया गया है" });
      if (!["application/pdf", "image/jpeg", "image/png"].includes(mime))
        return res
          .status(400)
          .json({ error: "केवल PDF, JPG या PNG फाइल स्वीकार हैं" });
      const raw = Buffer.from(base64, "base64");
      if (
        !raw.length ||
        raw.length > 4 * 1024 * 1024 ||
        raw.toString("base64").replace(/=+$/, "") !== base64.replace(/=+$/, "")
      )
        return res
          .status(400)
          .json({ error: "हर दस्तावेज़ 4 MB से छोटा और सही फाइल होना चाहिए" });
      seen.add(type);
      normalized.push({
        type,
        mime,
        filename,
        dataBase64: raw.toString("base64"),
      });
    }
    if (
      category === "driver" &&
      (!seen.has("aadhaar") ||
        !seen.has("driving_licence") ||
        !seen.has("vehicle_rc"))
    )
      return res.status(400).json({
        error:
          "ड्राइवर के लिए Aadhaar, ड्राइविंग लाइसेंस और वाहन RC तीनों जमा करना जरूरी है",
      });
    if (category === "vendor" && !seen.has("vendor_aadhaar"))
      return res
        .status(400)
        .json({ error: "वेंडर सत्यापन के लिए Aadhaar कार्ड जमा करें" });
    if (
      category === "both" &&
      (!seen.has("aadhaar") ||
        !seen.has("driving_licence") ||
        !seen.has("vehicle_rc") ||
        !seen.has("vendor_aadhaar"))
    )
      return res.status(400).json({
        error:
          "ड्राइवर + वेंडर के लिए दोनों Aadhaar, ड्राइविंग लाइसेंस और वाहन RC जमा करना जरूरी है",
      });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      for (const d of normalized) {
        const encrypted = encryptDocument(d);
        const ref = "encrypted-db:" + crypto.randomUUID();
        await client.query(
          `INSERT INTO driver_documents(user_id,document_type,secure_object_key,status,encrypted_payload)
          VALUES($1,$2,$3,'pending',$4)
          ON CONFLICT(user_id,document_type) DO UPDATE SET secure_object_key=EXCLUDED.secure_object_key,
          status='pending',encrypted_payload=EXCLUDED.encrypted_payload,reviewer_note=NULL,created_at=now(),reviewed_at=NULL`,
          [req.auth.user_id, d.type, ref, encrypted]
        );
      }
      if (category === "both")
        await client.query(
          "UPDATE users SET driver_verification='pending',vendor_verification='pending',updated_at=now() WHERE id=$1",
          [req.auth.user_id]
        );
      else {
        const column =
          category === "driver" ? "driver_verification" : "vendor_verification";
        await client.query(
          `UPDATE users SET ${column}='pending',updated_at=now() WHERE id=$1`,
          [req.auth.user_id]
        );
      }
      await client.query(
        "INSERT INTO audit_log(action,subject_type,subject_id,details) VALUES($1,$2,$3,$4)",
        [
          category + "_verification_submitted",
          "user",
          String(req.auth.user_id),
          JSON.stringify({ documentTypes: normalized.map((d) => d.type) }),
        ]
      );
      await client.query("COMMIT");
      return res.status(201).json({
        ok: true,
        category,
        verification: "pending",
        message: "दस्तावेज़ सुरक्षित रूप से जमा हुए; प्रशासनिक जाँच बाकी है।",
      });
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  } catch (e) {
    next(e);
  }
});
app.get("/api/driver-verification", requireAuth, async (req, res, next) => {
  try {
    const r = await pool.query(
      `SELECT document_type,status,reviewer_note,created_at,reviewed_at FROM driver_documents
      WHERE user_id=$1 ORDER BY document_type`,
      [req.auth.user_id]
    );
    const u = await pool.query(
      "SELECT driver_verification,vendor_verification FROM users WHERE id=$1",
      [req.auth.user_id]
    );
    res.json({
      driverVerification: u.rows[0]?.driver_verification || "not_submitted",
      vendorVerification: u.rows[0]?.vendor_verification || "not_submitted",
      documents: r.rows,
    });
  } catch (e) {
    next(e);
  }
});


// Backend-side auto parsing keeps the currently installed Admin APK compatible.
// Pickup, Drop and a valid contact are required for auto-publish. Missing schedule fields receive
// India-local defaults at publication time; Vehicle defaults to Any Vehicle, Trip Type to ONE WAY,
// and driver payment is optional. Relative dates/times always use Asia/Kolkata, never Render's timezone.
function getIndiaDutyTimeDefaults(now = new Date(), offsetMinutes = 30) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(now);
  const values = Object.fromEntries(parts.filter(p => p.type !== "literal").map(p => [p.type, p.value]));
  const todayDate = values.year + "-" + values.month + "-" + values.day;
  const future = new Date(Date.UTC(
    Number(values.year), Number(values.month) - 1, Number(values.day),
    Number(values.hour), Number(values.minute) + offsetMinutes
  ));
  return {
    todayDate,
    futureDate: future.toISOString().slice(0, 10),
    futureTime: future.toISOString().slice(11, 16)
  };
}

// India-local clock helper interprets relative words and ambiguous stated clocks. The same
// helper supplies the fallback schedule when a complete duty has no readable date or time.
function formatWhatsAppDutyTimeAmPm(value) {
  const match = String(value || "").trim().match(/^([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/);
  if (!match) return "";
  const hour24 = Number(match[1]);
  const hour12 = hour24 % 12 || 12;
  const period = hour24 < 12 ? "AM" : "PM";
  return String(hour12).padStart(2, "0") + ":" + match[2] + " " + period;
}

function parseWhatsAppDutyForAutoPublish(raw, senderPhone = "", now = new Date()) {
  const original = String(raw || "").normalize("NFKC").replace(/ॐ(?=[\p{L}\p{M}])/gu, "ओं").replace(/[\u200B-\u200D\uFEFF]/g, "")
    // Common OCR/typing substitution in route text.
    .replace(/\bt0\b/giu, "to")
    // WhatsApp posts often decorate route and vehicle words with repeated underscores.
    .replace(/_{2,}/g, " ")
    .replace(/[➡➝➞⟶]\uFE0F?/gu, "→")
    .replace(/([^\s])\s*[.,;:]\s*(?:se|to|tu|से|થી|टु|टू)\s*[.,;:]?(?=\s|$)/giu, "$1 to ")
    .replace(/[०-९૦-૯]/gu, digit => {
      const code = digit.codePointAt(0);
      const base = code >= 0x0AE6 && code <= 0x0AEF ? 0x0AE6 : 0x0966;
      return String(code - base);
    });
  const flat = original.replace(/\s+/g, " ").trim();
  const messagePhones = extractUniqueIndianMobiles(original);
  const parsed = {
    pickupCity: "", dropCity: "", vehicleType: "", tripType: "one_way",
    dutyDate: "", dutyTime: "", payoutRupees: "",
    contactPhone: messagePhones.length > 0 ? messagePhones[0] : (extractIndianMobile(senderPhone) || "")
  };

  const lines = original.split(/\r?\n/)
    .map(x => x.replace(/[📍🛣️🚘🚕🚖🚗🛄⏰📅💰☎️📞➡️🙏✨⭐🔥🏠]/gu, " ").replace(/\*/g, "").replace(/^[^\p{L}\p{N}]+/u, "").trim())
    .filter(Boolean);

  const cleanPlace = (value) => String(value || "")
    // Contact numbers sometimes appear immediately after a route city.
    // Keep them in contactPhone, not in the pickup/drop field.
    .replace(/\s+(?:\+?91[\s-]?)?[6-9](?:[\s-]?\d){9}\s*$/u, "")
    .replace(/^[\s.,:;|→➜-]+|[\s.,:;|→➜-]+$/gu, "")
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .replace(/^(?:drop|dropping)\s+/i, "")
    .replace(/^(?:i\s+)?(?:need|needed|required|requirement|reqd|req)\s+/i, "")
    .replace(/^(?:(?:innova(?:\s+(?:crysta|hycross))?|ertiga|ertica|ertika|artiga|atiga|dzire|dizaire|dizair|drize|desire|dezire|swift|sedan|sadan|sedaan|suv|tempo(?:\s+traveller)?|traveller|urbania|tavera|etios|aura|eeco|carens|xl6|bolero|wagonr|alto|celerio|scorpio|fortuner|xuv|thar)\s+(?:with\s+carrier\s+)?)/i, "")
    .replace(/^from\s+/i, "")
    .replace(/^(?:(?:tempo\s*)?traveller\s+)?(?:gadi|gaadi)\s+(?:chahiye|chahie|chaahiye|chiye|required|needed)\s*(?:\d+\s*seater\s*)?/i, "")
    .replace(/\s+(?:ka|ki|ke)\s*$/i, "")
    .replace(/^(?:(?:aaj|kal|abhi|today|tomorrow|आज|कल)\s+)?(?:(?:\d{1,2}(?:[:.]\d{2})?\s*(?:am|pm|baje|bj|बजे)?|subah|morning|dopahar|afternoon|shaam|sham|evening|raat|night|सुबह|दोपहर|शाम|रात)\s+)*(?:(?:me|mein|ko)\s+)?/i, "")
    .replace(/\s+(?:innova(?:\s+(?:crysta|hycross))?|ertiga|ertica|ertika|artiga|atiga|dzire|dizaire|dizair|drize|desire|dezire|swift|sedan|sadan|sedaan|suv|tempo(?:\s+traveller)?|traveller|urbania|tavera|etios|aura|eeco|carens|xl6|bolero|wagonr|alto|celerio|scorpio|fortuner|xuv|thar)\b.*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  const isPlausiblePlace = (value) => {
    const place = cleanPlace(value);
    if (place.length < 2 || place.length > 90 || !/\p{L}/u.test(place)) return false;
    // Reject years and requirement/vehicle descriptors masquerading as route names.
    if (/\b(?:19|20)\d{2}\b/.test(place)) return false;
    if (/\b(?:upar|above|below|model\s+year|round[\s-]*trip|one[\s-]*way|available|required|requirement|booking|booked|vehicle|driver|payment|fare|contact|urgent|needed|chahiye|today|tomorrow|aaj|kal|abhi|subah|dopahar|shaam|sham|raat|baje|morning|evening|night|kisi|bhai|pass|koi|kam|kaam|drop|dropping|dirop|drip|call|sampark|innova|crysta|hycross|ertiga|ertica|ertika|artiga|atiga|dzire|dizaire|dizair|drize|swift|sedan|suv|tempo|traveller|urbania|aura|eeco|carens|xl6|wagonr|scorpio|fortuner|xuv|से|पर|कोई|किसी|भाई|पास|का|की|के|काम|ड्रॉप|सुबह|शाम|रात|बजे|अभी|उपलब्ध|खाली|फ्री|संपर्क|कॉल)\b/i.test(place)) return false;
    // JavaScript's default \\b boundary is ASCII-only; check Hindi route junk separately.
    if (/(?:^|[\\s,;])(?:से|पर|कोई|किसी|भाई|पास|का|की|के|काम|ड्रॉप|सुबह|शाम|रात|बजे|अभी|उपलब्ध|खाली|फ्री|संपर्क|कॉल)(?=$|[\\s,;])/u.test(place)) return false;
    return true;
  };
  const findLabeledPlace = (labelPattern) => {
    for (let i = 0; i < lines.length; i++) {
      const match = lines[i].match(labelPattern);
      if (!match) continue;
      const inlineValue = cleanPlace(match[1]);
      if (inlineValue) return inlineValue;
      // Common WhatsApp templates put the location on the line after the label.
      for (let j = i + 1; j < Math.min(lines.length, i + 3); j++) {
        const next = cleanPlace(lines[j]);
        if (!next || /^(?:pickup|pick\s*up|drop|destination|date|time|vehicle|cab|fare|payment|contact)\b/i.test(next)) continue;
        return next;
      }
    }
    return "";
  };
  const pickupLabel = findLabeledPlace(/^(?:pickup(?:[\s_-]*(?:city|location))?|pick[\s_-]*up|pikup|pikap|pickap|pikaap|from)(?:\s*[:=._\-–—➖]+\s*|\s+)(.*)$/i);
  const dropLabel = findLabeledPlace(/^(?:drop(?:ping)?(?:[\s_-]*(?:city|location))?|destination|to)(?:\s*[:=._\-–—➖]+\s*|\s+)(.*)$/i);
  if (isPlausiblePlace(pickupLabel) && isPlausiblePlace(dropLabel)) {
    parsed.pickupCity = pickupLabel;
    parsed.dropCity = dropLabel;
  }

  // Hindi demand posts commonly write "<pickup> se <drop> DROP <vehicle/time>".
  // Skip "via/hote hue" routes, which are handled by the multi-stop parser below.
  if (!parsed.pickupCity || !parsed.dropCity) {
    for (const rawLine of lines) {
      if (/(?:hote\s+hue|through|via|होते\s+हुए)/iu.test(rawLine)) continue;
      const hindiDropRoute = rawLine.match(
        /^([\p{L}\p{M}][\p{L}\p{M} .'-]{1,45}?)\s+से\s+([\p{L}\p{M}][\p{L}\p{M} .'-]{1,65}?)(?=\s+(?:ड्रॉप|ड्राप|डरोप))/iu
      );
      if (!hindiDropRoute) continue;
      const candidatePickup = cleanPlace(hindiDropRoute[1]);
      const candidateDrop = cleanPlace(hindiDropRoute[2]);
      if (isPlausiblePlace(candidatePickup) && isPlausiblePlace(candidateDrop)) {
        parsed.pickupCity = candidatePickup;
        parsed.dropCity = candidateDrop;
        break;
      }
    }
  }
  // Multi-day itinerary posts may place the final drop after stay/local notes,
  // e.g. "Ayodhya se ... stay ... next day Lucknow drop".
  if (!parsed.pickupCity || !parsed.dropCity) {
    const hasMultiDayItinerary =
      /\b(?:stay|local|next\s+day|last\s+day|day\s+\d+|\d+\s*(?:days?|din))\b/i.test(flat);
    const itineraryPickup = flat.match(
      /^([\p{L}\p{M}][\p{L}\p{M} .'-]{1,40}?)\s+(?:se|से)\s+/iu
    );
    const itineraryDrop =
      flat.match(/(?:next\s+day|last\s+day|day\s+\d+)\s+([\p{L}\p{M}][\p{L}\p{M} .'-]{1,40}?)\s+(?:drop|dropping)\b/iu) ||
      flat.match(/(?:tomorrow|kal)\s+([\p{L}\p{M}][\p{L}\p{M} .'-]{1,40}?)\s+(?:drop|dropping)\b/iu);
    if (hasMultiDayItinerary && itineraryPickup && itineraryDrop) {
      const candidatePickup = cleanPlace(itineraryPickup[1]);
      const candidateDrop = cleanPlace(itineraryDrop[1]);
      if (isPlausiblePlace(candidatePickup) && isPlausiblePlace(candidateDrop)) {
        parsed.pickupCity = candidatePickup;
        parsed.dropCity = candidateDrop;
      }
    }
  }

  // Some group templates put the entire route on the Pickup line:
  // "Pickup: Patna Bakarganj To Kolkata Airport Drop".
  if (!parsed.pickupCity || !parsed.dropCity) {
    const pickupRouteLine = lines.find(line => /^(?:pickup|pick[\s_-]*up)(?:[\s_-]*(?:city|location))?\b/i.test(line));
    const pickupRouteText = pickupRouteLine
      ? pickupRouteLine.replace(/^(?:pickup|pick[\s_-]*up)(?:[\s_-]*(?:city|location))?\s*[:=_-]?\s*/i, "")
      : "";
    const combinedRoute = pickupRouteText.match(/^(.{2,55}?)(?:\s+(?:to\.?|tu|से|se|થી|ટુ|ટૂ|टू)\s+|\s*(?:->|→|➜)\s*)(.{2,90}?)\s+(?:drop|dropping|ड्रॉप|ड्राप|डरोप)\.?$/iu);
    if (combinedRoute) {
      const candidatePickup = cleanPlace(combinedRoute[1]);
      const candidateDrop = cleanPlace(combinedRoute[2]);
      if (isPlausiblePlace(candidatePickup) && isPlausiblePlace(candidateDrop)) {
        parsed.pickupCity = candidatePickup;
        parsed.dropCity = candidateDrop;
      }
    }
  }
  // Passenger requests often read "Indore mein kisi ki Ertiga khali ho,
  // Ujjain ka drop hai". The empty vehicle is being requested, not offered.
  if (!parsed.pickupCity || !parsed.dropCity) {
    const emptyVehiclePickup = flat.match(/^([\p{L}][\p{L} .'-]{1,40}?)\s+mein\b/iu);
    const emptyVehicleDrop = flat.match(/\bcall\s+(?:karo|me)\s+([\p{L}][\p{L} .'-]{1,40}?)\s+ka\s+drop\b/iu);
    if (emptyVehiclePickup && emptyVehicleDrop) {
      const candidatePickup = cleanPlace(emptyVehiclePickup[1]);
      const candidateDrop = cleanPlace(emptyVehicleDrop[1]);
      if (isPlausiblePlace(candidatePickup) && isPlausiblePlace(candidateDrop)) {
        parsed.pickupCity = candidatePickup;
        parsed.dropCity = candidateDrop;
      }
    }
    const emptyVehicleRoute = flat.match(/([\p{L}][\p{L} .'-]{1,40}?)\s+mein\b[\s\S]{0,100}?(?:kisi|koi)\s+(?:ki|ka|ke)?\s*(?:artika|ertiga|ertica|innova|dzire|sedan|suv|gadi|gaadi|vehicle|car|cab)[\s\S]{0,35}?khali\s+(?:ho|hai|h)\b[\s\S]{0,45}?(?:call\s+(?:karo|me)\s+)?([\p{L}][\p{L} .'-]{1,40}?)\s+ka\s+drop\b/iu);
    if (emptyVehicleRoute) {
      const candidatePickup = cleanPlace(emptyVehicleRoute[1]);
      const candidateDrop = cleanPlace(emptyVehicleRoute[2]);
      if (isPlausiblePlace(candidatePickup) && isPlausiblePlace(candidateDrop)) {
        parsed.pickupCity = candidatePickup;
        parsed.dropCity = candidateDrop;
      }
    }
  }
  // Routes written with an intermediate stop: "Jaipur se Khatu Shyam hote hue Ajmer".
  // Store the actual pickup and final drop, not the intermediate place.
  if (!parsed.pickupCity || !parsed.dropCity) {
    for (const rawLine of lines) {
      const viaMatch = rawLine.match(/^(.{2,55}?)(?:\s+(?:to\.?|tu|से|se|થી|ટુ|ટૂ|टू)\s+|\s*(?:->|→|➜)\s*).{1,75}?\s+(?:hote\s+hue|through|via|होते\s+हुए)\s+(.{2,90}?)(?=\s+(?:drop|dropping|booking|contact|call)\b|\s+(?:ड्रॉप|ड्राप)(?:\s|$)|[,;]|$)/iu);
      if (!viaMatch) continue;
      const candidatePickup = cleanPlace(viaMatch[1]);
      const candidateDrop = cleanPlace(viaMatch[2]);
      if (isPlausiblePlace(candidatePickup) && isPlausiblePlace(candidateDrop)) {
        parsed.pickupCity = candidatePickup;
        parsed.dropCity = candidateDrop;
        break;
      }
    }
  }

  // A loop route written as "A to B to A" is one round-trip duty, not a multi-route ad.
  if (!parsed.pickupCity || !parsed.dropCity) {
    for (const rawLine of lines) {
      const loopMatch = rawLine.match(/^(.{2,55}?)(?:\s+(?:to\.?|tu|से|se|થી|ટુ|ટૂ|टू)\s+|\s*(?:->|→|➜)\s*)(.{2,55}?)(?:\s+(?:to\.?|tu|से|se|થી|ટુ|ટૂ|टू)\s+|\s*(?:->|→|➜)\s*)(.{2,55}?)$/iu);
      if (!loopMatch) continue;
      const first = cleanPlace(loopMatch[1]);
      const middle = cleanPlace(loopMatch[2]);
      const last = cleanPlace(loopMatch[3]);
      if (isPlausiblePlace(first) && isPlausiblePlace(middle) &&
          first.toLocaleLowerCase("en-IN") === last.toLocaleLowerCase("en-IN")) {
        parsed.pickupCity = first;
        parsed.dropCity = middle;
        break;
      }
    }
  }

  // Compact urgent posts often put the route after a vehicle label:
  // "Required Sedan ---urgent Jaipur t0 Pushkar drop". Parse that explicit
  // passenger-duty shape before the more general route heuristics.
  if (!parsed.pickupCity || !parsed.dropCity) {
    for (const rawLine of lines) {
      const urgentRoute = rawLine.match(
        /^(?:required|reqd|req|requirement)\s+(?:innova(?:\s+(?:crysta|hycross))?|ertiga|ertica|dzire|swift|sedan|suv|tempo(?:\s+traveller)?)\s*[-–—:]*\s*urgent(?:ly)?\s+(.{2,55}?)\s+(?:to|t0|se|से)\s+(.{2,70}?)(?=\s+(?:drop|dropping|contact|call|time|date)\b|$)/iu
      );
      if (!urgentRoute) continue;
      const candidatePickup = cleanPlace(urgentRoute[1]);
      const candidateDrop = cleanPlace(urgentRoute[2]);
      if (isPlausiblePlace(candidatePickup) && isPlausiblePlace(candidateDrop)) {
        parsed.pickupCity = candidatePickup;
        parsed.dropCity = candidateDrop;
        break;
      }
    }
  }

  if (!parsed.pickupCity || !parsed.dropCity) {
    const simpleRouteCandidates=[];
    const routeCandidateLines=[];
    for(let routeIndex=0;routeIndex<lines.length;routeIndex++){
      const routeLine=lines[routeIndex];
      routeCandidateLines.push(routeLine);
      if(/(?:\b(?:to|tu|se)\s*$|से\s*$)/iu.test(routeLine) &&
          lines[routeIndex+1] &&
          !/^(?:pickup|pick[\s_-]*up|pikup|pikap|drop|destination|date|time|vehicle|car|contact|phone|payment|fare)\b/i.test(lines[routeIndex+1])) {
        routeCandidateLines.push(routeLine + " " + lines[routeIndex+1]);
      }
    }
    for(const rawLine of routeCandidateLines){
      const routeLine=rawLine
        .replace(/\s+(?:drop|dropping|ड्रॉप|ड्राप|डरोप)\b[\s\S]*$/iu,"")
        .replace(/^[\s.,;:|_\-–—]+/u,"")
        .replace(/^(?:urgent|urgently|immediate|asap|turant|tatkal)\s+/iu,"")
        .trim();
      const routeMatch=routeLine.match(/^([\p{L}\p{M}][\p{L}\p{M} .'-]{1,54}?)\s+(?:to\.?|tu|से|se|થી|ટુ|ટૂ|टू|->|→|➜)\s+([\p{L}\p{M}][\p{L}\p{M} .'-]{1,70}?)$/iu);
      if(!routeMatch)continue;
      const p=cleanPlace(routeMatch[1]);
      // A route line may append time/contact labels after the destination, e.g. "Airport to Jaipur time".
      // Strip those metadata tails before accepting the destination as a city.
      const d=cleanPlace(routeMatch[2].replace(/\s+(?:के\s+लिए|के\s+लिये|for|अभी|तुरंत|one[\s-]*way|drop|dropping|time|date|pickup\s*time|pick\s*up\s*time|contact|call|phone|ph\s*number|vehicle|car|cab|taxi|fare|payment|booking|book|urgent|asap|now|abhi)[\s\S]*$/iu,""));
      if(isPlausiblePlace(p)&&isPlausiblePlace(d))simpleRouteCandidates.push({pickup:p,drop:d});
    }
    const unique=[...new Map(simpleRouteCandidates.map(r=>[(r.pickup+"|"+r.drop).toLocaleLowerCase("en-IN"),r])).values()];
    if(unique.length===1){parsed.pickupCity=unique[0].pickup;parsed.dropCity=unique[0].drop;}
  }

  if (!parsed.pickupCity || !parsed.dropCity) {
    const vehiclePrefix = /^(?:kia|kia|innova(?:\s+(?:crysta|hycross))?|ertiga|ertica|ertika|artiga|atiga|dzire|dizaire|dizair|drize|desire|dezire|ciaz|swift|tempo(?:\s+traveller)?|traveller|urbania|tavera|etios|xcent|aura|ciaz|eeco|carens|clavis|xl6|bolero|sedan|sadan|sedaan|suv|hatchback|xylo|wagonr|alto|celerio|scorpio|fortuner|xuv(?:\s*700|\s*500)?|thar|small\s+car|mini\s*bus|bus)\s+/i;
    // Route destinations may include a parenthetical locality, e.g. "Jaipur to Delhi (Nangloi)".
    const parentheticalRoute = flat.match(/([\p{L}][\p{L} .'-]{1,40}?)\s+to\s+([\p{L}][\p{L} .'-]{1,40}?)\s*\(([^)]{2,40})\)/iu);
    if (parentheticalRoute) {
      const candidatePickup = cleanPlace(parentheticalRoute[1]);
      const candidateDrop = cleanPlace(parentheticalRoute[2] + " " + parentheticalRoute[3]);
      if (isPlausiblePlace(candidatePickup) && isPlausiblePlace(candidateDrop)) {
        parsed.pickupCity = candidatePickup;
        parsed.dropCity = candidateDrop;
      }
    }
    // An explicit Route: line is authoritative; ignore unrelated header text
    // such as "EXPRESS FOOD to BSNL Store" from the notification wrapper.
    const explicitRouteLines = lines.filter(line => /^(?:route|रूट)\s*[-:：]/i.test(line));
    if (explicitRouteLines.length === 1) {
      const routeText = explicitRouteLines[0].replace(/^(?:route|रूट)\s*[-:：]\s*/i, "");
      const routeMatch = routeText.match(/^(.{2,55}?)(?:\s+(?:to\.?|tu|से|se|થી|ટુ|ટૂ|टू)\s+|\s*(?:->|→|➜)\s*)(.{2,90}?)(?=\s+(?:drop|dropping|one[\s-]*way|round[\s-]*trip|vehicle|time|date|contact)\b|[,;]|$)/iu);
      if (routeMatch) {
        const candidatePickup = cleanPlace(routeMatch[1]);
        const candidateDrop = cleanPlace(routeMatch[2]);
        if (isPlausiblePlace(candidatePickup) && isPlausiblePlace(candidateDrop)) {
          parsed.pickupCity = candidatePickup;
          parsed.dropCity = candidateDrop;
        }
      }
    }
    const routeCandidates = [];
    for (let rawLine of lines) {
      let line = rawLine
        .replace(/\s*\(([^)]{1,40})\)/g, " $1")
        .replace(/\b(to|tu)\.\s*/ig, "$1 ")
        .replace(/[.]{2,}\s*(?:to|से)\s*[.]{2,}/ig, " to ")
        .replace(/[.]{2,}/g, " ")
        .replace(/^(?:route|रूट|from)\s*[-:：]\s*/i, "")
        .replace(/^(?:(?:required|reqd|req|requirement|need|needed|urgent|urgently|immediate|asap|tatkal|turant|jaldi|booking(?:\s+booking)?|duty\s+required|vehicle\s+required|car\s+required|one[\s-]*way\s+booking)\s+)+/i, "")
        .replace(/^(?:gaadi|gadi|vehicle|car|cab|taxi|गाड़ी|गाड़ी|गाडी|कार|वाहन)\s*(?:chahiye|chahie|chaahiye|required|needed|चाहिए|चाहिये)\s*/i, "")
        .replace(vehiclePrefix, "")
        .replace(/^[\s.,;:|_\-–—]+/u, "")
        .replace(/^(?:urgent|urgently|immediate|asap|turant|tatkal)\s+/iu, "")
        .trim();
      // Do not interpret notes or metadata labels followed by a hyphen as a city route.
      if (/^(?:note|remarks?|cab\s+type|vehicle|date|time|fare|payment|amount|contact|call|trip|pickup|pick\s*up|reporting)\b/i.test(line)) continue;
      line = line
        // Hindi booking posts often use "<pickup> se <drop> ka drop hai".
        // Trim the duty descriptor after the destination so the city remains parseable.
        .replace(/\s+(?:का\s+)?(?:ड्रॉप|ड्राप|डरोप)(?=\s|$)[\s\S]*$/u, "")
        .trim();
      // Preserve multi-stop destinations joined with "+" or "&" in the public route.
      // Example: "Talegaon To Mahabaleshwar + Pratapgad".
      const multiStopRoute = line.match(/^(.{2,55}?)\s+(?:to\.?|tu|से|se|થી|ટુ|ટૂ|टू)\s+(.{2,65}?)\s*[+&]\s*(.{2,55}?)$/iu);
      if (multiStopRoute) {
        const candidatePickup = cleanPlace(multiStopRoute[1]);
        const candidateDrop = cleanPlace(multiStopRoute[2] + " " + multiStopRoute[3]);
        if (isPlausiblePlace(candidatePickup) && isPlausiblePlace(candidateDrop)) {
          routeCandidates.push({ pickup: candidatePickup, drop: candidateDrop });
          continue;
        }
      }
      const match = line.match(/^(.{2,55}?)(?:\s+(?:to\.?|tu|से|se|થી|ટુ|ટૂ|टૂ|टू)\s+|\s*(?:->|→|➜)\s*)(.{2,90}?)(?=\s+(?:(?:round[\s-]*trip|return|one[\s-]*way|one[\s-]*side|local|vehicle|car|cab|taxi|time|date|payment|fare|drop|dropping|dirop|drip|pickup|booking|book|contact|call|urgent|asap|now|abhi|chahiye|खाली|चाहिए)\b|\d+\s*(?:sawari|सवारी|passengers?|pax|people|persons?)\b|के\s+लिए|अभी|संपर्क|कॉल)|[,;]|$)/i)
        || line.match(/^(.{2,55}?)\s+[-–—]\s+(.{2,90}?)(?=\s+(?:round[\s-]*trip|return|one[\s-]*way|local|vehicle|car|cab|taxi|time|date|fare|drop|pickup|booking|contact|call|urgent)\b|[,;]|$)/i);
      if (!match) continue;
      const candidatePickup = cleanPlace(match[1]);
      const candidateDrop = cleanPlace(match[2]);
      if (isPlausiblePlace(candidatePickup) && isPlausiblePlace(candidateDrop)) {
        routeCandidates.push({ pickup: candidatePickup, drop: candidateDrop });
      }
    }
    const uniqueRoutes = [...new Map(routeCandidates.map(route => [
      (route.pickup + "|" + route.drop).toLocaleLowerCase("en-IN"), route
    ])).values()];
    // Multi-route advertisements/packages remain Pending Review rather than
    // publishing only the first route as if it were a single booking.
    if (uniqueRoutes.length === 1) {
      parsed.pickupCity = uniqueRoutes[0].pickup;
      parsed.dropCity = uniqueRoutes[0].drop;
    }
  }

  // Some booking requests embed the route after a written date:
  // "ek booking h 24 December ki Mukteshwar to dehradun.....".
  if ((!parsed.pickupCity || !parsed.dropCity) &&
      /\b(?:booking|bookings|required|requirement|need|duty)\b|बुकिंग|चाहिए|चाहिये/i.test(flat)) {
    for (const rawLine of lines) {
      const embeddedDateRoute = rawLine.match(
        /\b\d{1,2}\s+(?:january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sep|october|oct|november|nov|december|dec)\s+(?:ka|ki|ke)\s+([\p{L}\p{M}][\p{L}\p{M} .'-]{1,35}?)\s+to\.?\s+([\p{L}\p{M}][\p{L}\p{M} .'-]{1,35}?)(?=\s*(?:\.{2,}|[,;]|$))/iu
      );
      if (!embeddedDateRoute) continue;
      const candidatePickup = cleanPlace(embeddedDateRoute[1]);
      const candidateDrop = cleanPlace(embeddedDateRoute[2]);
      if (isPlausiblePlace(candidatePickup) && isPlausiblePlace(candidateDrop)) {
        parsed.pickupCity = candidatePickup;
        parsed.dropCity = candidateDrop;
        break;
      }
    }
  }

  // Some genuine group posts put "To" on a separate line between the two cities.
  // Parse only a standalone connector and two plausible adjacent place names.
  if (!parsed.pickupCity || !parsed.dropCity) {
    const routeCandidates = [];
    for (let i = 1; i < lines.length - 1; i++) {
      if (!/^(?:to|tu|से|se|થી|ટુ|ટૂ|टू|->|→|➜)$/i.test(lines[i].trim())) continue;
      const candidatePickup = cleanPlace(lines[i - 1]);
      const candidateDrop = cleanPlace(lines[i + 1].replace(/^(?:drop|destination)\s*[:=\-–—]\s*/i, "").replace(/\s+(?:drop|dropping|ड्रॉप|ड्राप|डरोप)\s*$/iu, ""));
      if (isPlausiblePlace(candidatePickup) && isPlausiblePlace(candidateDrop)) {
        routeCandidates.push({ pickup: candidatePickup, drop: candidateDrop });
      }
    }
    const uniqueRoutes = [...new Map(routeCandidates.map(route => [
      (route.pickup + "|" + route.drop).toLocaleLowerCase("en-IN"), route
    ])).values()];
    if (uniqueRoutes.length === 1) {
      parsed.pickupCity = uniqueRoutes[0].pickup;
      parsed.dropCity = uniqueRoutes[0].drop;
    }
  }

  const vehicles = [
    [/\bvolvo\b/i, "Volvo"],
    [/\bkia\b/i, "Kia"],
    [/\binnova\s*hycross\b|\bhycross\b/i, "Innova Hycross"],
    [/(?:\binnova\s*crysta\b|\bcrysta\b|इनोवा\s*क्रिस्टा|क्रिस्टा)/i, "Innova Crysta"],
    [/(?:\binnova\b|इनोवा)/i, "Innova"], [/\b(?:ertiga|ertica|ertika|artiga|atiga)\b|अर्टिगा|आर्टिगा|आटिगा/i, "Ertiga"],
    [/(?:\b(?:dzire|dizire|dizaire|dizair|drize|desire|dezire)\b|डिजायर|डिज़ायर)/i, "Dzire"], [/\b(?:tempo\s*traveller|tempo|traveller)\b/i, "Tempo Traveller"],
    [/\burbania\b/i, "Urbania"], [/\btavera\b/i, "Tavera"], [/\betios\b/i, "Etios"],
    [/\bxcent\b/i, "Xcent"], [/\baura\b/i, "Aura"], [/\beeco\b/i, "Eeco"],
    [/\b(?:carens|clavis)\b/i, "Carens"], [/\bxl6\b/i, "XL6"], [/\bbolero\b/i, "Bolero"],
    [/\bswift\b/i, "Swift"], [/(?:\b(?:sedan|sadan|sedaan)\b|सेडान|સેડાન)/i, "Sedan"], [/\bsuv\b/i, "SUV"],
    [/\bhatchback\b/i, "Hatchback"], [/\bxylo\b/i, "Xylo"], [/\b(?:wagonr|wagon\s*r)\b/i, "WagonR"],
    [/\balto\b/i, "Alto"], [/\bcelerio\b/i, "Celerio"], [/\bscorpio\b/i, "Scorpio"],
    [/\bfortuner\b/i, "Fortuner"], [/\bxuv(?:\s*700|\s*500)?\b/i, "XUV"], [/\bthar\b/i, "Thar"],
    [/(?:\bsmall\s+car\b|छोटी\s+(?:गाड़ी|गाड़ी|गाडी)|chhoti\s+(?:gaadi|gadi)|choti\s+(?:gaadi|gadi))/iu, "Small Car"],
    [/\bmini\s*bus\b/i, "Mini Bus"], [/\bbus\b/i, "Bus"]
  ];
  const matchedVehicles = [];
  for (const [rx, value] of vehicles) {
    if (!rx.test(flat)) continue;
    if (value === "Innova" && (/\binnova\s*(?:crysta|hycross)\b/i.test(flat) || /इनोवा\s*क्रिस्टा/u.test(flat))) continue;
    matchedVehicles.push(value);
  }
  const uniqueVehicles = [...new Set(matchedVehicles)];
  const anyVehicleRequested = /\bany\s+(?:(?:small\s+)?(?:vehicle|car|cab|taxi))\b|\bkoi\s+(?:bhi\s+)?(?:gadi|gaadi|vehicle|car)\b|कोई\s+(?:भी\s+)?(?:(?:छोटी\s+)?(?:गाड़ी|गाड़ी|गाडी|वाहन|कार))/i.test(flat);
  const sedanDzireCombo = /\b(?:sedan\s+(?:dzire|desire|dezire)|(?:dzire|desire|dezire)\s+sedan)\b/i.test(flat);
  parsed.vehicleType = anyVehicleRequested ? "Any Vehicle" :
    (sedanDzireCombo ? "Dzire" :
      (uniqueVehicles.length === 1 ? uniqueVehicles[0] :
        (uniqueVehicles.length === 0 ? "Any Vehicle" :
          (uniqueVehicles.length > 1 || /\b(?:or|ya)\b|या|अथवा|\/|\|/i.test(flat) ? "Any Vehicle" : "Not Specified"))));

  const tripOptions = [
    [/\b(?:round[\s-]*trip|return\s*trip|return\s*booking|aana\s*jana)\b|आना.?जाना|राउंड ट्रिप/i, "round_trip"],
    [/\b(?:local\s*(?:booking|duty)?|city\s*booking)\b|लोकल बुकिंग|सिटी बुकिंग/i, "local_booking"],
    [/\b(?:one[\s-]*way|one[\s-]*side|single\s*side|drop\s*only)\b|वन वे|वन साइड|वन साईड|ड्रॉप/i, "one_way"]
  ].filter(([rx]) => rx.test(flat));
  if (tripOptions.length === 1) parsed.tripType = tripOptions[0][1];
  else if (tripOptions.length > 1) parsed.tripType = "";
  if (parsed.pickupCity && parsed.dropCity &&
      parsed.pickupCity.toLocaleLowerCase("en-IN") === parsed.dropCity.toLocaleLowerCase("en-IN") &&
      /\b(?:same\s*day|duration\s*:?\s*\d+\s*days?|\d+\s*day\s*trip|local(?:\s+booking|\s+duty)?)\b/i.test(flat)) {
    parsed.tripType = "local_booking";
  }

  let dm = flat.match(/\b(\d{1,2})[\/.-]+(\d{1,2})[\/.-]+(20\d{2}|\d{2})\b/);
  if (dm) parsed.dutyDate = (dm[3].length === 2 ? "20" + dm[3] : dm[3]) + "-" + dm[2].padStart(2, "0") + "-" + dm[1].padStart(2, "0");
  else {
    dm = flat.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/);
    if (dm) parsed.dutyDate = dm[0];
  }
  if (!parsed.dutyDate) {
    const monthNames = {january:1,jan:1,जनवरी:1,february:2,feb:2,फरवरी:2,march:3,mar:3,मार्च:3,april:4,apr:4,अप्रैल:4,may:5,मई:5,june:6,jun:6,जून:6,july:7,jul:7,जुलाई:7,august:8,aug:8,अगस्त:8,september:9,sep:9,सितंबर:9,सितम्बर:9,october:10,oct:10,अक्टूबर:10,november:11,nov:11,नवंबर:11,नवम्बर:11,december:12,dec:12,दिसंबर:12,दिसम्बर:12,दिसं:12};
    const monthPattern=Object.keys(monthNames).sort((a,b)=>b.length-a.length).join("|");
    const writtenDate=flat.match(new RegExp("(?:^|[\\s,])([0-3]?\\d)\\s*("+monthPattern+")(?:\\s*,?\\s*(20\\d{2}|\\d{2}))?(?=$|[\\s,])","iu"));
    if(writtenDate){
      const day=Number(writtenDate[1]),month=monthNames[writtenDate[2].toLocaleLowerCase("en-IN")]||monthNames[writtenDate[2]];
      const today=getIndiaDutyTimeDefaults(now,0).todayDate;
      const year=writtenDate[3]?(writtenDate[3].length===2?2000+Number(writtenDate[3]):Number(writtenDate[3])):Number(today.slice(0,4));
      const date=new Date(Date.UTC(year,month-1,day));
      if(month&&date.getUTCMonth()===month-1&&date.getUTCDate()===day)parsed.dutyDate=date.toISOString().slice(0,10);
    }
  }
  if (!parsed.dutyDate && /\b(?:parson|parso|day\s+after\s+tomorrow)\b|परसों/i.test(flat)) {
    const base = getIndiaDutyTimeDefaults(now, 0);
    const [year, month, day] = base.todayDate.split("-").map(Number);
    parsed.dutyDate = new Date(Date.UTC(year, month - 1, day + 2)).toISOString().slice(0, 10);
  } else if (!parsed.dutyDate && /\b(?:tomorrow|kal|cal)\b|कल|आने वाले कल/i.test(flat)) {
    const base = getIndiaDutyTimeDefaults(now, 0);
    const [year, month, day] = base.todayDate.split("-").map(Number);
    parsed.dutyDate = new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
  } else if (!parsed.dutyDate && /\b(?:today|aaj)\b|आज/i.test(flat)) {
    parsed.dutyDate = getIndiaDutyTimeDefaults(now, 0).todayDate;
  }

  // Some WhatsApp posters join the TIME label directly to the clock value,
  // e.g. "TIME09:00 AM". Parse labeled time first, then normal free-form time.
  // Labeled 24-hour time with a dot separator is accepted only after a time label,
  // so a dotted date such as 12.12.2026 is never mistaken for a clock time.
  const labeled24HourDot = flat.match(/\b(?:pickup\s*time|pick\s*up\s*time|time)\s*[:=\-]?\s*([01]\d|2[0-3])\.([0-5]\d)\b/i);
  if (labeled24HourDot) {
    parsed.dutyTime = String(Number(labeled24HourDot[1])).padStart(2, "0") + ":" + labeled24HourDot[2];
  }
  const invalidLabeledTime = !labeled24HourDot && flat.match(/\b(?:pickup\s*time|pick\s*up\s*time|time)\s*[:=\-]?\s*(\d{1,2})[:.](\d{2})\b/i);
  const invalidUnlabeled24HourTime = !invalidLabeledTime && !labeled24HourDot &&
    flat.match(/\b(\d{2}):(\d{2})\b/) &&
    (!/^(?:[01]\d|2[0-3])$/.test(flat.match(/\b(\d{2}):(\d{2})\b/)[1]) ||
      !/^[0-5]\d$/.test(flat.match(/\b(\d{2}):(\d{2})\b/)[2]));
  let tm = flat.match(/\b(?:pickup\s*time|pick\s*up\s*time|time)\s*[:=\-]?\s*(1[0-2]|0?[1-9])[:.]([0-5]\d)\s*\.?\s*(a\.?m\.?|p\.?m\.?)\b/i)
    || flat.match(/\b(1[0-2]|0?[1-9])[:.]([0-5]\d)\s*\.?\s*(a\.?m\.?|p\.?m\.?)\b/i);
  if (!tm) {
    const hourOnlySlash = flat.match(/\b(1[0-2]|0?[1-9])\s*\/\s*(am|pm)\b/i);
    if (hourOnlySlash) {
      let h = +hourOnlySlash[1];
      if (hourOnlySlash[2].toLowerCase() === "pm" && h < 12) h += 12;
      if (hourOnlySlash[2].toLowerCase() === "am" && h === 12) h = 0;
      parsed.dutyTime = String(h).padStart(2, "0") + ":00";
    }
  }
  if (parsed.dutyTime) {
    // A validated slash-separated time (e.g. 11/am) has already been normalized.
  } else if (tm) {
    let h = +tm[1];
    if (tm[3].toLowerCase().startsWith("p") && h < 12) h += 12;
    if (tm[3].toLowerCase().startsWith("a") && h === 12) h = 0;
    parsed.dutyTime = String(h).padStart(2, "0") + ":" + tm[2];
  } else {
    tm = flat.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
    if (tm) {
      const rawHour = Number(tm[1]), minute = Number(tm[2]);
      let hour = rawHour;
      const morningHint = /(सुबह|morning|subh|subah|\bam\b)/i.test(flat);
      const eveningHint = /(शाम|रात|दोपहर|afternoon|evening|night|shaam|sham|raat|doper|dopahar|dupehar|dopar|dupar|noon|\bpm\b)/i.test(flat);
      const indiaTodayForClock = getIndiaDutyTimeDefaults(now, 0).todayDate;
      const tomorrowHintForClock = /\b(?:tomorrow|tmrw|kal|cal)\b|कल|आने वाले कल/i.test(flat);
      const numericDateForClock = flat.match(/\b(\d{1,2})[\/.-](\d{1,2})[\/.-](20\d{2}|\d{2})\b/);
      let numericDateIsToday = false;
      if (numericDateForClock) {
        const y = numericDateForClock[3].length === 2 ? 2000 + Number(numericDateForClock[3]) : Number(numericDateForClock[3]);
        const candidateDate = String(y) + "-" + String(Number(numericDateForClock[2])).padStart(2, "0") + "-" + String(Number(numericDateForClock[1])).padStart(2, "0");
        numericDateIsToday = candidateDate === indiaTodayForClock;
      }
      const inferAmPmFromCurrentClock = !tomorrowHintForClock && (!numericDateForClock || numericDateIsToday);
      if (rawHour <= 12 && !morningHint && !eveningHint && inferAmPmFromCurrentClock) {
        const clockParts = new Intl.DateTimeFormat("en-GB", {timeZone:"Asia/Kolkata",hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).formatToParts(now);
        const clockValues = Object.fromEntries(clockParts.filter(part=>part.type!=="literal").map(part=>[part.type,part.value]));
        const currentMinutes = Number(clockValues.hour)*60+Number(clockValues.minute);
        const hour12 = rawHour % 12;
        const candidates = [hour12*60+minute,(hour12+12)*60+minute];
        const futureCandidates = candidates.map(value=>value<=currentMinutes?value+1440:value);
        const chosen = futureCandidates.indexOf(Math.min(...futureCandidates));
        hour = Math.floor(candidates[chosen]/60);
      } else {
        if (eveningHint && hour < 12) hour += 12;
        if (morningHint && hour === 12) hour = 0;
      }
      parsed.dutyTime = String(hour).padStart(2, "0") + ":" + tm[2];
    }
    else {
      tm = flat.match(/\b(1[0-2]|0?[1-9])\s*(a\.?m\.?|p\.?m\.?)\b/i);
      if (tm) {
        let h = +tm[1];
        if (tm[2].toLowerCase().startsWith("p") && h < 12) h += 12;
        if (tm[2].toLowerCase().startsWith("a") && h === 12) h = 0;
        parsed.dutyTime = String(h).padStart(2, "0") + ":00";
      } else {
        tm = flat.match(/\b(1[0-2]|0?[1-9])[:.]([0-5]\d)\s*(?:baje|bj|bje)\b/i);
        if (tm) {
          const hour12 = Number(tm[1]) % 12;
          const minute = Number(tm[2]);
          if (/(शाम|रात|दोपहर|afternoon|evening|night|doper|dopahar|dupehar|dopar|dupar|noon|\bpm\b)/i.test(flat)) {
            parsed.dutyTime = String(hour12 + 12).padStart(2, "0") + ":" + tm[2];
          } else if (/(सुबह|morning|\bam\b)/i.test(flat)) {
            parsed.dutyTime = String(hour12).padStart(2, "0") + ":" + tm[2];
          } else {
            // No AM/PM was stated. Choose the next occurrence of this 12-hour
            // clock time in India (e.g. 3:00 at 11:50 AM means 3:00 PM today).
            const parts = new Intl.DateTimeFormat("en-GB", {
              timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
            }).formatToParts(now);
            const values = Object.fromEntries(parts.filter(p => p.type !== "literal").map(p => [p.type, p.value]));
            const currentMinutes = Number(values.hour) * 60 + Number(values.minute);
            const candidates = [hour12 * 60 + minute, (hour12 + 12) * 60 + minute];
            const futureCandidates = candidates.map(value => value <= currentMinutes ? value + 1440 : value);
            const chosen = futureCandidates.indexOf(Math.min(...futureCandidates));
            parsed.dutyTime = String(Math.floor(candidates[chosen] / 60)).padStart(2, "0") + ":" + String(minute).padStart(2, "0");
          }
        } else {
          tm = flat.match(/\b(1[0-2]|0?[1-9])\s*(?:baje|bj|bje)\b/i) || flat.match(/\b(1[0-2]|0?[1-9])\s*बजे/u);
          if (tm) {
            let h = +tm[1];
            if (/(शाम|रात|दोपहर|afternoon|evening|night|doper|dopahar|dupehar|dopar|dupar|noon|pm)/i.test(flat) && h < 12) h += 12;
            if (/(सुबह|morning|am)/i.test(flat) && h === 12) h = 0;
            parsed.dutyTime = String(h).padStart(2, "0") + ":00";
          }
        }
      }
    }
  }

  if (!parsed.dutyTime && /(?:\btime\b|\bsubh\b|\bsubah\b|\bmorning\b|\bshaam\b|\bsham\b|\bevening\b|\bdopahar\b|\bafternoon\b|\braat\b|\bnight\b|सुबह|शाम|रात|दोपहर)/i.test(flat)) {
    const dottedClock = flat.match(/\b(1[0-2]|0?[1-9])\s*\.\s*([0-5]\d)(?![.\d])\s*(a\.?m\.?|p\.?m\.?)?\b/i);
    if (dottedClock) {
      const rawHour = Number(dottedClock[1]), minute = Number(dottedClock[2]);
      const meridiem = String(dottedClock[3] || "").toLowerCase();
      let hour = rawHour % 12;
      if (meridiem.startsWith("p")) hour += 12;
      else if (meridiem.startsWith("a")) hour = rawHour % 12;
      else if (/(?:\bsubh\b|\bsubah\b|\bmorning\b|सुबह)/i.test(flat)) hour = rawHour % 12;
      else if (/(?:\bshaam\b|\bsham\b|\bevening\b|\bnight\b|\braat\b|शाम|रात|दोपहर)/i.test(flat)) hour += 12;
      else {
        const clockParts = new Intl.DateTimeFormat("en-GB", {timeZone:"Asia/Kolkata",hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).formatToParts(now);
        const clockValues = Object.fromEntries(clockParts.filter(part=>part.type!=="literal").map(part=>[part.type,part.value]));
        const currentMinutes = Number(clockValues.hour)*60+Number(clockValues.minute);
        const candidates = [hour*60+minute,(hour+12)*60+minute];
        const futureCandidates = candidates.map(value=>value<=currentMinutes?value+1440:value);
        const chosen = futureCandidates.indexOf(Math.min(...futureCandidates));
        hour = Math.floor(candidates[chosen]/60);
      }
      parsed.dutyTime = String(hour).padStart(2,"0")+":"+String(minute).padStart(2,"0");
    }
  }
  if (!parsed.dutyTime) {
    const scheduleText = flat.replace(/\bgood\s+morning\b/ig, "");
    const period = scheduleText.match(/\b(morning|subah|afternoon|dopahar|evening|shaam|night|raat)\b|सुबह|दोपहर|शाम|रात/iu);
    if (period) {
      const token = String(period[1] || period[0]).toLocaleLowerCase("en-IN");
      const hour = /morning|subah|सुबह/u.test(token) ? 9 :
        /afternoon|dopahar|दोपहर/u.test(token) ? 14 :
        /evening|shaam|शाम/u.test(token) ? 18 : 21;
      parsed.dutyTime = String(hour).padStart(2, "0") + ":00";
    }
  }

  const fare = flat.match(/(?:driver\s*payment|payment|payout|fare|amount|भाड़ा|किराया|पेमेंट)\s*[:=₹-]?\s*₹?\s*([\d,]+)/i);
  if (fare) parsed.payoutRupees = fare[1].replace(/,/g, "");

  const parsedRouteAndContact = Boolean(
    parsed.pickupCity && parsed.dropCity &&
    /^[6-9]\d{9}$/.test(String(parsed.contactPhone || ""))
  );
  const explicitPromotion = isWhatsAppAdvertisementMessage(original) ||
    isWhatsAppCommercialVehiclePromotion(original) ||
    /\b(?:booking\s+post\s+karo|driver\s+direct\s+connect|direct\s+connect\s+karo)\b/i.test(original);
  parsed.isDutyRequest = isWhatsAppDutyRequestMessage(original) ||
    (parsedRouteAndContact && !explicitPromotion);
  parsed.isUrgentRequest = parsed.isDutyRequest && isUrgentWhatsAppDutyRequest(original);
  if (parsed.isDutyRequest) {
    const dateCandidate = parsed.dutyDate ? new Date(parsed.dutyDate + "T00:00:00.000Z") : null;
    const dateIsUsable = Boolean(parsed.dutyDate &&
      /^20\d{2}-\d{2}-\d{2}$/.test(parsed.dutyDate) &&
      dateCandidate && !Number.isNaN(dateCandidate.getTime()) &&
      dateCandidate.toISOString().slice(0, 10) === parsed.dutyDate);
    if (!dateIsUsable) parsed.dutyDate = "";

    const timeIsUsable = Boolean(parsed.dutyTime &&
      /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(parsed.dutyTime));
    if (!timeIsUsable) parsed.dutyTime = "";

    if (!parsed.tripType) parsed.tripType = "one_way";
    if (!parsed.vehicleType || parsed.vehicleType === "Not Specified") parsed.vehicleType = "Any Vehicle";

    // Explicit "aaj raat"/"tonight" early-morning times belong to the next date
    // once that clock time has passed. This does not invent a date/time when absent.
    const indiaToday = getIndiaDutyTimeDefaults(now, 0).todayDate;
    if (parsed.dutyDate === indiaToday && parsed.dutyTime &&
        /(?:\b(?:aaj|today)\s+raat\b|\btonight\b)/iu.test(flat)) {
      const scheduledAt = Date.parse(parsed.dutyDate + "T" + parsed.dutyTime + ":00+05:30");
      if (Number.isFinite(scheduledAt) && scheduledAt < now.getTime()) {
        const [year, month, day] = parsed.dutyDate.split("-").map(Number);
        parsed.dutyDate = new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
      }
    }
  }
  // A missing/unreadable schedule never blocks a genuine passenger duty. Apply defaults only
  // after Pickup, Drop and the contact number have made the duty publishable.
  parsed.invalidDutyTime = false;
  const validContact = /^[6-9]\d{9}$/.test(String(parsed.contactPhone || ""));
  parsed.complete = Boolean(
    parsed.isDutyRequest &&
    parsed.pickupCity &&
    parsed.dropCity &&
    (parsed.pickupCity.toLocaleLowerCase("en-IN") !== parsed.dropCity.toLocaleLowerCase("en-IN") || parsed.tripType === "local_booking" || parsed.tripType === "round_trip") &&
    parsed.tripType &&
    parsed.vehicleType !== "Not Specified" &&
    validContact
  );
  if (parsed.complete) {
    const defaults = getIndiaDutyTimeDefaults(now, 30);
    const hasParsedTime = Boolean(parsed.dutyTime);
    if (!parsed.dutyTime) parsed.dutyTime = defaults.futureTime;
    if (!parsed.dutyDate) {
      // Missing date always defaults to today's India date, even if the +30-minute time crosses midnight.
      parsed.dutyDate = defaults.todayDate;
    }
  }
  parsed.dutyTimeAmPm = formatWhatsAppDutyTimeAmPm(parsed.dutyTime);
  return parsed;
}
async function autoPublishWhatsAppInboxDuty(inboxId, parsed, adminName) {
  if (!isWhatsAppDutyImportEnabled()) return { published: false, reason: "whatsapp_import_paused" };
  if (!parsed?.complete) return { published: false, reason: "incomplete" };
  const vendorPhone = String(process.env.WHATSAPP_VENDOR_PHONE || "").replace(/\D/g, "").slice(-10);
  if (!/^[6-9]\d{9}$/.test(vendorPhone)) return { published: false, reason: "vendor_not_configured" };
  const client = await pool.connect();
  let open = false, dutyId = null, inserted = false;
  try {
    await client.query("BEGIN"); open = true;
    const found = await client.query("SELECT * FROM admin_whatsapp_duties WHERE id=$1 AND status='pending' FOR UPDATE", [inboxId]);
    if (!found.rowCount) { await client.query("ROLLBACK"); open = false; return { published: false, reason: "not_pending" }; }
    const source = found.rows[0];
    // The post author's number is the fallback contact when the duty text has
    // no passenger/vendor contact number of its own.
    const contactPhone = extractIndianMobile(parsed.contactPhone) ||
      extractIndianMobile(source.sender_phone);
    if (isWhatsAppMultiMessageNotification(source.group_name, source.message_text)) {
      await client.query("UPDATE admin_whatsapp_duties SET status='ignored',reviewed_at=now() WHERE id=$1", [inboxId]);
      await client.query("COMMIT"); open = false;
      return { published: false, reason: "multi_message_notification" };
    }
    if (isWhatsAppAvailableVehicleMessage(source.message_text)) { await client.query("ROLLBACK"); open = false; return { published: false, reason: "availability_only" }; }
    if (!parsed.isDutyRequest || !contactPhone) {
      await client.query("ROLLBACK"); open = false; return { published: false, reason: "incomplete_or_not_a_request" };
    }
    const vendor = await client.query("SELECT id FROM users WHERE right(regexp_replace(COALESCE(phone,''),'[^0-9]','','g'),10)=$1 AND role_mode IN ('vendor','both') LIMIT 2", [vendorPhone]);
    if (vendor.rowCount !== 1) { await client.query("ROLLBACK"); open = false; return { published: false, reason: "vendor_account_mismatch" }; }
    const publishDuty = { ...parsed, contactPhone };
    const sourceHash = createWhatsAppSourceMessageHash(source.message_text, contactPhone);
    const sourceIdentityKey = createWhatsAppDutyIdentityKey(publishDuty, contactPhone);
    const duty = await client.query(
      'INSERT INTO duties(user_id,role_posted_as,pickup_city,drop_city,vehicle_type,trip_type,duty_date,duty_time,payout_paise,notes_private,distance_label,source_type,source_group,source_poster_name,source_poster_phone,source_message_hash,source_identity_key) ' +
      "VALUES($1,'vendor',$2,$3,$4,$5,$6,$7,$8,$9,'लगभग दूरी','whatsapp',NULL,$10,$11,$12,$13) " +
      "ON CONFLICT DO NOTHING RETURNING id",
      [vendor.rows[0].id, publishDuty.pickupCity, publishDuty.dropCity, publishDuty.vehicleType, publishDuty.tripType, publishDuty.dutyDate || null, publishDuty.dutyTime ? publishDuty.dutyTime + ":00" : null,
       publishDuty.payoutRupees === "" ? null : Math.round(Number(publishDuty.payoutRupees) * 100), String(source.message_text).slice(0, 1000),
       getWhatsAppPosterName(source.sender_name, source.group_name), contactPhone, sourceHash, sourceIdentityKey]
    );
    if (duty.rowCount) {
      dutyId = duty.rows[0].id; inserted = true;
      await client.query("UPDATE admin_whatsapp_duties SET status='published',duty_id=$2,reviewed_at=now() WHERE id=$1", [inboxId, dutyId]);
      await client.query("INSERT INTO audit_log(action,subject_type,subject_id,details) VALUES('whatsapp_duty_published','duty',$1,$2)",
        [String(dutyId), JSON.stringify({ inboxId, admin: adminName || "admin", autoPublished: true })]);
    } else {
      const existing = await client.query(
        "SELECT id FROM duties WHERE ($1::text IS NOT NULL AND source_identity_key=$1) OR source_message_hash=$2 ORDER BY CASE WHEN source_identity_key=$1 THEN 0 ELSE 1 END LIMIT 1",
        [sourceIdentityKey, sourceHash]
      );
      if (!existing.rowCount) throw new Error("WhatsApp duplicate detected but existing duty was not found");
      dutyId = existing.rows[0].id;
      await client.query("UPDATE admin_whatsapp_duties SET status='published',duty_id=$2,reviewed_at=now() WHERE id=$1", [inboxId, dutyId]);
      await client.query("INSERT INTO audit_log(action,subject_type,subject_id,details) VALUES('whatsapp_duty_duplicate_skipped','duty',$1,$2)",
        [String(dutyId), JSON.stringify({ inboxId, admin: adminName || "admin", autoPublished: true })]);
    }
    await client.query("COMMIT"); open = false;
  } catch (error) {
    if (open) await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally { client.release(); }

  if (inserted) {
    broadcastDutyUpdate();
    void pool.query("SELECT id FROM users WHERE role_mode IN ('driver','both') AND id <> (SELECT user_id FROM duties WHERE id=$1)", [dutyId])
      .then(r => sendPushToUserIds(r.rows.map(x => x.id), "नई WhatsApp ड्यूटी", parsed.pickupCity + " से " + parsed.dropCity + " के लिए नई ड्यूटी उपलब्ध है।", { type: "new_duty", dutyId }))
      .catch(e => console.warn("Auto-published WhatsApp duty notification failed:", e.message));
  }
  return { published: true, dutyId, duplicate: !inserted };
}


async function notifyWhatsAppAdminUser(title, body, extraData = {}) {
  const vendorPhone = String(process.env.WHATSAPP_VENDOR_PHONE || "").replace(/\D/g, "").slice(-10);
  if (!/^[6-9]\d{9}$/.test(vendorPhone)) {
    console.warn("WhatsApp Admin push skipped: configured vendor phone is invalid.");
    return;
  }
  try {
    const adminVendor = await pool.query(
      "SELECT id FROM users WHERE right(regexp_replace(COALESCE(phone,''),'[^0-9]','','g'),10)=$1 AND role_mode IN ('vendor','both') LIMIT 2",
      [vendorPhone]
    );
    if (adminVendor.rowCount !== 1) {
      console.warn("WhatsApp Admin push skipped: configured vendor account was not uniquely found.");
      return;
    }
    await sendPushToUserIds(
      [adminVendor.rows[0].id],
      title,
      body,
      { type: "whatsapp_admin_alert", ...extraData }
    );
  } catch (error) {
    console.warn("WhatsApp Admin push could not be sent:", error.message);
  }
}

async function recordWhatsAppAdminNotification(title, body, kind, extraData = {}) {
  try {
    await pool.query(
      "INSERT INTO admin_notifications(title,body,kind) VALUES($1,$2,$3)",
      [String(title || "").slice(0,120), String(body || "").slice(0,1000), String(kind || "whatsapp").slice(0,40)]
    );
  } catch (error) {
    console.warn("WhatsApp Admin notification could not be saved:", error.message);
  }
  await notifyWhatsAppAdminUser(title, body, extraData);
}

// Admin WhatsApp notification inbox endpoints used by the Admin Android app.
app.post("/api/admin/whatsapp-duties", requireAdmin, async (req, res, next) => {
  try {
    if (!isWhatsAppDutyImportEnabled()) {
      return res.status(200).json({ ok: true, duplicate: true, paused: true, imported: false,
        message: "WhatsApp Duty Import फिलहाल रोका गया है।" });
    }
    const groupName = String(req.body.groupName || "").trim().slice(0, 180);
    const senderName = String(req.body.senderName || "").trim().slice(0, 180);
    const senderPhone = String(req.body.senderPhone || "").replace(/\D/g, "").slice(-10);
    // Preserve grouped notification text; cap each extracted message separately.
    const message = String(req.body.message || req.body.messageText || "").trim().slice(0, 50000);
    if (!groupName || !message) return res.status(400).json({ error: "WhatsApp group and message are required" });
    const notificationMessages = splitWhatsAppNotificationMessages(groupName, senderName, senderPhone, message);
    await ensureWhatsAppInboxSchema();
    const summary = {
      ok: true, bundledNotification: notificationMessages.length > 1 || notificationMessages[0]?.unparsedBundle === true,
      receivedMessages: notificationMessages.length, processedMessages: 0,
      autoPublishedCount: 0, pendingReviewCount: 0, ignoredCount: 0, duplicateCount: 0, results: []
    };
    for (const item of notificationMessages) {
      const individualMessage = String(item.message || "").trim().slice(0, 5000);
      if (!individualMessage) continue;
      summary.processedMessages += 1;
      const messageType = item.unparsedBundle ? "other" : getWhatsAppInboxMessageType(individualMessage);
      const effectiveSenderPhone = extractIndianMobile(item.senderPhone) ||
        extractIndianMobile(item.senderName) || null;
      const contactPhone = extractIndianMobile(individualMessage) ||
        (item.unparsedBundle ? "" : effectiveSenderPhone || "");
      const hash = createWhatsAppSourceMessageHash(individualMessage, contactPhone || effectiveSenderPhone);
      const parsed = !item.unparsedBundle
        ? parseWhatsAppDutyForAutoPublish(individualMessage, effectiveSenderPhone || "") : null;
      const initialStatus = item.unparsedBundle ? "pending" : getWhatsAppInboxInitialStatus(individualMessage);
      const inserted = await queryWhatsAppInboxInsertWithRetry(
        "INSERT INTO admin_whatsapp_duties(group_name,sender_name,sender_phone,message_text,message_hash,status) " +
        "VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(message_hash) DO UPDATE SET status='pending',reviewed_at=NULL " +
        "WHERE admin_whatsapp_duties.status='ignored' AND admin_whatsapp_duties.reviewed_at IS NULL AND $6='pending' RETURNING id,status",
        [item.groupName || groupName, item.senderName || null,
          effectiveSenderPhone,
          individualMessage, hash, initialStatus]
      );
      if (!inserted.rowCount) {
        summary.duplicateCount += 1;
        summary.results.push({ senderName: item.senderName, groupName: item.groupName, messageType, duplicate: true });
        continue;
      }
      let autoPublish = null;
      if (parsed?.complete && messageType !== "available_vehicle") {
        try {
          autoPublish = await autoPublishWhatsAppInboxDuty(inserted.rows[0].id, parsed, req.admin?.username || "admin");
        } catch (autoError) {
          console.warn("WhatsApp automatic publish failed:", JSON.stringify({
            inboxId: inserted.rows[0].id, message: autoError.message || "Unknown error"
          }));
          autoPublish = { published: false, reason: "publish_error" };
        }
        if (!autoPublish?.published) {
          console.warn("WhatsApp duty retained in Pending Review:", JSON.stringify({
            inboxId: inserted.rows[0].id, reason: autoPublish?.reason || "publish_error"
          }));
          scheduleWhatsAppPendingRetryOnce();
        }
      }
      if (initialStatus === "pending" && !autoPublish?.published) {
        scheduleWhatsAppPendingRetryOnce();
        summary.pendingReviewCount += 1;
        await recordWhatsAppAdminNotification(
          "WhatsApp ड्यूटी जाँच के लिए Pending Review में",
          (item.groupName || groupName) + " — " + individualMessage.slice(0, 760),
          "whatsapp_pending", { inboxId: inserted.rows[0].id }
        );
      } else if (autoPublish?.published) {
        summary.autoPublishedCount += 1;
        await recordWhatsAppAdminNotification(
          "WhatsApp ड्यूटी Auto-Publish हुई",
          (item.groupName || groupName) + " — " + parsed.pickupCity + " से " +
            parsed.dropCity + " (Duty #" + autoPublish.dutyId + ")",
          "whatsapp_published", { inboxId: inserted.rows[0].id, dutyId: autoPublish.dutyId }
        );
      } else {
        summary.ignoredCount += 1;
      }
      summary.results.push({
        inboxId: inserted.rows[0].id, senderName: item.senderName, groupName: item.groupName,
        messageType, pendingReview: initialStatus === "pending" && !autoPublish?.published,
        autoPublished: autoPublish?.published === true, dutyId: autoPublish?.dutyId || null
      });
    }
    if (notificationMessages.length === 1 && !notificationMessages[0]?.unparsedBundle) {
      const result = summary.results[0] || {};
      return res.status(201).json({
        ok: true, duplicate: result.duplicate === true,
        ignored: result.ignored === true || summary.ignoredCount > 0,
        pendingReview: result.pendingReview === true, messageType: result.messageType || "other",
        item: result.inboxId ? { id: result.inboxId,
          status: result.autoPublished ? "published" : result.pendingReview ? "pending" : "ignored" } : null,
        autoPublished: result.autoPublished === true, dutyId: result.dutyId || null
      });
    }
    return res.status(201).json(summary);
  } catch (e) { next(e); }
});
// Add server-normalized hints to the existing Admin APK response without changing
// its packaged UI or writing synthetic text back into the original inbox record.
app.get("/api/admin/whatsapp-duties", requireAdmin, async (req,res,next) => {
  try {
    await ensureWhatsAppInboxSchema();
    const status = ["pending","published","ignored"].includes(String(req.query.status||"")) ? String(req.query.status) : "pending";
    const r = await pool.query(`SELECT id,group_name,sender_name,sender_phone,message_text,status,duty_id,created_at
      FROM admin_whatsapp_duties WHERE status=$1 ORDER BY created_at DESC LIMIT 2000`,[status]);
    // Show today's successful imports so an empty Pending list is not mistaken for an import failure.
    const summaryResult = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE created_at >=
          (date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata')) AS received_today,
        COUNT(*) FILTER (WHERE status='published' AND created_at >=
          (date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata')) AS published_today,
        COUNT(*) FILTER (WHERE status='pending' AND created_at >=
          (date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata')) AS pending_today,
        COUNT(*) FILTER (WHERE status='ignored' AND created_at >=
          (date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata')) AS ignored_today,
        MAX(created_at) AS last_received_at,
        MAX(created_at) FILTER (WHERE status='published') AS last_published_at
      FROM admin_whatsapp_duties
    `);
    res.json({
      duties:r.rows.map(item=>{
        const multiMessageNotification=isWhatsAppMultiMessageNotification(item.group_name,item.message_text);
        const messageType=multiMessageNotification?"other":getWhatsAppInboxMessageType(item.message_text);
        const parsed=messageType==="duty"?parseWhatsAppDutyForAutoPublish(item.message_text,item.sender_phone||""):null;
        return {...item,messageType,multiMessageNotification,autoPublishEligible:parsed?.complete===true,suggestedDutyDate:parsed?.dutyDate||null,suggestedDutyTime24h:parsed?.dutyTime||null,suggestedDutyTimeAmPm:parsed?.dutyTimeAmPm||null};
      }),
      summary:summaryResult.rows[0]||{}
    });
  } catch(e) { next(e); }
});
app.post("/api/admin/whatsapp-duties/:id/ignore", requireAdmin, async(req,res,next) => {
  try {
    await ensureWhatsAppInboxSchema();
    const r=await pool.query(`UPDATE admin_whatsapp_duties SET status='ignored',reviewed_at=now()
      WHERE id=$1 AND status='pending' RETURNING id`,[req.params.id]);
    if(!r.rowCount) return res.status(404).json({error:"Pending WhatsApp duty not found"});
    res.json({ok:true});
  } catch(e) { next(e); }
});
app.post("/api/admin/whatsapp-duties/:id/publish", requireAdmin, async(req,res,next) => {
  let client;
  let transactionOpen = false;
  try {
    if (!isWhatsAppDutyImportEnabled()) {
      return res.status(423).json({error:"WhatsApp Group Duty Import और Publish फिलहाल रोके गए हैं।"});
    }
    await ensureWhatsAppInboxSchema();
    await ensureWhatsAppDutySchema();
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({error:"Invalid WhatsApp duty ID"});
    const b = req.body || {};
    const pickup = String(b.pickupCity || b.pickup || "").trim().slice(0,120);
    const drop = String(b.dropCity || b.drop || "").trim().slice(0,120);
    const vehicle = String(b.vehicleType || b.vehicle || "").trim().slice(0,80) || "Not Specified";
    const trip = String(b.tripType || "").trim() || "one_way";
    const rawDutyTime = String(b.dutyTime || "").trim();
    const rawDutyDate = String(b.dutyDate || "").trim();
    if (!pickup || !drop || !["one_way","round_trip","local_booking"].includes(trip))
      return res.status(400).json({error:"Pickup, drop और trip type जरूरी हैं"});
    // Missing/unreadable schedule fields default to the current India time +30 minutes.
    const scheduleDefaults = getIndiaDutyTimeDefaults(new Date(), 30);
    const validDutyTime = /^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(rawDutyTime);
    const dutyTime = validDutyTime ? rawDutyTime : scheduleDefaults.futureTime;
    const dateCheck = rawDutyDate ? new Date(rawDutyDate + "T00:00:00.000Z") : null;
    const validDutyDate = Boolean(rawDutyDate && /^20\d{2}-\d{2}-\d{2}$/.test(rawDutyDate) &&
      dateCheck && !Number.isNaN(dateCheck.getTime()) && dateCheck.toISOString().slice(0,10) === rawDutyDate);
    const dutyDate = validDutyDate ? rawDutyDate : scheduleDefaults.todayDate;
    const payoutText = b.payoutRupees == null ? "" : String(b.payoutRupees).trim();
    const payout = payoutText === "" ? null : Math.round(Number(payoutText) * 100);
    if (payout !== null && (!Number.isFinite(payout) || payout < 0 || payout > 100000000))
      return res.status(400).json({error:"Invalid payout"});
    const vendorPhone = String(process.env.WHATSAPP_VENDOR_PHONE || "").replace(/\D/g,"").slice(-10);
    if (!/^[6-9]\d{9}$/.test(vendorPhone))
      return res.status(503).json({error:"WHATSAPP_VENDOR_PHONE is not configured as a valid Indian mobile number"});
    client = await pool.connect();
    await client.query("BEGIN");
    transactionOpen = true;
    const inbox = await client.query("SELECT * FROM admin_whatsapp_duties WHERE id=$1 AND status='pending' FOR UPDATE",[id]);
    if (!inbox.rowCount) {
      await client.query("ROLLBACK"); transactionOpen = false;
      return res.status(404).json({error:"Pending WhatsApp duty not found"});
    }
    if(isWhatsAppMultiMessageNotification(inbox.rows[0].group_name,inbox.rows[0].message_text)){
      await client.query("UPDATE admin_whatsapp_duties SET status='ignored',reviewed_at=now() WHERE id=$1",[id]);
      await client.query("COMMIT"); transactionOpen=false;
      client.release(); client=null;
      return res.status(409).json({error:"कई WhatsApp संदेश एक notification में मिले हैं। इन्हें एक ड्यूटी की तरह Publish नहीं किया जाएगा।",messageType:"multi_message_notification"});
    }
    if(isWhatsAppAvailableVehicleMessage(inbox.rows[0].message_text)){
      await client.query("ROLLBACK");transactionOpen=false;client.release();client=null;
      return res.status(409).json({error:"Available Vehicle संदेश को Duty के रूप में Publish नहीं किया; Pending Review में सुरक्षित रखा है।",messageType:"available_vehicle",requiresAvailableVehicleSelection:true});
    }
    // This is the explicit Admin "Review complete – Publish" path.
    // Pickup, drop, vehicle, trip type and contact are validated above.
    // Date/time remain optional metadata and never block a manually reviewed duty.
    // Availability/empty-vehicle advertisements remain blocked by the guard above.
    // Either the message's listed contact number OR the WhatsApp sender's
    // mobile number is acceptable as the duty contact number.
    // The admin-reviewed number takes precedence; all sources are normalized and validated.
    const contactPhone =
      extractIndianMobile(b.contactPhone) ||
      extractIndianMobile(inbox.rows[0].message_text) ||
      extractIndianMobile(inbox.rows[0].sender_phone);
    if (!contactPhone) {
      await client.query("ROLLBACK"); transactionOpen = false;
      return res.status(422).json({error:"ड्यूटी के WhatsApp संदेश में संपर्क मोबाइल नंबर नहीं है। यह ड्यूटी Publish नहीं की गई।"});
    }
    const vendor = await client.query(
      "SELECT id FROM users WHERE right(regexp_replace(COALESCE(phone,''),'[^0-9]','','g'),10)=$1 AND role_mode IN ('vendor','both') LIMIT 2",
      [vendorPhone]
    );
    if (vendor.rowCount !== 1) {
      await client.query("ROLLBACK"); transactionOpen = false;
      return res.status(409).json({error:"WHATSAPP_VENDOR_PHONE does not match exactly one Vendor/Both account"});
    }
    const sourceMessageHash = createWhatsAppSourceMessageHash(inbox.rows[0].message_text, contactPhone);
    const sourceIdentityKey = createWhatsAppDutyIdentityKey(
      { pickupCity: pickup, dropCity: drop, vehicleType: vehicle, tripType: trip, dutyDate, dutyTime }, contactPhone
    );
    const duty = await client.query(`INSERT INTO duties(user_id,role_posted_as,pickup_city,drop_city,vehicle_type,trip_type,duty_date,duty_time,payout_paise,notes_private,distance_label,source_type,source_group,source_poster_name,source_poster_phone,source_message_hash,source_identity_key)
      VALUES($1,'vendor',$2,$3,$4,$5,$6,$7,$8,$9,'लगभग दूरी','whatsapp',NULL,$10,$11,$12,$13)
      ON CONFLICT DO NOTHING RETURNING id`,
      [vendor.rows[0].id,pickup,drop,vehicle,trip,dutyDate || null,dutyTime || null,payout,String(inbox.rows[0].message_text).slice(0,1000),getWhatsAppPosterName(inbox.rows[0].sender_name,inbox.rows[0].group_name),contactPhone,sourceMessageHash,sourceIdentityKey]);
    if (!duty.rowCount) {
      const existingDuty = await client.query(
        "SELECT id FROM duties WHERE ($1::text IS NOT NULL AND source_identity_key=$1) OR source_message_hash=$2 ORDER BY CASE WHEN source_identity_key=$1 THEN 0 ELSE 1 END LIMIT 1",
        [sourceIdentityKey, sourceMessageHash]
      );
      if (!existingDuty.rowCount) throw new Error("WhatsApp duplicate was detected but its existing duty could not be located");
      const existingDutyId = existingDuty.rows[0].id;
      await client.query("UPDATE admin_whatsapp_duties SET status='published',duty_id=$2,reviewed_at=now() WHERE id=$1",[id,existingDutyId]);
      await client.query("INSERT INTO audit_log(action,subject_type,subject_id,details) VALUES('whatsapp_duty_duplicate_skipped','duty',$1,$2)",
        [String(existingDutyId),JSON.stringify({inboxId:id,admin:req.admin?.username || "admin"})]);
      await client.query("COMMIT"); transactionOpen = false;
      client.release(); client = null;
      return res.json({ok:true,duplicate:true,dutyId:existingDutyId});
    }
    await client.query("UPDATE admin_whatsapp_duties SET status='published',duty_id=$2,reviewed_at=now() WHERE id=$1",[id,duty.rows[0].id]);
    await client.query("INSERT INTO audit_log(action,subject_type,subject_id,details) VALUES('whatsapp_duty_published','duty',$1,$2)",
      [String(duty.rows[0].id),JSON.stringify({inboxId:id,admin:req.admin?.username || "admin"})]);
    await client.query("COMMIT"); transactionOpen = false;
    client.release(); client = null;
    broadcastDutyUpdate();
    const recipients = await pool.query("SELECT id FROM users WHERE id<>$1 AND role_mode IN ('driver','both')",[vendor.rows[0].id]);
    void sendPushToUserIds(recipients.rows.map(r=>r.id),"नई WhatsApp ड्यूटी",pickup+" से "+drop+" के लिए नई ड्यूटी उपलब्ध है।",{type:"new_duty",dutyId:duty.rows[0].id});
    await recordWhatsAppAdminNotification(
      "WhatsApp ड्यूटी Publish हुई",
      pickup + " से " + drop + " — " + vehicle + " (Duty #" + duty.rows[0].id + ")",
      "whatsapp_published"
    );
    return res.status(201).json({ok:true,dutyId:duty.rows[0].id});
  } catch(e) {
    if (client && transactionOpen) await client.query("ROLLBACK").catch(()=>{});
    if (client) client.release();
    return next(e);
  }
});

// Distance is only accepted from a trusted routing backend in a future integration.
// The server deliberately labels any manually supplied estimate as approximate.
// Import a duty parsed from a visible WhatsApp group notification. This is additive;
// existing manual duty posting endpoints and payloads remain unchanged.
// Explicit Admin action: publish a WhatsApp availability offer as an Available Vehicle.
app.post("/api/admin/whatsapp-duties/:id/publish-available", requireAdmin, async(req,res,next)=>{
 let client,tx=false;
 try{
  if(!isWhatsAppDutyImportEnabled())return res.status(423).json({error:"WhatsApp Duty Import फिलहाल रोका गया है।"});
  await ensureWhatsAppInboxSchema();await ensureWhatsAppAvailableVehicleSchema();
  const id=Number(req.params.id),city=String(req.body?.city||req.body?.location||"").trim().slice(0,120);
  const vehicleType=String(req.body?.vehicleType||req.body?.vehicle||"Any Vehicle").trim().slice(0,80)||"Any Vehicle";
  const vehicleModel=String(req.body?.vehicleModel||(vehicleType==="Any Vehicle"?"":vehicleType)).trim().slice(0,120);
  const seats=req.body?.seats==null||req.body.seats===""?4:Number(req.body.seats);
  if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Invalid inbox ID"});
  if(!city)return res.status(400).json({error:"Available Vehicle के लिए शहर जरूरी है।"});
  if(!Number.isInteger(seats)||seats<1||seats>50)return res.status(400).json({error:"Invalid seat count"});
  const vPhone=String(process.env.WHATSAPP_VENDOR_PHONE||"").replace(/\D/g,"").slice(-10);
  if(!/^[6-9]\d{9}$/.test(vPhone))return res.status(503).json({error:"WHATSAPP_VENDOR_PHONE सही सेट नहीं है।"});
  client=await pool.connect();await client.query("BEGIN");tx=true;
  const q=await client.query("SELECT * FROM admin_whatsapp_duties WHERE id=$1 AND status='pending' FOR UPDATE",[id]);
  if(!q.rowCount){await client.query("ROLLBACK");tx=false;return res.status(404).json({error:"Pending entry not found"});}
  const item=q.rows[0];
  if(!isWhatsAppAvailableVehicleMessage(item.message_text)){await client.query("ROLLBACK");tx=false;return res.status(422).json({error:"यह Available Vehicle message नहीं है।"});}
  const phone=extractIndianMobile(req.body?.contactPhone)||extractIndianMobile(item.message_text)||extractIndianMobile(item.sender_phone);
  if(!phone){await client.query("ROLLBACK");tx=false;return res.status(422).json({error:"संपर्क नंबर जरूरी है।"});}
  const owner=await client.query("SELECT id FROM users WHERE right(regexp_replace(COALESCE(phone,''),'[^0-9]','','g'),10)=$1 AND role_mode IN ('vendor','both') LIMIT 2",[vPhone]);
  if(owner.rowCount!==1){await client.query("ROLLBACK");tx=false;return res.status(409).json({error:"Admin Vendor account match नहीं हुआ।"});}
  const hash=createWhatsAppSourceMessageHash(item.message_text,phone);
  const ins=await client.query("INSERT INTO available_vehicles(user_id,vehicle_type,vehicle_model,registration_number,city,seats,available_from,available_until,notes,status,source_type,source_group,source_poster_name,source_poster_phone,source_message_hash) VALUES($1,$2,$3,'',$4,$5,now(),NULL,$6,'available','whatsapp',$7,$8,$9,$10) ON CONFLICT (source_message_hash) WHERE source_message_hash IS NOT NULL DO NOTHING RETURNING id,city,vehicle_type",
   [owner.rows[0].id,vehicleType,vehicleModel,city,seats,String(item.message_text||"").slice(0,800),String(item.group_name||"").slice(0,180),getWhatsAppPosterName(item.sender_name,item.group_name),phone,hash]);
  let vehicle=ins.rows[0]||null,duplicate=false;
  if(!vehicle){const found=await client.query("SELECT id,city,vehicle_type FROM available_vehicles WHERE source_message_hash=$1 LIMIT 1",[hash]);if(!found.rowCount)throw new Error("Duplicate vehicle record missing");vehicle=found.rows[0];duplicate=true;}
  await client.query("UPDATE admin_whatsapp_duties SET status='published',reviewed_at=now() WHERE id=$1",[id]);
  await client.query("INSERT INTO audit_log(action,subject_type,subject_id,details) VALUES('whatsapp_available_vehicle_selected','available_vehicle',$1,$2)",[String(vehicle.id),JSON.stringify({inboxId:id,admin:req.admin?.username||"admin",duplicate})]);
  await client.query("COMMIT");tx=false;client.release();client=null;
  await recordWhatsAppAdminNotification("WhatsApp संदेश Available Vehicle में Publish हुआ",vehicle.city+" — "+vehicle.vehicle_type,"whatsapp_available_vehicle_published",{inboxId:id,vehicleId:vehicle.id});
  return res.status(duplicate?200:201).json({ok:true,duplicate,vehicleId:vehicle.id,city:vehicle.city,vehicleType:vehicle.vehicle_type});
 }catch(e){if(client&&tx)await client.query("ROLLBACK").catch(()=>{});if(client)client.release();return next(e);}
});

app.post("/api/duties/import/whatsapp", requireAuth, async (req, res, next) => {
  try {
    if (!isWhatsAppDutyImportEnabled()) {
      return res.status(423).json({error:"WhatsApp Group Duty Import फिलहाल रोका गया है।"});
    }
    const groupName = String(req.body.groupName || "").trim().slice(0, 180);
    const senderName = String(req.body.senderName || "").trim().slice(0, 180);
    const senderPhone = String(req.body.senderPhone || "").replace(/\D/g, "").slice(-10);
    const message = String(req.body.message || "").trim().slice(0, 5000);
    if (!groupName || !message) return res.status(400).json({ error: "WhatsApp group and message are required" });
    const multiMessageNotification=isWhatsAppMultiMessageNotification(groupName,message);
    const messageType=multiMessageNotification?"other":getWhatsAppInboxMessageType(message);
    if (multiMessageNotification || messageType === "other" || messageType === "available_vehicle") {
      return res.json({ok:true,ignored:true,messageType});
    }
    await ensureWhatsAppDutySchema();
    await ensureWhatsAppInboxSchema();
    const parsed=messageType==="duty"?parseWhatsAppDutyForAutoPublish(message,senderPhone):null;
    const contactPhone=parsed?.contactPhone||extractIndianMobile(message)||extractIndianMobile(senderPhone)||"";
    const hash=createWhatsAppSourceMessageHash(message,contactPhone||senderPhone);
    if(!parsed?.complete){
      const pending = await queryWhatsAppInboxInsertWithRetry(
        "INSERT INTO admin_whatsapp_duties(group_name,sender_name,sender_phone,message_text,message_hash,status) VALUES($1,$2,$3,$4,$5,'pending') ON CONFLICT(message_hash) DO NOTHING RETURNING id,status",
        [groupName, senderName || null, /^[6-9]\d{9}$/.test(senderPhone) ? senderPhone : null, message, hash]
      );
      if (pending.rowCount) {
        await recordWhatsAppAdminNotification(
          "नई WhatsApp Entry Pending Review में",
          groupName + " — " + message.slice(0, 760),
          "whatsapp_pending",
          { inboxId: pending.rows[0].id }
        );
      }
      return res.status(202).json({
        ok: true,
        pendingReview: true,
        messageType,
        duplicate: !pending.rowCount,
        inboxId: pending.rows[0]?.id || null,
        messageType,
        reason:"ड्यूटी की जानकारी अधूरी है; तारीख/समय India-local defaults से जाँचे जा रहे हैं।"
      });
    }

    const sourceIdentityKey = createWhatsAppDutyIdentityKey(parsed, contactPhone);
    const inserted = await pool.query(
      "INSERT INTO duties(user_id,role_posted_as,pickup_city,drop_city,vehicle_type,trip_type,duty_date,duty_time,payout_paise,notes_private,distance_label,source_type,source_group,source_poster_name,source_poster_phone,source_message_hash,source_identity_key) VALUES($1,'vendor',$2,$3,$4,$5,$6,$7,$8,$9,'लगभग दूरी','whatsapp',NULL,$10,$11,$12,$13) ON CONFLICT DO NOTHING RETURNING id,created_at,status",
      [
        req.auth.user_id, parsed.pickupCity, parsed.dropCity, parsed.vehicleType, parsed.tripType,
        parsed.dutyDate, parsed.dutyTime + ":00",
        parsed.payoutRupees === "" ? null : Math.round(Number(parsed.payoutRupees) * 100),
        message, getWhatsAppPosterName(senderName, groupName), contactPhone, hash, sourceIdentityKey
      ]
    );
    if (!inserted.rowCount) {
      const existing = await pool.query(
        "SELECT id FROM duties WHERE ($1::text IS NOT NULL AND source_identity_key=$1) OR source_message_hash=$2 ORDER BY CASE WHEN source_identity_key=$1 THEN 0 ELSE 1 END LIMIT 1",
        [sourceIdentityKey, hash]
      );
      return res.json({ ok: true, duplicate: true, imported: false, dutyId: existing.rows[0]?.id || null });
    }
    broadcastDutyUpdate();
    const recipients = await pool.query(
      "SELECT id FROM users WHERE id<>$1 AND (role_mode='driver' OR role_mode='both')",
      [req.auth.user_id]
    );
    void sendPushToUserIds(
      recipients.rows.map(r => r.id),
      "WhatsApp से नई ड्यूटी",
      parsed.pickupCity + " से " + parsed.dropCity + " के लिए नई ड्यूटी उपलब्ध है।",
      { type: "new_duty", dutyId: inserted.rows[0].id }
    );
    await recordWhatsAppAdminNotification(
      "WhatsApp ड्यूटी Auto-Publish हुई",
      groupName + " — " + parsed.pickupCity + " से " + parsed.dropCity + " (Duty #" + inserted.rows[0].id + ")",
      "whatsapp_published",
      { dutyId: inserted.rows[0].id }
    );
    res.status(201).json({ ok: true, imported: true, dutyId: inserted.rows[0].id });
  } catch (e) { next(e); }
});

app.post("/api/duties", requireAuth, async (req, res, next) => {
  try {
    const pickup = String(req.body.pickupCity || "")
      .trim()
      .slice(0, 120);
    const drop = String(req.body.dropCity || "")
      .trim()
      .slice(0, 120);
    const role = String(req.body.rolePostedAs || "driver");
    const vehicle = String(req.body.vehicleType || "")
      .trim()
      .slice(0, 80);
    const tripType = String(req.body.tripType || "one_way");
    if (!["one_way", "round_trip", "local_booking"].includes(tripType))
      return res.status(400).json({ error: "ड्यूटी का प्रकार सही नहीं है" });
    if (!pickup || !drop || !vehicle)
      return res
        .status(400)
        .json({ error: "Pickup, drop और vehicle जरूरी हैं" });
    if (!["driver", "vendor"].includes(role))
      return res.status(400).json({ error: "Invalid role" });
    if (req.auth.role_mode !== "both" && req.auth.role_mode !== role)
      return res.status(403).json({ error: "इस भूमिका की अनुमति नहीं है" });
    const payout =
      req.body.payoutRupees == null || req.body.payoutRupees === ""
        ? null
        : Math.round(Number(req.body.payoutRupees) * 100);
    if (
      payout != null &&
      (!Number.isFinite(payout) || payout < 0 || payout > 100000000)
    )
      return res.status(400).json({ error: "Invalid payout" });
    const r = await pool.query(
      `INSERT INTO duties(user_id,role_posted_as,pickup_city,pickup_address_private,drop_city,drop_address_private,
      vehicle_type,trip_type,duty_date,duty_time,payout_paise,notes_private,distance_km,distance_label)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NULL,'लगभग दूरी')
      RETURNING id,pickup_city,drop_city,vehicle_type,trip_type,duty_date,duty_time,distance_km,distance_label,created_at,status`,
      [
        req.auth.user_id,
        role,
        pickup,
        String(req.body.pickupAddress || "").slice(0, 500),
        drop,
        String(req.body.dropAddress || "").slice(0, 500),
        vehicle,
        tripType,
        req.body.dutyDate || null,
        req.body.dutyTime || null,
        payout,
        String(req.body.notes || "").slice(0, 1000),
      ]
    );
    broadcastDutyUpdate();
    const targetRole = role === "vendor" ? "driver" : "vendor";
    pool
      .query(
        "SELECT id FROM users WHERE id<>$1 AND (role_mode=$2 OR role_mode='both')",
        [req.auth.user_id, targetRole]
      )
      .then((rows) =>
        sendPushToUserIds(
          rows.rows.map((row) => row.id),
          "गुड़िया टैक्सी पार्टनर पर नई ड्यूटी",
          `${pickup} से ${drop} के लिए नई ड्यूटी पोस्ट हुई है।`,
          { type: "new_duty", dutyId: r.rows[0].id }
        )
      )
      .catch((error) =>
        console.error("Could not find push recipients:", error.message)
      );
    res.status(201).json({ duty: r.rows[0] });
  } catch (e) {
    next(e);
  }
});
// Additive user features: route alerts, saved duties and duty reporting.
app.get("/api/preferences/route-alerts", requireAuth, async (req, res, next) => {
  try { const r=await pool.query("SELECT pickup_city,drop_city,enabled FROM user_route_alert_preferences WHERE user_id=$1",[req.auth.user_id]); res.json({preference:r.rows[0]||{pickup_city:"",drop_city:"",enabled:false}}); } catch(e){next(e);}
});
app.put("/api/preferences/route-alerts", requireAuth, async (req,res,next)=>{
  try { const pickup=String(req.body.pickupCity||"").trim().slice(0,120), drop=String(req.body.dropCity||"").trim().slice(0,120), enabled=req.body.enabled!==false; if(enabled&&!pickup&&!drop)return res.status(400).json({error:"कम से कम एक शहर या रूट भरें।"}); const r=await pool.query(`INSERT INTO user_route_alert_preferences(user_id,pickup_city,drop_city,enabled,updated_at) VALUES($1,$2,$3,$4,now()) ON CONFLICT(user_id) DO UPDATE SET pickup_city=EXCLUDED.pickup_city,drop_city=EXCLUDED.drop_city,enabled=EXCLUDED.enabled,updated_at=now() RETURNING pickup_city,drop_city,enabled`,[req.auth.user_id,pickup,drop,enabled]); res.json({preference:r.rows[0]}); } catch(e){next(e);}
});
app.get("/api/duties/favorites", requireAuth, async(req,res,next)=>{try{const r=await pool.query(`SELECT d.id,d.pickup_city,d.drop_city,d.vehicle_type,d.trip_type,d.duty_date,d.duty_time,CASE WHEN d.status='expired' THEN 'booked' ELSE d.status END AS status,d.created_at,d.is_featured FROM user_favorite_duties f JOIN duties d ON d.id=f.duty_id WHERE f.user_id=$1 ORDER BY f.created_at DESC LIMIT 200`,[req.auth.user_id]);res.json({duties:r.rows});}catch(e){next(e);}});
app.post("/api/duties/:id/favorite",requireAuth,async(req,res,next)=>{try{if(!/^\d+$/.test(String(req.params.id)))return res.status(400).json({error:"Invalid duty ID"});const d=await pool.query("SELECT id FROM duties WHERE id=$1",[req.params.id]);if(!d.rowCount)return res.status(404).json({error:"Duty not found"});await pool.query("INSERT INTO user_favorite_duties(user_id,duty_id) VALUES($1,$2) ON CONFLICT DO NOTHING",[req.auth.user_id,req.params.id]);res.json({ok:true,saved:true});}catch(e){next(e);}});
app.delete("/api/duties/:id/favorite",requireAuth,async(req,res,next)=>{try{if(!/^\d+$/.test(String(req.params.id)))return res.status(400).json({error:"Invalid duty ID"});await pool.query("DELETE FROM user_favorite_duties WHERE user_id=$1 AND duty_id=$2",[req.auth.user_id,req.params.id]);res.json({ok:true,saved:false});}catch(e){next(e);}});
app.post("/api/duties/:id/report",requireAuth,async(req,res,next)=>{try{if(!/^\d+$/.test(String(req.params.id)))return res.status(400).json({error:"Invalid duty ID"});const reason=String(req.body.reason||"").trim().slice(0,80),details=String(req.body.details||"").trim().slice(0,1000);if(!["fake_duty","wrong_contact","misleading_details","spam","other"].includes(reason))return res.status(400).json({error:"शिकायत का कारण चुनें।"});const d=await pool.query("SELECT user_id FROM duties WHERE id=$1",[req.params.id]);if(!d.rowCount)return res.status(404).json({error:"Duty not found"});if(String(d.rows[0].user_id)===String(req.auth.user_id))return res.status(400).json({error:"आप अपनी ही ड्यूटी रिपोर्ट नहीं कर सकते।"});const r=await pool.query(`INSERT INTO duty_reports(duty_id,reporter_user_id,reason,details) VALUES($1,$2,$3,$4) ON CONFLICT(duty_id,reporter_user_id) DO UPDATE SET reason=EXCLUDED.reason,details=EXCLUDED.details,status='pending',created_at=now() RETURNING id,status`,[req.params.id,req.auth.user_id,reason,details]);res.status(201).json({ok:true,report:r.rows[0]});}catch(e){next(e);}});

// Available Vehicles marketplace. Users can post, view and manage vehicles that are free.
app.get("/api/vehicles/available", requireAuth, async (req, res, next) => {
  try {
    await ensureWhatsAppAvailableVehicleSchema();
    const city = String(req.query.city || "").trim().slice(0, 120);
    const result = await pool.query(
      "SELECT v.id,v.user_id,v.vehicle_type,v.vehicle_model,v.registration_number," +
      "v.city,v.seats,v.available_from,v.available_until,v.notes,v.created_at," +
      "COALESCE(NULLIF(v.source_poster_name,''),u.name) AS owner_name," +
      "COALESCE(NULLIF(v.source_poster_phone,''),u.phone) AS owner_phone,(v.user_id=$2) AS is_owner " +
      "FROM available_vehicles v JOIN users u ON u.id=v.user_id " +
      "WHERE v.status='available' AND v.available_from <= now() " +
      "AND (v.available_until IS NULL OR v.available_until > now()) " +
      "AND ($1='' OR v.city ILIKE '%' || $1 || '%') " +
      "ORDER BY v.created_at DESC LIMIT 200",
      [city, req.auth.user_id]
    );
    return res.json({ vehicles: result.rows });
  } catch (error) {
    next(error);
  }
});

app.get("/api/vehicles/available/mine", requireAuth, async (req, res, next) => {
  try {
    await ensureWhatsAppAvailableVehicleSchema();
    const result = await pool.query(
      "SELECT id,vehicle_type,vehicle_model,registration_number,city,seats," +
      "available_from,available_until,notes,status,created_at,updated_at " +
      "FROM available_vehicles WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100",
      [req.auth.user_id]
    );
    return res.json({ vehicles: result.rows });
  } catch (error) {
    next(error);
  }
});

app.post("/api/vehicles/available", requireAuth, async (req, res, next) => {
  try {
    const vehicleType = String(req.body.vehicleType || "").trim().slice(0, 80);
    const vehicleModel = String(req.body.vehicleModel || "").trim().slice(0, 120);
    const registrationNumber = String(req.body.registrationNumber || "")
      .trim().toUpperCase().replace(/\s+/g, " ").slice(0, 24);
    const city = String(req.body.city || "").trim().slice(0, 120);
    const seats = req.body.seats == null || req.body.seats === "" ? 4 : Number(req.body.seats);
    const notes = String(req.body.notes || "").trim().slice(0, 800);
    const availableFrom = req.body.availableFrom ? new Date(req.body.availableFrom) : new Date();
    const availableUntil = req.body.availableUntil ? new Date(req.body.availableUntil) : null;

    if (!vehicleType || !city) {
      return res.status(400).json({ error: "गाड़ी का प्रकार और शहर जरूरी हैं।" });
    }
    if (!Number.isInteger(seats) || seats < 1 || seats > 50) {
      return res.status(400).json({ error: "सीटों की संख्या 1 से 50 के बीच लिखें।" });
    }
    if (Number.isNaN(availableFrom.getTime()) ||
        (availableUntil && Number.isNaN(availableUntil.getTime()))) {
      return res.status(400).json({ error: "उपलब्धता की तारीख और समय सही नहीं है।" });
    }
    if (availableUntil && availableUntil <= availableFrom) {
      return res.status(400).json({ error: "उपलब्धता समाप्ति का समय, शुरू होने के समय के बाद होना चाहिए।" });
    }

    const result = await pool.query(
      "INSERT INTO available_vehicles(user_id,vehicle_type,vehicle_model,registration_number," +
      "city,seats,available_from,available_until,notes,status) " +
      "VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'available') " +
      "RETURNING id,vehicle_type,vehicle_model,registration_number,city,seats," +
      "available_from,available_until,notes,status,created_at",
      [req.auth.user_id,vehicleType,vehicleModel,registrationNumber,city,seats,
       availableFrom.toISOString(),availableUntil ? availableUntil.toISOString() : null,notes]
    );
    return res.status(201).json({ vehicle: result.rows[0], message: "आपकी गाड़ी उपलब्ध गाड़ियों में पोस्ट हो गई।" });
  } catch (error) {
    next(error);
  }
});

app.patch("/api/vehicles/available/:id/status", requireAuth, async (req, res, next) => {
  try {
    const id = String(req.params.id || "");
    const status = String(req.body.status || "").trim().toLowerCase();
    if (!/^\d+$/.test(id)) return res.status(400).json({ error: "गाड़ी ID सही नहीं है।" });
    if (!["available","unavailable"].includes(status)) {
      return res.status(400).json({ error: "गाड़ी की स्थिति सही नहीं है।" });
    }
    const result = await pool.query(
      "UPDATE available_vehicles SET status=$1,updated_at=now() " +
      "WHERE id=$2 AND user_id=$3 RETURNING id,status",
      [status,id,req.auth.user_id]
    );
    if (!result.rowCount) return res.status(404).json({ error: "आपकी पोस्ट की गई गाड़ी नहीं मिली।" });
    return res.json({ vehicle: result.rows[0], message: status === "available" ? "गाड़ी फिर से उपलब्ध कर दी गई।" : "गाड़ी को unavailable कर दिया गया।" });
  } catch (error) {
    next(error);
  }
});

app.delete("/api/vehicles/available/:id", requireAuth, async (req, res, next) => {
  try {
    const id = String(req.params.id || "");
    if (!/^\d+$/.test(id)) return res.status(400).json({ error: "गाड़ी ID सही नहीं है।" });
    const result = await pool.query(
      "DELETE FROM available_vehicles WHERE id=$1 AND user_id=$2 RETURNING id",
      [id,req.auth.user_id]
    );
    if (!result.rowCount) return res.status(404).json({ error: "आपकी पोस्ट की गई गाड़ी नहीं मिली।" });
    return res.json({ ok: true, message: "गाड़ी की पोस्ट हटा दी गई।" });
  } catch (error) {
    next(error);
  }
});

function getGudiyaAppMessages() {
  let parsed = {};
  try {
    const value = JSON.parse(process.env.GUDIYA_APP_MESSAGES_JSON || "{}");
    if (value && typeof value === "object" && !Array.isArray(value)) parsed = value;
  } catch (error) {
    console.error("Invalid GUDIYA_APP_MESSAGES_JSON:", error.message);
  }
  const clean = (value, max = 500) =>
    typeof value === "string" ? value.replace(/[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F]/g, "").trim().slice(0, max) : "";
  const announcementDisabled = /^(?:1|true|yes|on)$/i.test(
    String(process.env.GUDIYA_APP_ANNOUNCEMENT_DISABLED || "")
  );
  return {
    unpaidDutyLock: clean(parsed.unpaidDutyLock, 500),
    announcement: announcementDisabled ? "" : clean(parsed.announcement, 500),
    announcementVersion: clean(parsed.announcementVersion, 80),
  };
}

app.get("/api/duties", requireAuth, async (req, res, next) => {
  try {
    // Duty feeds must never be served from a stale WebView/HTTP cache.
    res.set("Cache-Control", "no-store, max-age=0");
    await ensureExpiredDutiesBooked();
    await ensureWhatsAppDutySchema();
    const pickup = String(req.query.pickup || "")
      .trim()
      .slice(0, 120);
    const drop = String(req.query.drop || "")
      .trim()
      .slice(0, 120);
    // Apply filters before LIMIT so matching duties are not hidden by unrelated recent rows.
    const dutyDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || "")) ? String(req.query.date) : "";
    const vehicleCategory = String(req.query.vehicle || "").trim().toLowerCase();
    const vehiclePatterns = {
      sedan: "(sedan|सेडान|dzire|swift)",
      hatchback: "(hatchback|हैचबैक)",
      suv: "(suv|एसयूवी|xylo|tavera|ertiga)",
      innova: "(innova|इनोवा)",
      tempo: "(tempo|traveller|टेम्पो)",
      ertiga: "(ertiga|अर्टिगा)",
      dzire: "(dzire|swift|डिजायर)",
      other: "^(अन्य|other)$",
    };
    const vehiclePattern = vehiclePatterns[vehicleCategory] || "";
    const r = await pool.query(
      `SELECT d.id,d.user_id,d.role_posted_as,d.pickup_city,d.pickup_address_private,d.drop_city,d.drop_address_private,d.vehicle_type,d.trip_type,
      d.duty_date,d.duty_time,d.payout_paise,d.notes_private,d.distance_km,d.distance_label,d.created_at,
      to_char(d.created_at AT TIME ZONE 'Asia/Kolkata', 'DD/MM/YYYY HH12:MI AM') AS created_at_ist,
      d.status,d.source_type,
      (d.user_id=$3) AS is_owner, (d.accepted_by_user_id=$3) AS accepted_by_me, CASE WHEN d.source_type='whatsapp' THEN d.source_poster_name ELSE u.name END AS poster_name, CASE WHEN d.source_type='whatsapp' THEN d.source_poster_phone ELSE u.phone END AS poster_phone, d.source_poster_name AS source_poster_name, d.is_featured, u.driver_verification, u.vendor_verification
      FROM duties d JOIN users u ON u.id=d.user_id WHERE d.status='open'
       AND (
         (d.duty_date IS NOT NULL AND d.duty_time IS NOT NULL
          AND (d.duty_date + d.duty_time) > ((now() AT TIME ZONE 'Asia/Kolkata') - INTERVAL '30 minutes'))
         OR (
           (d.duty_date IS NULL OR d.duty_time IS NULL)
           AND d.created_at > now() - CASE
                 WHEN d.source_type='whatsapp' AND d.duty_date IS NULL THEN INTERVAL '1 hour'
                 ELSE INTERVAL '1 hour'
               END
         )
       )
       AND ($1='' OR d.pickup_city ILIKE '%'||$1||'%')
      AND ($2='' OR d.drop_city ILIKE '%'||$2||'%')
      AND ($4='' OR d.duty_date::text=$4)
      AND ($5='' OR d.vehicle_type ~* $5)
      ORDER BY d.is_featured DESC, d.created_at DESC LIMIT 500`,
      [pickup, drop, req.auth.user_id, dutyDate, vehiclePattern]
    );
    const active = await hasActiveMembership(req.auth.user_id);
    const duties = r.rows.map((d) => {
      // Unpaid accounts get only the public booking summary. No contact,
      // address, payout, poster identity, notes or other private fields.
      const isOwner = d.is_owner === true || String(d.user_id) === String(req.auth.user_id);
      const isImporter = d.source_type === "whatsapp" && String(d.user_id) === String(req.auth.user_id);
      const contactLocked = !isOwner && !isImporter && !active;
      if (contactLocked) {
        return {
          id: d.id,
          pickupCity: d.pickup_city,
          dropCity: d.drop_city,
          vehicleType: d.vehicle_type,
          dutyDate: d.duty_date,
          dutyTime: d.duty_time,
          detailsAvailable: false,
          contactLocked: true,
          canAccept: false,
        };
      }
      const canAccept =
        !isOwner && d.status === "open" && d.accepted_by_me !== true;
      return {
        ...privateDuty(d),
        isOwner,
        detailsAvailable: true,
        contactLocked: false,
        canAccept,
        sourceType: d.source_type,
        posterName: d.source_type === "whatsapp" ? (cleanWhatsAppPosterName(d.poster_name) || d.poster_name || "WhatsApp ड्यूटी") : d.poster_name,
        posterPhone: d.poster_phone || (d.source_type === "whatsapp" ? extractIndianMobile(d.notes_private) : null),
        pickupAddress: d.pickup_address_private,
        dropAddress: d.drop_address_private,
        payoutRupees: d.payout_paise == null ? null : d.payout_paise / 100,
        notes: d.source_type === "whatsapp" ? null : d.notes_private,
        sourcePosterName: d.source_poster_name,
      };
    });
    res.json({
      duties,
      membershipActive: active,
      membershipDecisionSource: active ? "server_verified_membership" : "free_window_or_unpaid",
      privateDetailsRule:
        "unpaid users see only pickup, drop, date, time and vehicle; full details and acceptance require paid membership",
      // Remote UI messages can be updated from Render without releasing a new APK.
      appMessages: getGudiyaAppMessages(),
    });
  } catch (e) {
    next(e);
  }
});
// A duty can be accepted by only one other logged-in account. The conditional UPDATE
// is atomic, so simultaneous requests cannot reserve the same duty twice.
// Only the owner can update their own duty. Once it is accepted, changes require cancelling/reposting.
app.put("/api/duties/:id", requireAuth, async (req, res, next) => {
  try {
    const id = String(req.params.id || "");
    if (!/^\d+$/.test(id))
      return res.status(400).json({ error: "ड्यूटी ID सही नहीं है" });
    const pickup = String(req.body.pickupCity || "")
      .trim()
      .slice(0, 120);
    const drop = String(req.body.dropCity || "")
      .trim()
      .slice(0, 120);
    const role = String(req.body.rolePostedAs || "driver");
    const vehicle = String(req.body.vehicleType || "")
      .trim()
      .slice(0, 80);
    const tripType = String(req.body.tripType || "one_way");
    if (!pickup || !drop || !vehicle)
      return res
        .status(400)
        .json({ error: "Pickup, drop और vehicle जरूरी हैं" });
    if (!["driver", "vendor"].includes(role))
      return res.status(400).json({ error: "Invalid role" });
    if (!["one_way", "round_trip", "local_booking"].includes(tripType))
      return res.status(400).json({ error: "ड्यूटी का प्रकार सही नहीं है" });
    if (req.auth.role_mode !== "both" && req.auth.role_mode !== role)
      return res.status(403).json({ error: "इस भूमिका की अनुमति नहीं है" });
    const payout =
      req.body.payoutRupees == null || req.body.payoutRupees === ""
        ? null
        : Math.round(Number(req.body.payoutRupees) * 100);
    if (
      payout != null &&
      (!Number.isFinite(payout) || payout < 0 || payout > 100000000)
    )
      return res.status(400).json({ error: "Invalid payout" });
    const r = await pool.query(
      `UPDATE duties SET role_posted_as=$1,pickup_city=$2,pickup_address_private=$3,drop_city=$4,drop_address_private=$5,vehicle_type=$6,trip_type=$7,duty_date=$8,duty_time=$9,payout_paise=$10,notes_private=$11
      WHERE id=$12 AND user_id=$13 AND status='open'
      RETURNING id,pickup_city,drop_city,vehicle_type,trip_type,duty_date,duty_time,payout_paise,notes_private,created_at,status`,
      [
        role,
        pickup,
        String(req.body.pickupAddress || "").slice(0, 500),
        drop,
        String(req.body.dropAddress || "").slice(0, 500),
        vehicle,
        tripType,
        req.body.dutyDate || null,
        req.body.dutyTime || null,
        payout,
        String(req.body.notes || "").slice(0, 1000),
        id,
        req.auth.user_id,
      ]
    );
    if (!r.rowCount) {
      const existing = await pool.query(
        "SELECT user_id,status FROM duties WHERE id=$1",
        [id]
      );
      if (!existing.rowCount)
        return res.status(404).json({ error: "ड्यूटी नहीं मिली" });
      if (String(existing.rows[0].user_id) !== String(req.auth.user_id))
        return res
          .status(403)
          .json({ error: "केवल ड्यूटी पोस्ट करने वाला इसे अपडेट कर सकता है" });
      return res.status(409).json({
        error:
          "यह ड्यूटी अब अपडेट नहीं हो सकती। स्वीकार होने के बाद बदलाव बंद हैं।",
      });
    }
    broadcastDutyUpdate();
    return res.json({ duty: r.rows[0], message: "ड्यूटी अपडेट हो गई।" });
  } catch (e) {
    next(e);
  }
});
app.post("/api/duties/:id/cancel", requireAuth, async (req, res, next) => {
  try {
    const id = String(req.params.id || "");
    if (!/^\d+$/.test(id))
      return res.status(400).json({ error: "ड्यूटी ID सही नहीं है" });
    const r = await pool.query(
      `UPDATE duties SET status='cancelled' WHERE id=$1 AND user_id=$2 AND status IN ('open','accepted')
      RETURNING id,pickup_city,drop_city,status,accepted_by_user_id`,
      [id, req.auth.user_id]
    );
    if (!r.rowCount) {
      const existing = await pool.query(
        "SELECT user_id,status FROM duties WHERE id=$1",
        [id]
      );
      if (!existing.rowCount)
        return res.status(404).json({ error: "ड्यूटी नहीं मिली" });
      if (String(existing.rows[0].user_id) !== String(req.auth.user_id))
        return res
          .status(403)
          .json({ error: "केवल ड्यूटी पोस्ट करने वाला इसे कैंसल कर सकता है" });
      return res
        .status(409)
        .json({ error: "यह ड्यूटी पहले ही बुक, पूरी या कैंसल हो चुकी है" });
    }
    broadcastDutyUpdate();
    if (r.rows[0].accepted_by_user_id)
      void sendPushToUserIds(
        [r.rows[0].accepted_by_user_id],
        "ड्यूटी कैंसल हुई",
        `${r.rows[0].pickup_city} से ${r.rows[0].drop_city} की ड्यूटी पोस्ट करने वाले ने कैंसल कर दी है।`,
        { type: "duty_cancelled", dutyId: r.rows[0].id }
      );
    return res.json({ duty: r.rows[0], message: "ड्यूटी कैंसल हो गई।" });
  } catch (e) {
    next(e);
  }
});
app.post("/api/duties/:id/accept", requireAuth, async (req, res, next) => {
  try {
    const id = String(req.params.id || "");
    if (!/^\d+$/.test(id))
      return res.status(400).json({ error: "ड्यूटी ID सही नहीं है" });
    if (!["driver", "both"].includes(req.auth.role_mode))
      return res
        .status(403)
        .json({ error: "ड्यूटी स्वीकार करने के लिए ड्राइवर अकाउंट जरूरी है" });
    await ensureExpiredDutiesBooked();
    // Only paid members may accept a duty. This is checked server-side as
    // well as in the UI so an unpaid account cannot call the endpoint directly.
    const activeMembership = await hasActiveMembership(req.auth.user_id);
    if (!activeMembership) {
      return res.status(403).json({
        error: "ड्यूटी स्वीकार करने के लिए सक्रिय सदस्यता जरूरी है।",
      });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const found = await client.query(
        `SELECT id,user_id,status,source_type,duty_date,duty_time,
          (
            (duty_date IS NOT NULL AND duty_time IS NOT NULL
             AND ((duty_date + duty_time) AT TIME ZONE 'Asia/Kolkata') <= (now() - INTERVAL '30 minutes'))
            OR ((duty_date IS NULL OR duty_time IS NULL)
                AND created_at <= now() - CASE
                  WHEN source_type='whatsapp' AND duty_date IS NULL THEN INTERVAL '1 hour'
                  ELSE INTERVAL '1 hour'
                END)
          ) AS is_overdue
         FROM duties WHERE id=$1 FOR UPDATE`,
        [id]
      );
      if (!found.rowCount) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "ड्यूटी नहीं मिली" });
      }
      const duty = found.rows[0];
      if (duty.is_overdue === true && ["open","accepted"].includes(duty.status)) {
        const booked = await client.query(
          "UPDATE duties SET status='booked', auto_booked_at=COALESCE(auto_booked_at,now()) WHERE id=$1 AND status IN ('open','accepted') RETURNING id,status",
          [id]
        );
        await client.query("COMMIT");
        if (booked.rowCount) broadcastDutyUpdate();
        return res.status(409).json({
          error: "ड्यूटी का निर्धारित समय निकल चुका है, इसलिए इसे Booked रखा गया है।",
        });
      }
      if (String(duty.user_id) === String(req.auth.user_id)) {
        await client.query("ROLLBACK");
        return res
          .status(403)
          .json({ error: "अपनी ड्यूटी खुद स्वीकार नहीं कर सकते" });
      }
      if (duty.status !== "open") {
        await client.query("ROLLBACK");
        return res.status(409).json({
          error: "यह ड्यूटी पहले ही स्वीकार हो चुकी है या उपलब्ध नहीं है",
        });
      }
      const updated = await client.query(
        `UPDATE duties SET status='accepted', accepted_by_user_id=$2
        WHERE id=$1 AND status='open'
          AND NOT (duty_date IS NOT NULL AND duty_time IS NOT NULL
                   AND (duty_date + duty_time) <= ((now() AT TIME ZONE 'Asia/Kolkata') - INTERVAL '30 minutes'))
        RETURNING id,pickup_city,drop_city,vehicle_type,duty_date,duty_time,payout_paise,status`,
        [id, req.auth.user_id]
      );
      if (!updated.rowCount) {
        await client.query("ROLLBACK");
        return res
          .status(409)
          .json({ error: "यह ड्यूटी किसी दूसरे ड्राइवर ने स्वीकार कर ली है" });
      }
      await client.query("COMMIT");
      broadcastDutyUpdate();
      void sendPushToUserIds(
        [duty.user_id],
        "ड्यूटी स्वीकार हुई",
        `${updated.rows[0].pickup_city} से ${updated.rows[0].drop_city} की ड्यूटी स्वीकार कर ली गई है।`,
        { type: "duty_accepted", dutyId: updated.rows[0].id }
      );
      return res.json({
        duty: updated.rows[0],
        message: "ड्यूटी सफलतापूर्वक स्वीकार हो गई",
      });
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  } catch (e) {
    next(e);
  }
});
// Only the user who posted the duty can mark it booked. This also supports bookings confirmed by phone/WhatsApp while status is still open.
app.post("/api/duties/:id/booked", requireAuth, async (req, res, next) => {
  try {
    const id = String(req.params.id || "");
    if (!/^\d+$/.test(id))
      return res.status(400).json({ error: "ड्यूटी ID सही नहीं है" });
    const r = await pool.query(
      `UPDATE duties SET status='booked'
      WHERE id=$1 AND user_id=$2 AND status IN ('open','accepted')
      RETURNING id,pickup_city,drop_city,status,accepted_by_user_id`,
      [id, req.auth.user_id]
    );
    if (!r.rowCount) {
      const existing = await pool.query(
        "SELECT user_id,status FROM duties WHERE id=$1",
        [id]
      );
      if (!existing.rowCount)
        return res.status(404).json({ error: "ड्यूटी नहीं मिली" });
      if (String(existing.rows[0].user_id) !== String(req.auth.user_id))
        return res
          .status(403)
          .json({ error: "केवल ड्यूटी डालने वाला ही DUTY BOOKED कर सकता है" });
      return res
        .status(409)
        .json({ error: "यह ड्यूटी पहले ही बुक, पूरी या रद्द हो चुकी है" });
    }
    broadcastDutyUpdate();
    if (r.rows[0].accepted_by_user_id) {
      void sendPushToUserIds(
        [r.rows[0].accepted_by_user_id],
        "DUTY BOOKED",
        `${r.rows[0].pickup_city} से ${r.rows[0].drop_city} की ड्यूटी बुक कन्फर्म हो गई है।`,
        { type: "duty_booked", dutyId: r.rows[0].id }
      );
    }
    return res.json({
      duty: r.rows[0],
      message: "ड्यूटी का स्टेटस DUTY BOOKED कर दिया गया।",
    });
  } catch (e) {
    next(e);
  }
});
app.get("/api/duties/accepted", requireAuth, async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store, max-age=0");
    await ensureExpiredDutiesBooked();
    await ensureWhatsAppDutySchema();
    const r = await pool.query(
      `SELECT d.id,d.user_id,d.role_posted_as,d.pickup_city,d.pickup_address_private,d.drop_city,d.drop_address_private,
      d.vehicle_type,d.trip_type,d.duty_date,d.duty_time,d.payout_paise,d.notes_private,d.distance_km,d.distance_label,d.created_at,d.status,d.source_type,
      (d.user_id=$1) AS is_owner, (d.accepted_by_user_id=$1) AS accepted_by_me, CASE WHEN d.source_type='whatsapp' THEN d.source_poster_name ELSE u.name END AS poster_name, CASE WHEN d.source_type='whatsapp' THEN d.source_poster_phone ELSE u.phone END AS poster_phone, d.source_poster_name AS source_poster_name
      FROM duties d JOIN users u ON u.id=d.user_id WHERE d.accepted_by_user_id=$1 AND ((d.duty_date IS NOT NULL AND d.duty_time IS NOT NULL AND ((d.duty_date + d.duty_time) AT TIME ZONE 'Asia/Kolkata') > now() - INTERVAL '48 hours') OR ((d.duty_date IS NULL OR d.duty_time IS NULL) AND COALESCE(d.auto_booked_at, d.created_at + CASE
        WHEN d.source_type='whatsapp' AND d.duty_date IS NULL THEN INTERVAL '1 hour'
        ELSE INTERVAL '1 hour'
      END) > now() - INTERVAL '48 hours')) ORDER BY d.is_featured DESC, d.created_at DESC LIMIT 500`,
      [req.auth.user_id]
    );
    const active = await hasActiveMembership(req.auth.user_id);
    res.json({
      duties: r.rows.map((d) => {
        const contactLocked = d.is_owner !== true && !active;
        if (contactLocked) {
          return {
            id: d.id,
            pickupCity: d.pickup_city,
            dropCity: d.drop_city,
            vehicleType: d.vehicle_type,
            dutyDate: d.duty_date,
            dutyTime: d.duty_time,
            detailsAvailable: false,
            contactLocked: true,
            canAccept: false,
          };
        }
        return {
          ...privateDuty(d),
          isOwner: d.is_owner === true,
          contactLocked: false,
          canAccept: false,
          posterName: d.source_type === "whatsapp" ? (cleanWhatsAppPosterName(d.source_poster_name) || "WhatsApp ड्यूटी") : d.poster_name,
          posterPhone: d.source_type === "whatsapp" ? (d.poster_phone || extractIndianMobile(d.notes_private)) : d.poster_phone,
          sourcePosterName: d.source_type === "whatsapp" ? cleanWhatsAppPosterName(d.source_poster_name) : d.source_poster_name,
          sourceType: d.source_type,
          pickupAddress: d.pickup_address_private,
          dropAddress: d.drop_address_private,
          payoutRupees: d.payout_paise == null ? null : d.payout_paise / 100,
          notes: d.source_type === "whatsapp" ? null : d.notes_private,
          detailsAvailable: true,
        };
      }),
    });
  } catch (e) {
    next(e);
  }
});

app.get("/api/duties/mine", requireAuth, async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store, max-age=0");
    await ensureExpiredDutiesBooked();
    await ensureWhatsAppDutySchema();
    const r = await pool.query(
      `SELECT id,role_posted_as,pickup_city,pickup_address_private,drop_city,drop_address_private,vehicle_type,trip_type,duty_date,duty_time,payout_paise,notes_private,distance_km,distance_label,created_at,status,source_type,source_poster_name,source_poster_phone,
      (user_id=$1) AS is_owner
      FROM duties WHERE user_id=$1 AND ((duty_date IS NOT NULL AND duty_time IS NOT NULL AND ((duty_date + duty_time) AT TIME ZONE 'Asia/Kolkata') > now() - INTERVAL '48 hours') OR ((duty_date IS NULL OR duty_time IS NULL) AND COALESCE(auto_booked_at, created_at + CASE
        WHEN source_type='whatsapp' AND duty_date IS NULL THEN INTERVAL '1 hour'
        ELSE INTERVAL '1 hour'
      END) > now() - INTERVAL '48 hours')) ORDER BY created_at DESC LIMIT 500`,
      [req.auth.user_id]
    );
    res.json({
      duties: r.rows.map((d) => ({
        ...privateDuty(d),
        rolePostedAs: d.role_posted_as,
        posterName: d.source_type === "whatsapp" ? (cleanWhatsAppPosterName(d.source_poster_name) || "WhatsApp ड्यूटी") : req.auth.name,
        posterPhone: d.source_type === "whatsapp" ? (d.source_poster_phone || extractIndianMobile(d.notes_private)) : req.auth.phone,
        sourcePosterName: d.source_type === "whatsapp" ? cleanWhatsAppPosterName(d.source_poster_name) : null,
        sourceType: d.source_type,
        pickupAddress: d.pickup_address_private,
        dropAddress: d.drop_address_private,
        payoutRupees: d.payout_paise == null ? null : d.payout_paise / 100,
        notes: d.source_type === "whatsapp" ? null : d.notes_private,
        detailsAvailable: true,
      })),
    });
  } catch (e) {
    next(e);
  }
});

app.get("/api/referrals", requireAuth, async (req, res, next) => {
  try {
    const user = await pool.query(
      "SELECT referral_code FROM users WHERE id=$1",
      [req.auth.user_id]
    );
    const stats = await pool.query(
      `SELECT COUNT(*) FILTER (WHERE referral_qualified_at IS NOT NULL)::int AS successful,
              COUNT(*) FILTER (WHERE referral_qualified_at IS NULL)::int AS pending
       FROM users WHERE referred_by_user_id=$1`,
      [req.auth.user_id]
    );
    const rewards = await pool.query(
      `SELECT milestone,months_awarded,created_at FROM referral_reward_events
       WHERE referrer_user_id=$1 ORDER BY milestone`,
      [req.auth.user_id]
    );
    res.json({
      referralCode: user.rows[0]?.referral_code || null,
      successfulReferrals: stats.rows[0].successful,
      pendingReferrals: stats.rows[0].pending,
      nextMilestone:
        Number(stats.rows[0].successful) >= 50
          ? null
          : Number(stats.rows[0].successful) >= 15
          ? 50
          : 15,
      rewards: rewards.rows,
      rewardPolicy: {
        15: "1 month free",
        50: "3 months total free (2 additional months at 50)",
      },
    });
  } catch (e) {
    next(e);
  }
});

// Direct UPI payments: a submitted UTR stays pending until an admin verifies the money in the bank.
// The new rates switch automatically at 00:00 IST on 1 January 2027.
// 2027-01-01 00:00 Asia/Kolkata is 2026-12-31 18:30 UTC.
const MEMBERSHIP_NEW_RATES_EFFECTIVE_AT = Date.parse("2026-12-31T18:30:00.000Z");
function getMembershipPlans(nowMs = Date.now()) {
  const newRatesAreActive = nowMs >= MEMBERSHIP_NEW_RATES_EFFECTIVE_AT;
  return [
    { months: 1, amountRupees: newRatesAreActive ? 101 : 51 },
    { months: 3, amountRupees: newRatesAreActive ? 301 : 151 },
    { months: 6, amountRupees: newRatesAreActive ? 551 : 301 },
  ];
}
function getMembershipPlanAmount(months, nowMs = Date.now()) {
  return getMembershipPlans(nowMs).find((plan) => plan.months === months)?.amountRupees || null;
}

// After the tariff switch, stale pending requests from the old tariff must not
// block a returning member from creating a renewal at the current price.
async function rejectOutdatedMembershipPaymentRequests(userId) {
  if (Date.now() < MEMBERSHIP_NEW_RATES_EFFECTIVE_AT) return;
  const [oneMonth, threeMonths, sixMonths] = getMembershipPlans();
  await pool.query(
    `UPDATE membership_payment_requests
        SET status='rejected',
            admin_note=CASE
              WHEN COALESCE(admin_note,'')='' THEN 'पुरानी कीमत वाला अनुरोध नई सदस्यता दर लागू होने के कारण निरस्त किया गया। कृपया वर्तमान कीमत पर नया भुगतान करें।'
              ELSE admin_note || ' | पुरानी कीमत वाला अनुरोध नई सदस्यता दर लागू होने के कारण निरस्त किया गया।'
            END,
            reviewed_at=COALESCE(reviewed_at,now()),
            reviewed_by='system_pricing_guard'
      WHERE user_id=$1
        AND status='pending'
        AND amount_rupees <> CASE plan_months
          WHEN 1 THEN $2
          WHEN 3 THEN $3
          WHEN 6 THEN $4
          ELSE -1
        END`,
    [userId, oneMonth.amountRupees, threeMonths.amountRupees, sixMonths.amountRupees]
  );
}
app.post(
  "/api/membership/payments",
  requireAuth,
  rateLimit({ windowMs: 60 * 60_000, limit: 8 }),
  async (req, res, next) => {
    try {
      const months = req.body.months == null ? 1 : Number(req.body.months);
      const amount = getMembershipPlanAmount(months);
      const utr = String(req.body.utr || "")
        .trim()
        .replace(/\s+/g, "");
      if (!amount)
        return res.status(400).json({ error: "सही सदस्यता प्लान चुनें।" });
      if (!/^[A-Za-z0-9-]{8,40}$/.test(utr))
        return res
          .status(400)
          .json({ error: "UPI Transaction ID / UTR सही नहीं है।" });
      await rejectOutdatedMembershipPaymentRequests(req.auth.user_id);
      const pending = await pool.query(
        "SELECT id FROM membership_payment_requests WHERE user_id=$1 AND status='pending' ORDER BY created_at DESC LIMIT 1",
        [req.auth.user_id]
      );
      if (pending.rowCount)
        return res.status(409).json({
          error:
            "आपका एक भुगतान पहले से जाँच के लिए Pending है। Admin के निर्णय का इंतज़ार करें।",
        });
      const created = await pool.query(
        `INSERT INTO membership_payment_requests(user_id,plan_months,amount_rupees,utr)
       VALUES($1,$2,$3,$4) RETURNING id,plan_months,amount_rupees,status,created_at`,
        [req.auth.user_id, months, amount, utr]
      );
      return res.status(201).json({
        ok: true,
        paymentRequest: created.rows[0],
        message:
          "भुगतान संदर्भ जाँच के लिए जमा हो गया है। बैंक में रकम की पुष्टि के बाद ही सदस्यता सक्रिय होगी।",
      });
    } catch (e) {
      if (e.code === "23505")
        return res.status(409).json({
          error:
            "यह UTR पहले जमा हो चुका है। अपने UPI ऐप से सही Transaction ID जाँचें।",
        });
      next(e);
    }
  }
);

// UPI AutoPay is disabled. No gateway/recurring charge is initiated by this endpoint.
app.post("/api/membership/autopay", requireAuth, async (_req, res) => {
  return res.status(410).json({
    error:
      "UPI AutoPay बंद है। कृपया सामान्य UPI भुगतान करें और Transaction ID जमा करें।",
    paymentAvailable: true,
  });
});

app.get("/api/membership", requireAuth, async (req, res, next) => {
  try {
    await rejectOutdatedMembershipPaymentRequests(req.auth.user_id);
    const r = await pool.query(
      `SELECT status,current_period_end,created_at,plan_months,amount_rupees,provider
       FROM subscriptions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1`,
      [req.auth.user_id]
    );
    const payment = await pool.query(
      `SELECT id,status,plan_months,amount_rupees,created_at,admin_note
       FROM membership_payment_requests WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1`,
      [req.auth.user_id]
    );
    let subscription = r.rows[0] || null;
    const overrideResult = await pool.query(
      `SELECT status, note, updated_at FROM admin_membership_overrides
        WHERE user_id=$1
        ORDER BY updated_at DESC NULLS LAST
        LIMIT 1`,
      [req.auth.user_id]
    );
    const adminOverride = overrideResult.rows[0] || null;
    const normalizedOverrideStatus = String(adminOverride?.status || "").trim().toLowerCase();
    const active = await hasActiveMembership(req.auth.user_id);
    if (normalizedOverrideStatus === "paid") {
      subscription = {
        status: "active",
        provider: "admin_override",
        plan_months: null,
        amount_rupees: 0,
        current_period_end: null,
        admin_note: adminOverride.note,
      };
    } else if (normalizedOverrideStatus === "unpaid") {
      subscription = {
        status: "payment_required",
        provider: "admin_override",
        plan_months: null,
        amount_rupees: 0,
        current_period_end: null,
        admin_note: adminOverride.note,
      };
    } else if (
      subscription &&
      !["manual_upi", "admin_extension", "admin_paid_as_admin", "referral_reward"].includes(
        subscription.provider
      ) &&
      subscription.status === "active"
    ) {
      subscription = { ...subscription, status: "payment_required" };
    } else if (
      ["manual_upi", "admin_extension", "admin_paid_as_admin", "referral_reward"].includes(
        subscription?.provider
      ) &&
      subscription.status === "active" &&
      new Date(subscription.current_period_end).getTime() <= Date.now()
    ) {
      subscription = { ...subscription, status: "expired" };
    }
    return res.json({
      plan: "Gudiya Taxi Partner सदस्यता",
      plans: getMembershipPlans(),
      pricingEffectiveAt: "2027-01-01T00:00:00+05:30",
      pricingTimeZone: "Asia/Kolkata",
      autopayOnly: false,
      paymentAvailable: true,
      paymentMethod: "direct_upi_manual_verification",
      active,
      adminOverride: adminOverride
        ? {
            status: adminOverride.status,
            note: adminOverride.note,
            updatedAt: adminOverride.updated_at,
          }
        : null,
      subscription,
      paymentRequest: payment.rows[0] || null,
    });
  } catch (e) {
    next(e);
  }
});

// Admin review page: approve only after checking the actual bank/UPI receipt.
app.get("/admin-membership", (_req, res) => {
  res.set(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'"
  );
  res.type("html")
    .send(`<!doctype html><html lang="hi"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Gudiya Taxi Partner — UPI Review</title><body style="font:16px Arial,sans-serif;max-width:760px;margin:24px auto;padding:0 14px;background:#f4f8fa;color:#123"><h2>Gudiya Taxi Partner — Admin Membership</h2><p>Admin API Key किसी को साझा न करें। बैंक/UPI में रकम की पुष्टि किए बिना UPI अनुरोध Approve न करें।</p><label>Admin API Key <input id="key" type="password" autocomplete="off" style="width:100%;padding:12px;margin:8px 0 12px;box-sizing:border-box"></label><section style="background:#fff;border:1px solid #ccdce4;border-radius:12px;padding:14px;margin:16px 0"><h3>किसी User को Paid / Unpaid करें</h3><p>User का registered mobile number डालें। बिना Payment Paid करते समय 1, 3 या 6 महीने चुनें। चुनी अवधि पूरी होने पर membership अपने-आप समाप्त होगी।</p><input id="userphone" inputmode="numeric" maxlength="10" placeholder="Registered 10-digit mobile number" style="width:100%;padding:12px;box-sizing:border-box"><input id="overridenote" placeholder="कारण / नोट (वैकल्पिक)" style="width:100%;padding:12px;margin:8px 0;box-sizing:border-box"><button onclick="findMembershipUser()" style="padding:10px 14px">User खोजें</button><div id="userresult" style="margin-top:12px"></div></section><hr><h3>UPI भुगतान अनुरोध</h3><button onclick="loadPayments()" style="padding:12px 18px">Pending भुगतान देखें</button><div id="msg" style="margin:14px 0"></div><div id="list"></div><script>
async function call(path,options={}){const key=document.getElementById('key').value.trim();if(!key)throw Error('Admin API Key भरें');const r=await fetch(path,{...options,headers:{'Content-Type':'application/json','x-admin-key':key,...(options.headers||{})}});const d=await r.json().catch(()=>({}));if(!r.ok)throw Error(d.error||'Request failed');return d}
function esc(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))} async function findMembershipUser(){
 const box=document.getElementById('userresult');
 box.textContent='User खोजा जा रहा है…';
 try{
  const phone=document.getElementById('userphone').value.trim();
  const d=await call('/api/admin/membership/user?phone='+encodeURIComponent(phone));
  const u=d.user;
  box.innerHTML='<b>'+esc(u.name||'User')+'</b> · '+esc(u.phone)+
   '<p>अभी की स्थिति: <b>'+esc(u.membershipStatus)+'</b></p>'+
   '<label style="display:block;margin:10px 0 6px;font-weight:bold">Manual Paid की अवधि चुनें</label>'+
   '<select id="manualPaidMonths" style="width:100%;padding:11px;margin-bottom:10px;box-sizing:border-box">'+
   '<option value="1">30 दिन</option></select>'+
   '<div style="display:flex;gap:8px;flex-wrap:wrap">'+
   '<button onclick="setMembership('+Number(u.id)+',&quot;paid&quot;)" style="padding:10px;background:#087b62;color:white;border:0;border-radius:8px">चुनी अवधि के लिए बिना Payment Paid करें</button>'+
   '<button onclick="setMembership('+Number(u.id)+',&quot;unpaid&quot;)" style="padding:10px;background:#9d2c2c;color:white;border:0;border-radius:8px">Paid से हटाएँ (Unpaid)</button></div>';
 }catch(e){box.textContent='त्रुटि: '+e.message}
}
async function setMembership(id,status){
 const months=status==='paid'?Number(document.getElementById('manualPaidMonths')?.value):null;
 if(status==='paid'&&months!==1){
  document.getElementById('userresult').textContent='Manual Paid की अवधि 30 दिन है।';
  return;
 }
 const word=status==='paid'?'30 दिन के लिए Paid':'Unpaid';
 if(!confirm('क्या इस User को '+word+' करना है?'))return;
 try{
  const note=document.getElementById('overridenote').value.trim();
  const d=await call('/api/admin/users/'+id+'/membership-override',{
   method:'POST',body:JSON.stringify({status,note,months})
  });
  await findMembershipUser();
  const current=document.getElementById('userresult');
  current.insertAdjacentHTML('beforeend','<p style="color:#087b62;font-weight:bold">'+esc(d.message||'स्थिति अपडेट हो गई')+'</p>');
 }catch(e){document.getElementById('userresult').textContent='त्रुटि: '+e.message}
}
async function loadPayments(){const msg=document.getElementById('msg'),list=document.getElementById('list');msg.textContent='लोड हो रहा है…';try{const d=await call('/api/admin/membership/payments/pending');list.innerHTML=(d.payments||[]).map(p=>'<div style="background:white;border:1px solid #ccdce4;border-radius:12px;padding:14px;margin:12px 0"><b>'+esc(p.user_name||'User')+'</b> · '+esc(p.phone)+'<p>प्लान: '+esc(p.plan_months)+' महीने · ₹'+esc(p.amount_rupees)+'</p><p>UTR: <b>'+esc(p.utr)+'</b></p><p>Request ID: '+Number(p.id)+' · '+esc(p.created_at)+'</p><input id="note-'+Number(p.id)+'" placeholder="नोट (वैकल्पिक)" style="width:100%;padding:9px;box-sizing:border-box"><div style="display:flex;gap:8px;margin-top:10px"><button onclick="review('+Number(p.id)+',\'approved\','+Number(p.amount_rupees)+')" style="padding:10px;background:#087b62;color:white;border:0;border-radius:8px">भुगतान मिला — Approve</button><button onclick="review('+Number(p.id)+',\'rejected\')" style="padding:10px;background:#9d2c2c;color:white;border:0;border-radius:8px">Reject</button></div></div>').join('')||'<p>अभी कोई Pending भुगतान नहीं है।</p>';msg.textContent='Pending भुगतान: '+(d.payments||[]).length;}catch(e){msg.textContent='त्रुटि: '+e.message}}
async function review(id,status,expectedAmount){let verifiedAmountRupees;if(status==='approved'){const entered=prompt('Kotak बैंक/UPI स्टेटमेंट में इस UTR पर वास्तव में जमा हुई रकम (₹) लिखें। इस request की अपेक्षित रकम ₹'+Number(expectedAmount)+' है। रकम जाँचे बिना Approve न करें:','');if(entered===null)return;if(!/^\d+$/.test(entered.trim())){document.getElementById('msg').textContent='Kotak में जमा हुई सही पूरी रकम लिखें।';return}verifiedAmountRupees=Number(entered.trim());if(!confirm('क्या Kotak रिकॉर्ड में UTR के साथ ₹'+verifiedAmountRupees+' वास्तव में जमा हुए हैं?'))return}const note=document.getElementById('note-'+id)?.value||'';try{const body={status,note};if(status==='approved')body.verifiedAmountRupees=verifiedAmountRupees;const d=await call('/api/admin/membership/payments/'+id+'/review',{method:'POST',body:JSON.stringify(body)});document.getElementById('msg').textContent=d.message||'Updated';await loadPayments()}catch(e){document.getElementById('msg').textContent='त्रुटि: '+e.message}}
</script></body></html>`);
});

// Admin can explicitly override a user's paid category without collecting payment.
app.get("/api/admin/membership/user", requireAdmin, async (req, res, next) => {
  try {
    const phone = String(req.query.phone || "").trim();
    if (!/^\d{10}$/.test(phone))
      return res
        .status(400)
        .json({ error: "10 अंकों का registered mobile number डालें" });
    const found = await pool.query(
      `SELECT id,name,phone FROM users WHERE phone=$1 LIMIT 1`,
      [phone]
    );
    if (!found.rowCount)
      return res
        .status(404)
        .json({ error: "इस mobile number से User नहीं मिला" });
    const u = found.rows[0];
    const override = await pool.query(
      `SELECT status FROM admin_membership_overrides WHERE user_id=$1`,
      [u.id]
    );
    const paid = await hasActiveMembership(u.id);
    return res.json({
      user: {
        ...u,
        membershipStatus: override.rowCount
          ? override.rows[0].status === "paid"
            ? "Admin द्वारा Paid"
            : "Admin द्वारा Unpaid"
          : paid
          ? "Paid"
          : "Unpaid",
      },
    });
  } catch (e) {
    next(e);
  }
});

app.post(
  "/api/admin/users/:id/membership-override",
  requireAdmin,
  async (req, res, next) => {
    const userId = String(req.params.id || "");
    const status = String(req.body.status || "");
    const months = Number(req.body.months);
    const note = String(req.body.note || "").slice(0, 500);
    if (!/^\d+$/.test(userId) || !["paid", "unpaid"].includes(status))
      return res.status(400).json({ error: "User ID या status सही नहीं है" });
    if (status === "paid" && months !== 1)
      return res.status(400).json({ error: "Manual Paid की अवधि केवल 30 दिन है।" });

    const client = await pool.connect();
    let expiresAt = null;
    try {
      await client.query("BEGIN");
      const user = await client.query(
        "SELECT id FROM users WHERE id=$1 FOR UPDATE",
        [userId]
      );
      if (!user.rowCount) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "User नहीं मिला" });
      }

      if (status === "paid") {
        // Every fresh Admin Manual Paid grant is exactly 30 days from this action.
        // Replace older Admin extensions only; verified UPI and referral memberships remain untouched.
        await client.query(
          `UPDATE subscriptions SET status='expired',updated_at=now()
            WHERE user_id=$1 AND lower(trim(provider))='admin_extension'
              AND lower(trim(status))='active'`,
          [userId]
        );
        const subscription = await client.query(
          `INSERT INTO subscriptions(user_id,provider,plan_months,amount_rupees,status,current_period_end)
           VALUES($1,'admin_extension',1,NULL,'active',now() + INTERVAL '30 days')
           RETURNING current_period_end`,
          [userId]
        );
        expiresAt = subscription.rows[0].current_period_end;
        await client.query("DELETE FROM admin_membership_overrides WHERE user_id=$1", [userId]);
      } else {
        // Explicit Admin Unpaid must revoke any still-active Admin-granted subscription.
        await client.query(
          `UPDATE subscriptions SET status='expired',updated_at=now()
            WHERE user_id=$1
              AND lower(trim(provider)) IN ('admin_extension','admin_paid_as_admin')
              AND lower(trim(status))='active'`,
          [userId]
        );
        await client.query(
          `INSERT INTO admin_membership_overrides(user_id,status,note,updated_at)
           VALUES($1,'unpaid',$2,now())
           ON CONFLICT(user_id) DO UPDATE
             SET status='unpaid',note=EXCLUDED.note,updated_at=now()`,
          [userId, note]
        );
      }

      await client.query(
        `INSERT INTO audit_log(action,subject_type,subject_id,details)
         VALUES($1,'user',$2,$3)`,
        [
          "admin_membership_override_" + status,
          String(userId),
          JSON.stringify({ status, months: status === "paid" ? 1 : null, durationDays: status === "paid" ? 30 : null, expiresAt, note, admin: req.admin?.username || "admin-api-key" }),
        ]
      );
      await client.query("COMMIT");

      void sendPushToUserIds(
        [userId],
        status === "paid" ? "Membership सक्रिय" : "Membership स्थिति बदली",
        status === "paid"
          ? "Admin ने आपकी membership 30 दिनों के लिए Paid की है।"
          : "Admin ने आपकी membership Unpaid कर दी है।",
        { type: "membership_status", status, months: status === "paid" ? 1 : "" }
      );
      return res.json({
        ok: true,
        status,
        months: status === "paid" ? 1 : null,
        durationDays: status === "paid" ? 30 : null,
        expiresAt,
        message: status === "paid"
          ? "User को बिना payment 30 दिनों के लिए Paid कर दिया गया।"
          : "User को Paid category से हटाकर Unpaid कर दिया गया।",
      });
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      next(e);
    } finally {
      client.release();
    }
  }
);

// Grant a distinct PAID AS ADMIN membership to one regular user.
// This grants membership access only; it never grants Admin authentication or permissions.
app.post("/api/admin/users/:id/paid-as-admin", requireAdmin, async (req, res, next) => {
  const userId = String(req.params.id || "").trim();
  const note = String(req.body?.note || "PAID AS ADMIN by Admin").slice(0, 500);
  if (!/^\d+$/.test(userId) || Number(userId) < 1) {
    return res.status(400).json({ error: "Invalid user ID" });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [741029324]);
    const user = await client.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [userId]);
    if (!user.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "User नहीं मिला" });
    }
    await client.query(
      `UPDATE subscriptions
          SET status='expired',updated_at=now()
        WHERE user_id=$1 AND lower(trim(provider))='admin_paid_as_admin'
          AND lower(trim(status))='active'`,
      [userId]
    );
    const created = await client.query(
      `INSERT INTO subscriptions(user_id,provider,plan_months,amount_rupees,status,current_period_end)
       VALUES($1,'admin_paid_as_admin',1,NULL,'active',now() + INTERVAL '30 days')
       RETURNING current_period_end`,
      [userId]
    );
    await client.query("DELETE FROM admin_membership_overrides WHERE user_id=$1", [userId]);
    await client.query(
      `INSERT INTO audit_log(action,subject_type,subject_id,details)
       VALUES('admin_paid_as_admin_granted','user',$1,$2)`,
      [String(userId), JSON.stringify({
        status: "PAID AS ADMIN",
        durationDays: 30,
        expiresAt: created.rows[0].current_period_end,
        note,
        admin: req.admin?.username || "admin-api-key",
      })]
    );
    await client.query("COMMIT");
    void sendPushToUserIds(
      [userId],
      "Membership सक्रिय",
      "Admin ने आपकी membership 30 दिनों के लिए सक्रिय की है।",
      { type: "membership_status", status: "paid", membershipLabel: "PAID AS ADMIN" }
    );
    return res.json({
      ok: true,
      status: "paid_admin",
      membershipLabel: "PAID AS ADMIN",
      durationDays: 30,
      expiresAt: created.rows[0].current_period_end,
      message: "User को 30 दिनों के लिए PAID AS ADMIN membership दे दी गई।",
    });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    next(error);
  } finally {
    client.release();
  }
});

// Admin can immediately move every account to Unpaid without deleting user data.
app.post("/api/admin/membership/unpaid-all", requireAdmin, async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [741029321]);
    const cutoff = await client.query("SELECT now() AS reset_at");
    const resetAt = cutoff.rows[0].reset_at;
    const expired = await client.query(
      `UPDATE subscriptions
          SET status='expired',updated_at=now()
        WHERE lower(trim(status))='active'
          AND created_at <= $1
        RETURNING id`,
      [resetAt]
    );
    const removedPaidOverrides = await client.query(
      `DELETE FROM admin_membership_overrides
        WHERE lower(trim(status))='paid'
          AND updated_at <= $1
        RETURNING user_id`,
      [resetAt]
    );
    const eventKey = "admin-unpaid-all-" + Date.now();
    await client.query(
      `INSERT INTO membership_global_reset_events
        (event_key,scheduled_at,executed_at,affected_subscriptions,affected_overrides)
       VALUES($1,$2,$2,$3,$4)`,
      [eventKey,resetAt,expired.rowCount,removedPaidOverrides.rowCount]
    );
    await client.query(
      `INSERT INTO audit_log(action,subject_type,subject_id,details)
       VALUES('global_membership_reset','membership','all-users',$1)`,
      [JSON.stringify({
        eventKey,
        resetAt,
        expiredSubscriptions:expired.rowCount,
        removedPaidOverrides:removedPaidOverrides.rowCount,
        admin:req.admin?.username || "admin-api-key"
      })]
    );
    await client.query("COMMIT");
    return res.json({
      ok:true,
      message:"सभी Users की Membership Unpaid कर दी गई। किसी का account, document या duty delete नहीं हुआ।",
      affectedSubscriptions:expired.rowCount,
      affectedOverrides:removedPaidOverrides.rowCount,
      resetAt
    });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    next(error);
  } finally {
    client.release();
  }
});


// Admin can grant a time-bounded membership to every existing account.
// This is the inverse of UNPAID ALL and never alters users, duties, or documents.
app.post("/api/admin/membership/paid-all", requireAdmin, async (req, res, next) => {
  const months = Number(req.body?.months);
  if (!Number.isInteger(months) || ![1, 3, 6].includes(months)) {
    return res.status(400).json({ error: "PAID ALL के लिए 1, 3 या 6 महीने चुनें।" });
  }
  const note = String(req.body?.note || "Admin PAID ALL").trim().slice(0, 500);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Serialize with UNPAID ALL so simultaneous bulk actions cannot cross over.
    await client.query("SELECT pg_advisory_xact_lock($1)", [741029321]);
    const granted = await client.query(
      `INSERT INTO subscriptions
         (user_id,provider,plan_months,amount_rupees,status,current_period_end)
       SELECT u.id,'admin_extension',$1::integer,NULL,'active',
         GREATEST(
           now(),
           COALESCE((
             SELECT MAX(s.current_period_end)
               FROM subscriptions s
              WHERE s.user_id=u.id
                AND lower(trim(s.status))='active'
                AND s.current_period_end>now()
           ),now())
         ) + ($1::integer * interval '1 month')
       FROM users u`,
      [months]
    );
    const clearedOverrides = await client.query(
      "DELETE FROM admin_membership_overrides RETURNING user_id"
    );
    await client.query(
      `INSERT INTO audit_log(action,subject_type,subject_id,details)
       VALUES('global_membership_paid','membership','all-users',$1)`,
      [JSON.stringify({
        months,
        usersPaid: granted.rowCount,
        overridesCleared: clearedOverrides.rowCount,
        note,
        admin: req.admin?.username || "admin-api-key"
      })]
    );
    await client.query("COMMIT");
    return res.json({
      ok: true,
      months,
      usersPaid: granted.rowCount,
      overridesCleared: clearedOverrides.rowCount,
      message: "सभी " + granted.rowCount + " Users को " + months + " महीने के लिए Paid कर दिया गया। किसी का account, document या duty delete नहीं हुआ।"
    });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    next(error);
  } finally {
    client.release();
  }
});

app.get(
  "/api/admin/membership/payments/pending",
  requireAdmin,
  async (_req, res, next) => {
    try {
      const r = await pool.query(
        `SELECT p.id,p.user_id,u.name AS user_name,u.phone,p.plan_months,p.amount_rupees,p.utr,p.status,p.created_at
       FROM membership_payment_requests p JOIN users u ON u.id=p.user_id
       WHERE p.status='pending' ORDER BY p.created_at ASC LIMIT 200`
      );
      res.json({ payments: r.rows });
    } catch (e) {
      next(e);
    }
  }
);

app.post(
  "/api/admin/membership/payments/:id/review",
  requireAdmin,
  async (req, res, next) => {
    const requestedStatus = String(req.body?.status || req.body?.action || "").trim().toLowerCase();
    const status = requestedStatus === "approve" ? "approved" :
      requestedStatus === "reject" ? "rejected" : requestedStatus;
    let verifiedAmountRupees = null;
    let verificationMethod = null;
    if (
      !/^[0-9]+$/.test(String(req.params.id)) ||
      !["approved", "rejected"].includes(status)
    )
      return res
        .status(400)
        .json({ error: "भुगतान अनुरोध या status सही नहीं है" });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const found = await client.query(
        `SELECT id,user_id,plan_months,amount_rupees,utr FROM membership_payment_requests WHERE id=$1 AND status='pending' FOR UPDATE`,
        [req.params.id]
      );
      if (!found.rowCount) {
        await client.query("ROLLBACK");
        return res
          .status(404)
          .json({ error: "Pending payment request नहीं मिला" });
      }
      const p = found.rows[0];
      if (status === "approved") {
        const livePlanAmount = getMembershipPlanAmount(p.plan_months);
        if (Number(p.amount_rupees) !== Number(livePlanAmount)) {
          const note = "पुरानी कीमत वाला भुगतान अनुरोध नई दर लागू होने के बाद approve नहीं किया जा सकता। User को वर्तमान कीमत पर नया भुगतान करना होगा।";
          await client.query(
            `UPDATE membership_payment_requests
                SET status='rejected',admin_note=$2,reviewed_at=now(),reviewed_by='system_pricing_guard'
              WHERE id=$1`,
            [p.id, note]
          );
          await client.query("COMMIT");
          return res.status(409).json({
            error: "यह भुगतान अनुरोध पुरानी कीमत का है। इसे निरस्त कर दिया गया है; User वर्तमान कीमत पर नया भुगतान कर सकता है।"
          });
        }
        // Backward compatibility: older Admin APKs submit only {status,note}.
        // Pressing the protected Admin "Approve" action is the final manual confirmation
        // that the displayed UTR and the matching plan amount were checked in Kotak.
        // Newer Admin UIs may also send the amount under any supported key below.
        const suppliedVerificationAmount =
          req.body?.verifiedAmountRupees ??
          req.body?.verified_amount_rupees ??
          req.body?.amountRupees ??
          req.body?.amount_rupees;
        verifiedAmountRupees = suppliedVerificationAmount == null
          ? Number(p.amount_rupees)
          : Number(suppliedVerificationAmount);
        verificationMethod = suppliedVerificationAmount == null
          ? "explicit_admin_approve"
          : "admin_entered_amount";
        if (
          suppliedVerificationAmount != null &&
          (!Number.isSafeInteger(verifiedAmountRupees) || verifiedAmountRupees <= 0)
        ) {
          await client.query("ROLLBACK");
          return res.status(400).json({
            error: "Kotak स्टेटमेंट में जमा हुई पूरी रकम सही अंकों में दर्ज करें।"
          });
        }
        if (verifiedAmountRupees !== Number(p.amount_rupees)) {
          await client.query("ROLLBACK");
          return res.status(409).json({
            error: `Kotak में ₹${verifiedAmountRupees} जमा हुए, जबकि इस प्लान के लिए ₹${p.amount_rupees} जरूरी हैं। रकम दोबारा जाँचें; भुगतान अनुरोध Pending रखा गया है।`
          });
        }
        // Record the first genuinely admin-approved UPI membership payment.
        await client.query(
          "UPDATE users SET first_paid_membership_at=COALESCE(first_paid_membership_at,now()) WHERE id=$1",
          [p.user_id]
        );
        // Extends from the later of now or the user's existing verified manual-UPI expiry.
        await client.query(
          `INSERT INTO subscriptions(user_id,provider,provider_payment_id,plan_months,amount_rupees,status,current_period_end)
         VALUES($1,'manual_upi',$2,$3,$4,'active',
           GREATEST(now(), COALESCE((SELECT MAX(current_period_end) FROM subscriptions WHERE user_id=$1 AND provider='manual_upi' AND status='active'), now()))
             + ($3::int * interval '1 month'))`,
          [p.user_id, "UPI:" + p.utr, p.plan_months, p.amount_rupees]
        );
        await client.query("DELETE FROM admin_membership_overrides WHERE user_id=$1", [p.user_id]);
      }
      if (status === "approved")
        await qualifyReferralIfEligible(client, p.user_id);
      await client.query(
        `UPDATE membership_payment_requests SET status=$1,admin_note=$2,reviewed_at=now(),reviewed_by='admin_api' WHERE id=$3`,
        [status, String(req.body.note || "").slice(0, 500), p.id]
      );
      await client.query(
        `INSERT INTO audit_log(action,subject_type,subject_id,details) VALUES($1,'membership_payment_request',$2,$3)`,
        [
          "membership_payment_" + status,
          String(p.id),
          JSON.stringify({
            status,
            amountRupees: p.amount_rupees,
            verifiedAmountRupees,
            verificationMethod,
            planMonths: p.plan_months,
            utr: p.utr,
          }),
        ]
      );
      await client.query("COMMIT");
      return res.json({
        ok: true,
        status,
        message:
          status === "approved"
            ? "भुगतान स्वीकृत और सदस्यता सक्रिय कर दी गई।"
            : "भुगतान अनुरोध अस्वीकार कर दिया गया।",
      });
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      next(e);
    } finally {
      client.release();
    }
  }
);

// GUDIYA TAXI PARTNER ADMIN API ROUTES

app.get("/api/admin/referrals", requireAdmin, async (_req, res, next) => {
  try {
    const [summary, referrers, recent] = await Promise.all([
      pool.query(
        `SELECT COUNT(*)::int AS total_codes FROM users WHERE referral_code IS NOT NULL`
      ),
      pool.query(`SELECT u.id,u.name,u.phone,u.referral_code,
        COUNT(r.id)::int AS total_referred,
        COUNT(r.id) FILTER (WHERE r.referral_qualified_at IS NOT NULL)::int AS successful
        FROM users u LEFT JOIN users r ON r.referred_by_user_id=u.id
        GROUP BY u.id ORDER BY successful DESC,total_referred DESC LIMIT 300`),
      pool.query(`SELECT r.id,r.name,r.phone,r.referral_qualified_at,
        p.name AS referrer_name,p.phone AS referrer_phone
        FROM users r LEFT JOIN users p ON p.id=r.referred_by_user_id
        WHERE r.referred_by_user_id IS NOT NULL
        ORDER BY r.created_at DESC LIMIT 300`),
    ]);
    res.json({
      summary: summary.rows[0],
      referrers: referrers.rows,
      referrals: recent.rows,
    });
  } catch (e) {
    next(e);
  }
});

// Per-user performance report: counts all duties posted in the selected IST window,
// including terminal duties moved to admin_data_archive after the 48-hour retention period.
app.get("/api/admin/user-performance", requireAdmin, async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store, max-age=0");
    const userId = String(req.query.userId || "").trim();
    const q = String(req.query.q || "").trim().slice(0, 80);

    if (!userId) {
      const membershipType = String(req.query.membershipType || "all").trim();
      const allowedMembershipTypes = ["all", "actual_paid", "manual_paid", "paid_admin", "referral_reward", "unpaid"];
      if (!allowedMembershipTypes.includes(membershipType)) {
        return res.status(400).json({ error: "Membership Type सही नहीं है।" });
      }
      if (q.length === 1 || (!q && membershipType === "all")) {
        return res.status(400).json({ error: "नाम / मोबाइल के कम से कम 2 अक्षर लिखें या Membership Type चुनें।" });
      }
      const limit = Math.min(200, Math.max(1, Number.parseInt(req.query.limit, 10) || 100));
      const offset = Math.max(0, Number.parseInt(req.query.offset, 10) || 0);
      const search = await pool.query(
        `WITH categorized_users AS (
           SELECT u.id, u.name, u.phone, u.created_at, u.referral_code,
             CASE
               WHEN lower(trim(o.status::text))='unpaid' THEN 'unpaid'
               WHEN EXISTS (
                 SELECT 1 FROM subscriptions admin_paid_as_admin
                 WHERE admin_paid_as_admin.user_id=u.id
                   AND lower(trim(admin_paid_as_admin.provider))='admin_paid_as_admin'
                   AND lower(trim(admin_paid_as_admin.status))='active'
                   AND admin_paid_as_admin.current_period_end>now()
               ) THEN 'paid_admin'
               WHEN lower(trim(o.status::text))='paid' OR EXISTS (
                 SELECT 1 FROM subscriptions manual_paid
                 WHERE manual_paid.user_id=u.id
                   AND lower(trim(manual_paid.provider))='admin_extension'
                   AND lower(trim(manual_paid.status))='active'
                   AND manual_paid.current_period_end>now()
               ) THEN 'manual_paid'
               WHEN EXISTS (
                 SELECT 1 FROM subscriptions actual_paid
                 WHERE actual_paid.user_id=u.id
                   AND lower(trim(actual_paid.provider))='manual_upi'
                   AND lower(trim(actual_paid.status))='active'
                   AND actual_paid.current_period_end>now()
                   AND actual_paid.provider_payment_id IS NOT NULL
                   AND length(trim(actual_paid.provider_payment_id))>0
               ) THEN 'actual_paid'
               WHEN EXISTS (
                 SELECT 1 FROM subscriptions referral_paid
                 WHERE referral_paid.user_id=u.id
                   AND lower(trim(referral_paid.provider))='referral_reward'
                   AND lower(trim(referral_paid.status))='active'
                   AND referral_paid.current_period_end>now()
               ) THEN 'referral_reward'
               ELSE 'unpaid'
             END AS membership_type
           FROM users u
           LEFT JOIN admin_membership_overrides o ON o.user_id=u.id
         )
         SELECT * FROM categorized_users
         WHERE ($1::text='' OR COALESCE(name,'') ILIKE '%'||$1::text||'%'
             OR COALESCE(phone,'') ILIKE '%'||$1::text||'%'
             OR id::text=$1::text)
           AND ($2::text='all' OR membership_type=$2::text)
         ORDER BY id DESC
         LIMIT $3 OFFSET $4`,
        [q, membershipType, limit + 1, offset]
      );
      const hasMore = search.rows.length > limit;
      const users = hasMore ? search.rows.slice(0, limit) : search.rows;
      return res.json({
        users,
        pagination: { limit, offset, nextOffset: offset + users.length, hasMore },
        filters: { q, membershipType },
      });
    }

    if (!/^\d+$/.test(userId)) {
      return res.status(400).json({ error: "User ID सही नहीं है।" });
    }

    const from = String(req.query.from || "").trim();
    const to = String(req.query.to || "").trim();
    const validDate = (value) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
      const parsed = new Date(value + "T00:00:00.000Z");
      return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
    };
    if (!validDate(from) || !validDate(to)) {
      return res.status(400).json({ error: "From और To में सही तारीख़ दर्ज करें।" });
    }
    if (from > to) {
      return res.status(400).json({ error: "From तारीख़, To तारीख़ से पहले या समान होनी चाहिए।" });
    }

    const userResult = await pool.query(
      `SELECT u.id, u.name, u.phone, u.created_at, u.referral_code, u.role_mode,
         CASE
           WHEN lower(trim(o.status::text))='unpaid' THEN 'unpaid'
           WHEN EXISTS (
             SELECT 1 FROM subscriptions admin_paid_as_admin
             WHERE admin_paid_as_admin.user_id=u.id
               AND lower(trim(admin_paid_as_admin.provider))='admin_paid_as_admin'
               AND lower(trim(admin_paid_as_admin.status))='active'
               AND admin_paid_as_admin.current_period_end>now()
           ) THEN 'paid_admin'
           WHEN lower(trim(o.status::text))='paid' OR EXISTS (
             SELECT 1 FROM subscriptions manual_paid
             WHERE manual_paid.user_id=u.id
               AND lower(trim(manual_paid.provider))='admin_extension'
               AND lower(trim(manual_paid.status))='active'
               AND manual_paid.current_period_end>now()
           ) THEN 'manual_paid'
           WHEN EXISTS (
             SELECT 1 FROM subscriptions actual_paid
             WHERE actual_paid.user_id=u.id
               AND lower(trim(actual_paid.provider))='manual_upi'
               AND lower(trim(actual_paid.status))='active'
               AND actual_paid.current_period_end>now()
               AND actual_paid.provider_payment_id IS NOT NULL
               AND length(trim(actual_paid.provider_payment_id))>0
           ) THEN 'actual_paid'
           WHEN EXISTS (
             SELECT 1 FROM subscriptions referral_paid
             WHERE referral_paid.user_id=u.id
               AND lower(trim(referral_paid.provider))='referral_reward'
               AND lower(trim(referral_paid.status))='active'
               AND referral_paid.current_period_end>now()
           ) THEN 'referral_reward'
           ELSE 'unpaid'
         END AS membership_type
       FROM users u LEFT JOIN admin_membership_overrides o ON o.user_id=u.id
       WHERE u.id=$1 LIMIT 1`,
      [userId]
    );
    if (!userResult.rowCount) {
      return res.status(404).json({ error: "इस User ID का अकाउंट नहीं मिला।" });
    }

    const [dutySummary, dutyRows, referralSummary, referralRows] = await Promise.all([
      pool.query(
        `WITH relevant_duties AS (
           SELECT CASE WHEN d.status='expired' THEN 'booked' ELSE d.status END AS status, d.source_type
           FROM duties d
           WHERE d.user_id=$1
             AND d.created_at >= ($2::date::timestamp AT TIME ZONE 'Asia/Kolkata')
             AND d.created_at < (($3::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')
           UNION ALL
           SELECT CASE WHEN a.record_data->>'status'='expired' THEN 'booked' ELSE a.record_data->>'status' END AS status,
                  a.record_data->>'source_type' AS source_type
           FROM admin_data_archive a
           WHERE a.source_table='duties'
             AND a.record_data->>'user_id'=$1::text
             AND a.record_data->>'created_at' IS NOT NULL
             AND (a.record_data->>'created_at')::timestamptz >= ($2::date::timestamp AT TIME ZONE 'Asia/Kolkata')
             AND (a.record_data->>'created_at')::timestamptz < (($3::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')
             AND NOT EXISTS (
               SELECT 1 FROM duties live
               WHERE live.id::text=a.source_record_id
             )
         )
         SELECT COUNT(*)::int AS total_duties,
                COUNT(*) FILTER (WHERE status='open')::int AS open_duties,
                COUNT(*) FILTER (WHERE status='accepted')::int AS accepted_duties,
                COUNT(*) FILTER (WHERE status='booked')::int AS booked_duties,
                COUNT(*) FILTER (WHERE status='completed')::int AS completed_duties,
                COUNT(*) FILTER (WHERE status='cancelled')::int AS cancelled_duties,
                COUNT(*) FILTER (WHERE source_type='whatsapp')::int AS whatsapp_duties
         FROM relevant_duties`,
        [userId, from, to]
      ),
      pool.query(
        `WITH relevant_duties AS (
           SELECT d.id::text AS duty_id, d.pickup_city, d.drop_city, d.vehicle_type,
                  d.role_posted_as, d.duty_date::text AS duty_date, d.duty_time::text AS duty_time, CASE WHEN d.status='expired' THEN 'booked' ELSE d.status END AS status, d.source_type,
                  d.created_at, false AS archived
           FROM duties d
           WHERE d.user_id=$1
             AND d.created_at >= ($2::date::timestamp AT TIME ZONE 'Asia/Kolkata')
             AND d.created_at < (($3::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')
           UNION ALL
           SELECT a.source_record_id AS duty_id,
                  a.record_data->>'pickup_city' AS pickup_city,
                  a.record_data->>'drop_city' AS drop_city,
                  a.record_data->>'vehicle_type' AS vehicle_type,
                  a.record_data->>'role_posted_as' AS role_posted_as,
                  a.record_data->>'duty_date' AS duty_date,
                  a.record_data->>'duty_time' AS duty_time,
                  CASE WHEN a.record_data->>'status'='expired' THEN 'booked' ELSE a.record_data->>'status' END AS status,
                  a.record_data->>'source_type' AS source_type,
                  (a.record_data->>'created_at')::timestamptz AS created_at,
                  true AS archived
           FROM admin_data_archive a
           WHERE a.source_table='duties'
             AND a.record_data->>'user_id'=$1::text
             AND a.record_data->>'created_at' IS NOT NULL
             AND (a.record_data->>'created_at')::timestamptz >= ($2::date::timestamp AT TIME ZONE 'Asia/Kolkata')
             AND (a.record_data->>'created_at')::timestamptz < (($3::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')
             AND NOT EXISTS (
               SELECT 1 FROM duties live
               WHERE live.id::text=a.source_record_id
             )
         )
         SELECT * FROM relevant_duties
         ORDER BY created_at DESC, duty_id DESC
         LIMIT 1000`,
        [userId, from, to]
      ),
      pool.query(
        `SELECT COUNT(*)::int AS total_referrals,
                COUNT(*) FILTER (WHERE referral_qualified_at IS NOT NULL)::int AS successful_referrals,
                COUNT(*) FILTER (WHERE referral_qualified_at IS NULL)::int AS pending_referrals
         FROM users
         WHERE referred_by_user_id=$1
           AND created_at >= ($2::date::timestamp AT TIME ZONE 'Asia/Kolkata')
           AND created_at < (($3::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')`,
        [userId, from, to]
      ),
      pool.query(
        `SELECT id, name, phone, created_at, referral_qualified_at
         FROM users
         WHERE referred_by_user_id=$1
           AND created_at >= ($2::date::timestamp AT TIME ZONE 'Asia/Kolkata')
           AND created_at < (($3::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')
         ORDER BY created_at DESC, id DESC
         LIMIT 1000`,
        [userId, from, to]
      ),
    ]);

    return res.json({
      user: userResult.rows[0],
      period: { from, to, timezone: "Asia/Kolkata" },
      duties: {
        summary: dutySummary.rows[0] || {},
        rows: dutyRows.rows,
        rows_limited: Number(dutySummary.rows[0]?.total_duties || 0) > dutyRows.rows.length,
      },
      referrals: {
        summary: referralSummary.rows[0] || {},
        rows: referralRows.rows,
        rows_limited: Number(referralSummary.rows[0]?.total_referrals || 0) > referralRows.rows.length,
      },
    });
  } catch (e) {
    next(e);
  }
});

app.get("/api/admin/dashboard", requireAdmin, async (_req, res, next) => {
  try {
    res.set("Cache-Control", "no-store, max-age=0");
    await ensureExpiredDutiesBooked();
    const [
      users,
      active,
      documents,
      duties,
      payments,
      paid,
      userPeriods,
      dutyPeriods,
      paymentPeriods,
    ] = await Promise.all([
      pool.query(`SELECT COUNT(*)::int AS total FROM users`),
      pool.query(
        `SELECT COUNT(DISTINCT user_id)::int AS total FROM device_sessions WHERE revoked_at IS NULL AND last_seen_at > now()-interval '30 days'`
      ),
      pool.query(
        `SELECT COUNT(*)::int AS total FROM driver_documents WHERE status='pending'`
      ),
      pool.query(`SELECT COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE status='open')::int AS open,
        COUNT(*) FILTER (WHERE status='accepted')::int AS accepted,
        COUNT(*) FILTER (WHERE status IN ('booked','expired'))::int AS booked,
        COUNT(*) FILTER (WHERE status='completed')::int AS completed,
        COUNT(*) FILTER (WHERE status='cancelled')::int AS cancelled FROM duties`),
      pool.query(
        `SELECT COUNT(*)::int AS total FROM membership_payment_requests WHERE status='pending'`
      ),
      pool.query(`SELECT COUNT(*)::int AS total FROM users u LEFT JOIN admin_membership_overrides o ON o.user_id=u.id
        WHERE COALESCE(o.status,CASE WHEN EXISTS(SELECT 1 FROM subscriptions s WHERE s.user_id=u.id
          AND s.status='active' AND s.current_period_end>now()
          AND (s.provider='referral_reward' OR s.provider='admin_extension' OR s.provider='admin_paid_as_admin' OR (s.provider='manual_upi' AND s.provider_payment_id IS NOT NULL)))
          THEN 'paid' ELSE 'unpaid' END)='paid'`),
      pool.query(`SELECT COUNT(*) FILTER(WHERE created_at>=((date_trunc('day',now() AT TIME ZONE 'Asia/Kolkata')) AT TIME ZONE 'Asia/Kolkata'))::int AS today,
        COUNT(*) FILTER(WHERE created_at>=now()-interval '7 days')::int AS last7days,
        COUNT(*) FILTER(WHERE created_at>=now()-interval '30 days')::int AS last30days FROM users`),
      pool.query(`SELECT COUNT(*) FILTER(
          WHERE created_at >= ((date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata')) AT TIME ZONE 'Asia/Kolkata')
            AND created_at < ((date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') + INTERVAL '1 day') AT TIME ZONE 'Asia/Kolkata')
        )::int AS today,
        COUNT(*) FILTER(WHERE created_at>=now()-interval '7 days')::int AS last7days,
        COUNT(*) FILTER(WHERE created_at>=now()-interval '30 days')::int AS last30days FROM duties`),
      pool.query(`SELECT COUNT(*) FILTER(WHERE created_at>=((date_trunc('day',now() AT TIME ZONE 'Asia/Kolkata')) AT TIME ZONE 'Asia/Kolkata'))::int AS today,
        COUNT(*) FILTER(WHERE created_at>=now()-interval '7 days')::int AS last7days,
        COUNT(*) FILTER(WHERE created_at>=now()-interval '30 days')::int AS last30days FROM membership_payment_requests`),
    ]);
    const totalUsers = Number(users.rows[0].total || 0),
      paidUsers = Number(paid.rows[0].total || 0);
    res.json({
      users: {
        total: totalUsers,
        paid: paidUsers,
        unpaid: Math.max(0, totalUsers - paidUsers),
        active: Number(active.rows[0].total || 0),
        registrations: userPeriods.rows[0],
      },
      documents: { pending: Number(documents.rows[0].total || 0) },
      duties: { ...duties.rows[0], created: dutyPeriods.rows[0] },
      payments: {
        pending: Number(payments.rows[0].total || 0),
        requests: paymentPeriods.rows[0],
      },
    });
  } catch (e) {
    next(e);
  }
});

app.get("/api/admin/users", requireAdmin, async (req, res, next) => {
  try {
    const q = String(req.query.q || "")
      .trim()
      .slice(0, 100);
    const requestedMembership = String(req.query.membership || "all");
    const membership = ["all", "paid", "unpaid", "manually_paid", "paid_admin"].includes(
      requestedMembership
    )
      ? requestedMembership
      : "all";
    const activity = ["all", "active", "inactive"].includes(
      String(req.query.activity || "all")
    )
      ? String(req.query.activity || "all")
      : "all";
    const role = ["all", "driver", "vendor", "both"].includes(
      String(req.query.role || "all")
    )
      ? String(req.query.role || "all")
      : "all";
    const verification = [
      "all",
      "pending",
      "approved",
      "rejected",
      "not_submitted",
    ].includes(String(req.query.verification || "all"))
      ? String(req.query.verification || "all")
      : "all";
    const result = await pool.query(
      `
      SELECT u.id,u.name,u.phone,u.role_mode,u.driver_verification,u.vendor_verification,u.created_at,
        CASE
          WHEN o.status IS NOT NULL THEN o.status
          WHEN EXISTS (
            SELECT 1
            FROM subscriptions manual_membership
            WHERE manual_membership.user_id=u.id
              AND lower(trim(manual_membership.status))='active'
              AND manual_membership.current_period_end>now()
              AND manual_membership.provider='admin_extension'
          ) THEN 'paid'
          ELSE NULL
        END AS admin_override_status,
        CASE WHEN o.status IS NOT NULL THEN o.status
          WHEN EXISTS(SELECT 1 FROM subscriptions s WHERE s.user_id=u.id AND s.status='active'
            AND s.current_period_end>now() AND (s.provider='referral_reward' OR s.provider='admin_extension' OR s.provider='admin_paid_as_admin' OR (s.provider='manual_upi' AND s.provider_payment_id IS NOT NULL))) THEN 'paid' ELSE 'unpaid' END AS membership_status,
        CASE
          WHEN lower(trim(o.status::text))='unpaid' THEN 'UNPAID'
          WHEN EXISTS(
            SELECT 1 FROM subscriptions admin_paid_as_admin
            WHERE admin_paid_as_admin.user_id=u.id
              AND lower(trim(admin_paid_as_admin.provider))='admin_paid_as_admin'
              AND lower(trim(admin_paid_as_admin.status))='active'
              AND admin_paid_as_admin.current_period_end>now()
          ) THEN 'PAID AS ADMIN'
          WHEN lower(trim(o.status::text))='paid' OR EXISTS(
            SELECT 1 FROM subscriptions admin_paid
            WHERE admin_paid.user_id=u.id
              AND lower(trim(admin_paid.provider))='admin_extension'
              AND lower(trim(admin_paid.status))='active'
              AND admin_paid.current_period_end>now()
          ) THEN 'MANUAL PAID'
          WHEN EXISTS(
            SELECT 1 FROM subscriptions verified_paid
            WHERE verified_paid.user_id=u.id
              AND lower(trim(verified_paid.provider))='manual_upi'
              AND lower(trim(verified_paid.status))='active'
              AND verified_paid.current_period_end>now()
              AND verified_paid.provider_payment_id IS NOT NULL
              AND length(trim(verified_paid.provider_payment_id))>0
          ) THEN 'PAID'
          WHEN EXISTS(
            SELECT 1 FROM subscriptions referral_paid
            WHERE referral_paid.user_id=u.id
              AND lower(trim(referral_paid.provider))='referral_reward'
              AND lower(trim(referral_paid.status))='active'
              AND referral_paid.current_period_end>now()
          ) THEN 'REFERRAL REWARD'
          ELSE 'UNPAID'
        END AS membership_label,
        CASE
          WHEN lower(trim(o.status::text))='unpaid' THEN 'unpaid'
          WHEN EXISTS(
            SELECT 1 FROM subscriptions admin_paid_as_admin
            WHERE admin_paid_as_admin.user_id=u.id
              AND lower(trim(admin_paid_as_admin.provider))='admin_paid_as_admin'
              AND lower(trim(admin_paid_as_admin.status))='active'
              AND admin_paid_as_admin.current_period_end>now()
          ) THEN 'paid_admin'
          WHEN lower(trim(o.status::text))='paid' OR EXISTS(
            SELECT 1 FROM subscriptions admin_paid
            WHERE admin_paid.user_id=u.id
              AND lower(trim(admin_paid.provider))='admin_extension'
              AND lower(trim(admin_paid.status))='active'
              AND admin_paid.current_period_end>now()
          ) THEN 'manually_paid'
          WHEN EXISTS(
            SELECT 1 FROM subscriptions verified_paid
            WHERE verified_paid.user_id=u.id
              AND lower(trim(verified_paid.provider))='manual_upi'
              AND lower(trim(verified_paid.status))='active'
              AND verified_paid.current_period_end>now()
              AND verified_paid.provider_payment_id IS NOT NULL
              AND length(trim(verified_paid.provider_payment_id))>0
          ) OR EXISTS(
            SELECT 1 FROM subscriptions referral_paid
            WHERE referral_paid.user_id=u.id
              AND lower(trim(referral_paid.provider))='referral_reward'
              AND lower(trim(referral_paid.status))='active'
              AND referral_paid.current_period_end>now()
          ) THEN 'paid'
          ELSE 'unpaid'
        END AS membership_category,
        CASE WHEN EXISTS(SELECT 1 FROM device_sessions ds WHERE ds.user_id=u.id AND ds.revoked_at IS NULL
          AND ds.last_seen_at>now()-interval '30 days') THEN 'active' ELSE 'inactive' END AS login_status
      FROM users u LEFT JOIN admin_membership_overrides o ON o.user_id=u.id
      WHERE ($1::text='' OR u.name::text ILIKE '%'||$1::text||'%' OR u.phone::text ILIKE '%'||$1::text||'%' OR u.id::text=$1::text)
        AND ($2::text='all' OR u.role_mode::text=$2::text)
        AND (
          $3::text='all'
          OR (
            CASE
              WHEN lower(trim(o.status::text))='unpaid' THEN 'unpaid'
              WHEN EXISTS(
                SELECT 1 FROM subscriptions admin_paid_as_admin_filter
                WHERE admin_paid_as_admin_filter.user_id=u.id
                  AND lower(trim(admin_paid_as_admin_filter.provider))='admin_paid_as_admin'
                  AND lower(trim(admin_paid_as_admin_filter.status))='active'
                  AND admin_paid_as_admin_filter.current_period_end>now()
              ) THEN 'paid_admin'
              WHEN lower(trim(o.status::text))='paid' THEN 'manually_paid'
              WHEN EXISTS(
                SELECT 1 FROM subscriptions m
                WHERE m.user_id=u.id
                  AND lower(trim(m.provider))='admin_extension'
                  AND lower(trim(m.status))='active'
                  AND m.current_period_end>now()
              ) THEN 'manually_paid'
              WHEN EXISTS(
                SELECT 1 FROM subscriptions p
                WHERE p.user_id=u.id
                  AND lower(trim(p.status))='active'
                  AND p.current_period_end>now()
                  AND (p.provider='referral_reward'
                    OR (p.provider='manual_upi' AND p.provider_payment_id IS NOT NULL
                      AND length(trim(p.provider_payment_id))>0))
              ) THEN 'paid'
              ELSE 'unpaid'
            END
          )::text=$3::text
        )
        AND ($4::text='all' OR (CASE WHEN EXISTS(SELECT 1 FROM device_sessions ds WHERE ds.user_id=u.id
          AND ds.revoked_at IS NULL AND ds.last_seen_at>now()-interval '30 days') THEN 'active' ELSE 'inactive' END)::text=$4::text)
        AND ($5::text='all' OR u.driver_verification::text=$5::text OR u.vendor_verification::text=$5::text)
      ORDER BY u.id DESC LIMIT 500`,
      [q, role, membership, activity, verification]
    );
    res.json({
      users: result.rows,
      filters: { q, membership, activity, role, verification },
    });
  } catch (e) {
    next(e);
  }
});

// Admin-only password reset. Keep this consistent with /api/auth/password/login:
// passwords are stored as bcrypt hashes and old device sessions are revoked.
app.post(
  "/api/admin/users/:id/reset-password",
  requireAdmin,
  async (req, res, next) => {
    try {
      const id = String(req.params.id || "").trim();
      const temporaryPassword =
        typeof req.body?.temporaryPassword === "string"
          ? req.body.temporaryPassword
          : "";

      if (!/^\d+$/.test(id) || Number(id) < 1) {
        return res.status(400).json({ error: "Invalid user ID" });
      }
      if (
        temporaryPassword.length < 8 ||
        temporaryPassword.length > 72 ||
        Buffer.byteLength(temporaryPassword, "utf8") > 72
      ) {
        return res.status(400).json({
          error:
            "Temporary password must be 8–72 characters and no more than 72 UTF-8 bytes",
        });
      }

      // Match the registration/login implementation: bcrypt with cost factor 12.
      const passwordHash = await bcrypt.hash(temporaryPassword, 12);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const found = await client.query(
          "SELECT id, phone FROM users WHERE id=$1 FOR UPDATE",
          [id]
        );
        if (!found.rowCount) {
          await client.query("ROLLBACK");
          return res.status(404).json({ error: "User not found" });
        }

        await client.query(
          "UPDATE users SET password_hash=$1, updated_at=now() WHERE id=$2",
          [passwordHash, id]
        );
        await client.query(
          "UPDATE device_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL",
          [id]
        );
        await client.query("DELETE FROM push_tokens WHERE user_id=$1", [id]);
        await client.query(
          "INSERT INTO audit_log(action,subject_type,subject_id,details) VALUES($1,$2,$3,$4)",
          [
            "admin_password_reset",
            "user",
            String(id),
            JSON.stringify({
              phone: found.rows[0].phone,
              admin: req.admin?.username || "admin-api-key",
            }),
          ]
        );
        await client.query("COMMIT");
        res.set("Cache-Control", "no-store");
        return res.json({
          ok: true,
          message:
            "Password reset successfully. Please log in with the temporary password.",
        });
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    } catch (e) {
      next(e);
    }
  }
);

app.delete("/api/admin/users/:id", requireAdmin, async (req, res, next) => {
  const id = String(req.params.id || "").trim();

  if (!/^\d+$/.test(id) || Number(id) < 1) {
    return res.status(400).json({ error: "Invalid user ID" });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const found = await client.query(
      "SELECT id, name, phone FROM users WHERE id=$1 FOR UPDATE",
      [id]
    );

    if (!found.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "User not found" });
    }

    const user = found.rows[0];

    await client.query(
      "INSERT INTO audit_log(action,subject_type,subject_id,details) VALUES($1,$2,$3,$4)",
      [
        "admin_user_deleted",
        "user",
        String(user.id),
        JSON.stringify({
          name: user.name,
          phone: user.phone,
          admin: req.admin?.username || "admin-api-key",
        }),
      ]
    );

    await client.query("DELETE FROM users WHERE id=$1", [id]);
    await client.query("COMMIT");

    res.set("Cache-Control", "no-store");
    return res.json({ ok: true, deletedUser: user });
  } catch (e) {
    try {
      await client.query("ROLLBACK");
    } catch (_) {}

    if (e.code === "23503") {
      return res.status(409).json({
        error:
          "User-related data has a foreign-key dependency that is not configured for cascade deletion.",
      });
    }

    next(e);
  } finally {
    client.release();
  }
});

app.get("/api/admin/users/:id", requireAdmin, async (req, res, next) => {
  try {
    if (!/^\d+$/.test(String(req.params.id))) {
      return res.status(400).json({ error: "Invalid user ID" });
    }

    const found = await pool.query(
      `
      SELECT u.id, u.name, u.phone, u.role_mode,
        u.driver_verification, u.vendor_verification, u.created_at,
        CASE
          WHEN o.status IS NOT NULL THEN o.status
          WHEN EXISTS (
            SELECT 1 FROM subscriptions manual_membership
            WHERE manual_membership.user_id=u.id
              AND lower(trim(manual_membership.status))='active'
              AND manual_membership.current_period_end>now()
              AND manual_membership.provider='admin_extension'
          ) THEN 'paid'
          ELSE NULL
        END AS admin_override_status,
        COALESCE(o.status, CASE WHEN EXISTS (
          SELECT 1 FROM subscriptions s
          WHERE s.user_id=u.id
            AND s.status='active' AND s.current_period_end > now()
            AND (s.provider='referral_reward' OR s.provider='admin_extension' OR s.provider='admin_paid_as_admin' OR (s.provider='manual_upi' AND s.provider_payment_id IS NOT NULL))
        ) THEN 'paid' ELSE 'unpaid' END) AS membership_status,
        CASE WHEN EXISTS(
          SELECT 1 FROM device_sessions ds WHERE ds.user_id=u.id
            AND ds.revoked_at IS NULL AND ds.last_seen_at>now()-interval '30 days'
        ) THEN 'active' ELSE 'inactive' END AS activity_status
      FROM users u
      LEFT JOIN admin_membership_overrides o ON o.user_id=u.id
      WHERE u.id=$1
    `,
      [req.params.id]
    );

    if (!found.rowCount) {
      return res.status(404).json({ error: "User not found" });
    }

    const [docs, duties, sessions] = await Promise.all([
      pool.query(
        `
        SELECT id, document_type, status, created_at, reviewed_at
        FROM driver_documents
        WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50
      `,
        [req.params.id]
      ),
      pool.query(
        `
        SELECT id, pickup_city, drop_city, vehicle_type,
          duty_date, duty_time, status, created_at
        FROM duties
        WHERE user_id=$1 OR accepted_by_user_id=$1
        ORDER BY created_at DESC LIMIT 50
      `,
        [req.params.id]
      ),
      pool.query(
        `
        SELECT created_at, last_seen_at, revoked_at
        FROM device_sessions
        WHERE user_id=$1 ORDER BY last_seen_at DESC LIMIT 20
      `,
        [req.params.id]
      ),
    ]);

    res.json({
      user: found.rows[0],
      documents: docs.rows,
      duties: duties.rows,
      sessions: sessions.rows,
    });
  } catch (e) {
    next(e);
  }
});

app.get("/api/admin/documents", requireAdmin, async (req, res, next) => {
  try {
    const status = String(req.query.status || "all");
    const type = String(req.query.type || "all");

    const result = await pool.query(
      `
      SELECT d.id, d.user_id, d.document_type, d.status,
        d.created_at, d.reviewed_at,
        u.name AS user_name, u.phone, u.role_mode
      FROM driver_documents d
      JOIN users u ON u.id=d.user_id
      WHERE ($1='all' OR lower(trim(d.status))=lower(trim($1)))
        AND ($2='all' OR lower(trim(d.document_type))=lower(trim($2)))
      ORDER BY d.created_at DESC
      LIMIT 500
    `,
      [status, type]
    );

    res.json({ documents: result.rows });
  } catch (e) {
    next(e);
  }
});

// Admin document content and review endpoints used by the Admin Android app.
app.get(
  "/api/admin/documents/:id/content",
  requireAdmin,
  async (req, res, next) => {
    try {
      const id = String(req.params.id || "");
      if (!/^\d+$/.test(id))
        return res.status(400).json({ error: "Invalid document ID" });
      const result = await pool.query(
        "SELECT encrypted_payload FROM driver_documents WHERE id=$1",
        [id]
      );
      if (!result.rowCount || !result.rows[0].encrypted_payload) {
        return res.status(404).json({ error: "Encrypted document not found" });
      }
      const decoded = JSON.parse(
        decryptDocument(result.rows[0].encrypted_payload).toString("utf8")
      );
      if (!decoded.dataBase64) {
        return res.status(404).json({ error: "Document file data not found" });
      }
      const bytes = Buffer.from(decoded.dataBase64, "base64");
      if (!bytes.length)
        return res.status(404).json({ error: "Document file is empty" });
      const filename = String(decoded.filename || "document").replace(
        /[\\r\\n"\\\\]/g, "_" ); res.set("Content-Type", decoded.mime || "application/octet-stream"); res.set("Content-Disposition", `inline; filename="${filename}"`); res.set("Cache-Control", "no-store"); return res.send(bytes); } catch (e) { next(e); } } ); app.post( "/api/admin/documents/:id/review", requireAdmin, async (req, res, next) => { const id = String(req.params.id || ""); const status = String(req.body?.status || "") .toLowerCase() .trim(); if (!/^\d+$/.test(id)) return res.status(400).json({ error: "Invalid document ID" }); if (!["approved", "rejected"].includes(status)) { return res .status(400) .json({ error: "status must be approved or rejected" }); } const client = await pool.connect(); try { await client.query("BEGIN"); const updated = await client.query( `UPDATE driver_documents SET status=$1, reviewer_note=$2, reviewed_at=now() WHERE id=$3 AND lower(trim(status))='pending' RETURNING user_id, document_type`, [status, String(req.body?.note || "").slice(0, 500), id] ); if (!updated.rowCount) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Pending document not found" }); } const { user_id: userId, document_type: documentType } = updated.rows[0]; const category = String(documentType).startsWith("vendor_") ? "vendor" : "driver"; const requiredTypes = category === "vendor" ? ["vendor_aadhaar"] : ["aadhaar", "driving_licence", "vehicle_rc"]; const counts = await client.query( `SELECT count(*) FILTER (WHERE lower(trim(status))='pending')::int AS pending, count(*) FILTER (WHERE lower(trim(status))='rejected')::int AS rejected, count(*) FILTER (WHERE lower(trim(status))='approved')::int AS approved FROM driver_documents WHERE user_id=$1 AND document_type = ANY($2::text[])`, [userId, requiredTypes] ); const c = counts.rows[0]; let verification = "pending"; if (Number(c.rejected) > 0) verification = "rejected"; else if ( Number(c.pending) === 0 && Number(c.approved) >= (category === "vendor" ? 1 : 3) ) { verification = "approved"; } const verificationColumn = category === "vendor" ? "vendor_verification" : "driver_verification"; await client.query( `UPDATE users SET ${verificationColumn}=$1, updated_at=now() WHERE id=$2`, [verification, userId] ); await client.query( `INSERT INTO audit_log(action,subject_type,subject_id,details) VALUES($1,$2,$3,$4)`, [ category + "_document_review", "driver_document", id, JSON.stringify({ status, verification }), ] ); await client.query("COMMIT"); void sendPushToUserIds( [userId], status === "approved" ? "दस्तावेज़ स्वीकृत हुए" : "दस्तावेज़ में सुधार आवश्यक", status === "approved" ? "आपके दस्तावेज़ स्वीकृत कर दिए गए हैं।" : "आपके दस्तावेज़ अस्वीकृत हुए हैं। कृपया ऐप में स्थिति देखें।", { type: "document_status", status, category } ); return res.json({ ok: true, category, verification }); } catch (e) { await client.query("ROLLBACK").catch(() => {}); next(e); } finally { client.release(); } } ); app.get("/api/admin/duties", requireAdmin, async (req, res, next) => {
  try {
    await ensureExpiredDutiesBooked();
    // Admin duty lists must always show the latest status, including auto-booked entries.
    res.set("Cache-Control", "no-store, max-age=0");
    const q = String(req.query.q || "").trim().slice(0, 100);
    const requestedStatus = String(req.query.status || "all");
    const status = ["all", "open", "accepted", "booked", "completed", "cancelled"].includes(requestedStatus)
      ? requestedStatus : "all";
    const requestedRole = String(req.query.role || "all");
    const role = ["all", "driver", "vendor"].includes(requestedRole) ? requestedRole : "all";
    const result = await pool.query(
      `
      SELECT d.id, d.user_id, d.pickup_city, d.drop_city, d.vehicle_type,
        d.role_posted_as, d.duty_date, d.duty_time, d.distance_km,
        d.payout_paise, CASE WHEN d.status='expired' THEN 'booked' ELSE d.status END AS status, d.created_at, d.source_type,
        d.source_group, d.source_poster_name, d.source_poster_phone,
        d.auto_booked_at,
        CASE WHEN d.source_type='whatsapp'
          THEN COALESCE(NULLIF(BTRIM(d.source_poster_name), ''), u.name)
          ELSE u.name END AS poster_name,
        CASE WHEN d.source_type='whatsapp'
          THEN COALESCE(NULLIF(BTRIM(d.source_poster_phone), ''), u.phone)
          ELSE u.phone END AS poster_phone,
        a.name AS accepted_by_name, a.phone AS accepted_by_phone
      FROM duties d
      JOIN users u ON u.id=d.user_id
      LEFT JOIN users a ON a.id=d.accepted_by_user_id
      WHERE ($1='' OR d.pickup_city ILIKE '%' || $1 || '%'
        OR d.drop_city ILIKE '%' || $1 || '%'
        OR u.phone ILIKE '%' || $1 || '%'
        OR u.name ILIKE '%' || $1 || '%'
        OR COALESCE(d.source_poster_name, '') ILIKE '%' || $1 || '%'
        OR COALESCE(d.source_poster_phone, '') ILIKE '%' || $1 || '%'
        OR d.id::text=$1)
        AND ($2='all' OR ($2='booked' AND d.status IN ('booked','expired')) OR d.status=$2)
        AND ($3='all' OR d.role_posted_as=$3)
      ORDER BY d.created_at DESC, d.id DESC
      LIMIT 500
      `,
      [q, status, role]
    );
    res.json({ duties: result.rows.map((d) => ({ ...d, status: d.status === "expired" ? "booked" : d.status })) });
  } catch (e) {
    next(e);
  }
});
// Admin membership extension, audit trail, security view, in-app notifications and CSV exports.
app.post( "/api/admin/users/:id/membership-extend", requireAdmin, async (req, res, next) => { const userId = String(req.params.id || ""), months = Number(req.body.months), note = String(req.body.note || "").slice(0, 500); if (!/^\d+$/.test(userId) || ![1, 3, 6, 12].includes(months)) return res .status(400) .json({ error: "User ID या अवधि सही नहीं है (1, 3, 6, 12 महीने)।" }); const client = await pool.connect(); try { await client.query("BEGIN"); const user = await client.query( "SELECT id FROM users WHERE id=$1 FOR UPDATE", [userId] ); if (!user.rowCount) { await client.query("ROLLBACK"); return res.status(404).json({ error: "User नहीं मिला" }); } const sub = await client.query( `INSERT INTO subscriptions(user_id,provider,plan_months,amount_rupees,status,current_period_end) VALUES($1,'admin_extension',$2,NULL,'active',GREATEST(now(),COALESCE((SELECT MAX(current_period_end) FROM subscriptions WHERE user_id=$1 AND status='active' AND current_period_end>now()),now()))+($2::integer * interval '1 month')) RETURNING id,current_period_end`, [userId, months] ); await client.query( "DELETE FROM admin_membership_overrides WHERE user_id=$1", [userId] ); await client.query( `INSERT INTO audit_log(action,subject_type,subject_id,details) VALUES('admin_membership_extended','user',$1,$2)`, [ userId, JSON.stringify({ months, note, admin: req.admin?.username || "admin-api-key", }), ] ); await client.query("COMMIT"); void sendPushToUserIds( [userId], "Membership बढ़ाई गई", `आपकी सदस्यता ${months} महीने बढ़ा दी गई है।`, { type: "membership_extended", months } ); res.json({ ok: true, months, expiresAt: sub.rows[0].current_period_end, message: "Membership अवधि बढ़ा दी गई।", }); } catch (e) { await client.query("ROLLBACK").catch(() => {}); next(e); } finally { client.release(); } } ); app.get("/api/admin/activity", requireAdmin, async (req, res, next) => { try { const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100)); const r = await pool.query( "SELECT id,action,subject_type,subject_id,details,created_at FROM audit_log ORDER BY created_at DESC LIMIT $1", [limit] ); res.json({ activities: r.rows, events: r.rows }); } catch (e) { next(e); } }); app.get("/api/admin/security", requireAdmin, async (_req, res, next) => { try { const [sessions, events] = await Promise.all([ pool.query(`SELECT ds.id,ds.user_id,u.name,u.phone,ds.device_id,ds.created_at,ds.last_seen_at,ds.revoked_at FROM device_sessions ds JOIN users u ON u.id=ds.user_id ORDER BY ds.last_seen_at DESC LIMIT 300`), pool.query(`SELECT id,action,subject_id,details,created_at FROM audit_log WHERE action IN ('admin_login','admin_password_reset','admin_membership_override_paid','admin_membership_override_unpaid') ORDER BY created_at DESC LIMIT 200`), ]); res.json({ sessions: sessions.rows, adminEvents: events.rows }); } catch (e) { next(e); } }); // Compatibility endpoints used by the Admin App's 8-feature update.
// All routes remain protected by requireAdmin and only read existing production tables.
app.get("/api/admin/analytics", requireAdmin, async (_req, res, next) => { try { const periods = await pool.query(` SELECT period, (SELECT COUNT(*)::int FROM users u WHERE u.created_at >= CASE WHEN p.period='today' THEN ((date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata')) AT TIME ZONE 'Asia/Kolkata') ELSE now() - p.period_window END) AS registrations, (SELECT COUNT(*)::int FROM duties d WHERE d.created_at >= CASE WHEN p.period='today' THEN ((date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata')) AT TIME ZONE 'Asia/Kolkata') ELSE now() - p.period_window END) AS duties_posted, (SELECT COUNT(*)::int FROM duties d WHERE d.created_at >= CASE WHEN p.period='today' THEN ((date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata')) AT TIME ZONE 'Asia/Kolkata') ELSE now() - p.period_window END AND d.status IN ('booked','expired','accepted','completed')) AS duties_booked, (SELECT COUNT(*)::int FROM membership_payment_requests m WHERE m.created_at >= CASE WHEN p.period='today' THEN ((date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata')) AT TIME ZONE 'Asia/Kolkata') ELSE now() - p.period_window END AND m.status = 'approved') AS payments_approved, (SELECT COUNT(*)::int FROM membership_payment_requests m WHERE m.created_at >= CASE WHEN p.period='today' THEN ((date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata')) AT TIME ZONE 'Asia/Kolkata') ELSE now() - p.period_window END AND m.status = 'pending') AS payments_pending FROM (VALUES ('today', interval '1 day'), ('7_days', interval '7 days'), ('30_days', interval '30 days')) p(period, period_window) `); const summary = await pool.query(` SELECT (SELECT COUNT(*)::int FROM driver_documents WHERE status='pending') AS pending_verifications, (SELECT COUNT(*)::int FROM membership_payment_requests WHERE status='pending') AS pending_payments, (SELECT COUNT(*)::int FROM duties WHERE status='open') AS open_duties, (SELECT COUNT(*)::int FROM users WHERE created_at >= ((date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata')) AT TIME ZONE 'Asia/Kolkata')) AS new_users_today `); res.json({ periods: periods.rows, summary: summary.rows[0] || {} }); } catch (e) { next(e); } }); app.get( "/api/admin/security/sessions", requireAdmin, async (_req, res, next) => { try { const r = await pool.query(` SELECT ds.user_id, u.name, u.phone, ds.device_id, ds.created_at, ds.last_seen_at, ds.revoked_at FROM device_sessions ds JOIN users u ON u.id=ds.user_id ORDER BY ds.last_seen_at DESC NULLS LAST LIMIT 300 `); res.json({ sessions: r.rows }); } catch (e) { next(e); } } ); app.get("/api/admin/backup/export", requireAdmin, async (_req, res, next) => { try { // Export only tables that exist; no schema mutation and no destructive operations.
const candidates = [ "users", "duties", "subscriptions", "membership_payment_requests", "membership_upi_payments", "driver_documents", "device_sessions", "audit_log", "referral_reward_events", "admin_membership_overrides", "admin_notifications", "push_tokens", ]; const data = { createdAt: new Date().toISOString(), type: "logical-json-export", warning: "Sensitive data export. Store securely. This is not a managed PostgreSQL backup.", tables: {}, }; for (const table of candidates) { const exists = await pool.query("SELECT to_regclass($1) AS name", [ `public.${table}`, ]); if (!exists.rows[0]?.name) continue; const result = await pool.query(`SELECT * FROM ${table} ORDER BY 1`); data.tables[table] = result.rows; } const day = new Date().toISOString().slice(0, 10); res.set( "Content-Disposition", `attachment; filename="gudiya-admin-backup-${day}.json"` ); res.set("Cache-Control", "no-store"); res.type("application/json").send(JSON.stringify(data)); } catch (e) { next(e); } }); app.get("/api/admin/notifications", requireAdmin, async (_req, res, next) => { try { const r = await pool.query( "SELECT id,title,body,kind,is_read,created_at FROM admin_notifications ORDER BY created_at DESC LIMIT 100" ); res.json({ notifications: r.rows }); } catch (e) { next(e); } }); app.post("/api/admin/notifications", requireAdmin, async (req, res, next) => { try { const title = String(req.body.title || "") .trim() .slice(0, 120), body = String(req.body.body || "") .trim() .slice(0, 1000), kind = String(req.body.kind || "info").slice(0, 40); if (!title || !body) return res.status(400).json({ error: "Title और message जरूरी हैं" }); const r = await pool.query( "INSERT INTO admin_notifications(title,body,kind) VALUES($1,$2,$3) RETURNING id,title,body,kind,is_read,created_at", [title, body, kind] ); await pool.query( "INSERT INTO audit_log(action,subject_type,subject_id,details) VALUES('admin_notification_created','admin',$1,$2)", [req.admin?.username || "admin-api-key", JSON.stringify({ title, kind })] ); res.status(201).json({ notification: r.rows[0] }); } catch (e) { next(e); } }); app.post( "/api/admin/notifications/:id/read", requireAdmin, async (req, res, next) => { try { const r = await pool.query( "UPDATE admin_notifications SET is_read=true WHERE id=$1 RETURNING id,is_read", [req.params.id] ); if (!r.rowCount) return res.status(404).json({ error: "Notification नहीं मिली" }); res.json({ ok: true, notification: r.rows[0] }); } catch (e) { next(e); } } ); function csvCell(value) { const text = String(value == null ? "" : value); // Prevent spreadsheet formula injection while preserving ordinary values.
const safe = /^[\s]*[=+@-]/.test(text) ? "'" + text : text; return '"' + safe.replace(/"/g, '""') + '"'; }
function sendCsv(res, filename, headers, rows) {
  const lines = [
    headers.map(csvCell).join(","),
    ...rows.map((row) => row.map(csvCell).join(",")),
  ];
  res.set("Content-Type", "text/csv; charset=utf-8");
  res.set("Content-Disposition", `attachment; filename="${filename}"`);
  res.set("Cache-Control", "no-store");
  res.send("\uFEFF" + lines.join("\r\n"));
}
app.get(
  "/api/admin/export/users.csv",
  requireAdmin,
  async (_req, res, next) => {
    try {
      const r = await pool.query(
        ` SELECT u.id, u.name, u.phone, u.role_mode, u.driver_verification, u.vendor_verification, u.created_at, COALESCE(o.status, CASE WHEN EXISTS ( SELECT 1 FROM subscriptions s WHERE s.user_id=u.id AND s.status='active' AND s.current_period_end > now() AND (s.provider IN ('referral_reward','admin_extension','admin_paid_as_admin') OR (s.provider='manual_upi' AND s.provider_payment_id IS NOT NULL)) ) THEN 'paid' ELSE 'unpaid' END) AS membership_status FROM users u LEFT JOIN admin_membership_overrides o ON o.user_id=u.id ORDER BY u.created_at DESC LIMIT 10000 `
      );
      sendCsv(
        res,
        "gudiya-users.csv",
        [
          "ID",
          "Name",
          "Phone",
          "Role",
          "Driver Verification",
          "Vendor Verification",
          "Joined",
          "Membership",
        ],
        r.rows.map((x) => [
          x.id,
          x.name,
          x.phone,
          x.role_mode,
          x.driver_verification,
          x.vendor_verification,
          x.created_at,
          x.membership_status,
        ])
      );
    } catch (e) {
      next(e);
    }
  }
);
app.get(
  "/api/admin/export/duties.csv",
  requireAdmin,
  async (_req, res, next) => {
    try {
      const r = await pool.query(
        ` SELECT d.id, d.pickup_city, d.drop_city, d.vehicle_type, d.trip_type, d.duty_date, d.duty_time, d.status, d.payout_paise, u.name, u.phone, d.created_at FROM duties d JOIN users u ON u.id=d.user_id ORDER BY d.created_at DESC LIMIT 10000 `
      );
      sendCsv(
        res,
        "gudiya-duties.csv",
        [
          "Duty ID",
          "Pickup",
          "Drop",
          "Vehicle",
          "Trip",
          "Date",
          "Time",
          "Status",
          "Payout Rupees",
          "Posted By",
          "Phone",
          "Created",
        ],
        r.rows.map((x) => [
          x.id,
          x.pickup_city,
          x.drop_city,
          x.vehicle_type,
          x.trip_type,
          x.duty_date,
          x.duty_time,
          x.status,
          x.payout_paise == null ? "" : Number(x.payout_paise) / 100,
          x.name,
          x.phone,
          x.created_at,
        ])
      );
    } catch (e) {
      next(e);
    }
  }
);
app.get(
  "/api/admin/export/activity.csv",
  requireAdmin,
  async (_req, res, next) => {
    try {
      const r = await pool.query(
        ` SELECT action, subject_type, subject_id, details, created_at FROM audit_log ORDER BY created_at DESC LIMIT 10000 `
      );
      sendCsv(
        res,
        "gudiya-admin-activity.csv",
        ["Action", "Subject Type", "Subject ID", "Details", "Created"],
        r.rows.map((x) => [
          x.action,
          x.subject_type,
          x.subject_id,
          typeof x.details === "string" ? x.details : JSON.stringify(x.details),
          x.created_at,
        ])
      );
    } catch (e) {
      next(e);
    }
  }
); /* END GUDIYA TAXI PARTNER ADMIN API ROUTES */ // Admin endpoints: protect with a separate high-entropy key configured only on the server. app.get( "/api/admin/documents/pending", requireAdmin, async (_req, res, next) => { try { const r = await pool.query(` SELECT id, user_id, document_type, status, created_at FROM driver_documents WHERE status='pending' ORDER BY created_at ASC LIMIT 200 `); res.json({ documents: r.rows }); } catch (e) { next(e); } } ); app.get( "/api/admin/documents/:id/content", requireAdmin, async (req, res, next) => { try { if (!/^\d+$/.test(String(req.params.id || ""))) { return res.status(400).json({ error: "Invalid document ID" }); } const r = await pool.query( "SELECT document_type, encrypted_payload FROM driver_documents WHERE id=$1", [req.params.id] ); if (!r.rowCount || !r.rows[0].encrypted_payload) { return res.status(404).json({ error: "Encrypted document not found" }); } const doc = JSON.parse( decryptDocument(r.rows[0].encrypted_payload).toString("utf8") ); const bytes = Buffer.from(doc.dataBase64, "base64"); const safeFilename = String(doc.filename || "document").replace( /[\\r\\n"\\\\]/g, "_" ); res.set("Content-Type", doc.mime || "application/octet-stream"); res.set("Content-Disposition", `attachment; filename="${safeFilename}"`); res.set("Cache-Control", "no-store"); res.send(bytes); } catch (e) { next(e); } } ); app.post( "/api/admin/documents/:id/review", requireAdmin, async (req, res, next) => { try { const status = String(req.body.status || ""); if (!["approved", "rejected"].includes(status)) return res .status(400) .json({ error: "status must be approved or rejected" }); const client = await pool.connect(); try { await client.query("BEGIN"); const doc = await client.query( `UPDATE driver_documents SET status=$1,reviewer_note=$2,reviewed_at=now() WHERE id=$3 AND lower(trim(status))='pending' RETURNING user_id`, [status, String(req.body.note || "").slice(0, 500), req.params.id] ); if (!doc.rowCount) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Pending document not found" }); } const docType = await client.query( "SELECT document_type FROM driver_documents WHERE id=$1", [req.params.id] ); const category = docType.rows[0]?.document_type?.startsWith("vendor_") ? "vendor" : "driver"; const types = category === "vendor" ? ["vendor_aadhaar"] : ["aadhaar", "driving_licence", "vehicle_rc"]; const pending = await client.query( `SELECT count(*)::int AS n FROM driver_documents WHERE user_id=$1 AND document_type = ANY($2::text[]) AND lower(trim(status))='pending'`, [doc.rows[0].user_id, types] ); const rejected = await client.query( `SELECT count(*)::int AS n FROM driver_documents WHERE user_id=$1 AND document_type = ANY($2::text[]) AND lower(trim(status))='rejected'`, [doc.rows[0].user_id, types] ); const approved = await client.query( `SELECT count(*)::int AS n FROM driver_documents WHERE user_id=$1 AND document_type = ANY($2::text[]) AND lower(trim(status))='approved'`, [doc.rows[0].user_id, types] ); let verify = "pending"; if (Number(rejected.rows[0].n) > 0) verify = "rejected"; else if ( Number(pending.rows[0].n) === 0 && Number(approved.rows[0].n) >= (category === "vendor" ? 1 : 3) ) verify = "approved"; const column = category === "vendor" ? "vendor_verification" : "driver_verification"; await client.query( `UPDATE users SET ${column}=$1,updated_at=now() WHERE id=$2`, [verify, doc.rows[0].user_id] ); await qualifyReferralIfEligible(client, doc.rows[0].user_id); await client.query( "INSERT INTO audit_log(action,subject_type,subject_id,details) VALUES($1,$2,$3,$4)", [ category + "_document_review", "driver_document", String(req.params.id), JSON.stringify({ status, verify }), ] ); await client.query("COMMIT"); void sendPushToUserIds( [doc.rows[0].user_id], status === "approved" ? "दस्तावेज़ स्वीकृत हुए" : "दस्तावेज़ में सुधार आवश्यक", status === "approved" ? "आपके दस्तावेज़ स्वीकृत कर दिए गए हैं।" : "आपके दस्तावेज़ अस्वीकृत हुए हैं। कृपया ऐप में स्थिति देखें।", { type: "document_status", status, category } ); res.json({ ok: true, category, verification: verify }); } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); } } catch (e) { next(e); } } ); // Admin moderation and Featured Duty controls.
app.get("/api/admin/duty-reports",requireAdmin,async(req,res,next)=>{try{const status=["pending","reviewed","dismissed","actioned"].includes(String(req.query.status||""))?String(req.query.status):"pending";const r=await pool.query(`SELECT r.id,r.duty_id,r.reason,r.details,r.status,r.created_at,u.name AS reporter_name,u.phone AS reporter_phone,d.pickup_city,d.drop_city,d.user_id AS poster_user_id FROM duty_reports r JOIN users u ON u.id=r.reporter_user_id JOIN duties d ON d.id=r.duty_id WHERE r.status=$1 ORDER BY r.created_at DESC LIMIT 300`,[status]);res.json({reports:r.rows});}catch(e){next(e);}});
app.post("/api/admin/duty-reports/:id/review",requireAdmin,async(req,res,next)=>{try{if(!/^\d+$/.test(String(req.params.id)))return res.status(400).json({error:"Invalid report ID"});const status=String(req.body.status||"");if(!["reviewed","dismissed","actioned"].includes(status))return res.status(400).json({error:"Invalid report status"});const r=await pool.query("UPDATE duty_reports SET status=$1,admin_note=$2,reviewed_at=now(),reviewed_by=$3 WHERE id=$4 RETURNING id,status",[status,String(req.body.note||"").slice(0,1000),req.admin?.username||"admin",req.params.id]);if(!r.rowCount)return res.status(404).json({error:"Report not found"});res.json({ok:true,report:r.rows[0]});}catch(e){next(e);}});
app.post("/api/admin/duties/:id/featured",requireAdmin,async(req,res,next)=>{try{if(!/^\d+$/.test(String(req.params.id)))return res.status(400).json({error:"Invalid duty ID"});const r=await pool.query("UPDATE duties SET is_featured=$1 WHERE id=$2 RETURNING id,is_featured",[req.body.featured===true,req.params.id]);if(!r.rowCount)return res.status(404).json({error:"Duty not found"});broadcastDutyUpdate();res.json({ok:true,duty:r.rows[0]});}catch(e){next(e);}});

app.use((err, req, res, _next) => {
  const status = Number(err.status) || 500;
  // Keep SQL diagnostics in Render logs without exposing query values to the client.
  console.error("API request failed:", JSON.stringify({
    method: req.method,
    path: req.path,
    status,
    code: err.code || null,
    message: err.message || "Unknown error",
    detail: err.detail || null,
    hint: err.hint || null,
    position: err.position || null,
    routine: err.routine || null
  }));
  res.status(status).json({ error: status < 500 ? err.message : "Server error" });
});

// Bootstrap the complete schema before accepting requests.
// Serialize startup migrations across overlapping Render instances to prevent DDL deadlocks.
const schemaCandidates = [ path.join(__dirname, "schema.sql"), path.join(__dirname, "..", "schema.sql"), path.join(process.cwd(), "schema.sql"), path.join(process.cwd(), "src", "schema.sql"), ]; const schemaPath = schemaCandidates.find((candidate) => fs.existsSync(candidate) ); if (!schemaPath) { throw new Error( "schema.sql not found. Checked: " + schemaCandidates.join(", ") + ". Ensure schema.sql is committed to the deployed repository root." ); } async function initializeDatabase() { const client = await pool.connect(); let transactionOpen = false; try { await client.query("BEGIN"); transactionOpen = true;
      // All app instances use the same transaction-scoped lock key.
      // A second instance waits here instead of running ALTER/CREATE concurrently.
      await client.query("SELECT pg_advisory_xact_lock($1)", [741029316]); console.log("Loading database schema from:", schemaPath); const schemaSql = fs.readFileSync(schemaPath, "utf8"); await client.query(schemaSql); await client.query("ALTER TABLE subscriptions ALTER COLUMN amount_rupees DROP NOT NULL"); await client.query( "ALTER TABLE duties ADD COLUMN IF NOT EXISTS trip_type TEXT NOT NULL DEFAULT 'one_way'" );
      // Set only by the expiry scheduler; applies equally to WhatsApp-imported and manual duties.
      await client.query("ALTER TABLE duties ADD COLUMN IF NOT EXISTS auto_booked_at TIMESTAMPTZ");
      await client.query("ALTER TABLE duties ADD COLUMN IF NOT EXISTS source_identity_key TEXT");
      await client.query("CREATE UNIQUE INDEX IF NOT EXISTS duties_source_identity_key_unique ON duties(source_identity_key) WHERE source_identity_key IS NOT NULL");

      // Repair older WhatsApp rows that were imported while the identity-key
      // normalizer was malformed. The unique index protects every new insert.
      const whatsappRowsMissingIdentity = await client.query(
        "SELECT id,pickup_city,drop_city,vehicle_type,trip_type,duty_date::text AS duty_date,duty_time::text AS duty_time,source_poster_phone " +
        "FROM duties WHERE lower(COALESCE(source_type,''))='whatsapp' AND source_identity_key IS NULL ORDER BY created_at,id"
      );
      let whatsappIdentityBackfilled = 0;
      for (const row of whatsappRowsMissingIdentity.rows) {
        const identityKey = createWhatsAppDutyIdentityKey({
          pickupCity: row.pickup_city,
          dropCity: row.drop_city,
          vehicleType: row.vehicle_type,
          tripType: row.trip_type,
          dutyDate: row.duty_date == null ? "" : String(row.duty_date).slice(0, 10),
          dutyTime: row.duty_time == null ? "" : String(row.duty_time),
        }, row.source_poster_phone);
        if (!identityKey) continue;
        const collision = await client.query(
          "SELECT id FROM duties WHERE source_identity_key=$1 AND id<>$2 LIMIT 1",
          [identityKey, row.id]
        );
        if (collision.rowCount) {
          console.warn("WhatsApp identity backfill found a duplicate candidate; preserving both rows for review:", row.id, collision.rows[0].id);
          continue;
        }
        const updated = await client.query(
          "UPDATE duties SET source_identity_key=$1 WHERE id=$2 AND source_identity_key IS NULL",
          [identityKey, row.id]
        );
        whatsappIdentityBackfilled += updated.rowCount;
      }
      if (whatsappIdentityBackfilled) {
        console.log("Backfilled WhatsApp duplicate-protection keys:", whatsappIdentityBackfilled);
      }

      await client.query("ALTER TABLE duties DROP CONSTRAINT IF EXISTS duties_status_check");
      await client.query("UPDATE duties SET status='booked', auto_booked_at=COALESCE(auto_booked_at,now()) WHERE status='expired'");
      await client.query("ALTER TABLE duties ADD CONSTRAINT duties_status_check CHECK (status IN ('open','accepted','booked','completed','cancelled'))");
      await client.query("CREATE INDEX IF NOT EXISTS duties_auto_booked_cleanup_idx ON duties(auto_booked_at, id) WHERE auto_booked_at IS NOT NULL");
      await client.query("CREATE INDEX IF NOT EXISTS duties_missing_schedule_expiry_idx ON duties(created_at,id) WHERE status IN ('open','accepted') AND (duty_date IS NULL OR duty_time IS NULL)"); await client.query( "ALTER TABLE duties DROP CONSTRAINT IF EXISTS duties_trip_type_check" ); await client.query( "ALTER TABLE duties ADD CONSTRAINT duties_trip_type_check CHECK (trip_type IN ('one_way','round_trip','local_booking'))" ); await client.query( "ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT" ); await client.query( "ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_code TEXT" ); await client.query( "ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by_user_id BIGINT REFERENCES users(id) ON DELETE SET NULL" ); await client.query( "ALTER TABLE users ADD COLUMN IF NOT EXISTS first_paid_membership_at TIMESTAMPTZ" ); await client.query( "ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_qualified_at TIMESTAMPTZ" ); await client.query(` UPDATE users SET referral_code='GTP' || upper(substr(md5(id::text || random()::text),1,10)) WHERE referral_code IS NULL `); await client.query( "CREATE UNIQUE INDEX IF NOT EXISTS users_referral_code_unique ON users(referral_code)" ); await client.query(` CREATE TABLE IF NOT EXISTS referral_reward_events ( id BIGSERIAL PRIMARY KEY, referrer_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, milestone INTEGER NOT NULL CHECK (milestone IN (15,50)), months_awarded INTEGER NOT NULL CHECK (months_awarded IN (1,2)), subscription_id BIGINT REFERENCES subscriptions(id) ON DELETE SET NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE(referrer_user_id,milestone) ) `); await client.query( "ALTER TABLE users ADD COLUMN IF NOT EXISTS vendor_verification TEXT NOT NULL DEFAULT 'not_submitted'" ); await client.query( "ALTER TABLE driver_documents ADD COLUMN IF NOT EXISTS encrypted_payload TEXT" ); await client.query( "ALTER TABLE driver_documents DROP CONSTRAINT IF EXISTS driver_documents_document_type_check" ); await client.query( "ALTER TABLE driver_documents ADD CONSTRAINT driver_documents_document_type_check CHECK (document_type IN ('aadhaar','vendor_aadhaar','driving_licence','vehicle_rc','vendor_gst','vendor_pan'))" ); await client.query(` CREATE TABLE IF NOT EXISTS membership_payment_requests ( id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, plan_months INTEGER NOT NULL CHECK (plan_months IN (1,3,6)), amount_rupees INTEGER NOT NULL CHECK (amount_rupees IN (51,101,151,301,551)), utr VARCHAR(40) NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')), admin_note TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), reviewed_at TIMESTAMPTZ, reviewed_by TEXT ) `); await client.query("ALTER TABLE membership_payment_requests DROP CONSTRAINT IF EXISTS membership_payment_requests_amount_rupees_check"); await client.query("ALTER TABLE membership_payment_requests ADD CONSTRAINT membership_payment_requests_amount_rupees_check CHECK (amount_rupees IN (51,101,151,301,551))"); await client.query("ALTER TABLE membership_upi_payments DROP CONSTRAINT IF EXISTS membership_upi_payments_amount_rupees_check"); await client.query("ALTER TABLE membership_upi_payments ADD CONSTRAINT membership_upi_payments_amount_rupees_check CHECK (amount_rupees IN (51,101,151,301,551))"); await client.query(` CREATE TABLE IF NOT EXISTS admin_membership_overrides ( user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, status TEXT NOT NULL CHECK (status IN ('paid','unpaid')), note TEXT NOT NULL DEFAULT '', updated_at TIMESTAMPTZ NOT NULL DEFAULT now() ) `); await client.query("CREATE TABLE IF NOT EXISTS admin_notifications (id BIGSERIAL PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'info', is_read BOOLEAN NOT NULL DEFAULT false, created_at TIMESTAMPTZ NOT NULL DEFAULT now())");
      await client.query(`CREATE TABLE IF NOT EXISTS membership_global_reset_events (
        event_key TEXT PRIMARY KEY,
        scheduled_at TIMESTAMPTZ NOT NULL,
        executed_at TIMESTAMPTZ,
        affected_subscriptions INTEGER NOT NULL DEFAULT 0,
        affected_overrides INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      // Cap existing Admin Manual Paid grants at 30 days from their original grant date.
      await client.query(`UPDATE subscriptions
        SET current_period_end=LEAST(current_period_end,created_at + INTERVAL '30 days'),updated_at=now()
        WHERE lower(trim(provider)) IN ('admin_extension','admin_paid_as_admin') AND lower(trim(status))='active'
          AND current_period_end > created_at + INTERVAL '30 days'`);
      // Manual UNPAID ALL replaces the old timed reset. Cancel any pending legacy schedule.
      await client.query("DELETE FROM membership_global_reset_events WHERE event_key='all-users-unpaid-2026-11-30-2345-ist' AND executed_at IS NULL");
      await client.query("COMMIT"); transactionOpen = false; databaseReady = true; console.log("Database schema initialized successfully. databaseReady=true"); } catch (error) { if (transactionOpen) { try { await client.query("ROLLBACK"); } catch (_) {} } throw error; } finally { client.release(); } } 
let dutyAutoBookingTimer = null;
let dutyMaintenanceTimer = null;
let whatsappPendingRetryStarted = false;
let whatsappPendingRetryTimer = null;
let whatsappPendingRetryPromise = null;
let whatsappPendingRetryCursor = "0";

async function expireAdminManualMemberships() {
  if (!databaseReady) return 0;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [741029322]);
    const expired = await client.query(
      `UPDATE subscriptions
          SET status='expired',updated_at=now()
        WHERE lower(trim(provider)) IN ('admin_extension','admin_paid_as_admin')
          AND lower(trim(status))='active'
          AND current_period_end IS NOT NULL
          AND current_period_end <= now()
        RETURNING id,user_id`
    );
    if (expired.rowCount > 0) {
      const affectedUsers = new Set(expired.rows.map(row => String(row.user_id))).size;
      await client.query(
        `INSERT INTO audit_log(action,subject_type,subject_id,details)
         VALUES('admin_manual_membership_auto_expired','membership','admin-extension',$1)`,
        [JSON.stringify({ subscriptionsExpired: expired.rowCount, usersAffected: affectedUsers, durationDays: 30 })]
      );
    }
    await client.query("COMMIT");
    if (expired.rowCount > 0) console.log("Automatically expired Admin Manual Paid memberships:", expired.rowCount);
    return expired.rowCount;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// Run one global reset for Admin Manual Paid memberships every 30 days.
// Verified UPI payments and referral rewards are deliberately excluded.
async function resetManualPaidMembershipsEvery30Days() {
  if (!databaseReady) return 0;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Serialize all application instances so the same 30-day reset runs only once.
    await client.query("SELECT pg_advisory_xact_lock($1)", [741029323]);
    const schedule = await client.query(
      `SELECT now() AS checked_at,
              MAX(scheduled_at) AS last_reset_at
         FROM membership_global_reset_events
        WHERE event_key LIKE 'manual-paid-global-reset-%'
          AND executed_at IS NOT NULL`
    );
    const checkedAt = schedule.rows[0].checked_at;
    const lastResetAt = schedule.rows[0].last_reset_at;
    const intervalMs = 30 * 24 * 60 * 60 * 1000;
    if (lastResetAt && new Date(checkedAt).getTime() - new Date(lastResetAt).getTime() < intervalMs) {
      await client.query("COMMIT");
      return 0;
    }

    // Expire only Admin Manual Paid grants. Never touch verified UPI or referral memberships.
    const expired = await client.query(
      `UPDATE subscriptions
          SET status='expired', updated_at=$1
        WHERE lower(trim(provider)) IN ('admin_extension','admin_paid_as_admin')
          AND lower(trim(status))='active'
          AND created_at <= $1
        RETURNING user_id`,
      [checkedAt]
    );
    const removedOverrides = await client.query(
      `DELETE FROM admin_membership_overrides
        WHERE lower(trim(status))='paid'
          AND updated_at <= $1
        RETURNING user_id`,
      [checkedAt]
    );

    const eventKey = "manual-paid-global-reset-" +
      new Date(checkedAt).toISOString().replace(/[^0-9TZ]/g, "");
    await client.query(
      `INSERT INTO membership_global_reset_events
        (event_key, scheduled_at, executed_at, affected_subscriptions, affected_overrides)
       VALUES ($1, $2, $2, $3, $4)`,
      [eventKey, checkedAt, expired.rowCount, removedOverrides.rowCount]
    );
    const affectedUsers = new Set([
      ...expired.rows.map((row) => String(row.user_id)),
      ...removedOverrides.rows.map((row) => String(row.user_id)),
    ]);
    await client.query(
      `INSERT INTO audit_log(action, subject_type, subject_id, details, created_at)
       VALUES ('manual_paid_global_reset', 'membership', 'admin-manual-paid-users', $1, $2)`,
      [JSON.stringify({
        eventKey,
        resetAt: checkedAt,
        cycleDays: 30,
        affectedSubscriptions: expired.rowCount,
        affectedOverrides: removedOverrides.rowCount,
        affectedUsers: affectedUsers.size,
        excludedProviders: ["manual_upi", "referral_reward"],
      }), checkedAt]
    );
    await client.query("COMMIT");
    if (expired.rowCount || removedOverrides.rowCount) {
      console.log(
        "Completed 30-day global Admin Manual Paid reset:",
        JSON.stringify({
          affectedUsers: affectedUsers.size,
          affectedSubscriptions: expired.rowCount,
          affectedOverrides: removedOverrides.rowCount,
          nextResetAt: new Date(new Date(checkedAt).getTime() + intervalMs).toISOString(),
        })
      );
    }
    return affectedUsers.size;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function autoBookExpiredDuties() {
  if (!databaseReady) return 0;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // One transaction-scoped lock prevents concurrent Render processes from duplicating the work.
    await client.query("SELECT pg_advisory_xact_lock($1)", [741029319]);
    const result = await client.query(
      "UPDATE duties SET status='booked', " +
      "auto_booked_at=COALESCE(auto_booked_at,now()) " +
      "WHERE status='expired' OR (status IN ('open','accepted') AND (" +
      "(duty_date IS NOT NULL AND duty_time IS NOT NULL " +
      "AND ((duty_date + duty_time) AT TIME ZONE 'Asia/Kolkata') <= (now() - INTERVAL '30 minutes')) " +
      "OR ((duty_date IS NULL OR duty_time IS NULL) " +
      "AND created_at <= now() - INTERVAL '1 hour'))) " +
      "RETURNING id, source_type, duty_date, status"
    );
    await client.query("COMMIT");
    if (result.rowCount > 0) {
      console.log("Overdue duties automatically moved to Booked:", result.rowCount);
      broadcastDutyUpdate();
    }
    return result.rowCount;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// Remove terminal duties only after their scheduled date/time has passed by at least 48 hours.
// Missing date/time uses the existing 1-hour auto-book rule, then the same 48-hour My Duty retention.
let lastTerminalDutyCleanupAt = 0;
let terminalDutyCleanupPromise = null;
async function cleanupOldTerminalDutiesIfDue() {
  if (!databaseReady) return 0;
  if (terminalDutyCleanupPromise) return terminalDutyCleanupPromise;
  // Housekeeping runs on a 6-hour maintenance cycle, not a keep-awake minute timer.
  if (Date.now() - lastTerminalDutyCleanupAt < 6 * 60 * 60 * 1000) return 0;

  terminalDutyCleanupPromise = (async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Prevent concurrent Render instances from running the cleanup together.
      await client.query("SELECT pg_advisory_xact_lock($1)", [741029320]);
      const result = await client.query(`
        WITH old_duties AS (
          SELECT d.*
          FROM duties d
          WHERE d.status IN ('booked','cancelled','completed')
            AND (
              (d.duty_date IS NOT NULL AND d.duty_time IS NOT NULL
               AND ((d.duty_date + d.duty_time) AT TIME ZONE 'Asia/Kolkata') <= now() - INTERVAL '48 hours')
              OR
              ((d.duty_date IS NULL OR d.duty_time IS NULL)
               AND COALESCE(d.auto_booked_at, d.created_at + INTERVAL '1 hour') <= now() - INTERVAL '48 hours')
            )
          ORDER BY d.created_at, d.id
          LIMIT 1000
          FOR UPDATE SKIP LOCKED
        ),
        archived_duty_events AS (
          INSERT INTO admin_data_archive(source_table, source_record_id, archive_reason, record_data)
          SELECT 'duty_events', child.id::text, 'cascade-with-terminal-duty-retention-48h', to_jsonb(child)
          FROM duty_events child JOIN old_duties parent ON parent.id=child.duty_id
          ON CONFLICT (source_table, source_record_id, archive_reason)
          DO UPDATE SET record_data=EXCLUDED.record_data, archived_at=now()
          RETURNING source_record_id
        ),
        archived_duty_reports AS (
          INSERT INTO admin_data_archive(source_table, source_record_id, archive_reason, record_data)
          SELECT 'duty_reports', child.id::text, 'cascade-with-terminal-duty-retention-48h', to_jsonb(child)
          FROM duty_reports child JOIN old_duties parent ON parent.id=child.duty_id
          ON CONFLICT (source_table, source_record_id, archive_reason)
          DO UPDATE SET record_data=EXCLUDED.record_data, archived_at=now()
          RETURNING source_record_id
        ),
        archived_member_ratings AS (
          INSERT INTO admin_data_archive(source_table, source_record_id, archive_reason, record_data)
          SELECT 'member_ratings', child.id::text, 'cascade-with-terminal-duty-retention-48h', to_jsonb(child)
          FROM member_ratings child JOIN old_duties parent ON parent.id=child.duty_id
          ON CONFLICT (source_table, source_record_id, archive_reason)
          DO UPDATE SET record_data=EXCLUDED.record_data, archived_at=now()
          RETURNING source_record_id
        ),
        archived_user_favorites AS (
          INSERT INTO admin_data_archive(source_table, source_record_id, archive_reason, record_data)
          SELECT 'user_favorite_duties',
                 child.user_id::text || ':' || child.duty_id::text,
                 'cascade-with-terminal-duty-retention-48h',
                 to_jsonb(child)
          FROM user_favorite_duties child JOIN old_duties parent ON parent.id=child.duty_id
          ON CONFLICT (source_table, source_record_id, archive_reason)
          DO UPDATE SET record_data=EXCLUDED.record_data, archived_at=now()
          RETURNING source_record_id
        ),
        archived_whatsapp_inbox_links AS (
          INSERT INTO admin_data_archive(source_table, source_record_id, archive_reason, record_data)
          SELECT 'admin_whatsapp_duty_inbox', child.id::text, 'duty-link-cleared-on-terminal-duty-retention-48h', to_jsonb(child)
          FROM admin_whatsapp_duty_inbox child JOIN old_duties parent ON parent.id=child.duty_id
          ON CONFLICT (source_table, source_record_id, archive_reason)
          DO UPDATE SET record_data=EXCLUDED.record_data, archived_at=now()
          RETURNING source_record_id
        ),
        archived_duplicate_alerts AS (
          INSERT INTO admin_data_archive(source_table, source_record_id, archive_reason, record_data)
          SELECT 'duplicate_duty_alerts', child.id::text, 'duty-link-cleared-on-terminal-duty-retention-48h', to_jsonb(child)
          FROM duplicate_duty_alerts child JOIN old_duties parent ON parent.id=child.matched_duty_id
          ON CONFLICT (source_table, source_record_id, archive_reason)
          DO UPDATE SET record_data=EXCLUDED.record_data, archived_at=now()
          RETURNING source_record_id
        ),
        archived_member_reports AS (
          INSERT INTO admin_data_archive(source_table, source_record_id, archive_reason, record_data)
          SELECT 'member_reports', child.id::text, 'duty-link-cleared-on-terminal-duty-retention-48h', to_jsonb(child)
          FROM member_reports child JOIN old_duties parent ON parent.id=child.related_duty_id
          ON CONFLICT (source_table, source_record_id, archive_reason)
          DO UPDATE SET record_data=EXCLUDED.record_data, archived_at=now()
          RETURNING source_record_id
        ),
        archived_whatsapp_imports AS (
          INSERT INTO admin_data_archive(source_table, source_record_id, archive_reason, record_data)
          SELECT 'whatsapp_duty_imports', child.id::text, 'duty-link-cleared-on-terminal-duty-retention-48h', to_jsonb(child)
          FROM whatsapp_duty_imports child JOIN old_duties parent ON parent.id=child.published_duty_id
          ON CONFLICT (source_table, source_record_id, archive_reason)
          DO UPDATE SET record_data=EXCLUDED.record_data, archived_at=now()
          RETURNING source_record_id
        ),
        archived_duties AS (
          INSERT INTO admin_data_archive(source_table, source_record_id, archive_reason, record_data)
          SELECT 'duties', old.id::text, 'terminal-duty-retention-48h', to_jsonb(old)
          FROM old_duties old
          CROSS JOIN (
            SELECT
              (SELECT count(*) FROM archived_duty_events) +
              (SELECT count(*) FROM archived_duty_reports) +
              (SELECT count(*) FROM archived_member_ratings) +
              (SELECT count(*) FROM archived_user_favorites) +
              (SELECT count(*) FROM archived_whatsapp_inbox_links) +
              (SELECT count(*) FROM archived_duplicate_alerts) +
              (SELECT count(*) FROM archived_member_reports) +
              (SELECT count(*) FROM archived_whatsapp_imports)
              AS archived_child_count
          ) archived_children
          WHERE archived_children.archived_child_count >= 0
          ON CONFLICT (source_table, source_record_id, archive_reason)
          DO UPDATE SET record_data=EXCLUDED.record_data, archived_at=now()
          RETURNING source_record_id
        )
        DELETE FROM duties d
        USING archived_duties archived
        WHERE d.id::text=archived.source_record_id
        RETURNING d.id
      `);
      await client.query("COMMIT");
      lastTerminalDutyCleanupAt = Date.now();
      if (result.rowCount > 0) {
        console.log("Archived then deleted terminal duties more than 48 hours past scheduled expiry:", result.rowCount);
      }
      return result.rowCount;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  })().finally(() => {
    terminalDutyCleanupPromise = null;
  });
  return terminalDutyCleanupPromise;
}

let dutyExpiryOnDemandPromise = null;
let lastDutyExpiryOnDemandCheckAt = 0;

async function ensureExpiredDutiesBooked() {
  if (!databaseReady) return 0;
  if (dutyExpiryOnDemandPromise) return dutyExpiryOnDemandPromise;
  const now = Date.now();
  if (now - lastDutyExpiryOnDemandCheckAt < 5000) return 0;
  lastDutyExpiryOnDemandCheckAt = now;
  dutyExpiryOnDemandPromise = autoBookExpiredDuties().finally(() => {
    dutyExpiryOnDemandPromise = null;
  });
  return dutyExpiryOnDemandPromise;
}

// Retry complete Pending Review messages independently of the Admin screen.
// WhatsApp capture still comes from the installed Admin phone notification listener.
async function retryPendingWhatsAppDutyRows() {
  if (!databaseReady || !isWhatsAppDutyImportEnabled()) return 0;
  if (whatsappPendingRetryPromise) return whatsappPendingRetryPromise;
  whatsappPendingRetryPromise = (async () => {
    await ensureWhatsAppInboxSchema();
    await ensureWhatsAppDutySchema();
    const pending = await pool.query(
      `SELECT id,group_name,sender_phone,message_text
         FROM admin_whatsapp_duties
        WHERE status='pending' AND id > $1::bigint
        ORDER BY id ASC
        LIMIT 100`,
      [whatsappPendingRetryCursor]
    );
    let publishedCount = 0;
    for (const row of pending.rows) {
      whatsappPendingRetryCursor = String(row.id);
      if (isWhatsAppMultiMessageNotification(row.group_name,row.message_text)) {
        await pool.query("UPDATE admin_whatsapp_duties SET status='ignored',reviewed_at=now() WHERE id=$1 AND status='pending'", [row.id]);
        continue;
      }
      const messageType = getWhatsAppInboxMessageType(row.message_text);
      if (messageType === "available_vehicle") continue;
      const parsed = parseWhatsAppDutyForAutoPublish(row.message_text,row.sender_phone||"");
      if (!parsed.complete) continue;
      try {
        const result = await autoPublishWhatsAppInboxDuty(
          row.id,
          parsed,
          "whatsapp-pending-retry"
        );
        if (!result.published) continue;
        publishedCount += 1;
        await recordWhatsAppAdminNotification(
          "WhatsApp ड्यूटी Auto-Publish हुई",
          String(row.group_name || "WhatsApp Group") + " — " +
            parsed.pickupCity + " से " + parsed.dropCity +
            " (Duty #" + result.dutyId + ")",
          "whatsapp_published",
          { inboxId: row.id, dutyId: result.dutyId }
        );
      } catch (error) {
        console.warn(
          "WhatsApp pending auto-publish retry failed:",
          JSON.stringify({ inboxId: row.id, message: error.message || "Unknown error" })
        );
      }
    }
    if (pending.rows.length < 100) {
      // Wrap to older unresolved rows on the next cycle instead of starving them.
      whatsappPendingRetryCursor = "0";
    }
    if (publishedCount > 0) {
      console.log("WhatsApp Pending Review retry published:", publishedCount);
    }
    return publishedCount;
  })().finally(() => {
    whatsappPendingRetryPromise = null;
  });
  return whatsappPendingRetryPromise;
}

function scheduleWhatsAppPendingRetryOnce(delayMs = 30 * 1000) {
  if (whatsappPendingRetryTimer) return;
  whatsappPendingRetryTimer = setTimeout(async () => {
    whatsappPendingRetryTimer = null;
    try {
      await retryPendingWhatsAppDutyRows();
    } catch (error) {
      console.error("WhatsApp Pending Review one-shot retry failed:", error.message);
    }
  }, delayMs);
  if (typeof whatsappPendingRetryTimer.unref === "function") whatsappPendingRetryTimer.unref();
}

function startWhatsAppPendingRetryScheduler() {
  if (whatsappPendingRetryStarted) return;
  whatsappPendingRetryStarted = true;
  // Recover pending messages once after startup; no permanent DB polling timer.
  void retryPendingWhatsAppDutyRows().catch((error) => {
    console.error("WhatsApp Pending Review startup recovery failed:", error.message);
  });
}

// Duty expiry is checked every minute so the 30-minute pickup grace is applied promptly.
// Manual membership expiry and historical cleanup remain on their separate six-hour cycle.
function startDutyAutoBookingScheduler() {
  if (dutyAutoBookingTimer) return;
  const run = async () => {
    try {
      const changed = await autoBookExpiredDuties();
      if (changed > 0) {
        console.log("Duty status auto-update completed:", changed);
      }
    } catch (error) {
      console.error("Duty status auto-update failed:", error.message);
    }
  };
  void run();
  dutyAutoBookingTimer = setInterval(() => { void run(); }, 60 * 1000);
  if (typeof dutyAutoBookingTimer.unref === "function") dutyAutoBookingTimer.unref();
}

function startDutyMaintenanceScheduler() {
  if (dutyMaintenanceTimer) return;
  const run = async () => {
    try {
      await resetManualPaidMembershipsEvery30Days();
    } catch (error) {
      console.error("30-day global Admin Manual Paid reset failed:", error.message);
    }
    try {
      await expireAdminManualMemberships();
    } catch (error) {
      console.error("Admin Manual Paid expiry failed:", error.message);
    }
    try {
      await cleanupOldTerminalDutiesIfDue();
    } catch (error) {
      console.error("Terminal duty cleanup failed:", error.message);
    }
    try {
      await cleanupWhatsAppInboxHistoryIfDue();
    } catch (error) {
      console.error("WhatsApp inbox cleanup failed:", error.message);
    }
  };
  void run();
  dutyMaintenanceTimer = setInterval(() => { void run(); }, 6 * 60 * 60 * 1000);
  if (typeof dutyMaintenanceTimer.unref === "function") dutyMaintenanceTimer.unref();
}
async function startServerWithDatabaseRetry() {
  databaseReady = false;
  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      console.log(`Starting database initialization attempt ${attempt}...`);
      await initializeDatabase();
      startDutyAutoBookingScheduler();
      startDutyMaintenanceScheduler();
      startWhatsAppPendingRetryScheduler();

      console.log("Database initialization completed. API is ready.");
      return;
    } catch (error) {
      console.error(
        `Database initialization attempt ${attempt} failed:`,
        JSON.stringify({
          code: error.code || "NO_CODE",
          message: error.message || String(error),
          detail: error.detail || null,
          hint: error.hint || null,
          table: error.table || null,
          constraint: error.constraint || null,
          stack: error.stack || null,
        })
      );
      const waitMs = Math.min(attempt * 5000, 30000);
      console.warn(`Database initialization will retry in ${waitMs / 1000} seconds.`);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}

startServerWithDatabaseRetry();
