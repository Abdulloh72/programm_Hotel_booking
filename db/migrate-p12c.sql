-- Apply once to an existing P12b hotel database; no booking data is removed.
ALTER TABLE rooms
  ADD COLUMN IF NOT EXISTS in_service boolean NOT NULL DEFAULT true;

ALTER TABLE reservations
  ADD COLUMN IF NOT EXISTS special_request text,
  ADD COLUMN IF NOT EXISTS version jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE reservations DROP CONSTRAINT IF EXISTS no_overlapping_confirmed_bookings;
ALTER TABLE reservations DROP CONSTRAINT IF EXISTS no_overlapping_room_holds;
ALTER TABLE reservations DROP CONSTRAINT IF EXISTS reservations_status_check;

ALTER TABLE reservations
  ADD CONSTRAINT reservations_status_check
    CHECK (status IN ('Pending', 'Confirmed', 'Cancelled')),
  ADD CONSTRAINT no_overlapping_room_holds EXCLUDE USING gist (
    room WITH =,
    daterange(check_in, check_out, '[)') WITH &&
  ) WHERE (status IN ('Pending', 'Confirmed'));

CREATE TABLE IF NOT EXISTS outbox (
    note_id bigserial PRIMARY KEY,
    event text NOT NULL,
    reservation_id text NOT NULL,
    payload jsonb NOT NULL,
    sent boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS outbox_unsent ON outbox (note_id) WHERE sent = false;

CREATE TABLE IF NOT EXISTS emails (
    note_id bigint PRIMARY KEY,
    reservation_id text NOT NULL,
    sent_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS saga_runs (
    reservation_id text PRIMARY KEY,
    state text NOT NULL CHECK (state IN (
        'room_reserved', 'charged', 'done', 'compensating', 'compensated', 'stuck'
    )),
    guest_email text NOT NULL,
    amount numeric(10, 2) NOT NULL CHECK (amount > 0),
    charge_request text NOT NULL UNIQUE,
    refund_request text UNIQUE,
    outcome text,
    note text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS clashes (
    clash_id bigserial PRIMARY KEY,
    reservation_id text NOT NULL,
    kept_request text,
    kept_version jsonb NOT NULL,
    other_request text,
    other_version jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (reservation_id, other_version)
);
