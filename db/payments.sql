CREATE TABLE accounts (
    guest_email text PRIMARY KEY,
    balance numeric(10, 2) NOT NULL CHECK (balance >= 0)
);

CREATE TABLE payments (
    reservation_id text PRIMARY KEY,
    guest_email text NOT NULL,
    amount numeric(10, 2) NOT NULL CHECK (amount > 0)
);

INSERT INTO accounts (guest_email, balance) VALUES
    ('maya@example.com', 500),
    ('omar@example.com', 500),
    ('nora@example.com', 500),
    ('ali@example.com', 100);

INSERT INTO accounts (guest_email, balance)
SELECT format('guest%s%s@example.com', night, room), 500
FROM generate_series(1, 15) AS night, unnest(ARRAY['R7', 'R8']) AS room;
