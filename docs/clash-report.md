# Maxsus so‘rovlar to‘qnashuvi hisoboti

API tanlangan so‘rov va versiyasini bron bilan birga saqlaydi. Ikki qurilma o‘zaro taqqoslab bo‘lmaydigan versiyalarni tahrir qilsa, joriy so‘rov o‘zgarmaydi va ikkala variant front desk ko‘rib chiqishi uchun `clashes` jadvaliga yoziladi.

1. `GET /reservations/R101` orqali o‘qing; yangi bron `specialRequest: null` va `version: {}` bilan boshlanadi.
2. `PUT /reservations/R101/special-request` ga `{"specialRequest":"Baby cot","basedOn":{}}` yuboring. Javob `200`, versiya `{"A":1}` bo‘ladi.
3. Ulanmagan boshqa qurilmadan `{"specialRequest":"Quiet room","basedOn":{"B":1}}` yuboring. Javob `409 EditClash`.

```sql
SELECT reservation_id, kept_request, kept_version, other_request, other_version, created_at
FROM clashes
ORDER BY clash_id;
```

Birinchi so‘rov tanlanganicha qoladi; ikkinchisi xodim hal qilishi uchun saqlanadi. Eski, taqqoslanadigan versiyaga asoslangan so‘rov `409 VersionStale` oladi, matni tanlangan so‘rov bilan bir xil bo‘lsa idempotent qayta urinish sifatida qabul qilinadi. A qurilmasining hisoblagichi serverdagi A qiymatidan oldinda bo‘lsa `400` qaytariladi.
