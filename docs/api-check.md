# API Check: Seven Requests and Their Answers

This document records the seven curl requests executed against `http://localhost:5080` backed by PostgreSQL.

---

### Request 1: OpenAPI specification
```bash
curl.exe http://localhost:5080/openapi.yaml
```
**Status:** `200 OK`
```yaml
openapi: 3.0.3
info:
  title: Hotel Booking API
  description: Public HTTP API for the hotel booking modular monolith.
  version: 1.0.0
servers:
  - url: http://localhost:5080
    description: Local development server
...
```

---

### Request 2: Initial free rooms check
```bash
curl.exe "http://localhost:5080/rooms/availability?checkIn=2026-11-12&checkOut=2026-11-14"
```
**Status:** `200 OK`
```json
[
  {"number":"R7","type":"Standard"},
  {"number":"R8","type":"Deluxe"}
]
```

---

### Request 3: Maya books Room R7
```bash
curl.exe -i -X POST http://localhost:5080/reservations \
  -H "Content-Type: application/json" \
  -d @docs/requests/maya-r7.json
```
**Status:** `201 Created`
```json
{"id":"R101","status":"Confirmed"}
```

---

### Request 4: Omar attempts to book Room R7 for overlapping dates (Clash)
```bash
curl.exe -i -X POST http://localhost:5080/reservations \
  -H "Content-Type: application/json" \
  -d @docs/requests/omar-r7.json
```
**Status:** `409 Conflict`
```json
{"error":"Unavailable"}
```

---

### Request 5: Omar books Room R8
```bash
curl.exe -i -X POST http://localhost:5080/reservations \
  -H "Content-Type: application/json" \
  -d @docs/requests/omar-r8.json
```
**Status:** `201 Created`
```json
{"id":"R102","status":"Confirmed"}
```

---

### Request 6: Availability check after both rooms are booked
```bash
curl.exe "http://localhost:5080/rooms/availability?checkIn=2026-11-12&checkOut=2026-11-14"
```
**Status:** `200 OK`
```json
[]
```

---

### Request 7: Maya cancels reservation R101
```bash
curl.exe -i -X DELETE http://localhost:5080/reservations/R101
```
**Status:** `204 No Content`
*(Empty response body)*

---

### Verification: Room R7 is available again after cancellation
```bash
curl.exe "http://localhost:5080/rooms/availability?checkIn=2026-11-12&checkOut=2026-11-14"
```
**Status:** `200 OK`
```json
[
  {"number":"R7","type":"Standard"}
]
```

---

### Restart Check: Persistence in PostgreSQL
Restarting the application verifies that data survives process termination:
- Reservation `R101` (Maya) is persisted with status `Cancelled`.
- Reservation `R102` (Omar) is persisted with status `Confirmed`.
