-- The hotel booking app's tables. PostgreSQL runs this file once, when the database is first created.
-- Rooms owns the rooms table and Reservations owns the reservations table, so there is no foreign key
-- between them: each module keeps its own data (L03).

-- P09 Step 2: database-level guarantee against double bookings across concurrent transactions and instances.
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE rooms (
    number text PRIMARY KEY,
    type text NOT NULL,
    in_service boolean NOT NULL DEFAULT true
);

CREATE TABLE reservations (
    id text PRIMARY KEY, -- R101, R102 ...: a second R101 is refused
    guest_name text NOT NULL,
    guest_email text NOT NULL,
    room text NOT NULL,
    check_in date NOT NULL,
    check_out date NOT NULL,
    status text NOT NULL CHECK (status IN ('Pending', 'Confirmed', 'Cancelled')),
    special_request text,
    version jsonb NOT NULL DEFAULT '{}'::jsonb,
    CHECK (check_out > check_in),
    CONSTRAINT no_overlapping_room_holds EXCLUDE USING gist (
        room WITH =,
        daterange(check_in, check_out, '[)') WITH &&
    ) WHERE (status IN ('Pending', 'Confirmed'))
);

-- P09 Step 1: reservation ids come from here, not from counting the rows.
-- nextval never returns the same number twice, even to two transactions running at the same moment.
CREATE SEQUENCE reservation_ids START 101;

-- P11 Step 2: one row per booking attempt a client has claimed.
-- key is the PRIMARY KEY, so a second request carrying it collides here rather than booking again.
CREATE TABLE idempotency_keys (
    key            text PRIMARY KEY,
    request_hash   text NOT NULL,
    reservation_id text,                -- R101, R102 ... filled in once the booking is made
    created_at     timestamptz NOT NULL DEFAULT now()
);

INSERT INTO rooms (number, type) VALUES
    ('R7', 'Standard'),
    ('R8', 'Deluxe');

-- P12: physical replication slot keeps WAL for a replica that is stopped briefly.
SELECT pg_create_physical_replication_slot('replica');

-- P12c: confirmation intent is committed with the reservation; the relay publishes it later.
CREATE TABLE outbox (
    note_id bigserial PRIMARY KEY,
    event text NOT NULL,
    reservation_id text NOT NULL,
    payload jsonb NOT NULL,
    sent boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX outbox_unsent ON outbox (note_id) WHERE sent = false;

CREATE SCHEMA IF NOT EXISTS notifications;

CREATE TABLE notifications.emails (
    note_id bigint PRIMARY KEY,
    reservation_id text NOT NULL,
    sent_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE saga_runs (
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

CREATE TABLE clashes (
    clash_id bigserial PRIMARY KEY,
    reservation_id text NOT NULL,
    kept_request text,
    kept_version jsonb NOT NULL,
    other_request text,
    other_version jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (reservation_id, other_version)
);
