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
  // Canonicalize every new-duty notification in the running API entrypoint.
  // Render starts src/server.js (not the legacy root server.js).
  const pushTitle = String(extraData?.type || "") === "new_duty"
    ? "गुड़िया टैक्सी पार्टनर पर नई ड्यूटी"
    : title;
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
    const found = await pool.query(
      "SELECT token FROM push_tokens WHERE user_id = ANY($1::bigint[])",
      [ids]
    );
    const tokens = found.rows.map((row) => row.token).filter(Boolean);
    console.log("Push dispatch check:", JSON.stringify({title:String(pushTitle || ""),recipientUsers:ids.length,registeredTokens:tokens.length}));
    if (!tokens.length) {
      console.warn("Push skipped: no registered FCM tokens for recipient count:", ids.length);
      return;
    }
    for (let i = 0; i < tokens.length; i += 500) {
      const batch = tokens.slice(i, i + 500);
      const data = Object.fromEntries(
        Object.entries({ ...extraData, title: pushTitle, body }).map(([key, value]) => [key, String(value ?? "")])
      );
      const result = await firebaseMessaging.sendEachForMulticast({
        // Attach the target device tokens to this multicast request.
        tokens: batch,
        // Notification payload lets Android display it while the app is in the background.
        // Data is retained for app-side handling while the app is in the foreground.
        notification: { title: String(pushTitle), body: String(body) },
        data,
        android: {
          priority: "high",
          notification: {
            channelId: "gudiya_updates",
            sound: "default",
          },
        },
      });
      const invalid = [];
      result.responses.forEach((response, index) => {
        if (!response.success) {
          console.error("FCM send failed for one token:", response.error?.code || response.error?.message || "unknown error");
          if ([
            "messaging/registration-token-not-registered",
            "messaging/invalid-registration-token",
          ].includes(response.error?.code)) {
            invalid.push(batch[index]);
          }
        }
      });
      console.log("FCM batch completed: " + result.successCount + " sent, " + result.failureCount + " failed.");
      if (invalid.length) {
        await pool.query("DELETE FROM push_tokens WHERE token = ANY($1::text[])", [invalid]);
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
    origin(origin, callback) {
      // Android WebView local assets can send Origin: null. Allow only that native-app
      // origin plus an explicitly configured web origin; API routes still require auth.
      if (
        !origin ||
        origin === "null" ||
        (process.env.ANDROID_APP_ORIGIN &&
          origin === process.env.ANDROID_APP_ORIGIN)
      )
        return callback(null, true);
      return callback(null, false);
    },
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
  if (["/live", "/health", "/api/app-version", "/api/admin/app-version", "/api/admin/auth/login", "/api/admin/auth/refresh"].includes(req.path)) {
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
    latestVersion: "1.1.28",
    apkUrl: "https://github.com/gudiyataxipartner/gudiya-taxi-partner-admin/releases/download/admin-v1.1.28/Gudiya-Taxi-Partner-Admin-release.apk",
    releaseUrl: "https://github.com/gudiyataxipartner/gudiya-taxi-partner-admin/releases/tag/admin-v1.1.28",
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

    const currentInboxIgnored = await client.query(
      "DELETE FROM admin_whatsapp_duties WHERE status='ignored' AND created_at < now() - INTERVAL '30 days'"
    );
    const currentInboxArchived = await client.query(
      `UPDATE admin_whatsapp_duties
          SET message_text='[Original WhatsApp message archived after 90 days]',
              sender_name=NULL,
              sender_phone=NULL
        WHERE status='published'
          AND created_at < now() - INTERVAL '90 days'
          AND message_text <> '[Original WhatsApp message archived after 90 days]'`
    );

    // Older import tables are retained for compatibility. Apply the same rules without touching pending rows.
    const legacyIgnored = await client.query(
      "DELETE FROM whatsapp_duty_imports WHERE status='ignored' AND created_at < now() - INTERVAL '30 days'"
    );
    const legacyArchived = await client.query(
      `UPDATE whatsapp_duty_imports
          SET message_text='[Original WhatsApp message archived after 90 days]',
              sender_name='',
              sender_phone=''
        WHERE status='published'
          AND created_at < now() - INTERVAL '90 days'
          AND message_text <> '[Original WhatsApp message archived after 90 days]'`
    );
    const olderInboxIgnored = await client.query(
      "DELETE FROM admin_whatsapp_duty_inbox WHERE status='ignored' AND created_at < now() - INTERVAL '30 days'"
    );
    const olderInboxArchived = await client.query(
      `UPDATE admin_whatsapp_duty_inbox
          SET message_text='[Original WhatsApp message archived after 90 days]',
              sender_name=NULL,
              sender_phone=NULL
        WHERE status='published'
          AND created_at < now() - INTERVAL '90 days'
          AND message_text <> '[Original WhatsApp message archived after 90 days]'`
    );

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
        publishedDutiesPreserved: true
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
  const trip = normalizePart(duty?.tripType || duty?.trip || "one way");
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
function isWhatsAppAvailableVehicleMessage(value) {
  const message = normalizeWhatsAppMessageForDedup(value);
  const dutyAvailable = /\b(?:duty|trip)\s+(?:is\s+)?(?:available|uplabdh)\b|(?:ड्यूटी|काम)\s*(?:उपलब्ध|मिल रही)\s*(?:है)?/i.test(message);
  const romanVehicleModel = /\b(?:innova|crysta|hycross|ertiga|ertica|artiga|dzire|desire|dezire|swift|seadan|sedan|sadan|sedaan|hatchback|suv|tempo|traveller|urbania|eeco|etios|bolero|tavera|xylo|carens|bus|wagonr|alto|celerio|scorpio|fortuner|xuv|thar)\b/i;
  const hindiVehicleModel = /इनोवा|क्रिस्टा|अर्टिगा|एर्टिगा|डिजायर|दिजायर|सेडान|एसयूवी|टेंपो|तेंपो|अर्बनिया|ईको|बोलेरो|स्कॉर्पियो|कैरेन्स/i;
  const anyVehicleModel = romanVehicleModel.test(message) || hindiVehicleModel.test(message);
  const vehicleNoun = /(?:\b(?:vehicle|car|cab|taxi|gaadi|gadi)\b|गाड़ी|गाड़ी|गाडी|वाहन|कार|टैक्सी)/i.test(message);

  // Explicit vehicle-availability wording wins over other booking/request words.
  const explicitVehicleAvailable =
    /\b(?:vehicle|car|cab|taxi|gaadi|gadi)\s+(?:(?:is|are)\s+)?(?:available|free|vacant|empty|ready)\b/i.test(message) ||
    /\b(?:available|free|vacant|empty|ready)\s+(?:vehicle|car|cab|taxi|gaadi|gadi)\b/i.test(message) ||
    /(?:गाड़ी|गाड़ी|गाडी|वाहन|कार|टैक्सी)\s*(?:उपलब्ध|खाली|फ्री)\s*(?:है|जा रही|आ रही)?/i.test(message) ||
    /(?:उपलब्ध|खाली|फ्री)\s*(?:है\s*)?(?:गाड़ी|गाड़ी|गाडी|वाहन|कार|टैक्सी)/i.test(message) ||
    /\b(?:gaadi|gadi)\s+(?:available|uplabdh|khali|khaali|free|empty|ja\s+r(?:ahi|hi)|aa\s+r(?:ahi|hi))\b/i.test(message) ||
    /\b(?:khali|khaali|empty|vacant|free)\b.{0,55}\b(?:gaadi|gadi|vehicle|car|cab|taxi)\b/i.test(message) ||
    /\b(?:gaadi|gadi|vehicle|car|cab|taxi)\b.{0,55}\b(?:khali|khaali|empty|vacant|mil\s+jayegi?|mil\s+sakti|ja\s+r(?:ahi|hi)|aa\s+r(?:ahi|hi))\b/i.test(message) ||
    /\b(?:innova|crysta|hycross|ertiga|ertica|artiga|dzire|desire|dezire|swift|seadan|sedan|sadan|sedaan|hatchback|suv|tempo|traveller|urbania|eeco|etios|bolero|tavera|xylo|carens|bus|wagonr|alto|celerio|scorpio|fortuner|xuv|thar)\b.{0,55}\b(?:khali|khaali|empty|vacant|free|available|ready|ja\s+r(?:ahi|hi)|aa\s+r(?:ahi|hi)|mil\s+jayegi?|mil\s+sakti)\b/i.test(message) ||
    /(?:खाली\s*(?:जा|आ)\s*रही|खाली\s*जा\s*रही|खाली\s*आ\s*रही).{0,25}(?:गाड़ी|गाड़ी|गाडी|कार|टैक्सी)|(?:गाड़ी|गाड़ी|गाडी|कार|टैक्सी).{0,25}खाली\s*(?:जा|आ)\s*रही/i.test(message) ||
    /(?:\b(?:innova|crysta|ertiga|dzire|sedan|suv|tempo|traveller|etios|bolero)\b|इनोवा|क्रिस्टा|अर्टिगा|डिजायर|सेडान|एसयूवी).{0,55}\b(?:khadi|khari|khada)\s+hai\b/i.test(message) ||
    /(?:गाड़ी|गाड़ी|गाडी|कार|टैक्सी).{0,40}(?:खड़ी|खड़ा|खड़ी हुई)\s*है/i.test(message) ||
    /(?:गाड़ी|गाड़ी|गाडी|कार|टैक्सी).{0,60}(?:खाली|खली)\s*(?:(?:जा|आ)\s*)?(?:रही|रहा|रहे|आएगी|आयेगी|आएगा|आयेगा|जाएगी|जायेगी|जाएगा|जायेगा)?/i.test(message) ||
    /(?:\b(?:innova|crysta|ertiga|dzire|sedan|aura|suv|tempo|car|vehicle)\b).{0,60}\b(?:khali|khaali)\s*(?:(?:aa|ja)\s*)?(?:rahi|rhi|raha|rahe|aayegi|ayegi|aayega|ayega)?\b/i.test(message) ||
    // Roman Hindi and Devanagari spellings commonly used by drivers.
    /(?:अवेलेबल|अवैलेबल|फ्री|रेडी)\s*(?:अवेलेबल|अवैलेबल|है)?/i.test(message) && anyVehicleModel;

  // Driver-side supply posts are not passenger bookings, even when a route is listed.
  const supplyOffer =
    anyVehicleModel &&
    (/(?:मिल\s*जाएगी|मिल\s*जायेगी|मिल\s*जाएगा|मिल\s*जायेगा|दे\s*देंगे|दे\s*दूंगा|दे\s*सकते|bookings?\s+ho\s+to|booking\s+hai\s+to\s+contact|ड्रॉप\s+हो\s+तो\s+संपर्क|drop\s+ho\s+to\s+call)/i.test(message));

  // "Duty available" / "trip available" is a duty lead, not an available-vehicle ad.
  const modelAvailable = !dutyAvailable && (
    /\b(?:available|free|vacant|empty|ready)\b.{0,45}\b(?:innova|crysta|hycross|ertiga|dzire|swift|sedan|suv|tempo|traveller|urbania|eeco|etios|bolero|tavera|xylo|carens|bus|wagonr|alto|scorpio|fortuner|xuv|thar)\b/i.test(message) ||
    /\b(?:innova|crysta|hycross|ertiga|dzire|swift|sedan|suv|tempo|traveller|urbania|eeco|etios|bolero|tavera|xylo|carens|bus|wagonr|alto|scorpio|fortuner|xuv|thar)\b.{0,45}\b(?:available|free|vacant|empty|ready)\b/i.test(message)
  );
  const devanagariAvailable = !dutyAvailable && anyVehicleModel &&
    /(?:अवेलेबल|अवैलेबल|फ्री|खाली|रेडी)/i.test(message);

  return !dutyAvailable && (explicitVehicleAvailable || modelAvailable || devanagariAvailable);
}

function isWhatsAppPromotionalMessage(value) {
  const message = normalizeWhatsAppMessageForDedup(value);
  if (!message) return false;
  // Clear marketplace/app advertising calls-to-action are not duty requests.
  const bookingPostCta =
    /\b(?:booking|duty|trip|lead)\s+(?:post|share|upload)\s+(?:karo|kijiye|karein|kare|करो|करें|now|here)\b/i.test(message) ||
    /\b(?:post|share|upload)\s+(?:your\s+)?(?:booking|duty|trip|lead)\b/i.test(message) ||
    /(?:अपनी|अपना)\s*(?:बुकिंग|ड्यूटी|ट्रिप)\s*(?:पोस्ट|शेयर)\s*(?:करो|करें|कीजिए)/i.test(message);
  const directConnectCta =
    /\b(?:driver|vendor|traveller|travel\s+partner)\b.{0,55}\b(?:direct\s+connect|connect\s+directly)\b/i.test(message) ||
    /\b(?:direct\s+connect|connect\s+directly)\s+(?:karo|kijiye|karein|करो|करें)\b/i.test(message) ||
    /(?:ड्राइवर|ड्राइवरों|वेंडर)\s*(?:से\s*)?(?:सीधे\s*)?(?:जुड़ें|कनेक्ट)/i.test(message);
  const appInstallCta =
    /\b(?:download|install)\s+(?:(?:our|the)\s+)?(?:mobile\s+)?(?:app|apk)\b/i.test(message) ||
    /\b(?:app|apk)\s+(?:download|install)\b/i.test(message) ||
    /\b(?:download|install)\b.{0,80}\b(?:app|apk)\b/i.test(message) ||
    /\b(?:app|apk)\b.{0,80}\b(?:download|install)\b/i.test(message) ||
    /(?:ऐप|एप|एप्लिकेशन|एपीके).{0,80}(?:डाउनलोड|इंस्टॉल|जुड़ें|रजिस्टर)/i.test(message) ||
    /(?:डाउनलोड|इंस्टॉल).{0,80}(?:ऐप|एप|एप्लिकेशन|एपीके)/i.test(message);
  const joinRegisterCta =
    /\b(?:join\s+now|register\s+now|sign\s*up|click\s+here|scan\s+(?:the\s+)?qr|refer\s+and\s+earn)\b/i.test(message) ||
    /(?:अभी\s*जुड़ें|रजिस्टर\s*करें|क्यूआर\s*स्कैन)/i.test(message);
  const offerAdWithCta =
    /\b(?:membership|subscription|special\s+offer|limited\s+offer|discount|promotion|promotional|advertisement|advertising|refer\s+and\s+earn)\b/i.test(message) &&
    /\b(?:join|register|download|install|click|contact|call|visit|connect|karo|kijiye|now)\b|(?:जुड़ें|रजिस्टर|डाउनलोड|इंस्टॉल|संपर्क|कॉल|कनेक्ट)/i.test(message);
  return bookingPostCta || directConnectCta || appInstallCta || joinRegisterCta || offerAdWithCta;
}
function isWhatsAppDriverRecruitmentMessage(value) {
  const message = normalizeWhatsAppMessageForDedup(value);
  const mentionsDriver = /\b(?:driver|chauffeur)\b|ड्राइवर|चालक/i.test(message);
  const recruitmentSignals =
    /\b(?:job|vacancy|hiring|salary|fixed\s+salary|monthly\s+salary|per\s+month|experience|experienced|commercial\s+licen[cs]e|reference\s+required|accommodation|stay\s+facility)\b/i.test(message) ||
    /नौकरी|भर्ती|सैलरी|वेतन|फिक्स\s*सैलरी|अनुभवी|कमर्शियल\s*लाइसेंस|रहने\s+की\s+सुविधा/i.test(message);
  return mentionsDriver && recruitmentSignals;
}

function isWhatsAppSupplyOfferMessage(value) {
  const message = normalizeWhatsAppMessageForDedup(value);
  const explicitOffer =
    /\b(?:any\s+extra\s+drop|extra\s+booking\s+call|call\s+for\s+booking|available\s+in\b|going\s+to\b.{0,120}(?:extra\s+drop|booking)|if\s+any\s+(?:one[\s-]*way\s+)?booking|koi\s+booking\s+ho|booking\s+ho\s+to|any\s+bookings?\s+call|drop\s+ho\s+to\s+call|koi\s+drop\s+ho\s+to)\b/i.test(message) ||
    /मुझे\s+दे\s+सकते|हमें\s+दे\s+सकते|कोई\s+बुकिंग\s+हो|बुकिंग\s+हो\s+तो|वापसी\s+में\s+खाली|खाली\s+जा\s+रहे|ड्रॉप\s+हो\s+तो\s+संपर्क|कोई\s+ड्रॉप\s+हो\s+तो/i.test(message);
  const hasVehicle = /\b(?:innova|crysta|hycross|ertiga|ertica|artiga|dzire|desire|dezire|swift|seadan|sedan|sadan|sedaan|hatchback|suv|tempo|traveller|urbania|eeco|etios|bolero|tavera|xylo|carens|bus|wagonr|alto|celerio|scorpio|fortuner|xuv|thar|gaadi|gadi|vehicle|car|cab|taxi)\b|इनोवा|क्रिस्टा|अर्टिगा|डिजायर|सेडान|एसयूवी|गाड़ी|गाड़ी|गाडी|वाहन|कार|टैक्सी/i.test(message);
  const hasSupplyAvailability =
    /(?:मिल\s*जाएगी|मिल\s*जायेगी|मिल\s*जाएगा|मिल\s*जायेगा|खाली\s*है|फ्री\s*है|अवेलेबल|अवैलेबल|\b(?:khadi|khari|khada)\s+hai\b|खड़ी\s*है)/i.test(message) ||
    /\b(?:mil\s+jayegi|mil\s+jayega|free\s+hai|khali\s+hai|available\s+hai)\b/i.test(message);
  const fareForDriverAudience =
    /(?:\b(?:fare|rate|भाड़ा|किराया)\b).{0,100}(?:\bdriver\b|ड्राइवर)/i.test(message) ||
    /(?:\bdriver\b|ड्राइवर).{0,100}(?:\b(?:fare|rate)\b|भाड़ा|किराया)/i.test(message);
  return explicitOffer || fareForDriverAudience || (hasVehicle && hasSupplyAvailability && /(?:contact|call|संपर्क|कॉल)/i.test(message));
}

function isWhatsAppNonPassengerMessage(value) {
  // Only the two explicit exclusions requested for WhatsApp import:
  // app/membership advertising and vehicle-availability offers. Driver jobs,
  // supply-offer wording, and broad text heuristics must not suppress a duty.
  return isWhatsAppPromotionalMessage(value) ||
    isWhatsAppAvailableVehicleMessage(value);
}

// Automatic posting is intentionally stricter than Pending Review classification.
// Only an explicit vehicle/passenger requirement can be auto-published.
function isExplicitWhatsAppPassengerDemand(value) {
  const message = normalizeWhatsAppMessageForDedup(String(value || "").replace(/\\r\\n|\\n|\\r/g, " "));
  if (!message || isWhatsAppNonPassengerMessage(message)) return false;
  const vehiclePattern = /\b(?:vehicle|car|cab|taxi|gaadi|gadi|innova|crysta|hycross|ertiga|dzire|sedan|sadan|sedaan|suv|tempo|traveller|urbania|eeco|etios|bolero|carens|xl6)\b|गाड़ी|गाड़ी|गाडी|वाहन|कार|टैक्सी/i;
  const demandPattern = /\b(?:required|reqd|req|need|needed|chahiye|chahie|chaahiye)\b/i;
  const vehicleThenDemand =
    vehiclePattern.test(message) &&
    new RegExp("(?:" + vehiclePattern.source + ").{0,55}(?:" + demandPattern.source + ")", "i").test(message);
  const demandThenVehicle =
    demandPattern.test(message) &&
    new RegExp("(?:" + demandPattern.source + ").{0,65}(?:" + vehiclePattern.source + ")", "i").test(message);
  const hindiVehicleDemand =
    /(?:गाड़ी|गाड़ी|गाडी|वाहन|कार|टैक्सी).{0,40}(?:चाहिए|चाहिये|आवश्यकता|जरूरत)|(?:चाहिए|चाहिये|आवश्यकता|जरूरत).{0,40}(?:गाड़ी|गाड़ी|गाडी|वाहन|कार|टैक्सी)/i.test(message);
  // The duty-request classifier already rejects promotions, recruitment and
  // vehicle-availability offers. Keep the user's "Required / gadi chahiye /
  // duty uplabdh hai" wording even when the keyword and vehicle are far apart.
  const requiredVehicleDemand = demandPattern.test(message) && vehiclePattern.test(message);
  const clearVehicleNeed =
    /\b(?:gaadi|gadi|vehicle|car|cab|taxi)\s*(?:chahiye|chahie|chaahiye|needed|required)\b/i.test(message) ||
    /(?:गाड़ी|गाड़ी|गाडी|वाहन|कार|टैक्सी).{0,55}(?:चाहिए|चाहिये|आवश्यकता|जरूरत)/i.test(message);
  const dutyAvailable =
    /\b(?:duty|trip|booking)\s+(?:is\s+)?(?:available|uplabdh)\b|\b(?:duty|trip)\s+mil\s+(?:rahi|rhi)\s+hai\b|(?:ड्यूटी|काम)\s*(?:उपलब्ध|मिल रही)\s*(?:है)?/i.test(message);
  const hasRoute = /\b[\p{L}][\p{L}\p{M} .']{1,45}\s*(?:\bto\b|\bse\b|से|->|→|[-–—])\s*[\p{L}][\p{L}\p{M} .']{1,65}\b/iu.test(message);
  const dutyAvailableLead = dutyAvailable && (vehiclePattern.test(message) || hasRoute);
  return vehicleThenDemand || demandThenVehicle || hindiVehicleDemand ||
    requiredVehicleDemand || clearVehicleNeed || dutyAvailableLead;
}

function isUrgentWhatsAppDutyRequest(value) {
  const message = normalizeWhatsAppMessageForDedup(value);
  const urgency = /\b(?:urgent|urgently|immediate|immediately|asap|right\s+now|now|abhi|turant|tatkal|tatkaal|jaldi|foran)\b|अभी|तुरंत|तत्काल|फौरन|जल्दी|अर्जेंट/i.test(message);
  const vehicleNeed =
    /\b(?:gaadi|gadi|vehicle|car|cab|taxi|innova|crysta|ertiga|dzire|sedan|suv)\b.{0,45}\b(?:(?:abhi|urgent|urgently|immediate|turant|jaldi)\s+)?(?:chahiye|chahie|chaahiye|required|needed|need)\b/i.test(message) ||
    /\b(?:urgent|urgently|immediate|immediately|asap|abhi|now|turant|tatkal|jaldi)\b.{0,45}\b(?:gaadi|gadi|vehicle|car|cab|taxi|innova|crysta|ertiga|dzire|sedan|suv)\b/i.test(message) ||
    /(?:गाड़ी|गाड़ी|गाडी|वाहन|कार|टैक्सी).{0,40}(?:(?:अभी|तुरंत|जल्दी|फौरन)\s*)?(?:चाहिए|चाहिये)|(?:अभी|तुरंत|जल्दी|फौरन).{0,40}(?:गाड़ी|गाड़ी|गाडी|वाहन|कार|टैक्सी).{0,20}(?:चाहिए|चाहिये)?/i.test(message);
  // In group messages the word URGENT often appears after "Time", at the
  // end of a route, or on a separate line. Treat it as urgent when the message
  // is already a genuine passenger-demand lead; still reject availability ads.
  const explicitDemand = isExplicitWhatsAppPassengerDemand(message);
  return urgency && (vehicleNeed || explicitDemand) && !isWhatsAppAvailableVehicleMessage(message);
}
function isWhatsAppDutyRequestMessage(value) {
  const message = normalizeWhatsAppMessageForDedup(value);
  if (!message || isWhatsAppNonPassengerMessage(message)) return false;

  // Include common Roman-Hindi spellings and Devanagari vehicle names. These
  // classify incomplete leads for Pending Review; availability/supply offers
  // are still rejected by isWhatsAppNonPassengerMessage above.
  const hasVehicle = /\b(?:vehicle|car|cab|taxi|gaadi|gadi|innova|crysta|hycross|ertiga|ertica|artiga|dzire|desire|dezire|swift|seadan|sedan|sadan|sedaan|hatchback|suv|tempo|traveller|urbania|eeco|etios|bolero|tavera|xylo|carens|bus|wagonr|alto|celerio|scorpio|fortuner|xuv|thar)\b|गाड़ी|गाड़ी|गाडी|वाहन|कार|टैक्सी|अर्टिगा|एर्टिगा|डिजायर|इनोवा|क्रिस्टा|सेडान|एसयूवी|टेंपो|अर्बनिया|ईको|बोलेरो|स्कॉर्पियो/i.test(message);
  const requiredKeyword = /\b(?:required|reqd|req|requirement|need|needed)\b/i.test(message);
  const vehicleWanted =
    /\b(?:gaadi|gadi|vehicle|car|cab|taxi)\s*(?:chahiye|chahie|chaahiye|needed|required|ki\s+zarurat)\b/i.test(message) ||
    /\b(?:chahiye|chahie|chaahiye|needed|required)\b.{0,55}\b(?:gaadi|gadi|vehicle|car|cab|taxi|innova|crysta|ertiga|dzire|sedan|suv|seadan)\b/i.test(message) ||
    /(?:गाड़ी|गाड़ी|गाडी|वाहन|कार|टैक्सी|अर्टिगा|डिजायर|इनोवा|सेडान).{0,55}(?:चाहिए|चाहिये|आवश्यकता|जरूरत)|(?:चाहिए|चाहिये|आवश्यकता|जरूरत).{0,55}(?:गाड़ी|गाड़ी|गाडी|वाहन|कार|टैक्सी|अर्टिगा|डिजायर|इनोवा|सेडान)/i.test(message);
  const dutyAvailable = /\b(?:duty|trip|booking)\s+(?:is\s+)?(?:available|uplabdh)\b|\b(?:duty|trip)\s+mil\s+(?:rahi|rhi)\s+hai\b|(?:ड्यूटी|काम)\s*(?:उपलब्ध|मिल रही)\s*(?:है)?/i.test(message);

  const hasPickupDropLabels =
    /\bpick\s*up(?:\s*city|\s*location|\s*address)?\s*[:=-]/i.test(message) &&
    /\bdrop(?:\s*city|\s*location|\s*address)?\s*[:=-]/i.test(message);
  // Real group messages often omit a space before "to", or put the pickup in
  // brackets, e.g. "Pune (Baner)to Mulshi". Normalize only that boundary.
  const routeProbe = message.replace(/([)\]}])(?=(?:to|se)\b)/gi, "$1 ");
  const hasRouteSeparator =
    /[\p{L}\p{N}][\p{L}\p{M}\p{N} .,'()\/&-]{1,65}?\s*(?:\bto\b|\bse\b|से|->|→|➡|➜|[-–—])\s*[\p{L}\p{N}][\p{L}\p{M}\p{N} .,'()\/&-]{1,80}/iu.test(routeProbe);
  const structuredRoute = hasPickupDropLabels || hasRouteSeparator;
  const requiredDuty = requiredKeyword && (hasVehicle || structuredRoute || /\bduty\b/i.test(message));
  const urgentDuty = isUrgentWhatsAppDutyRequest(message);
  const hasContact = extractUniqueIndianMobiles(message).length > 0;
  const hasScheduleSignal =
    /\b(?:date|time|reporting|one[\s-]*way|round[\s-]*trip|local)\b/i.test(message) ||
    /\b\d{1,2}[\/.-]\d{1,2}[\/.-](?:20)?\d{2}\b|\b\d{1,2}[:.]\d{2}\s*(?:am|pm)\b/i.test(message);
  const structuredDutyCandidate = structuredRoute && (hasVehicle || hasContact || hasScheduleSignal);
  const vehicleLeadCandidate = hasVehicle && (hasContact || hasScheduleSignal);
  const pickupDropCandidate = hasPickupDropLabels && (hasContact || hasVehicle || hasScheduleSignal);
  // "Booking" is frequently the only request keyword in group messages. It
  // still needs a route plus a vehicle/contact/schedule clue to avoid chat noise.
  const bookingLead = /\b(?:booking|booked|reservation|trip)\b|बुकिंग/i.test(message) &&
    structuredRoute && (hasVehicle || hasContact || hasScheduleSignal);

  return requiredDuty || vehicleWanted || dutyAvailable || urgentDuty ||
    structuredDutyCandidate || vehicleLeadCandidate || pickupDropCandidate || bookingLead;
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
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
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
// Auto-publish requires Pickup, Drop, Vehicle, a valid date, a valid time and one valid contact.
// Trip Type is optional and defaults to ONE WAY; any missing required field stays in Pending Review.
// Convert the current server time to India-local date/time without relying on the Render host timezone.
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

// Backend-side auto parsing keeps the currently installed Admin APK compatible.
// Pickup, Drop, Vehicle, a valid date, a valid time and one valid mobile are required.
// Trip Type is optional and defaults to ONE WAY. Urgent duties missing date or time
// remain in Pending Review; the system must never invent a pickup schedule.
function parseWhatsAppDutyForAutoPublish(raw, senderPhone = "", now = new Date()) {
  const original = String(raw || "").normalize("NFKC")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    // Some Android notification payloads contain escaped line breaks literally.
    .replace(/\\r\\n/g, "\n").replace(/\\n/g, "\n");
  const flat = original.replace(/\s+/g, " ").trim();
  const messagePhones = extractUniqueIndianMobiles(original);
  const parsed = {
    pickupCity: "", dropCity: "", vehicleType: "", tripType: "one_way",
    dutyDate: "", dutyTime: "", payoutRupees: "",
    // A multi-number duty is valid: consistently accept the first unique
    // Indian mobile appearing in the message, then fall back to the sender.
    contactPhone: messagePhones[0] || extractIndianMobile(senderPhone) || ""
  };

  const lines = original.split(/\r?\n/)
    .map(x => x.replace(/[🏁📍🛣️🚘🚕🚖🚗🛄⏰📅💰☎️📞🙏✨⭐🔥]/gu, " ").replace(/\*/g, "").trim())
    .filter(Boolean);

  // "Pickup Time:" and "Pickup Date & Time:" are schedule labels, never
  // pickup locations. The older optional-label regex treated "Time: ..." as
  // the pickup city and then published a corrupt route.
  const pickupLabel = /^(?:(?:pick[\s_-]*up|pic[\s_-]*kup|pikup)(?:[\s_-]*(?:city|location|address))?|from)(?:\s*[:=_-]\s*|\s+(?!date\b|time\b|date\s*(?:&|and)\s*time\b|reporting\b))(.*)$/i;
  const dropLabel = /^(?:drop(?:[\s_-]*(?:city|location|address))?|drop[\s_-]*off|to|destination)(?:\s*[:=_-]\s*|\s+(?!date\b|time\b|date\s*(?:&|and)\s*time\b|type\b|only\b))(.*)$/i;
  const pickupLineIndex = lines.findIndex(x => pickupLabel.test(x));
  const dropLineIndex = lines.findIndex(x => dropLabel.test(x));
  const pickupLine = pickupLineIndex >= 0 ? lines[pickupLineIndex] : null;
  const dropLine = dropLineIndex >= 0 ? lines[dropLineIndex] : null;
  // Some group booking templates put the location on the line after its label,
  // e.g. "Pickup Location:" followed by "➡ Ranchi". Read that value while
  // refusing to consume another metadata label as a city.
  const nextLabelValue = (index, line, labelRegex) => {
    if (index < 0 || !line) return "";
    const inlineValue = line.replace(labelRegex, "$1").trim();
    // Do not mistake repeated field labels or "NEED ..." after a dangling
    // DROP header for the actual destination. Let route parsing handle it.
    if (/^(?:drop|destination|to|pickup|pick\s*up|pic[\s_-]*kup|need|required|reqd|req|booking)\b/i.test(inlineValue)) return "";
    if (inlineValue) return inlineValue;
    const nextLine = String(lines[index + 1] || "").trim();
    if (!nextLine || /^(?:pickup|pick\s*up|pic[\s_-]*kup|pikup|from|drop|destination|to|date|time|vehicle|cab|car|trip|fare|payment|payout|amount|driver|contact|mobile|phone|booking)\b/i.test(nextLine)) return "";
    return nextLine.replace(/^[\s\u27A1\uFE0F\u279C\u2192\u27A4]+/u, "").trim();
  };
  // Extract either labelled endpoint independently. Long pickup cities can also
  // wrap over two lines: "Pickup Delhi Laxmi" then "Nagar To Ludhiana".
  const pickupValue = nextLabelValue(pickupLineIndex, pickupLine, pickupLabel);
  const dropValue = nextLabelValue(dropLineIndex, dropLine, dropLabel);
  const pickupValueIsTimeOnly = /^(?:(?:सुबह|दोपहर|शाम|रात|morning|afternoon|evening|night)\s*)?(?:[01]?\d|2[0-3])(?:[:.]\d{2})?\s*(?:am|pm|बजे|baje)?$/i.test(pickupValue);
  if (pickupValue && !pickupValueIsTimeOnly)
    parsed.pickupCity = pickupValue.replace(/^[📍:=-]+\s*/, "");
  if (dropValue)
    parsed.dropCity = dropValue.replace(/^[📍:=-]+\s*/, "");

  if (!parsed.pickupCity || !parsed.dropCity) {
    const vehiclePrefix = /^(?:(?:a|an|one)\s+)?(?:innova(?:\s+(?:crysta|hycross))?|ertiga|ertica|artiga|अर्टिगा|एर्टिगा|dzire|desire|dezire|डिजायर|swift|tempo(?:\s+traveller)?|traveller|urbania|तेंपो|टेंपो|अर्बनिया|tavera|etios|xcent|aura|eeco|ईको|carens|clavis|xl6|bolero|बोलेरो|sedan|seadan|sadan|sedaan|सेडान|suv|एसयूवी|hatchback|xylo|wagonr|alto|celerio|scorpio|स्कॉर्पियो|fortuner|xuv(?:\s*700|\s*500)?|thar|small\s+car|large\s+car|big\s+car|chhoti\s+gaadi|chhoti\s+gadi|choti\s+gadi|badi\s+gaadi|bada\s+gadi|छोटी\s+गाड़ी|छोटी\s+गाड़ी|बड़ी\s+गाड़ी|बड़ी\s+गाड़ी|बड़ा\s+गाड़ी|mini\s*bus|bus)\s+/i;
    for (let rawLine of lines) {
      let line = rawLine
        .trim();
      // Date/time/vehicle/contact metadata is not a route. Without this guard,
      // lines like "Date - 10/12/26" and "Time - 07:30 PM" were parsed as
      // pickup/drop cities because the route parser also accepts hyphens.
      if (/^(?:date\b|time\b|pickup\s+(?:date|time)\b|drop\s+(?:date|time)\b|booking\s*id\b|vehicle\b|vehicle\s*type\b|cab\b|cab\s*type\b|car\b|trip\b|trip\s*type\b|fare\b|payment\b|payout\b|amount\b|driver\s*payment\b|contact\b|contact\s*(?:number|no)\b|call\b|mobile\b|phone\b|reporting\s*time\b)/i.test(line)) continue;
      line = line
        // A date before the route is schedule metadata, not part of the pickup city.
        .replace(/^(?:\d{1,2}[\/.-]\d{1,2}[\/.-](?:20)?\d{2}|20\d{2}-\d{2}-\d{2})\s+/, "")
        .replace(/([)\]}])(?=(?:to|se)\b)/gi, "$1 ")
        .replace(/[.]{2,}\s*(?:to|से)\s*[.]{2,}/ig, " to ")
        .replace(/[.]{2,}/g, " ")
        .replace(/^(?:route|from)\s*[-:]\s*/i, "")
        .replace(/^(?:drop\s+)+/i, "")
        .replace(/^(?:(?:required|reqd|req|requirement|need|needed|urgent|urgently|immediate|asap|tatkal|turant|jaldi|duty\s+required|vehicle\s+required|car\s+required|one[\s-]*way\s+booking)\s+)+/i, "")
        .replace(/^(?:gaadi|gadi|vehicle|car|cab|taxi|गाड़ी|गाड़ी|गाडी|कार|वाहन)\s*(?:chahiye|chahie|chaahiye|required|needed|चाहिए|चाहिये)\s*/i, "")
        .replace(vehiclePrefix, "")
        .replace(/^(?:required|reqd|req|requirement|need|needed|urgent|urgently|immediate|asap|tatkal|turant|jaldi)\s+/i, "")
        .trim();
      const m = line.match(/^(.{2,55}?)\s+(?:to|से|se|टू|->|→|➡|➜|[-–—])\s+(.{2,90}?)(?=\s+(?:round[\s-]*trip|return|one[\s-]*way|one[\s-]*side|local|vehicle|car|cab|taxi|time|date|payment|fare|drop|pickup|booking|book|contact|call|urgent|asap|now|abhi|chahiye|खाली|चाहिए)\b|\s+(?:ड्रॉप|ड्रॉपिंग|गाड़ी|गाड़ी|गाडी|कॉल|संपर्क|के\s+लिए|का\s+ड्रॉप)(?=\s|$)|\s+\d{1,2}[\/.-]\d{1,2}[\/.-](?:20)?\d{2}\b|\s+(?:[01]?\d|2[0-3])[:.]\d{2}\s*(?:am|pm|बजे|baje)?\b|\s+(?:\+?91[\s-]?)?[6-9]\d{9}\b|[,;]|$)/i);
      if (m) {
        // Remove schedule metadata accidentally captured at either route end.
        let routePickup = m[1]
          .replace(/^(?:आज|कल|today|tomorrow)\s*/i, "")
          .replace(/^(?:(?:सुबह|दोपहर|शाम|रात|morning|afternoon|evening|night)\s*)?(?:[01]?\d|2[0-3])[:.]\d{2}\s*(?:am|pm|बजे|baje)?\s*/i, "")
          .trim();
        if (routePickup) m[1] = routePickup;
        let routeDrop = m[2].replace(/^(?:[01]?\d|2[0-3])[:.]\d{2}\s*(?:am|pm|बजे|baje)?\s*/i, "").trim();
        routeDrop = routeDrop.replace(/\s+(?:ke\s+liye|for|के\s+लिए)\b.*$/i, "")
          .replace(/\s+(?:का\s+)?(?:ड्रॉप|ड्रॉपिंग)(?=\s|$).*$/i, "")
          .replace(/\s+drop\b.*$/i, "")
          .replace(/\s+का$/i, "")
          .trim();
        if (routeDrop) m[2] = routeDrop;
        // Preserve any pickup already read from an explicit Pickup label.
        // Some WhatsApp posts wrap a long pickup city over two lines, e.g.
        // "Pickup Delhi Laxmi\nNagar To Ludhiana". The route fallback may
        // find only "Nagar to Ludhiana"; overwriting the labelled pickup
        // would publish the wrong route. Use fallback only for missing ends.
        if (!parsed.pickupCity)
          parsed.pickupCity = m[1].replace(/^[\s.:-]+|[\s.:-]+$/g, "").trim();
        if (!parsed.dropCity)
          parsed.dropCity = m[2].replace(/^[\s.:-]+|[\s.:-]+$/g, "").trim();
        break;
      }
    }
  }

  const vehicles = [
    // Keep ASCII word-boundaries around Roman spellings only. JavaScript \b
    // does not treat Devanagari letters as word characters.
    [/\binnova\s*hycross\b|\bhycross\b|इनोवा\s*हाइक्रॉस/i, "Innova Hycross"],
    [/\binnova\s*crysta\b|\bcrysta\b|इनोवा\s*क्रिस्टा/i, "Innova Crysta"],
    [/\binnova\b|इनोवा/i, "Innova"],
    [/\b(?:ertiga|ertica|artiga)\b|अर्टिगा|एर्टिगा/i, "Ertiga"],
    [/\b(?:dzire|desire|dezire)\b|डिजायर/i, "Dzire"],
    [/\b(?:tempo\s*traveller|tempo|traveller)\b|टेंपो|तेंपो/i, "Tempo Traveller"],
    [/\burbania\b|अर्बनिया/i, "Urbania"], [/\btavera\b/i, "Tavera"], [/\betios\b/i, "Etios"],
    [/\bxcent\b/i, "Xcent"], [/\baura\b/i, "Aura"], [/\beeco\b|ईको/i, "Eeco"],
    [/\b(?:carens|clavis)\b|कैरेंस/i, "Carens"], [/\bxl6\b/i, "XL6"],
    [/\bbolero\b|बोलेरो/i, "Bolero"], [/\bswift\b/i, "Swift"],
    [/\b(?:seadan|sedan|sadan|sedaan)\b|सेडान/i, "Sedan"], [/\bsuv\b|एसयूवी/i, "SUV"],
    [/\bhatchback\b/i, "Hatchback"], [/\bxylo\b/i, "Xylo"],
    [/\b(?:wagonr|wagon\s*r)\b/i, "WagonR"], [/\balto\b/i, "Alto"],
    [/\bcelerio\b/i, "Celerio"], [/\bscorpio\b|स्कॉर्पियो/i, "Scorpio"],
    [/\bfortuner\b/i, "Fortuner"], [/\bxuv(?:\s*700|\s*500)?\b/i, "XUV"], [/\bthar\b/i, "Thar"],
    [/\bsmall\s+car\b|\bchhoti\s+gaadi\b|\bchhoti\s+gadi\b|\bchoti\s+gadi\b|छोटी\s+गाड़ी|छोटी\s+गाड़ी|छोटी\s+गाडी/i, "Small Car"],
    [/\b(?:large|big)\s+car\b|\bbadi\s+gaadi\b|\bbada\s+gadi\b|बड़ी\s+गाड़ी|बड़ी\s+गाड़ी|बड़ा\s+गाड़ी|बड़ी\s+गाडी/i, "Large Car"],
    [/\bmini\s*bus\b/i, "Mini Bus"], [/\bbus\b/i, "Bus"]
  ];
  const vehicleText = flat.replace(/[.]{2,}/g, " ");
  // "Swift Dzire" is one vehicle model, not two separate booking vehicles.
  // Without this guard, a complete Swift Dzire duty was incorrectly held
  // in Pending Review as an ambiguous multi-vehicle message.
  const compoundSwiftDzire = /\bswift\s+(?:dzire|desire|dezire)\b/i.test(vehicleText);
  const compoundInnova = /\binnova\s*(?:crysta|hycross)\b|इनोवा\s*(?:क्रिस्टा|हाइक्रॉस)/i.test(vehicleText);
  const matchedVehicles = [];
  for (const [rx, value] of vehicles) {
    if (!rx.test(vehicleText)) continue;
    if (value === "Innova" && compoundInnova) continue;
    if (value === "Swift" && compoundSwiftDzire) continue;
    matchedVehicles.push(value);
  }
  const uniqueVehicles = [...new Set(matchedVehicles)];
  const pickupLabelCount = lines.filter(x => pickupLabel.test(x)).length;
  const dropLabelCount = lines.filter(x => dropLabel.test(x)).length;
  const dateMentions = flat.match(/\b\d{1,2}[\/.-]\d{1,2}[\/.-](?:20)?\d{2}\b|\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}(?:st|nd|rd|th)?[,]?\s+20\d{2}\b/gi) || [];
  // A numeric date such as 10.12.2026 begins with a dot-separated pair
  // that also looks like a clock time (10.12). Remove date tokens before
  // counting distinct time mentions, or a single booking looks ambiguous.
  const flatWithoutDates = flat.replace(/\b\d{1,2}[\/.-]\d{1,2}[\/.-](?:20)?\d{2}\b/g, " ");
  const timeMentions = flatWithoutDates.match(/\b(?:[01]?\d|2[0-3])[:.]\d{2}\s*(?:am|pm)?\b|\b(?:1[0-2]|0?[1-9])\s*(?:am|pm)\b/gi) || [];
  // A single WhatsApp message can advertise two separate bookings. The old
  // Admin APK selects the first vehicle but can combine it with the last route;
  // keep such messages in Review rather than publishing a mixed duty.
  parsed.multipleBookingCandidate = uniqueVehicles.length > 1 ||
    pickupLabelCount > 1 || dropLabelCount > 1 ||
    dateMentions.length > 1 || timeMentions.length > 1;
  parsed.vehicleType = uniqueVehicles.length === 1 ? uniqueVehicles[0] : "";

  const tripOptions = [
    [/\b(?:round[\s-]*trip|return\s*trip|return\s*booking|aana\s*jana)\b|आना.?जाना|राउंड ट्रिप/i, "round_trip"],
    [/\b(?:local\s*(?:booking|duty)?|city\s*booking)\b|लोकल बुकिंग|सिटी बुकिंग/i, "local_booking"],
    [/\b(?:one[\s-]*way|one[\s-]*side|single\s*side|drop\s*only)\b|वन वे|वन साइड|वन साईड|ड्रॉप/i, "one_way"]
  ].filter(([rx]) => rx.test(flat));
  // Trip Type never blocks import. When it is missing or conflicting, use ONE WAY.
  if (tripOptions.length === 1) parsed.tripType = tripOptions[0][1];
  else parsed.tripType = "one_way";

  let dm = flat.match(/\b(\d{1,2})[\/.-](\d{1,2})[\/.-](20\d{2}|\d{2})\b/);
  if (dm) parsed.dutyDate = (dm[3].length === 2 ? "20" + dm[3] : dm[3]) + "-" + dm[2].padStart(2, "0") + "-" + dm[1].padStart(2, "0");
  else {
    dm = flat.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/);
    if (dm) parsed.dutyDate = dm[0];
    else {
      // Support formats such as "Dec 10, 2026" and "10 December 2026".
      const monthNames = "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
      const monthFirst = flat.match(new RegExp("\\b(" + monthNames + ")\\s+(\\d{1,2})(?:st|nd|rd|th)?[,]?\\s+(20\\d{2})\\b", "i"));
      const dayFirst = flat.match(new RegExp("\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(" + monthNames + ")\\s+(20\\d{2})\\b", "i"));
      const monthMatch = monthFirst || dayFirst;
      if (monthMatch) {
        const monthText = monthFirst ? monthMatch[1] : monthMatch[2];
        const dayText = monthFirst ? monthMatch[2] : monthMatch[1];
        const yearText = monthFirst ? monthMatch[3] : monthMatch[3];
        const monthNumber = new Date(monthText + " 1, " + yearText).getMonth() + 1;
        if (monthNumber >= 1 && monthNumber <= 12) {
          parsed.dutyDate = yearText + "-" + String(monthNumber).padStart(2, "0") + "-" + String(Number(dayText)).padStart(2, "0");
        }
      }
    }
  }
  if (!parsed.dutyDate && /\b(tomorrow|kal)\b|कल|आने वाले कल/i.test(flat)) {
    const base = getIndiaDutyTimeDefaults(now, 0);
    const [year, month, day] = base.todayDate.split("-").map(Number);
    parsed.dutyDate = new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
  } else if (!parsed.dutyDate && /\b(today|aaj)\b|आज/i.test(flat)) {
    parsed.dutyDate = getIndiaDutyTimeDefaults(now, 0).todayDate;
  }

  const combinedDateTimeLineIndex = lines.findIndex(x => /^(?:pickup\s+)?date\s*(?:&|and)\s*time\s*[:=_-]/i.test(x));
  const explicitTimeLineIndex = lines.findIndex(x => /^(?:pickup\s+)?time\s*[:=_-]/i.test(x));
  const timeSourceLineIndex = combinedDateTimeLineIndex >= 0 ? combinedDateTimeLineIndex : explicitTimeLineIndex;
  const timeSourceText = timeSourceLineIndex >= 0
    ? [lines[timeSourceLineIndex], lines[timeSourceLineIndex + 1] || ""].join(" ")
    : flat;
  // Dates such as 10.12.2026 must not be mistaken for 10:12.
  const timeSourceWithoutDates = timeSourceText.replace(/\b\d{1,2}[\/.-]\d{1,2}[\/.-](?:20)?\d{2}\b/g, " ");
  let tm = timeSourceWithoutDates.match(/\b(1[0-2]|0?[1-9])[:.]([0-5]\d)\s*[\s-]*(am|pm)\b/i);
  if (tm) {
    let h = +tm[1];
    if (tm[3].toLowerCase() === "pm" && h < 12) h += 12;
    if (tm[3].toLowerCase() === "am" && h === 12) h = 0;
    parsed.dutyTime = String(h).padStart(2, "0") + ":" + tm[2];
  } else {
    tm = timeSourceWithoutDates.match(/\b([01]?\d|2[0-3])[:.]([0-5]\d)\b/);
    if (tm) {
      let h = +tm[1];
      // Interpret bare clock times with Hindi/English day-part context.
      if (/(दोपहर|शाम|रात|evening|night|pm)/i.test(timeSourceText) && h < 12) h += 12;
      if (/(सुबह|morning|am)/i.test(timeSourceText) && h === 12) h = 0;
      parsed.dutyTime = String(h).padStart(2, "0") + ":" + tm[2];
    } else {
      tm = timeSourceWithoutDates.match(/\b(1[0-2]|0?[1-9])[\s-]*(am|pm)\b/i);
      if (tm) {
        let h = +tm[1];
        if (tm[2].toLowerCase() === "pm" && h < 12) h += 12;
        if (tm[2].toLowerCase() === "am" && h === 12) h = 0;
        parsed.dutyTime = String(h).padStart(2, "0") + ":00";
      } else {
        // Do not put an ASCII \\b after Devanagari "बजे"; it is not an ASCII word character.
        tm = timeSourceWithoutDates.match(/\b(1[0-2]|0?[1-9])(?:[:.]([0-5]\d))?\s*(?:बजे|baje)/i);
        if (tm) {
          let h = +tm[1];
          if (/(शाम|रात|evening|night|pm)/i.test(flat) && h < 12) h += 12;
          if (/(सुबह|morning|am)/i.test(flat) && h === 12) h = 0;
          parsed.dutyTime = String(h).padStart(2, "0") + ":" + (tm[2] || "00");
        }
      }
    }
  }

  const fare = flat.match(/(?:driver\s*payment|payment|payout|fare|amount|भाड़ा|किराया|पेमेंट)\s*[:=₹-]?\s*₹?\s*([\d,]+)/i);
  if (fare) parsed.payoutRupees = fare[1].replace(/,/g, "");

  parsed.isPromotional = isWhatsAppPromotionalMessage(original);
  parsed.isDriverRecruitment = isWhatsAppDriverRecruitmentMessage(original);
  parsed.isSupplyOffer = isWhatsAppSupplyOfferMessage(original);
  parsed.isNonPassengerMessage = isWhatsAppNonPassengerMessage(original);
  parsed.isDutyRequest = !parsed.isNonPassengerMessage && isWhatsAppDutyRequestMessage(original);
  const urgentSignal = /\b(?:urgent|urgently|immediate|immediately|asap|right\s+now|now|abhi|turant|tatkal|tatkaal|jaldi|foran)\b|अभी|तुरंत|तत्काल|फौरन|जल्दी|अर्जेंट/i.test(original);
  const structuredScheduledDuty = Boolean(
    parsed.pickupCity && parsed.dropCity && parsed.vehicleType &&
    parsed.dutyDate && parsed.dutyTime && parsed.contactPhone
  );
  const structuredUrgentDuty = Boolean(
    parsed.pickupCity && parsed.dropCity && parsed.vehicleType &&
    parsed.contactPhone && urgentSignal
  );
  // A complete, structured booking is a genuine duty even when the group
  // writes "Booking" instead of the word "Required". Explicit availability,
  // empty-vehicle, recruitment and promotional messages remain excluded by
  // the existing duty/non-passenger classifiers.
  parsed.isPassengerDemand = parsed.isDutyRequest && (
    isExplicitWhatsAppPassengerDemand(original) ||
    structuredScheduledDuty ||
    structuredUrgentDuty
  );
  parsed.isUrgentRequest = parsed.isPassengerDemand && (
    isUrgentWhatsAppDutyRequest(original) || structuredUrgentDuty
  );
  // Do not invent a pickup time for urgent messages. Both date and time are
  // mandatory for publishing; incomplete urgent requests remain in Pending Review.
  parsed.urgentAutoScheduled = false;

  const parsedDate = parsed.dutyDate ? new Date(parsed.dutyDate + "T00:00:00.000Z") : null;
  const validDate = !!parsed.dutyDate && /^20\d{2}-\d{2}-\d{2}$/.test(parsed.dutyDate) &&
    parsedDate && !Number.isNaN(parsedDate.getTime()) && parsedDate.toISOString().slice(0, 10) === parsed.dutyDate;
  const validTime = !!parsed.dutyTime && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(parsed.dutyTime);
  const validContact = /^[6-9]\d{9}$/.test(String(parsed.contactPhone || ""));
  // Do not auto-publish a stale message whose scheduled pickup is already
  // more than 48 hours past. The duty retention job would remove it almost
  // immediately, leaving the WhatsApp inbox marked Published with no User-App
  // duty. Keep it for Admin review instead. A booking within the 48-hour
  // retention window still follows the normal Booked/Expired lifecycle.
  const scheduledAtIst = validDate && validTime
    ? new Date(parsed.dutyDate + "T" + parsed.dutyTime + ":00+05:30")
    : null;
  parsed.scheduleTooOld = Boolean(
    scheduledAtIst &&
    !Number.isNaN(scheduledAtIst.getTime()) &&
    scheduledAtIst.getTime() <= now.getTime() - 48 * 60 * 60 * 1000
  );
  parsed.complete = Boolean(
    parsed.isDutyRequest &&
    !parsed.multipleBookingCandidate &&
    parsed.pickupCity &&
    parsed.dropCity &&
    parsed.vehicleType &&
    validDate && validTime && validContact
  );
  return parsed;
}
async function autoPublishWhatsAppInboxDuty(inboxId, parsed, adminName) {
  if (!isWhatsAppDutyImportEnabled()) return { published: false, reason: "whatsapp_import_paused" };
  if (parsed?.isPromotional) return { published: false, reason: "promotional_message" };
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
    if (isWhatsAppNonPassengerMessage(source.message_text)) {
      await client.query("ROLLBACK"); open = false;
      return { published: false, reason: "promotional_or_available_vehicle" };
    }
    // parsed.complete checks pickup, drop, vehicle, date, time and one contact.
    // Do not add passenger-wording or pickup!=drop restrictions here:
    // LOCAL bookings are valid, and "Duty Uplabdh Hai" is supported.
    if (!parsed?.complete ||
        !parsed.pickupCity || !parsed.dropCity || !parsed.vehicleType ||
        !parsed.dutyDate || !parsed.dutyTime ||
        !/^[6-9]\d{9}$/.test(String(parsed.contactPhone || ""))) {
      await client.query("ROLLBACK"); open = false; return { published: false, reason: "incomplete" };
    }
    const vendor = await client.query("SELECT id FROM users WHERE right(regexp_replace(COALESCE(phone,''),'[^0-9]','','g'),10)=$1 AND role_mode IN ('vendor','both') LIMIT 2", [vendorPhone]);
    if (vendor.rowCount !== 1) { await client.query("ROLLBACK"); open = false; return { published: false, reason: "vendor_account_mismatch" }; }
    const sourceHash = createWhatsAppSourceMessageHash(source.message_text, parsed.contactPhone);
    const tripType = ["one_way", "round_trip", "local_booking"].includes(parsed.tripType)
      ? parsed.tripType : "one_way";
    const sourceIdentityKey = createWhatsAppDutyIdentityKey({ ...parsed, tripType }, parsed.contactPhone);
    const duty = await client.query(
      'INSERT INTO duties(user_id,role_posted_as,pickup_city,drop_city,vehicle_type,trip_type,duty_date,duty_time,payout_paise,notes_private,distance_label,source_type,source_group,source_poster_name,source_poster_phone,source_message_hash,source_identity_key) ' +
      "VALUES($1,'vendor',$2,$3,$4,$5,$6,$7,$8,$9,'लगभग दूरी','whatsapp',NULL,$10,$11,$12,$13) " +
      "ON CONFLICT DO NOTHING RETURNING id",
      [vendor.rows[0].id, parsed.pickupCity, parsed.dropCity, parsed.vehicleType, tripType, parsed.dutyDate || null, parsed.dutyTime ? parsed.dutyTime + ":00" : null,
       parsed.payoutRupees === "" ? null : Math.round(Number(parsed.payoutRupees) * 100), String(source.message_text).slice(0, 1000),
       getWhatsAppPosterName(source.sender_name, source.group_name), parsed.contactPhone, sourceHash, sourceIdentityKey]
    );
    if (duty.rowCount) {
      dutyId = duty.rows[0].id; inserted = true;
      await client.query("UPDATE admin_whatsapp_duties SET status='published',duty_id=$2,reviewed_at=now() WHERE id=$1", [inboxId, dutyId]);
      await client.query("INSERT INTO audit_log(action,subject_type,subject_id,details) VALUES('whatsapp_duty_published','duty',$1,$2)",
        [String(dutyId), JSON.stringify({
          inboxId, admin: adminName || "admin", autoPublished: true,
          urgentAutoScheduled: parsed.urgentAutoScheduled === true,
          dutyDate: parsed.dutyDate, dutyTime: parsed.dutyTime
        })]);
    } else {
      const existing = await client.query(
        "SELECT id FROM duties WHERE ($1::text IS NOT NULL AND source_identity_key=$1) OR source_message_hash=$2 ORDER BY CASE WHEN source_identity_key=$1 THEN 0 ELSE 1 END LIMIT 1",
        [sourceIdentityKey, sourceHash]
      );
      if (!existing.rowCount) throw new Error("WhatsApp duplicate detected but existing duty was not found");
      dutyId = existing.rows[0].id;
      await client.query("UPDATE admin_whatsapp_duties SET status='published',duty_id=$2,reviewed_at=now() WHERE id=$1", [inboxId, dutyId]);
      await client.query("INSERT INTO audit_log(action,subject_type,subject_id,details) VALUES('whatsapp_duty_duplicate_skipped','duty',$1,$2)",
        [String(dutyId), JSON.stringify({
          inboxId, admin: adminName || "admin", autoPublished: true, duplicate: true,
          urgentAutoScheduled: parsed.urgentAutoScheduled === true,
          dutyDate: parsed.dutyDate, dutyTime: parsed.dutyTime
        })]);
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
    // Acknowledge-but-discard paused notifications so the existing Admin APK clears
    // its local notification queue without retry loops or HTTP errors. No DB row is created.
    if (!isWhatsAppDutyImportEnabled()) {
      return res.status(200).json({
        ok: true, duplicate: true, paused: true, imported: false,
        message: "WhatsApp Duty Import फिलहाल रोका गया है।"
      });
    }
    await ensureWhatsAppInboxSchema();
    const groupName = String(req.body.groupName || "").trim().slice(0,180);
    const senderName = String(req.body.senderName || "").trim().slice(0,180);
    const senderPhone = String(req.body.senderPhone || "").replace(/\D/g,"").slice(-10);
    const message = String(req.body.message || req.body.messageText || "").trim().slice(0,5000);
    if (!groupName || !message) return res.status(400).json({error:"WhatsApp group and message are required"});
    const contactPhone = extractIndianMobile(message) || extractIndianMobile(senderPhone);
    const hash = createWhatsAppSourceMessageHash(message, contactPhone || senderPhone);
    const isPromotional = isWhatsAppPromotionalMessage(message);
    const isAvailableVehicle = isWhatsAppAvailableVehicleMessage(message);
    const isDutyCandidate = !isPromotional && !isAvailableVehicle && isWhatsAppDutyRequestMessage(message);
    // Do not flood Pending Review with normal group conversation. Only messages
    // that look like a duty request/lead enter the review workflow.
    const initialStatus = isDutyCandidate ? "pending" : "ignored";
    const result = await queryWhatsAppInboxInsertWithRetry(`INSERT INTO admin_whatsapp_duties(group_name,sender_name,sender_phone,message_text,message_hash,status)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(message_hash) DO UPDATE SET status='pending',reviewed_at=NULL WHERE admin_whatsapp_duties.status='ignored' AND admin_whatsapp_duties.reviewed_at IS NULL AND $6='pending' RETURNING id,status`,
      [groupName,senderName||null,/^[6-9]\d{9}$/.test(senderPhone)?senderPhone:null,message,hash,initialStatus]);
    if (isPromotional) {
      await pool.query("UPDATE admin_whatsapp_duties SET status='ignored',duty_id=NULL,reviewed_at=now() WHERE message_hash=$1 AND status='pending'",[hash]);
    }
    let autoPublish = null;
    let parsed = null;
    if (result.rowCount && initialStatus === "pending") {
      parsed = parseWhatsAppDutyForAutoPublish(message, senderPhone);
      if (parsed.complete) {
        try { autoPublish = await autoPublishWhatsAppInboxDuty(result.rows[0].id, parsed, req.admin?.username || "admin"); }
        catch (autoError) {
          console.warn("WhatsApp automatic publish deferred; message remains available for Admin review:", JSON.stringify({ inboxId: result.rows[0].id, message: autoError.message || "Unknown error" }));
          autoPublish = { published: false, reason: "publish_error" };
        }
      }
    }
    if (result.rowCount && initialStatus === "pending") {
      if (autoPublish?.published) {
        await recordWhatsAppAdminNotification(
          "WhatsApp ड्यूटी Auto-Publish हुई",
          groupName + " — " + parsed?.pickupCity + " से " + parsed?.dropCity + " (Duty #" + autoPublish.dutyId + ")",
          "whatsapp_published"
        );
      } else {
        await recordWhatsAppAdminNotification(
          "नई WhatsApp Entry Pending Review में",
          groupName + " — " + message.slice(0, 760),
          "whatsapp_pending"
        );
      }
    }
    return res.status(201).json({ok:true,duplicate:!result.rowCount,ignored:!isDutyCandidate,item:result.rows[0]||null,autoPublished:autoPublish?.published===true,dutyId:autoPublish?.dutyId||null});
  } catch(e) { next(e); }
});
// Add server-normalized hints to the existing Admin APK response without changing
// its packaged UI or writing synthetic text back into the original inbox record.
function enrichWhatsAppAdminReviewText(row) {
  const raw = String(row?.message_text || "");
  const parsed = parseWhatsAppDutyForAutoPublish(raw, row?.sender_phone || "");
  if (!parsed.isDutyRequest) return raw;

  const additions = [];
  let responseText = raw;
  if (parsed.multipleBookingCandidate) {
    // The installed APK auto-publishes any message it can parse as complete.
    // Space the contact digits only in the review response for ambiguous
    // multi-booking or >48-hour-stale messages so they cannot bypass review.
    // The original inbox message remains unchanged in the database.
    responseText = raw.replace(/(?:\+?91[\s-]?)?([6-9]\d{9})(?!\d)/g, match => {
      const digits = match.replace(/\D/g, "").slice(-10);
      return digits.length === 10 ? digits.slice(0, 5) + " " + digits.slice(5) : match;
    });
    if (parsed.multipleBookingCandidate) {
      additions.push("एक संदेश में एक से अधिक booking/vehicle/date/time मिले हैं। गलत route मिलाकर publish होने से रोकने के लिए इसे Pending Review में रखा है। एक booking चुनकर details जाँचें और contact number manually भरें।");
    }
  }
  const acceptedPhone = String(parsed.contactPhone || "");
  if (extractUniqueIndianMobiles(raw).length > 1 && /^[6-9]\d{9}$/.test(acceptedPhone)) {
    // The installed APK parser only accepts one contact. Keep the first
    // selected contact visible in the review response and mask alternatives.
    responseText = raw.replace(/(?:\+?91[\s-]?)?([6-9]\d{9})(?!\d)/g, match => {
      const digits = match.replace(/\D/g, "");
      const mobile = digits.length > 10 ? digits.slice(-10) : digits;
      return mobile === acceptedPhone ? acceptedPhone : "[alternate contact omitted]";
    });
  }
  const routeLineVisible = responseText.split(/\r?\n/).some(line =>
    line.toLocaleLowerCase("en-IN").includes(String(parsed.pickupCity || "").toLocaleLowerCase("en-IN")) &&
    line.toLocaleLowerCase("en-IN").includes(String(parsed.dropCity || "").toLocaleLowerCase("en-IN")) &&
    /\b(?:to|se)\b|से/i.test(line)
  );
  if (parsed.pickupCity && parsed.dropCity && !routeLineVisible)
    additions.push(parsed.pickupCity + " to " + parsed.dropCity);

  const hasAbsoluteDate =
    /\b20\d{2}-\d{2}-\d{2}\b|\b\d{1,2}[\/.-]\d{1,2}[\/.-](?:20)?\d{2}\b/.test(responseText);
  if (parsed.dutyDate && !hasAbsoluteDate)
    additions.push("Date: " + parsed.dutyDate);

  const hasVisibleTime =
    /\b(?:[01]?\d|2[0-3])[:.]\d{2}\s*(?:am|pm)?\b|\b(?:1[0-2]|0?[1-9])\s*(?:am|pm)\b/i.test(responseText);
  if (parsed.dutyTime && !hasVisibleTime)
    additions.push("Time: " + parsed.dutyTime);

  // The installed APK parser reads numbers from message_text, not sender_phone.
  // Use the sender number only when the original message contains no number;
  // never choose one if multiple contact numbers are present.
  if (extractUniqueIndianMobiles(raw).length === 0 &&
      /^[6-9]\d{9}$/.test(String(parsed.contactPhone || "")))
    additions.push("Contact Number: " + parsed.contactPhone);

  // Exact aliases understood by the installed APK's existing parser can be
  // surfaced as a hint; other vehicle names remain untouched for manual review.
  const apkVehicleTypes = new Set([
    "Innova Crysta", "Innova", "Ertiga", "Dzire", "Swift",
    "Sedan", "SUV", "Hatchback", "Bolero", "Tempo Traveller"
  ]);
  // This check is deliberately limited to aliases understood by the old
  // Admin APK parser. Devanagari and misspelled Roman-Hindi variants are NOT
  // understood there, even though the server parser normalizes them correctly.
  const apkRecognizesVehicle =
    /\b(?:innova|crysta|ertiga|ertica|artiga|dzire|desire|dezire|swift|sedan|sadan|sedaan|suv|hatchback|bolero|tempo|traveller)\b/i.test(raw);
  if (apkVehicleTypes.has(parsed.vehicleType) && !apkRecognizesVehicle)
    additions.push("Vehicle: " + parsed.vehicleType);

  return additions.length
    ? "[Server extracted details for Admin review]\n" + additions.join("\n") + "\n\n" + responseText
    : responseText;
}

