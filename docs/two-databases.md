# Ikki ma’lumotlar bazasi: commit, tayyor tranzaksiyalar va tiklash

> P12b tarixiy mashq. Joriy ilova ikki bosqichli commitni ishlatmaydi; P12c’dagi saga va kompensatsiya uchun [ADR-008](./adr-008-sagas-and-one-database.md) hamda [saga-trace](./saga-trace.md) ga qarang.

Mehmonxona bazasida bronlar, to‘lovlar bazasida esa hisob qoldiqlari va to‘lovlar saqlanadi. Bular alohida PostgreSQL serverlari; bir server ikkinchi serverdagi tranzaksiyani commit qila olmaydi.

## Alohida commitlar keltirib chiqaradigan nomuvofiqlik

Mehmonxona bazasidagi `psql` oynasida bron yaratib, commit qiling:

```sql
BEGIN;
INSERT INTO reservations
  (id, guest_name, guest_email, room, check_in, check_out, status)
VALUES
  ('DEMO-UNSAFE', 'Maya', 'maya@example.com', 'R7', '2040-01-01', '2040-01-02', 'Confirmed');
COMMIT;
```

Ilova shu yerda to‘xtasa, xona band bo‘ladi, lekin to‘lov amalga oshmaydi. Keyinroq to‘lovni commit qilish bron va to‘lovni bitta atomar amal qilib qo‘ya olmaydi. Namuna qatorini o‘chiring:

```sql
DELETE FROM reservations WHERE id = 'DEMO-UNSAFE';
```

## Avval ikkala bazada ham tranzaksiyani tayyorlash

Quyidagi buyruqlarni mehmonxona va to‘lov bazalarining alohida `psql` oynalarida bajaring. Har ikki ishtirokchi uchun bir xil, takrorlanmaydigan ID ishlating.

Mehmonxona:

```sql
BEGIN;
INSERT INTO reservations
  (id, guest_name, guest_email, room, check_in, check_out, status)
VALUES
  ('DEMO-2PC', 'Maya', 'maya@example.com', 'R7', '2040-01-01', '2040-01-02', 'Confirmed');
PREPARE TRANSACTION 'booking-DEMO-2PC';
```

To‘lovlar:

```sql
BEGIN;
UPDATE accounts
SET balance = balance - 120
WHERE guest_email = 'maya@example.com' AND balance >= 120;
INSERT INTO payments (reservation_id, guest_email, amount)
VALUES ('DEMO-2PC', 'maya@example.com', 120);
PREPARE TRANSACTION 'payment-DEMO-2PC';
```

Ikkala `PREPARE TRANSACTION` buyrug‘i ham muvaffaqiyatli tugagach, tayyor tranzaksiyalardan birortasini yakunlashdan oldin mehmonxona bazasiga qarorni yozing:

```sql
INSERT INTO decisions (reservation_id, decision)
VALUES ('DEMO-2PC', 'commit');
```

So‘ng har bir tranzaksiyani o‘z bazasidagi alohida ulanishdan yakunlang:

```sql
COMMIT PREPARED 'booking-DEMO-2PC';
```

```sql
COMMIT PREPARED 'payment-DEMO-2PC';
```

Commit qarori yozilishidan oldin bazalardan biri rozi bo‘lmasa, `abort` qarorini yozing va tayyorlangan tranzaksiyalarni `ROLLBACK PREPARED` bilan bekor qiling. `abort` qaroridan keyin hech bir ishtirokchini commit qilmang.

## Koordinator to‘xtagandan keyin tiklash

Quyidagi amaliyot haqiqiy API va tayyorlangan tranzaksiyalardan foydalanadi:

1. Ilovani to‘xtating, so‘ng `HOTEL_CRASH_BETWEEN_PHASES=1` bilan qayta ishga tushiring.
2. `docs/requests/maya-r7.json` faylini `POST` qiling. Ilova `commit` qarorini yozgach, lekin `COMMIT PREPARED` yuborishidan oldin to‘xtaydi; `curl` ulanish uzilganini ko‘rsatadi.
3. Qaror va ishtirokchilarning GIDlarini tekshiring:

   ```sql
   SELECT reservation_id, decision FROM decisions ORDER BY decided_at DESC LIMIT 1;
   SELECT gid, database, prepared FROM pg_prepared_xacts ORDER BY prepared;
   ```

4. Mehmonxona bazasida `COMMIT PREPARED 'booking-R101'`, to‘lovlar bazasida esa `COMMIT PREPARED 'payment-R101'` buyrug‘ini bajaring. `R101` o‘rniga qarordagi bron ID sini qo‘ying.
5. Bron va to‘lov yozuvlari borligini, hisob qoldig‘i kamayganini hamda `pg_prepared_xacts` da shu bron uchun qator qolmaganini tekshiring. Ilovani crash rejimisiz qayta ishga tushiring.

Tayyorlangan o‘zgarishlar boshqa sessiyalarda commit qilingan ma’lumot sifatida ko‘rinmaydi: masalan, to‘lov tranzaksiyasi commit bo‘lmaguncha Mayaning avvalgi hisob qoldig‘i ko‘rinadi. Shunga qaramay, tayyor tranzaksiya qulflarni ushlab turadi. Avval doimiy qarorni tekshiring: `commit` ikkala GIDni ham commit qilishni bildiradi; `abort` yoki `commit` qarorining yo‘qligi tayyor tranzaksiyalarni rollback qilishni bildiradi. Inson yoki tiklash jarayoni yakunlamaguncha tranzaksiya boshqa amallarni to‘sib turishi mumkin.

## Mavjud Docker volume’lari

`docker-entrypoint-initdb.d` ichidagi skriptlar faqat ma’lumotlar bazasi volume’i ilk bor yaratilganda bajariladi. Sxemani qo‘llash uchun ma’lumot saqlayotgan volume’ni o‘chirmang. Mavjud P12 mehmonxona volume’ida qarorlar jadvalini bir marta yarating:

```powershell
docker compose exec db psql -U hotel -d hotel -c "CREATE TABLE IF NOT EXISTS decisions (reservation_id text PRIMARY KEY, decision text NOT NULL CHECK (decision IN ('commit', 'abort')), decided_at timestamptz NOT NULL DEFAULT now());"
```

Yangi to‘lovlar volume’i ilk ishga tushganda `db/payments.sql` skriptini bajaradi.
