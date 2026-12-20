# Saga izlari

Bron uchta alohida commit qilinadigan bosqichdan iborat: xonani ushlab turish, karta kompaniyasidan pul yechish, so‘ng bronni tasdiqlab outbox xabarini yozish. Qayta urinishlarda request ID o‘zgarmaydi (`c-R101`); kompensatsiya `r-R101` dan foydalanadi.

## Mavjud bazaga P12c migratsiyasi

`docker-entrypoint-initdb.d` skriptlari faqat yangi database volume yaratilganda ishlaydi. P12b ma’lumotlarini saqlang va qo‘shimcha migratsiyalarni bir marta bajaring:

```powershell
Get-Content .\db\migrate-p12c.sql | docker compose exec -T db psql -U hotel -d hotel -v ON_ERROR_STOP=1
Get-Content .\db\payments-migrate-p12c.sql | docker compose exec -T payments psql -U hotel -d payments -v ON_ERROR_STOP=1
```

P12b serverini o‘chirishdan avval hotel bazasidagi `pg_prepared_xacts` va `decisions` jadvalini tekshiring. Qolib ketgan tayyor tranzaksiyalarni faqat eski qarorlar jurnaliga muvofiq yakunlang; qaror noma’lum bo‘lsa, avtomatik commit yoki rollback qilmang.

Yangi volume uchun `db/init.sql` va `db/payments.sql` P12c sxemasini o‘z ichiga oladi.

## Oddiy bron

[`requests/maya-r7.json`](./requests/maya-r7.json) faylini POST qiling. 12–14 noyabr uchun depozit 240 EUR. `reservations`, `saga_runs`, `charges`, `outbox` va `emails` jadvallarini tekshiring; yakuniy saga holati `done`.

## Pul yechilgandan keyingi tiklash

Karta kompaniyasi pulni yechib commit qilgan, lekin mehmonxona `charged` holatini yozishidan oldin ilovani to‘xtating:

```powershell
$env:HOTEL_CRASH_AFTER_CHARGE = "1"
npm start
```

Saga `room_reserved` holatida qoladi, karta daftarida esa `c-<reservation id>` yozuvi bo‘ladi. Crash o‘zgaruvchisisiz ilovani qayta ishga tushiring; startup tiklash ayni charge request’ni qayta yuboradi, oldingi natijani oladi va pulni yana yechmasdan bronni tasdiqlaydi.

## Rad etilgan kompensatsiya

Yuqoridagi crash switch bilan app to‘xtaganidan keyin, lekin recovery’ni qayta ishga tushirishdan avval, xonani xizmatdan oling va karta hisobini yoping:

```sql
UPDATE rooms SET in_service = false WHERE number = 'R7';
UPDATE accounts SET closed = true WHERE guest_email = 'maya@example.com';
```

Refund rad etilsa, saga xonani bo‘shatadi va refund izohi bilan `stuck` holatini saqlaydi. Operatsion muammo hal qilingach hisobni qayta oching va refundni card company bilan muvofiqlashtiring; `stuck` yozuvi xodimlar ko‘rib chiqishi uchun qoladi. Tayyor bo‘lganda xonani `UPDATE rooms SET in_service = true WHERE number = 'R7';` orqali qaytaring.
