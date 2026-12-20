# ADR-007: bron va depozitni ikki bosqichli commit bilan muvofiqlashtirish

## Holati

P12b tarixiy qarori; P12c’da ADR-008 bilan almashtirilgan. Joriy booking oqimida ishlatilmaydi.

## Kontekst

Tasdiqlangan bron va uning har kecha uchun 120 EUR depoziti alohida ma’lumotlar bazalarida saqlanadi. Mehmonxona tranzaksiyasi, so‘ng to‘lov tranzaksiyasi alohida commit qilinsa, ular orasida jarayon to‘xtab, bron to‘lovsiz qolishi mumkin.

## Qaror

- Ilova har bir bazada bittadan tranzaksiya ochib, qaror qabul qilishdan oldin ikkala o‘zgarishni ham kiritadi.
- Har bir baza `PREPARE TRANSACTION` orqali tayyorligini bildiradi. Ikkalasi ham rozi bo‘lgandan keyingina koordinator mehmonxona bazasidagi `decisions` jadvaliga `commit` qarorini yozadi.
- Koordinator alohida tiklash ulanishlari orqali har bir bazaga `COMMIT PREPARED` yuboradi. Bazalardan biri rozi bo‘lmasa, `abort` qarori yozilib, tayyorlangan tranzaksiyalar bekor qilinadi.
- Qaror yozilgani noaniq bo‘lsa, koordinator taxmin qilmaydi: xato qaytarib, tayyorlangan ishni tekshirish uchun qoldiradi. `commit` qarori ishonchli yozilgach, ikkinchi bosqichdagi bajarilmagan amal kutilayotgan holat deb qaytariladi; tiklashda qarorlar jurnali qo‘llanadi.
- Depozit yetarli bo‘lmasa `402 DepositDeclined`; to‘lov bazasi ishlamasa yoki tranzaksiya bekor qilinsa `503 NotBooked` qaytariladi.
- Tayyor tranzaksiya identifikatorlari `booking-<bron id>` va `payment-<bron id>` ko‘rinishida bo‘ladi. Tiklash mashqida `HOTEL_CRASH_BETWEEN_PHASES=1` commit qarori yozilgach, lekin `COMMIT PREPARED` yuborilishidan oldin ilovani to‘xtatadi.

## Oqibatlar

Bron va to‘lov bitta doimiy qarorga bo‘ysunadi: bazalardan biri rozi bo‘lmasa, ikkalasi ham bekor qilinadi. Ilova ishdan chiqqandan keyin ham qaror saqlanib qoladi va undan foydalanib, tayyorlangan ikkala tranzaksiyani yakunlash mumkin.

Ikki bosqichli commit ma’lumotlar bazalariga qo‘shimcha murojaatlar keltirib chiqaradi va koordinator ishlamay turganda tayyor tranzaksiya qulflarni ushlab turishi mumkin. Bunday tranzaksiya o‘zi qaror qabul qilmaydi. Amaliyotda `pg_prepared_xacts` kuzatilib, qarorlar jurnali tekshirilishi va har bir tayyor tranzaksiya commit yoki rollback qilinishi kerak.

Mahalliy benchmarkda `tools/commit-cost.js` har bir usul uchun 200 amaldan iborat uchta o‘lchov bajaradi. Natijalar faqat ushbu kompyuter va Docker sozlamalariga tegishli; ular ishlab chiqarish muhiti uchun kechikish kafolati emas.

## Rad etilgan variantlar

- Ketma-ket ikkita commit: ular orasida uzilish bo‘lsa, bron to‘lovsiz (yoki aksincha, bronsiz to‘lov) qoladi.
- Taqsimlangan tranzaksiyalar koordinatori xizmati: kichik o‘quv loyihasiga yangi xizmat va uni ishlatish majburiyatini qo‘shadi.
- Saga/kompensatsiya oqimi: ikkala bazada vaqtincha turli holatlar bo‘lishiga yo‘l qo‘yadi va pulni qaytarish yoki bronni bekor qilish siyosatini talab qiladi; bu esa “ikkalasi ham yoki hech biri” talabiga mos emas.
