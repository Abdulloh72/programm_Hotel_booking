# How far behind the replica runs

Measured on this laptop with PostgreSQL 18 in Docker and one streaming replica.

| Moment | replay_lag | bytes_behind |
| --- | --- | --- |
| Nothing happening | NULL (caught up) | 0 |
| Straight after inserting 200,000 rows | 236 ms | 24,264,712 |
| One second later | 16 ms | 96 |

The primary reported `streaming | async`; the replica reported `pg_is_in_recovery = t`.
Immediately after a large burst, `bytes_behind` is the honest current distance.
`replay_lag` can describe the last confirmed change and is not a reliable snapshot of an in-progress burst.

With the replica stopped, read fallback must send the request to the primary.
With asynchronous replication, the primary continues to confirm writes and does not wait for the replica.
