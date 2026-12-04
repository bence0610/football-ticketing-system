# Élő demó telepítése (Oracle Cloud, Docker Compose)

Ez az útmutató lépésről lépésre leírja, hogyan kerül fel a KTE Jegyportál **nyilvános demója** egyetlen
Oracle Cloud ARM64 (aarch64) Ubuntu 24.04 virtuális gépre. Programozói tudás nem kell hozzá, a parancsokat
sorban be kell másolni.

> A demó **nem éles rendszer**: Stripe-ból csak TESZT kulcsot használunk, a levelek nem mennek ki valódi
> postaládákba, hanem egy "levélgyűjtőbe" (Mailpit) kerülnek.

## Mi fut a gépen?

| Szolgáltatás | Mire jó | Kívülről elérhető? |
|---|---|---|
| `caddy` | weboldal (Angular), HTTPS tanúsítvány, továbbítás a backendnek | **igen** (80, 443) |
| `backend` | a NestJS API (induláskor lefuttatja az adatbázis-migrációkat) | nem |
| `mysql` | adatbázis | nem |
| `redis` | helyfoglalás, gyorsítótár | nem |
| `mailpit` | e-mail-gyűjtő, a weboldala a `/mail/` címen, jelszóval | csak Caddyn át |
| `seeder` | egyszeri feladat: alapadatok + demóadatok betöltése | nem fut folyamatosan |

Az **egyetlen** kívülről nyitott kapu a Caddy (80 és 443).

---

## 1. Előkészület

Szükséged van:

