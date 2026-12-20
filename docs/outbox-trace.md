# Outbox izlari

P12c bronni `Pending` dan `Confirmed` ga o‘zgartiradigan PostgreSQL tranzaksiyasida tasdiq xabarini ham yozadi. Relay yuborilmagan qatorni Redis Streams (`notes`) ga chiqaradi, shundan keyingina `sent` deb belgilaydi. Redis broker saqlovi vaqtinchalik availability cache’dan alohida.

## Ishga tushirish

Mavjud P12b Docker volume’da P12c ilovasini ishga tushirishdan oldin [saga-trace](./saga-trace.md) dagi migratsiyalarni bajaring. Volume’larni o‘chirmang.

```powershell
docker compose up -d
npm start
```

Boshqa terminaldan [`requests/maya-r7.json`](./requests/maya-r7.json) namunasini POST qiling. Bron javobi `201`; tasdiq email’i asinxron yuboriladi.

## 1-qadam: P12b’dagi yo‘qolishi mumkin bo‘lgan email

P12b’da email yuborish bron commit’idan keyin ilova xotirasida bajarilardi. Ilova bron commit bo‘lgandan keyin, email yuborilishidan oldin to‘xtasa, bron saqlanardi, ammo email uchun doimiy yozuv qolmasdi. P12c bu niyatni `outbox` qatorida bron bilan bir tranzaksiyada saqlaydi.

## Yetkazishni tekshirish

```sql
SELECT note_id, event, reservation_id, sent, payload
FROM outbox
ORDER BY note_id;

SELECT note_id, reservation_id, sent_at
FROM emails
ORDER BY note_id;
```

Kutiladigan iz: `sent = true` bo‘lgan bitta `BookingConfirmed` xabari va unga mos bitta email inbox qatori. Broker ishlamasa, relay qayta urinishi uchun xabar yuborilmagan qoladi. `XADD` dan keyin, SQL yangilanishidan oldingi crash dublikat publish keltirishi mumkin; inbox tranzaksiyasi commit bo‘lgach `emails.note_id` ikkinchi email yuborilishiga yo‘l qo‘ymaydi.
