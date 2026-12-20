-- P14 Step 3: Notifications gets its own schema, and its table moves into it.
-- ALTER TABLE ... SET SCHEMA moves the table with its rows, its primary key and its index.
-- Run it once, on a database that P12c or P13 left. A fresh database gets the same from db/init.sql.

BEGIN;
CREATE SCHEMA notifications;
ALTER TABLE emails SET SCHEMA notifications;
COMMIT;
