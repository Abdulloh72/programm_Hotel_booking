# ADR-008: Tashqi to‘lovlar uchun saga; mehmonxona bazasida bitta tranzaksiya

## Status

Qabul qilingan (P12c). Joriy bron oqimida ADR-007 o‘rnini egallaydi.

## Context

Karta kompaniyasi o‘z bazasiga ega va mehmonxona tranzaksiyasiga qo‘shila olmaydi. Muvaffaqiyatli to‘lovni mehmonxona rollback qila olmaydi. Tasdiq email’i ilova qayta ishga tushganda ham yo‘qolmasligi, front desk tahriri esa boshqa qurilma bilan to‘qnashuvni aniqlashi kerak.

## Decision

- Mehmonxona boshqaradigan har bir bosqichni bitta PostgreSQL tranzaksiyasida atomar bajaramiz: `Pending` bron, `saga_runs` qatori va idempotency kaliti birga yaratiladi; keyin bron tasdiqlanishi va outbox xabari birga yoziladi.
- Karta kompaniyasi bilan doimiy request ID’lari (`c-<reservation>`, `r-<reservation>`) orqali to‘lov va refund qilinadi. Qayta yuborish pulni ikkinchi marta o‘zgartirmaydi.
- Keyingi bosqich bajarilmasa, xona bo‘shatiladi va refund bilan kompensatsiya qilinadi. Rad etilgan refund front desk uchun `stuck` holatida saqlanadi; muvaffaqiyatli refund deb ko‘rsatilmaydi.
- Ishga tushganda `room_reserved`, `charged`, `compensating` saga’lari tiklanib qayta uriniladi. Karta kompaniyasi bilan `PREPARE TRANSACTION` ishlatilmaydi.
- Outbox xabarlari yuborilgan deb belgilashdan oldin doimiy Redis Stream’ga uzatiladi. Email consumer xabar ID’larini inbox’da saqlaydi va faqat qayta ishlagandan keyin ack qiladi.
- Maxsus so‘rovlar version vector bilan tahrirlanadi. Taqqoslanmaydigan o‘zgarishlar tanlangan so‘rovni almashtirmasdan `clashes` jadvaliga yoziladi.

## Consequences

- Mehmonxona va karta kompaniyasi holatlari vaqtincha farq qilishi mumkin. Recovery va idempotency bosqichlarni xavfsiz takrorlaydi; kompensatsiya rollback emas, alohida biznes amali.
- Redis’ga publish qilingandan keyin outbox qatori belgilanishidan avval crash bo‘lsa, dublikat yetkazish mumkin. Inbox qayta ishlashni idempotent qiladi.
- Outbox tasdiq niyatini bron bilan birga saqlaydi. Broker yoki email xizmati ishlamasa, yetkazish kechikishi mumkin.
- Bron, saga holati, idempotency, tasdiq niyati va maxsus so‘rov tahrirlari bitta hotel-DB tranzaksiyasi chegarasida qoladi.

## Alternatives considered

- Ikki bosqichli commit: karta kompaniyasi mehmonxonaning tayyor tranzaksiyasini qo‘llamagani uchun rad etildi.
- Ikki bazani qamrab olgan bitta tranzaksiya: karta kompaniyasi mehmonxonaning tranzaksiya chegarasidan tashqarida bo‘lgani uchun rad etildi.
- Bron commit bo‘lishidan avval email yuborish: bron muvaffaqiyatsiz tugasa ham tasdiq ketishi mumkinligi uchun rad etildi.
