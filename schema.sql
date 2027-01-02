CREATE TABLE IF NOT EXISTS users (
  id BIGSERIAL PRIMARY KEY,
  phone VARCHAR(10) UNIQUE NOT NULL,
  password_hash TEXT,
  name TEXT NOT NULL DEFAULT '',
  role_mode TEXT NOT NULL DEFAULT 'both' CHECK (role_mode IN ('driver','vendor','both')),
  driver_verification TEXT NOT NULL DEFAULT 'not_submitted'
    CHECK (driver_verification IN ('not_submitted','pending','approved','rejected')),
  vendor_verification TEXT NOT NULL DEFAULT 'not_submitted'
    CHECK (vendor_verification IN ('not_submitted','pending','approved','rejected')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS device_sessions (
  id UUID PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS device_sessions_user_active ON device_sessions(user_id) WHERE revoked_at IS NULL;
-- Keep only the most recently active session per user before enforcing the invariant.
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
  AND sessions.revoked_at IS NULL;
-- Database-level guard: a phone account cannot have two active device sessions.
CREATE UNIQUE INDEX IF NOT EXISTS device_sessions_one_active_per_user
  ON device_sessions(user_id)
  WHERE revoked_at IS NULL;
CREATE TABLE IF NOT EXISTS duties (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_posted_as TEXT NOT NULL CHECK (role_posted_as IN ('driver','vendor')),
  pickup_city TEXT NOT NULL,
  pickup_address_private TEXT,
  drop_city TEXT NOT NULL,
  drop_address_private TEXT,
  vehicle_type TEXT NOT NULL,
  trip_type TEXT NOT NULL DEFAULT 'one_way' CHECK (trip_type IN ('one_way','round_trip','local_booking')),
  duty_date DATE,
  duty_time TIME,
  payout_paise INTEGER,
  notes_private TEXT,
  distance_km NUMERIC(8,1),
  distance_label TEXT NOT NULL DEFAULT 'लगभग दूरी',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  auto_booked_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','accepted','booked','completed','cancelled')),
  source_type TEXT,
  source_group TEXT,
  source_poster_name TEXT,
  source_poster_phone TEXT,
  source_message_hash TEXT
);
-- Add the WhatsApp source columns to installations created before these fields existed.
ALTER TABLE duties ADD COLUMN IF NOT EXISTS source_type TEXT;
ALTER TABLE duties ADD COLUMN IF NOT EXISTS source_group TEXT;
ALTER TABLE duties ADD COLUMN IF NOT EXISTS source_poster_name TEXT;
ALTER TABLE duties ADD COLUMN IF NOT EXISTS source_poster_phone TEXT;
ALTER TABLE duties ADD COLUMN IF NOT EXISTS source_message_hash TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS duties_source_message_hash_unique ON duties(source_message_hash) WHERE source_message_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS duties_open_created ON duties(status, created_at DESC);
CREATE INDEX IF NOT EXISTS duties_auto_booked_cleanup_idx ON duties(auto_booked_at, id) WHERE auto_booked_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS subscriptions (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL DEFAULT 'none',
  provider_subscription_id TEXT UNIQUE,
  provider_payment_id TEXT,
  plan_months INTEGER CHECK (plan_months IN (1,3,6)),
  amount_rupees INTEGER CHECK (amount_rupees IN (51,101,151,301,551)),
  status TEXT NOT NULL DEFAULT 'created'
    CHECK (status IN ('created','authenticated','active','pending','halted','cancelled','expired','failed')),
  current_period_end TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS subscriptions_user_status ON subscriptions(user_id, status, current_period_end DESC);
CREATE TABLE IF NOT EXISTS webhook_events (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS driver_documents (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  document_type TEXT NOT NULL CHECK (document_type IN ('aadhaar','vendor_aadhaar','driving_licence','vehicle_rc','vendor_gst','vendor_pan')),
  secure_object_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  reviewer_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_at TIMESTAMPTZ,
  UNIQUE (user_id, document_type)
);
CREATE INDEX IF NOT EXISTS driver_documents_pending ON driver_documents(status, created_at);
CREATE TABLE IF NOT EXISTS admin_membership_overrides (
  user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('paid','unpaid')),
  note TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS audit_log (
  id BIGSERIAL PRIMARY KEY,
  actor_user_id BIGINT,
  action TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Safe migration for an already-created production database
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS vendor_verification TEXT NOT NULL DEFAULT 'not_submitted';
ALTER TABLE driver_documents DROP CONSTRAINT IF EXISTS driver_documents_document_type_check;
ALTER TABLE driver_documents ADD CONSTRAINT driver_documents_document_type_check
  CHECK (document_type IN ('aadhaar','vendor_aadhaar','driving_licence','vehicle_rc','vendor_gst','vendor_pan'));


-- Duty acceptance: the first successful driver acceptance wins atomically.
ALTER TABLE duties ADD COLUMN IF NOT EXISTS accepted_by_user_id BIGINT REFERENCES users(id) ON DELETE SET NULL;
-- Allow the duty owner to confirm a booking after a driver accepts the duty.
ALTER TABLE duties DROP CONSTRAINT IF EXISTS duties_status_check;
UPDATE duties SET status='booked', auto_booked_at=COALESCE(auto_booked_at,now()) WHERE status='expired';
ALTER TABLE duties ADD CONSTRAINT duties_status_check CHECK (status IN ('open','accepted','booked','completed','cancelled'));

ALTER TABLE duties ADD COLUMN IF NOT EXISTS duty_time TIME;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS plan_months INTEGER;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS amount_rupees INTEGER;
CREATE INDEX IF NOT EXISTS duties_accepted_by_user ON duties(accepted_by_user_id) WHERE accepted_by_user_id IS NOT NULL;


-- Firebase Cloud Messaging device tokens. Tokens are tied to authenticated accounts.
CREATE TABLE IF NOT EXISTS push_tokens (
  token TEXT PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS push_tokens_user_id ON push_tokens(user_id);


-- Manual BharatPe UPI payment claims; a human admin must verify the UTR before activation.
CREATE TABLE IF NOT EXISTS membership_upi_payments (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL DEFAULT 'bharatpe_upi',
  upi_id TEXT NOT NULL DEFAULT 'BHARATPE2Q0G0U8Z8L34528@unitype',
  plan_months INTEGER NOT NULL CHECK (plan_months IN (1,3,6)),
  amount_rupees INTEGER NOT NULL CHECK (amount_rupees IN (51,101,151,301,551)),
  utr TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_at TIMESTAMPTZ,
  reviewer_note TEXT
);
CREATE INDEX IF NOT EXISTS membership_upi_payments_pending ON membership_upi_payments(status, created_at DESC);

-- Gudiya Taxi Partner referral programme (safe additive migration)
ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_code TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by_user_id BIGINT REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS first_paid_membership_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_qualified_at TIMESTAMPTZ;

UPDATE users
SET referral_code='GTP' || upper(substr(md5(id::text || random()::text),1,10))
WHERE referral_code IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS users_referral_code_unique ON users(referral_code);
CREATE INDEX IF NOT EXISTS users_referred_by_user_id ON users(referred_by_user_id);

CREATE TABLE IF NOT EXISTS referral_reward_events (
  id BIGSERIAL PRIMARY KEY,
  referrer_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  milestone INTEGER NOT NULL CHECK (milestone IN (15,50)),
  months_awarded INTEGER NOT NULL CHECK (months_awarded IN (1,2)),
  subscription_id BIGINT REFERENCES subscriptions(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(referrer_user_id,milestone)
);


-- Admin app notification inbox.
CREATE TABLE IF NOT EXISTS admin_notifications (
  id BIGSERIAL PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'info',
  is_read BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS membership_global_reset_events (
  event_key TEXT PRIMARY KEY,
  scheduled_at TIMESTAMPTZ NOT NULL,
  executed_at TIMESTAMPTZ,
  affected_subscriptions INTEGER NOT NULL DEFAULT 0,
  affected_overrides INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- The former timed Nov 30 reset is intentionally not scheduled; Admin now controls UNPAID ALL.
DELETE FROM membership_global_reset_events
WHERE event_key='all-users-unpaid-2026-11-30-2345-ist' AND executed_at IS NULL;


-- Gudiya Taxi Partner feature additions (additive / non-destructive)
CREATE TABLE IF NOT EXISTS user_route_alert_preferences (user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, pickup_city TEXT NOT NULL DEFAULT '', drop_city TEXT NOT NULL DEFAULT '', enabled BOOLEAN NOT NULL DEFAULT TRUE, updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS user_favorite_duties (user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, duty_id BIGINT NOT NULL REFERENCES duties(id) ON DELETE CASCADE, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (user_id, duty_id));
CREATE TABLE IF NOT EXISTS duty_reports (id BIGSERIAL PRIMARY KEY, duty_id BIGINT NOT NULL REFERENCES duties(id) ON DELETE CASCADE, reporter_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, reason TEXT NOT NULL, details TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','reviewed','dismissed','actioned')), admin_note TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now(), reviewed_at TIMESTAMPTZ, reviewed_by TEXT, UNIQUE (duty_id, reporter_user_id));
ALTER TABLE duties ADD COLUMN IF NOT EXISTS is_featured BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS duties_featured_created_idx ON duties(is_featured DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS duty_reports_status_created_idx ON duty_reports(status, created_at DESC);


-- Available Vehicles marketplace (additive; existing users and duties are unchanged).
CREATE TABLE IF NOT EXISTS available_vehicles (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  vehicle_type TEXT NOT NULL,
  vehicle_model TEXT NOT NULL DEFAULT '',
  registration_number TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL,
  seats INTEGER NOT NULL DEFAULT 4 CHECK (seats BETWEEN 1 AND 50),
  available_from TIMESTAMPTZ NOT NULL DEFAULT now(),
  available_until TIMESTAMPTZ,
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'available' CHECK (status IN ('available','unavailable')),
  source_type TEXT,
  source_group TEXT,
  source_poster_name TEXT,
  source_poster_phone TEXT,
  source_message_hash TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (available_until IS NULL OR available_until > available_from)
);
-- Existing marketplace tables need additive WhatsApp metadata columns before indexes run.
ALTER TABLE available_vehicles ADD COLUMN IF NOT EXISTS source_type TEXT;
ALTER TABLE available_vehicles ADD COLUMN IF NOT EXISTS source_group TEXT;
ALTER TABLE available_vehicles ADD COLUMN IF NOT EXISTS source_poster_name TEXT;
ALTER TABLE available_vehicles ADD COLUMN IF NOT EXISTS source_poster_phone TEXT;
ALTER TABLE available_vehicles ADD COLUMN IF NOT EXISTS source_message_hash TEXT;
CREATE INDEX IF NOT EXISTS available_vehicles_status_time_idx
  ON available_vehicles(status, available_from, available_until);
CREATE INDEX IF NOT EXISTS available_vehicles_user_created_idx
  ON available_vehicles(user_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS available_vehicles_source_message_hash_unique
  ON available_vehicles(source_message_hash) WHERE source_message_hash IS NOT NULL;

-- Central archive vault. Retention cleanups write the complete source row here
-- in the same transaction before any live row is deleted or redacted.
CREATE TABLE IF NOT EXISTS admin_data_archive (
  id BIGSERIAL PRIMARY KEY,
  source_table TEXT NOT NULL,
  source_record_id TEXT NOT NULL,
  archive_reason TEXT NOT NULL,
  record_data JSONB NOT NULL,
  archived_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (source_table, source_record_id, archive_reason)
);
CREATE INDEX IF NOT EXISTS admin_data_archive_archived_at_idx
  ON admin_data_archive(archived_at DESC, id DESC);