- egy Oracle Cloud ARM virtuális gépre (Ubuntu 24.04), és annak **nyilvános IP-címére**,
- az SSH **privát kulcsra** (`.key` vagy `.pem` fájl), amit a gép létrehozásakor letöltöttél,
- Stripe fiókra **teszt módban** (kulcsok: <https://dashboard.stripe.com/test/apikeys>),
- Anthropic API kulcsra (a chatbothoz).

### 1.1 Oracle konzol: a 80-as és 443-as port megnyitása

Az Oracle felhő a saját tűzfalán is blokkolja a forgalmat. Az Oracle Cloud weboldalán:

1. *Networking → Virtual Cloud Networks →* a géped hálózata *→ Security Lists →* az alapértelmezett lista
   *→ Add Ingress Rules*.
2. Két szabályt vegyél fel: Source CIDR `0.0.0.0/0`, IP Protocol `TCP`, Destination Port `80`;
   majd ugyanígy a `443`-ra. (A HTTP/3-hoz egy harmadik: `UDP`, port `443`.)

### 1.2 A domain: az IP-címből

Nem kell domain-t venni. Ha a gép IP-címe `129.151.1.2`, akkor a címed:

```
129-151-1-2.sslip.io
```

(a pontok helyett kötőjel, a végére `.sslip.io`). Ez a név automatikusan a te IP-címedre mutat, és a Let's
Encrypt ingyen ad hozzá HTTPS tanúsítványt. Ebben az útmutatóban ezt hívjuk **DOMAIN**-nek.

---

## 2. Belépés a gépre (SSH)

Windows PowerShellben (a `<kulcs>` a privát kulcs fájlja, az `<ip>` a gép IP-címe):

```powershell
ssh -i <kulcs> ubuntu@<ip>
```

Például: `ssh -i C:\Users\Nev\.ssh\oracle.key ubuntu@129.151.1.2`

Ha a Windows a kulcs jogosultságai miatt panaszkodik ("UNPROTECTED PRIVATE KEY FILE"), a fájl
Tulajdonságok → Biztonság → Speciális menüjében csak a saját felhasználódnak hagyj jogot.

Az első belépéskor `yes`-t kell írni. Innentől minden parancs **a gépen** (a bejelentkezett ablakban) fut.

---

## 3. A Docker telepítése

A hivatalos telepítő szkripttel:

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER
```

Ezután **lépj ki és be újra** (`exit`, majd megint `ssh ...`), hogy a `docker` parancs `sudo` nélkül menjen.
Próba:

```bash
docker --version
docker compose version
```

---

## 4. A 80-as és 443-as port megnyitása az Ubuntu tűzfalán

Az Oracle Ubuntu képei a gépen belül is blokkolják a bejövő forgalmat (iptables). Ezt is fel kell oldani:

```bash
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80 -j ACCEPT
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT
sudo iptables -I INPUT 6 -m state --state NEW -p udp --dport 443 -j ACCEPT
sudo netfilter-persistent save
```

Ellenőrzés: `sudo iptables -L INPUT -n --line-numbers` — a három `ACCEPT` szabálynak a `REJECT` sor **előtt**
kell állnia. (Ha a `netfilter-persistent` parancs nem létezik: `sudo apt install -y iptables-persistent`,
majd ismételd meg a `save` parancsot.) A `save` miatt a szabályok újraindítás után is megmaradnak.

---

## 5. A kód letöltése

```bash
git clone https://github.com/bence0610/football-ticketing-system.git
cd football-ticketing-system
```

---

## 6. A titkos beállítások (`.env.prod`)

A valódi jelszavak **csak ezen a gépen** vannak, egy `.env.prod` nevű fájlban. A repo nyilvános, ezt a
fájlt soha ne töltsd fel sehová (a `.gitignore` ki is zárja).

```bash
cp deploy/.env.prod.example .env.prod
```

### 6.1 Véletlen jelszavak generálása

Ez a parancs kiír hat véletlen titkot (az `openssl rand -hex 32` egy 64 karakteres véletlen szöveg):

```bash
for n in MYSQL_ROOT_PASSWORD DB_PASSWORD REDIS_PASSWORD JWT_ACCESS_SECRET JWT_REFRESH_SECRET QR_SIGNING_SECRET; do echo "$n=$(openssl rand -hex 32)"; done
```

A kimeneti sorokkal **cseréld le** a `.env.prod` megfelelő sorait (a `JWT_ACCESS_SECRET` és a
`JWT_REFRESH_SECRET` két különböző érték legyen — a parancs úgyis különbözőt ad).

### 6.2 A Mailpit jelszava

Válassz egy jelszót a levélgyűjtő weboldalához (pl. `NagyonTitkos123`), majd:

```bash
docker run --rm caddy:2 caddy hash-password --plaintext 'NagyonTitkos123'
```

A kimenet egy `$2a$14$...` kezdetű hash. Másold a `.env.prod`-ba **szimpla idézőjelek közé**:

```
MAILPIT_PASS_HASH='$2a$14$....'
```

(A felhasználónév a `MAILPIT_USER`, alapból `demo`.)

### 6.3 A fájl szerkesztése

```bash
nano .env.prod
```

(Mentés: `Ctrl+O`, `Enter`; kilépés: `Ctrl+X`.) Ezeket **mindenképp** írd át:

| Változó | Mit írj bele |
|---|---|
| `DOMAIN` | pl. `129-151-1-2.sslip.io` |
| `APP_URL`, `FRONTEND_URL`, `EMAIL_BASE_URL`, `CORS_ORIGINS` | `https://` + a DOMAIN, pl. `https://129-151-1-2.sslip.io` (mind a négy ugyanaz) |
| `MYSQL_ROOT_PASSWORD`, `DB_PASSWORD`, `REDIS_PASSWORD`, `JWT_*`, `QR_SIGNING_SECRET` | a 6.1 lépésben generált értékek |
| `MAILPIT_PASS_HASH` | a 6.2 lépés hash-e, szimpla idézőjelben |
| `STRIPE_SECRET_KEY` | `sk_test_...` (csak teszt kulcs!) |
| `STRIPE_PUBLISHABLE_KEY` | `pk_test_...` (csak teszt kulcs!) |
| `ANTHROPIC_API_KEY` | `sk-ant-...` |

A `STRIPE_WEBHOOK_SECRET` egyelőre maradhat a `whsec_placeholder_replace_me` érték, ezt a 9. lépésben
cseréljük ki.

Ami már jól be van állítva a mintában (nem kell hozzányúlni): `NODE_ENV=production`, `TRUST_PROXY=1`,
`SMTP_HOST=mailpit`, `SMTP_PORT=1025`, `SMTP_SECURE=false`, `GATE_OPENS_HOURS_BEFORE=1000` (a kapu minden
közelgő meccsre nyitva van, hogy a tesztelők bármikor kipróbálhassák a belépést), szigorú chatbot-korlátok
(`CHATBOT_RATE_LIMIT_AUTH=20`, `CHATBOT_RATE_LIMIT_ANON=5`, óránként).

Ellenőrzés, hogy nem maradt kitöltetlen mező:

```bash
grep -n "CHANGE_ME" .env.prod | grep -v "^[0-9]*:#"
```

Ha nem ír ki semmit, minden ki van töltve.

### 6.4 Rövidebb parancsok

Hogy ne kelljen minden parancsba beírni a fájlneveket, egyszer add ki (a második sor megjegyezteti
a beállítást a következő belépésekre is):

```bash
export COMPOSE_FILE=docker-compose.prod.yml COMPOSE_ENV_FILES=.env.prod
echo 'export COMPOSE_FILE=docker-compose.prod.yml COMPOSE_ENV_FILES=.env.prod' >> ~/.bashrc
```

Ez után minden `docker compose ...` parancs a produkciós fájlokkal dolgozik, **de csak a repo mappájából**
(`cd ~/football-ticketing-system`). Ha mégsem működik, a hosszú alak ugyanezt csinálja:
`docker compose --env-file .env.prod -f docker-compose.prod.yml ...`

---

## 7. Építés és indítás

```bash
docker compose up -d --build
```

Az első építés ARM gépen **10–20 percig** is tarthat (a backend és az Angular alkalmazás is itt épül).
Közben ne zárd be az ablakot. Utána:

```bash
docker compose ps
```

Mind az öt szolgáltatásnak `running`-nek kell lennie, a `mysql`, `redis` és `backend` mellett `healthy`-nek.
A backend induláskor **magától lefuttatja az adatbázis-migrációkat**, ezért az első indulás után még
1–2 percig `starting` lehet.

Ha a backend nem lesz `healthy`: `docker compose logs backend` (lásd a 12. lépést).

---

## 8. Adatok betöltése (alapadatok + demóadatok)

Ezt akkor csináld, amikor a `backend` már `healthy` (tehát a migrációk lefutottak):

```bash
docker compose run --rm seeder
```

Ez két dolgot csinál egymás után: `npm run seed` (alapadatok, pl. admin és kapus fiók), majd
`npm run seed:demo` (kb. 3000 szurkoló, egy teljes szezon meccsei, jegyek, bérletek). A második pár
percig tart, a végén kiírja a demó fiókokat és a jelszót.

Ha külön akarod futtatni:

```bash
docker compose run --rm seeder npm run seed
docker compose run --rm seeder npm run seed:demo
docker compose run --rm seeder npm run seed:demo -- --report   # csak ellenőrző kimutatás, nem ír
```

**Demó fiókok** (jelszó mindegyiknek: `Demo1234!`): például `demo-jegyes@kte-demo.test` (két közelgő jegy),
`demo-berletes@kte-demo.test` (bérletes), `demo-admin@kte-demo.test` (admin), `demo-kapus@kte-demo.test`
(kapus). A teljes lista a `seed:demo` kimenetén látszik.

> **Miért működik ez?** A demó betöltő biztonsági őre csak helyi fejlesztői adatbázison hajlandó dolgozni
> (`NODE_ENV=development`, az adatbázis a `127.0.0.1`-en, a neve nem tartalmaz `prod`/`live`/`staging`
> szót). A `seeder` szolgáltatás ezért a MySQL hálózatában fut (`network_mode: "service:mysql"`), és csak
> az ő saját konténerében van `NODE_ENV=development`. A backend maga `production` módban fut, és ott az őr
> a betöltést megtagadja. Az őr kódján nem változtattunk.

> **Figyelem, nyilvános adat!** Az alap betöltés a repóban is látható jelszavú fiókokat hoz létre
> (`admin@kte.hu` / `Admin123!`, `kapu@kte.hu` / `Kapu123!`, `fan@kte.hu` / `Fan12345!`). Mivel a demó
> az interneten van, **változtasd meg az admin jelszavát** a weboldalon belépve, mielőtt kiadod a címet a
> tesztelőknek, vagy csak olyanoknak add ki, akikben megbízol.

---

## 9. Stripe teszt webhook

A fizetés visszaigazolását a Stripe egy webhookon át küldi a backendnek.

1. Nyisd meg: <https://dashboard.stripe.com/test/webhooks> (a jobb felső sarokban **Test mode** legyen!).
2. *Add endpoint* (Végpont hozzáadása).
3. Endpoint URL: `https://DOMAIN/api/webhooks/stripe` (a saját DOMAIN-eddel, pl.
   `https://129-151-1-2.sslip.io/api/webhooks/stripe`).
4. Események: `payment_intent.succeeded`, `payment_intent.payment_failed`, `charge.dispute.created`.
5. Mentés után a végpont oldalán a **Signing secret** (`whsec_...`) mellett kattints a *Reveal*-re, és
   másold ki.
6. A gépen:

   ```bash
   nano .env.prod      # a STRIPE_WEBHOOK_SECRET= sorba másold a whsec_... értéket
   docker compose up -d backend
   ```

   (A `docker compose restart` **nem** olvassa újra a `.env.prod`-ot, ezért kell az `up -d`.)

Próba teszt kártyával: `4242 4242 4242 4242`, tetszőleges jövőbeli lejárat és CVC.

---

## 10. Ellenőrzés

Böngészőben nyisd meg: `https://DOMAIN`. Ha a tanúsítvány kiállítása még tart, várj 1 percet.

- Főoldal betölt, a meccsek látszanak.
- Be lehet lépni: `demo-jegyes@kte-demo.test` / `Demo1234!`.
- `https://DOMAIN/health` — `"status":"ok"`.
- `https://DOMAIN/mail/` — a Mailpit; a böngésző kér felhasználónevet (`demo`) és jelszót (a 6.2-ben választott).
  Ide érkeznek a rendszer levelei (pl. a regisztrációs megerősítés). Ha a tesztelőknek új fiókot kell
  megerősíteniük, nekik is meg kell adnod ezt a jelszót.

Parancssorból is: `curl -s https://DOMAIN/health`

---

## 11. A demó visszaállítása tesztelők között

A demó adatait (és mindent, amit a tesztelők csináltak a demó fiókokkal) a betöltő újra futtatásával lehet
alaphelyzetbe hozni:

```bash
docker compose run --rm seeder
```

Ez kitörli a korábbi demóadatokat (`de300000-` azonosítójú sorok), és újra felépíti őket. A tesztelők által
**újonnan regisztrált** fiókok maradnak. A Mailpit leveleit a weboldalán lehet törölni (*Delete all*).

---

## 12. Naplók megtekintése

```bash
docker compose logs -f backend        # a backend naplója (kilépés: Ctrl+C)
docker compose logs --tail 100 caddy  # a Caddy utolsó 100 sora (tanúsítvány-hibák itt látszanak)
docker compose logs --tail 100        # mindenkié
docker compose ps                     # ki fut, ki egészséges
```

Gyakori hibák:

- **A böngésző nem éri el az oldalt / tanúsítványhiba**: a 80-as és 443-as port nincs megnyitva (1.1 és 4. lépés),
  vagy a `DOMAIN` elgépelt. A `docker compose logs caddy` megmondja.
- **A backend újraindul**: hiányzik vagy hibás valamelyik érték a `.env.prod`-ban; a `docker compose logs backend`
  kiírja, melyik.
- **A kártyás fizetés után nem lesz jegy**: a webhook nincs jól beállítva (9. lépés).

---

## 13. Frissítés (új kód után)

```bash
cd ~/football-ticketing-system
git pull
docker compose up -d --build
```

Az adatbázis és a Redis adatai megmaradnak (Docker "volume"-okban vannak), az új migrációk a backend
indulásakor automatikusan lefutnak. Ha új demóadat is kell: `docker compose run --rm seeder`.

---

## 14. Leállítás

```bash
docker compose stop          # leáll, de minden adat megmarad; újraindítás: docker compose start
docker compose down          # a konténereket törli, az ADATOK megmaradnak
docker compose down -v       # ⚠ MINDENT töröl: adatbázis, Redis, levelek, tanúsítványok
```

---

## 15. Havi költségkorlát az Anthropic konzolon

A chatbot minden kérdése az Anthropic API-t hívja, ami pénzbe kerül. Állíts be havi limitet, hogy egy
rossz napon se lehessen a tervezettnél többet költeni:

1. Lépj be: <https://console.anthropic.com>.
2. Válaszd ki a szervezetet / munkaterületet, amelynek a kulcsát a demó használja (érdemes ennek a
   demónak külön API kulcsot és külön munkaterületet készíteni).
3. *Settings → Limits* (Beállítások → Korlátok) menü: itt a **Monthly spend limit** (havi költési
   korlát) mezőbe írd be a keretet (pl. 5 USD), és mentsd. A felület elnevezése változhat; a lényeg a
   szervezet vagy a munkaterület *Limits* oldalán található havi költségkorlát.
4. A `.env.prod`-ban a chatbot már alapból szigorú: óránként 20 kérdés bejelentkezett felhasználónként,
   5 kérdés vendégenként (IP-címenként), rövid válaszok (`ANTHROPIC_MAX_TOKENS=512`).

Ha a kulcs kiszivárogna, az Anthropic konzolon töröld, és csinálj újat (majd `.env.prod` + `docker compose up -d backend`).