app.get("/api/admin/whatsapp-duties", requireAdmin, async (req,res,next) => {
  try {
    await ensureWhatsAppInboxSchema();
    const status = ["pending","published","ignored"].includes(String(req.query.status||"")) ? String(req.query.status) : "pending";

    // Restore recent, not-manually-reviewed messages that an older classifier
    // incorrectly marked ignored. Parser improvements can recover them without
    // requiring WhatsApp to resend the original notification.
    if (status === "pending") {
      const ignoredCandidates = await pool.query(
        "SELECT id,message_text,sender_phone FROM admin_whatsapp_duties " +
        "WHERE status='ignored' AND reviewed_at IS NULL AND created_at >= now() - INTERVAL '14 days' " +
        "ORDER BY created_at DESC LIMIT 500"
      );
      for (const item of ignoredCandidates.rows) {
        if (isWhatsAppPromotionalMessage(item.message_text) || !isWhatsAppDutyRequestMessage(item.message_text)) continue;
        const restored = await pool.query(
          "UPDATE admin_whatsapp_duties SET status='pending' WHERE id=$1 AND status='ignored' AND reviewed_at IS NULL RETURNING id",
          [item.id]
        );
        if (restored.rowCount) {
          const parsed = parseWhatsAppDutyForAutoPublish(item.message_text, item.sender_phone || "");
          if (parsed.complete) {
            try { await autoPublishWhatsAppInboxDuty(item.id, parsed, req.admin?.username || "admin"); }
            catch (error) {
              console.warn("Recovered WhatsApp candidate auto-publish deferred:", JSON.stringify({
                inboxId: item.id, message: error.message || "Unknown error"
              }));
            }
          }
        }
      }

      // Retry complete pending records after earlier parser or temporary publish failures.
      const retry = await pool.query(
        "SELECT id,message_text,sender_phone FROM admin_whatsapp_duties WHERE status='pending' ORDER BY created_at ASC LIMIT 200"
      );
      for (const item of retry.rows) {
        // Pending Review is an Admin-controlled queue. A background refresh
        // must never demote a saved entry to ignored merely because a stricter
        // classifier cannot decide it; it may only auto-publish a fully parsed
        // and validated duty. Incomplete/ambiguous entries remain for review.
        const parsed = parseWhatsAppDutyForAutoPublish(item.message_text, item.sender_phone || "");
        if (!parsed.complete) continue;
        try {
          await autoPublishWhatsAppInboxDuty(item.id, parsed, req.admin?.username || "admin");
        } catch (error) {
          console.warn("WhatsApp pending auto-publish retry deferred:", JSON.stringify({
            inboxId: item.id, message: error.message || "Unknown error"
          }));
        }
      }
    }

    const r = await pool.query(`SELECT id,group_name,sender_name,sender_phone,message_text,status,duty_id,created_at
      FROM admin_whatsapp_duties WHERE status=$1 ORDER BY created_at DESC LIMIT 2000`,[status]);
    const duties = r.rows.map(row => ({ ...row, message_text: enrichWhatsAppAdminReviewText(row) }));
    res.json({duties});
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
    const vehicle = String(b.vehicleType || b.vehicle || "").trim().slice(0,80);
    const requestedTripType = String(b.tripType || "").trim();
    const trip = ["one_way","round_trip","local_booking"].includes(requestedTripType)
      ? requestedTripType : "one_way";
    let dutyTime = String(b.dutyTime || "").trim();
    let dutyDate = String(b.dutyDate || "").trim();
    if (!pickup || !drop || !vehicle || /^not specified$/i.test(vehicle))
      return res.status(400).json({error:"Pickup, drop और vehicle की जानकारी जरूरी है"});
    if (!dutyTime) return res.status(422).json({error:"ड्यूटी का समय नहीं मिला। समय भरकर ही Publish करें; entry Pending Review में रहेगी।"});
    if (!dutyDate) return res.status(422).json({error:"ड्यूटी की तारीख नहीं मिली। तारीख भरकर ही Publish करें; entry Pending Review में रहेगी।"});
    if (!/^20\d{2}-\d{2}-\d{2}$/.test(dutyDate))
      return res.status(400).json({error:"Duty date must use YYYY-MM-DD format"});
    const dateCheck = new Date(dutyDate + "T00:00:00.000Z");
    if (Number.isNaN(dateCheck.getTime()) || dateCheck.toISOString().slice(0,10) !== dutyDate)
      return res.status(400).json({error:"Duty date is not a valid calendar date"});
    if (!/^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(dutyTime))
      return res.status(400).json({error:"Duty time must use 24-hour format"});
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
    if (isWhatsAppNonPassengerMessage(inbox.rows[0].message_text)) {
      await client.query("UPDATE admin_whatsapp_duties SET status='ignored',duty_id=NULL,reviewed_at=now() WHERE id=$1",[id]);
      await client.query("COMMIT"); transactionOpen = false;
      client.release(); client = null;
      return res.json({ok:true,ignored:true,reason:"Recruitment, availability, supply-offer and promotional messages are not passenger bookings"});
    }

    // The installed Admin APK's local urgent parser used to replace the
    // date/time on every urgent message with a +30 minute slot. Use the
    // server's original-message parse as authoritative for urgent duties:
    // preserve an explicit schedule, and add +30 minutes only when BOTH
    // date and time were absent. A partial schedule stays Pending Review.
    const sourceSchedule = parseWhatsAppDutyForAutoPublish(
      inbox.rows[0].message_text,
      inbox.rows[0].sender_phone || ""
    );
    if (sourceSchedule.isUrgentRequest) {
      if (!sourceSchedule.dutyDate || !sourceSchedule.dutyTime) {
        await client.query("ROLLBACK"); transactionOpen = false;
        client.release(); client = null;
        return res.status(422).json({
          error: "Urgent duty की तारीख या समय अधूरा है। दोनों न होने पर ही 30 मिनट का समय अपने-आप लगेगा; अधूरी entry Pending Review में रहेगी।"
        });
      }
      dutyDate = sourceSchedule.dutyDate;
      dutyTime = sourceSchedule.dutyTime;
      const authoritativeDate = new Date(dutyDate + "T00:00:00.000Z");
      if (!/^20\\d{2}-\\d{2}-\\d{2}$/.test(dutyDate) ||
          Number.isNaN(authoritativeDate.getTime()) ||
          authoritativeDate.toISOString().slice(0, 10) !== dutyDate ||
          !/^(?:[01]\\d|2[0-3]):[0-5]\\d$/.test(dutyTime)) {
        await client.query("ROLLBACK"); transactionOpen = false;
        client.release(); client = null;
        return res.status(422).json({error:"Urgent duty का server-parsed date/time सही नहीं है। Entry Pending Review में रखी गई है।"});
      }
    }
    // This is the explicit Admin "Review complete – Publish" path.
    // The Admin has supplied and the API has already validated pickup, drop,
    // vehicle, optional trip type (defaulting to ONE WAY), date, time and contact above. Do not reject a manually
    // reviewed duty merely because its WhatsApp text omits REQUIRED/NEED wording.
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
app.post("/api/duties/import/whatsapp", requireAuth, async (req, res, next) => {
  try {
    if (!isWhatsAppDutyImportEnabled()) {
      return res.status(423).json({error:"WhatsApp Group Duty Import फिलहाल रोका गया है।"});
    }
    await ensureWhatsAppDutySchema();
    await ensureWhatsAppInboxSchema();
    const groupName = String(req.body.groupName || "").trim().slice(0, 180);
    const senderName = String(req.body.senderName || "").trim().slice(0, 180);
    const senderPhone = String(req.body.senderPhone || "").replace(/\D/g, "").slice(-10);
    const message = String(req.body.message || "").trim().slice(0, 5000);
    if (!groupName || !message) return res.status(400).json({ error: "WhatsApp group and message are required" });
    if (isWhatsAppPromotionalMessage(message)) {
      return res.json({ ok: true, ignored: true, reason: "Promotional or advertising WhatsApp messages are not duties and were not published" });
    }
    if (isWhatsAppAvailableVehicleMessage(message)) {
      return res.json({ ok: true, ignored: true, reason: "Available vehicle information is not a duty and was not published" });
    }
    if (!isWhatsAppDutyRequestMessage(message)) {
      return res.json({ ok: true, ignored: true, reason: "WhatsApp message does not contain a recognizable duty request or booking lead" });
    }

    const parsed = parseWhatsAppDutyForAutoPublish(message, senderPhone);
    const contactPhone = parsed.contactPhone || "";
    const hash = createWhatsAppSourceMessageHash(message, contactPhone || senderPhone);
    if (!parsed.complete) {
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
        duplicate: !pending.rowCount,
        inboxId: pending.rows[0]?.id || null,
        reason: "Pickup, drop, date, time, mobile, vehicle type या duty requirement अधूरी है; entry Pending Review में रखी गई है"
      });
    }

    const tripType = parsed.tripType || "one_way";
    const sourceIdentityKey = createWhatsAppDutyIdentityKey({ ...parsed, tripType }, contactPhone);
    const inserted = await pool.query(
      "INSERT INTO duties(user_id,role_posted_as,pickup_city,drop_city,vehicle_type,trip_type,duty_date,duty_time,payout_paise,notes_private,distance_label,source_type,source_group,source_poster_name,source_poster_phone,source_message_hash,source_identity_key) VALUES($1,'vendor',$2,$3,$4,$5,$6,$7,$8,$9,'लगभग दूरी','whatsapp',NULL,$10,$11,$12,$13) ON CONFLICT DO NOTHING RETURNING id,created_at,status",
      [
        req.auth.user_id, parsed.pickupCity, parsed.dropCity, parsed.vehicleType, tripType,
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
      "गुड़िया टैक्सी पार्टनर पर नई ड्यूटी",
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
    const city = String(req.query.city || "").trim().slice(0, 120);
    const result = await pool.query(
      "SELECT v.id,v.user_id,v.vehicle_type,v.vehicle_model,v.registration_number," +
      "v.city,v.seats,v.available_from,v.available_until,v.notes,v.created_at," +
      "u.name AS owner_name,u.phone AS owner_phone,(v.user_id=$2) AS is_owner " +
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
  return {
    unpaidDutyLock: clean(parsed.unpaidDutyLock, 500),
    announcement: clean(parsed.announcement, 500),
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
          ) AS is_expired
         FROM duties WHERE id=$1 FOR UPDATE`,
        [id]
      );
      if (!found.rowCount) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "ड्यूटी नहीं मिली" });
      }
      const duty = found.rows[0];
      if (duty.is_expired === true && ["open","accepted"].includes(duty.status)) {
        const expired = await client.query(
          "UPDATE duties SET status=CASE WHEN accepted_by_user_id IS NULL THEN 'expired' ELSE 'booked' END, auto_booked_at=COALESCE(auto_booked_at,now()) WHERE id=$1 AND status IN ('open','accepted') RETURNING id,status",
          [id]
        );
        await client.query("COMMIT");
        if (expired.rowCount) broadcastDutyUpdate();
        return res.status(409).json({
          error: expired.rows[0]?.status === 'booked'
            ? "ड्यूटी का समय निकल चुका है और पहले से स्वीकार की गई थी, इसलिए Booked रखी गई है।"
            : "ड्यूटी का निर्धारित समय निकल चुका है। किसी ने स्वीकार नहीं किया था, इसलिए इसे Expired रखा गया है।",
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
const UPI_PLANS = { 1: 51, 3: 151, 6: 301 };
app.post(
  "/api/membership/payments",
  requireAuth,
  rateLimit({ windowMs: 60 * 60_000, limit: 8 }),
  async (req, res, next) => {
    try {
      const months = req.body.months == null ? 1 : Number(req.body.months);
      const amount = UPI_PLANS[months];
      const utr = String(req.body.utr || "")
        .trim()
        .replace(/\s+/g, "");
      if (!amount)
        return res.status(400).json({ error: "सही सदस्यता प्लान चुनें।" });
      if (!/^[A-Za-z0-9-]{8,40}$/.test(utr))
        return res
          .status(400)
          .json({ error: "UPI Transaction ID / UTR सही नहीं है।" });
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
      plans: [
        { months: 1, amountRupees: 51 },
        { months: 3, amountRupees: 151 },
        { months: 6, amountRupees: 301 },
      ],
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
async function loadPayments(){const msg=document.getElementById('msg'),list=document.getElementById('list');msg.textContent='लोड हो रहा है…';try{const d=await call('/api/admin/membership/payments/pending');list.innerHTML=(d.payments||[]).map(p=>'<div style="background:white;border:1px solid #ccdce4;border-radius:12px;padding:14px;margin:12px 0"><b>'+esc(p.user_name||'User')+'</b> · '+esc(p.phone)+'<p>प्लान: '+esc(p.plan_months)+' महीने · ₹'+esc(p.amount_rupees)+'</p><p>UTR: <b>'+esc(p.utr)+'</b></p><p>Request ID: '+Number(p.id)+' · '+esc(p.created_at)+'</p><input id="note-'+Number(p.id)+'" placeholder="नोट (वैकल्पिक)" style="width:100%;padding:9px;box-sizing:border-box"><div style="display:flex;gap:8px;margin-top:10px"><button onclick="review('+Number(p.id)+',\'approved\')" style="padding:10px;background:#087b62;color:white;border:0;border-radius:8px">भुगतान मिला — Approve</button><button onclick="review('+Number(p.id)+',\'rejected\')" style="padding:10px;background:#9d2c2c;color:white;border:0;border-radius:8px">Reject</button></div></div>').join('')||'<p>अभी कोई Pending भुगतान नहीं है।</p>';msg.textContent='Pending भुगतान: '+(d.payments||[]).length;}catch(e){msg.textContent='त्रुटि: '+e.message}}
async function review(id,status){if(status==='approved'&&!confirm('क्या आपने बैंक में रकम और UTR की पुष्टि कर ली है? पुष्टि के बाद सदस्यता सक्रिय होगी।'))return;const note=document.getElementById('note-'+id)?.value||'';try{const d=await call('/api/admin/membership/payments/'+id+'/review',{method:'POST',body:JSON.stringify({status,note})});document.getElementById('msg').textContent=d.message||'Updated';await loadPayments()}catch(e){document.getElementById('msg').textContent='त्रुटि: '+e.message}}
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
    const status = String(req.body.status || "");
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
        COUNT(*) FILTER (WHERE status='booked')::int AS booked_only,
        COUNT(*) FILTER (WHERE status='expired')::int AS expired,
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
      pool.query(`SELECT COUNT(*) FILTER(WHERE created_at>=date_trunc('day',now()))::int AS today,
        COUNT(*) FILTER(WHERE created_at>=now()-interval '7 days')::int AS last7days,
        COUNT(*) FILTER(WHERE created_at>=now()-interval '30 days')::int AS last30days FROM users`),
      pool.query(`SELECT COUNT(*) FILTER(WHERE created_at>=date_trunc('day',now()))::int AS today,
        COUNT(*) FILTER(WHERE created_at>=now()-interval '7 days')::int AS last7days,
        COUNT(*) FILTER(WHERE created_at>=now()-interval '30 days')::int AS last30days FROM duties`),
      pool.query(`SELECT COUNT(*) FILTER(WHERE created_at>=date_trunc('day',now()))::int AS today,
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
    const status = ["all", "open", "accepted", "booked", "expired", "completed", "cancelled"].includes(requestedStatus)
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
app.get("/api/admin/analytics", requireAdmin, async (_req, res, next) => { try { const periods = await pool.query(` SELECT period, (SELECT COUNT(*)::int FROM users u WHERE u.created_at >= now() - p.period_window) AS registrations, (SELECT COUNT(*)::int FROM duties d WHERE d.created_at >= now() - p.period_window) AS duties_posted, (SELECT COUNT(*)::int FROM duties d WHERE d.created_at >= now() - p.period_window AND d.status IN ('booked','accepted','completed')) AS duties_booked, (SELECT COUNT(*)::int FROM membership_payment_requests m WHERE m.created_at >= now() - p.period_window AND m.status = 'approved') AS payments_approved, (SELECT COUNT(*)::int FROM membership_payment_requests m WHERE m.created_at >= now() - p.period_window AND m.status = 'pending') AS payments_pending FROM (VALUES ('today', interval '1 day'), ('7_days', interval '7 days'), ('30_days', interval '30 days')) p(period, period_window) `); const summary = await pool.query(` SELECT (SELECT COUNT(*)::int FROM driver_documents WHERE status='pending') AS pending_verifications, (SELECT COUNT(*)::int FROM membership_payment_requests WHERE status='pending') AS pending_payments, (SELECT COUNT(*)::int FROM duties WHERE status='open') AS open_duties, (SELECT COUNT(*)::int FROM users WHERE created_at >= now()-interval '1 day') AS new_users_today `); res.json({ periods: periods.rows, summary: summary.rows[0] || {} }); } catch (e) { next(e); } }); app.get( "/api/admin/security/sessions", requireAdmin, async (_req, res, next) => { try { const r = await pool.query(` SELECT ds.user_id, u.name, u.phone, ds.device_id, ds.created_at, ds.last_seen_at, ds.revoked_at FROM device_sessions ds JOIN users u ON u.id=ds.user_id ORDER BY ds.last_seen_at DESC NULLS LAST LIMIT 300 `); res.json({ sessions: r.rows }); } catch (e) { next(e); } } ); app.get("/api/admin/backup/export", requireAdmin, async (_req, res, next) => { try { // Export only tables that exist; no schema mutation and no destructive operations.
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
      await client.query("ALTER TABLE duties ADD CONSTRAINT duties_status_check CHECK (status IN ('open','accepted','booked','expired','completed','cancelled'))");
      await client.query("CREATE INDEX IF NOT EXISTS duties_auto_booked_cleanup_idx ON duties(auto_booked_at, id) WHERE auto_booked_at IS NOT NULL");
      await client.query("CREATE INDEX IF NOT EXISTS duties_missing_schedule_expiry_idx ON duties(created_at,id) WHERE status IN ('open','accepted') AND (duty_date IS NULL OR duty_time IS NULL)"); await client.query( "ALTER TABLE duties DROP CONSTRAINT IF EXISTS duties_trip_type_check" ); await client.query( "ALTER TABLE duties ADD CONSTRAINT duties_trip_type_check CHECK (trip_type IN ('one_way','round_trip','local_booking'))" ); await client.query( "ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT" ); await client.query( "ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_code TEXT" ); await client.query( "ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by_user_id BIGINT REFERENCES users(id) ON DELETE SET NULL" ); await client.query( "ALTER TABLE users ADD COLUMN IF NOT EXISTS first_paid_membership_at TIMESTAMPTZ" ); await client.query( "ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_qualified_at TIMESTAMPTZ" ); await client.query(` UPDATE users SET referral_code='GTP' || upper(substr(md5(id::text || random()::text),1,10)) WHERE referral_code IS NULL `); await client.query( "CREATE UNIQUE INDEX IF NOT EXISTS users_referral_code_unique ON users(referral_code)" ); await client.query(` CREATE TABLE IF NOT EXISTS referral_reward_events ( id BIGSERIAL PRIMARY KEY, referrer_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, milestone INTEGER NOT NULL CHECK (milestone IN (15,50)), months_awarded INTEGER NOT NULL CHECK (months_awarded IN (1,2)), subscription_id BIGINT REFERENCES subscriptions(id) ON DELETE SET NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE(referrer_user_id,milestone) ) `); await client.query( "ALTER TABLE users ADD COLUMN IF NOT EXISTS vendor_verification TEXT NOT NULL DEFAULT 'not_submitted'" ); await client.query( "ALTER TABLE driver_documents ADD COLUMN IF NOT EXISTS encrypted_payload TEXT" ); await client.query( "ALTER TABLE driver_documents DROP CONSTRAINT IF EXISTS driver_documents_document_type_check" ); await client.query( "ALTER TABLE driver_documents ADD CONSTRAINT driver_documents_document_type_check CHECK (document_type IN ('aadhaar','vendor_aadhaar','driving_licence','vehicle_rc','vendor_gst','vendor_pan'))" ); await client.query(` CREATE TABLE IF NOT EXISTS membership_payment_requests ( id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, plan_months INTEGER NOT NULL CHECK (plan_months IN (1,3,6)), amount_rupees INTEGER NOT NULL CHECK (amount_rupees IN (51,151,301)), utr VARCHAR(40) NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')), admin_note TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), reviewed_at TIMESTAMPTZ, reviewed_by TEXT ) `); await client.query(` CREATE TABLE IF NOT EXISTS admin_membership_overrides ( user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, status TEXT NOT NULL CHECK (status IN ('paid','unpaid')), note TEXT NOT NULL DEFAULT '', updated_at TIMESTAMPTZ NOT NULL DEFAULT now() ) `); await client.query("CREATE TABLE IF NOT EXISTS admin_notifications (id BIGSERIAL PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'info', is_read BOOLEAN NOT NULL DEFAULT false, created_at TIMESTAMPTZ NOT NULL DEFAULT now())");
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
      "UPDATE duties SET status=CASE WHEN accepted_by_user_id IS NULL THEN 'expired' ELSE 'booked' END, " +
      "auto_booked_at=COALESCE(auto_booked_at,now()) " +
      "WHERE status IN ('open','accepted') AND (" +
      "(duty_date IS NOT NULL AND duty_time IS NOT NULL " +
      "AND ((duty_date + duty_time) AT TIME ZONE 'Asia/Kolkata') <= (now() - INTERVAL '30 minutes')) " +
      "OR ((duty_date IS NULL OR duty_time IS NULL) " +
      "AND created_at <= now() - INTERVAL '1 hour')) " +
      "RETURNING id, source_type, duty_date, status"
    );
    await client.query("COMMIT");
    if (result.rowCount > 0) {
      console.log("Automatically expired unaccepted duties and booked accepted duties:", result.rowCount);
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
  // Run every minute so duties are removed promptly after the 48-hour retention window.
  if (Date.now() - lastTerminalDutyCleanupAt < 60 * 1000) return 0;

  terminalDutyCleanupPromise = (async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Prevent concurrent Render instances from running the cleanup together.
      await client.query("SELECT pg_advisory_xact_lock($1)", [741029320]);
      const result = await client.query(`
        WITH old_duties AS (
          SELECT id
          FROM duties
          WHERE status IN ('booked','expired','cancelled','completed')
            AND (
              (duty_date IS NOT NULL AND duty_time IS NOT NULL
               AND ((duty_date + duty_time) AT TIME ZONE 'Asia/Kolkata') <= now() - INTERVAL '48 hours')
              OR
              ((duty_date IS NULL OR duty_time IS NULL)
               AND COALESCE(auto_booked_at, created_at + INTERVAL '1 hour') <= now() - INTERVAL '48 hours')
            )
          ORDER BY created_at, id
          LIMIT 1000
          FOR UPDATE SKIP LOCKED
        )
        DELETE FROM duties d
        USING old_duties old
        WHERE d.id=old.id
        RETURNING d.id
      `);
      await client.query("COMMIT");
      lastTerminalDutyCleanupAt = Date.now();
      if (result.rowCount > 0) {
        console.log("Automatically deleted terminal duties more than 48 hours past scheduled expiry:", result.rowCount);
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

// Reprocess complete WhatsApp bookings on the server even when the Admin
// screen is not open. Import still arrives through the existing Admin phone
// notification listener; this retry only handles rows already saved in inbox.
let whatsappPendingAutoRetryPromise = null;
async function retryPendingWhatsAppAutoPublish() {
  if (!databaseReady || !isWhatsAppDutyImportEnabled()) return 0;
  if (whatsappPendingAutoRetryPromise) return whatsappPendingAutoRetryPromise;

  whatsappPendingAutoRetryPromise = (async () => {
    const retry = await pool.query(
      "SELECT id,group_name,message_text,sender_phone FROM admin_whatsapp_duties " +
      "WHERE status='pending' ORDER BY created_at ASC LIMIT 200"
    );
    let publishedCount = 0;
    for (const item of retry.rows) {
      // Move only the two explicit exclusion classes to Ignored. Every other
      // incomplete or ambiguous entry remains visible in Pending Review.
      if (isWhatsAppPromotionalMessage(item.message_text) ||
          isWhatsAppAvailableVehicleMessage(item.message_text)) {
        await pool.query(
          "UPDATE admin_whatsapp_duties SET status='ignored',duty_id=NULL,reviewed_at=now() WHERE id=$1 AND status='pending'",
          [item.id]
        );
        continue;
      }
      // All other Pending Review entries are retained; they may be auto-
      // published only after the required route, vehicle, date, time and
      // contact details parse successfully.
      const parsed = parseWhatsAppDutyForAutoPublish(item.message_text, item.sender_phone || "");
      if (!parsed.complete) continue;
      try {
        const result = await autoPublishWhatsAppInboxDuty(item.id, parsed, "server_auto_retry");
        if (result?.published) {
          publishedCount++;
          await recordWhatsAppAdminNotification(
            "WhatsApp ड्यूटी Auto-Publish हुई",
            String(item.group_name || "WhatsApp Group") + " — " +
              parsed.pickupCity + " से " + parsed.dropCity + " (Duty #" + result.dutyId + ")",
            "whatsapp_published"
          );
        }
      } catch (error) {
        console.warn("Scheduled WhatsApp auto-publish retry deferred:", JSON.stringify({
          inboxId: item.id, message: error.message || "Unknown error"
        }));
      }
    }
    return publishedCount;
  })().finally(() => {
    whatsappPendingAutoRetryPromise = null;
  });
  return whatsappPendingAutoRetryPromise;
}

let whatsappPendingAutoRetryTimer = null;

function startDutyAutoBookingScheduler() {
  // Recheck already-imported Pending Review messages every 30 seconds.
  // Keep this separate from the 60-second maintenance scheduler so membership,
  // expiry and cleanup jobs do not run twice as often.
  if (!whatsappPendingAutoRetryTimer) {
    const retryWhatsAppInbox = async () => {
      try {
        const published = await retryPendingWhatsAppAutoPublish();
        if (published > 0) console.log("Scheduled WhatsApp pending auto-publish completed:", published);
      } catch (error) {
        console.error("Scheduled WhatsApp pending auto-publish failed:", error.message);
      }
    };
    void retryWhatsAppInbox();
    whatsappPendingAutoRetryTimer = setInterval(() => { void retryWhatsAppInbox(); }, 30 * 1000);
    if (typeof whatsappPendingAutoRetryTimer.unref === "function") whatsappPendingAutoRetryTimer.unref();
  }

  if (dutyAutoBookingTimer) return;
  const run = async () => {
    // Duty expiry is its own task: membership maintenance or cleanup failures
    // must never prevent overdue duties from changing to Expired/Booked.
    try {
      const changed = await autoBookExpiredDuties();
      if (changed > 0) {
        console.log("Duty status auto-update completed:", changed);
      }
    } catch (error) {
      console.error("Duty status auto-update failed:", error.message);
    }

    // Keep membership maintenance independent from duty-status transitions.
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
  dutyAutoBookingTimer = setInterval(() => { void run(); }, 60 * 1000);
  if (typeof dutyAutoBookingTimer.unref === "function") dutyAutoBookingTimer.unref();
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
