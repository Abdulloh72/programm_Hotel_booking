# L04 Notes: System Design & Capacity

## Peak load estimate
* **Peak searches:** 200 searches per minute (~3.3 requests per second)
* **Average searches:** 10,000 searches per day
* **Peak bookings:** 10 bookings per minute
* **Total rooms:** 100 rooms

## Request journey to the database
1. Guest makes HTTP GET or POST request to web application (`http://localhost:5080`).
2. API routing layer parses request URL, headers, and JSON body.
3. Service layer (`BookingService`) executes domain rules (overlap check, validation).
4. Store layer (`PostgresReservationStore`) executes SQL query against PostgreSQL database.
5. Database returns rows; service layer creates domain objects and notifies channels.
6. API returns HTTP status code (200, 201, 400, 404, 409) with JSON payload.

## When a cache helps
* A cache (e.g. Redis or in-memory) helps on read-heavy operations like `findFreeRooms`.
* Since 200 guests search within one minute (S1) and room availability changes infrequently compared to search frequency, caching free rooms reduces database load significantly.
