# TDmap

Eén kaart van VTI Zandhoven met alle camera's, netwerktoestellen en gebouwbeheer op het grondplan,
met live status en koppelingen naar de systemen erachter.

- **Grondplannen** gelijkvloers en eerste verdieping (uit AutoCAD-PDF), 185 lokalen herkend.
- **Lichte interface**: schermvullende kaart met zwevende panelen, live tellers (internetverkeer, clients, WAN, online/offline), filters op type en status. Sneltoets `/` om te zoeken.
- **Grootverbruikers op de kaart**: cirkels rond AP's/switches, grootte en kleur volgens internetverkeer, top 8 met rangnummer en Mb/s.
- **Clients**: aantal verbonden clients als getal op elk AP (Aruba).
- **Switches**: uitgebreid paneel met frontpaneel, poorttabel (Excel + gekoppelde toestellen + live status uit Aruba), uptime, PoE.
- **Patchkasten**: per kast de patchpanelen en switches in de volgorde van de netwerk-Excel, met de labels per poort.
- **Lagen** per type: camera's, AP's, switches, Shelly, Loxone, Modbus (Logo!, meters), SMA.
- **Live status** op elk icoon (online / offline / waarschuwing / onbekend), automatisch ververst.
- **Zoeken** op naam, IP, MAC, serienummer, lokaal of switch, over alle verdiepingen.
- **Bewerken**: toestellen verslepen, "nog te plaatsen" naar de kaart slepen, automatische plaatsing bevestigen, nieuwe toestellen (bv. switches) toevoegen door op de kaart te klikken.
- **Excel-import** van `NetwerkVTIZ.xlsx` (wachtwoordkolommen worden nooit gelezen).
- **Koppelingen**: Synology Surveillance Station, HPE Aruba Central, Shelly, Loxone, Modbus TCP/SMA + ingebouwde bereikbaarheidscontrole.

## Installatie

In `.env` staat enkel het **masterwachtwoord**. Al de rest (koppelingen, gebruikers, sessieduur, …) stel je in via **Instellingen** in de app.

```bash
cp .env.example .env
echo "MASTER_PASSWORD=$(openssl rand -base64 24)" > .env   # of zelf invullen, min. 16 tekens
mkdir -p data && sudo chown 1000:1000 data                  # Synology maakt de map niet zelf aan; de app draait als gebruiker 1000
docker compose up -d
```

Open `http://<nas>:3080`, vul het masterwachtwoord in en maak de eerste beheerder aan.

> **Bewaar het masterwachtwoord ook in je wachtwoordkluis.** Zonder dat wachtwoord is de database (en elke back-up ervan) onleesbaar.
> Het later wijzigen kan niet zomaar: de database is ermee versleuteld.

Het image wordt bij elke push naar `main` door GitHub Actions gebouwd en gepubliceerd als
`ghcr.io/nickb-vtiz/tdmap:latest` (en `:x.y.z` bij een tag `vx.y.z`).
Zelf bouwen kan ook: `docker compose up -d --build`.

Zet de app achter de Cloudflare Tunnel (bv. `tdmap.vtiz.be`). Cookies worden automatisch `Secure` zodra de app via HTTPS bereikt wordt.

### Optionele omgevingsvariabelen

| Variabele | Standaard | Doel |
|---|---|---|
| `PORT` | `3080` | Poort in de container |
| `MASTER_PASSWORD` | – (verplicht) | Masterwachtwoord, min. 16 tekens |
| `DATA_DIR` | `/data` | Datamap (database, sleutels) |

## Beveiliging

- **Database volledig versleuteld** (SQLCipher, AES-256) met een sleutel die met scrypt uit het masterwachtwoord wordt afgeleid. De database is een bestand in de container; er is geen databaseverbinding over het netwerk. Een gekopieerde datamap of back-up is zonder masterwachtwoord onleesbaar. Een onversleutelde database van een vorige versie wordt bij de start automatisch versleuteld.
- Wachtwoorden en tokens van koppelingen zijn daarbovenop apart versleuteld (AES-256-GCM, eigen afgeleide sleutel) en gaan nooit terug naar de browser.
- **Noodtoegang**: via "Noodtoegang met masterwachtwoord" op het aanmeldscherm meld je aan als beheerder, ook als alle accounts geblokkeerd zijn. Max. 5 pogingen per 15 min per IP; elke poging komt in de audit log en in de containerlogs.
- Eerste installatie enkel met het masterwachtwoord (geen open registratie).
- Wachtwoorden met bcrypt (cost 12), instelbare minimale lengte; gelijke responstijd bij onbestaande gebruikers.
- Sessies: willekeurig token in een `HttpOnly`, `SameSite=Strict` cookie (`Secure` via HTTPS); in de database staat enkel de SHA-256-hash. Afmelden, blokkeren of wachtwoord wijzigen trekt sessies meteen in.
- Rate limiting op aanmelden (per gebruiker+IP en per IP) en op de installatie.
- CSRF: elke wijzigende API-call vereist de header `X-TDmap` en dezelfde origin.
- Strikte headers: Content-Security-Policy (geen inline scripts, geen externe bronnen), `X-Frame-Options: DENY`, `nosniff`, `no-referrer`, HSTS via HTTPS.
- Rollen: **beheerder** (alles) en **kijker** (alleen bekijken). Camerabeelden enkel voor beheerders en kijkers met het vinkje "Mag camerabeelden zien" (camerawet); elke snapshot wordt gelogd.
- Audit log van aanmeldingen, wijzigingen, imports, koppelingen en camerabeelden (bewaartermijn instelbaar).
- Container draait als niet-root, met read-only bestandssysteem en `no-new-privileges`.

Wachtwoord kwijt?

```bash
docker exec -it tdmap npm run reset-password -- nick
```

## Koppelingen

Alle koppelingen staan in **Instellingen › Koppelingen** met knoppen *Verbinding testen* en *Nu synchroniseren*.
Een actieve koppeling synchroniseert automatisch volgens haar interval.

| Koppeling | Wat | Nodig |
|---|---|---|
| **Synology Surveillance Station** | Camera's (nieuwe komen bij "nog te plaatsen"), status, snapshots | NAS-adres, aparte DSM-gebruiker zonder 2FA met kijkrechten in Surveillance Station |
| **HPE Aruba Central** | AP's en switches: status, IP, MAC, serienummer, clients; poorten per switch op aanvraag | **New Central**: Personal API client uit GreenLake (Manage Workspace › Personal API clients) + basis-URL van je cluster (bv. `https://de3.api.central.arubanetworks.com`); TDmap haalt zelf tokens. **Classic**: API Gateway-URL + access/refresh token. |
| **Barracuda CloudGen Firewall** | Live internetverkeer per client (IPFIX), dreigingen en geblokkeerde verbindingen per client (syslog), WAN-bandbreedte en CPU (SNMP), status (REST API). Alles opgeteld per AP/switch via de clientlijst van Aruba. | Zie *Barracuda instellen* hieronder. Clientgegevens ziet enkel een beheerder; er wordt niets bewaard. |
| **Shelly** | Online/offline, vermogen, schakelstand, temperatuur (Gen1 en Gen2/Pro) | IP-adressen in TDmap; optioneel het wachtwoord van de Shelly's |
| **Loxone Miniserver** | Status, firmware, aantal ruimtes en functies | Adres + gebruiker met leesrechten |
| **Modbus TCP** | Registers van Logo!, Countis, PM5000, SMA (per toestel in te stellen, met sjablonen) | IP-adressen; registerlijst per toestel via *Bewerken* |
| **Bereikbaarheid** (ingebouwd) | TCP-test naar typische poorten voor elk toestel met IP | Niets; interval bij *Algemeen* |

Aanpassen of uitbreiden: elke koppeling is één bestand in `server/integrations/` met `fields`, `test()` en `sync()`.

## Racks, poortkleuren en verbindingen

- **Racks**: knop *Racks* → *+ Nieuw rack*. Per rack voeg je switches en patchpanelen toe, verander je de volgorde (↑ ↓) en bewerk je de labels van een patchpaneel. Panelen die je in de app aanpast, overschrijft een nieuwe Excel-import niet.
- **Poortkleuren** volgen de legende van de netwerk-Excel: rood = AP, paars = camera, blauw = uplink/switch, groen = gebouwbeheer, oranje = ongekend. De rol komt uit het aangesloten toestel, de LLDP-buur (Aruba) of het Excel-label. Poorten zonder die info krijgen de kleur van hun VLAN. TDmap leert die koppeling zelf, of je legt ze vast in *Instellingen › Algemeen › VLAN-kleuren* (bv. `10=ap, 20=camera, 30=gebouw`).
- **Verbindingen** op de kaart: lijn van switch naar toestel. Doorlopend = live (Aruba LLDP), gestreept = volgens de Excel. Klik een toestel aan om enkel zijn verbindingen te tonen.

## UniFi (IoT-netwerk)

Instellingen › Koppelingen › *UniFi (IoT-netwerk)*. Werkt met de officiële Integration API van UniFi Network 9 of nieuwer.
1. In UniFi Network: *Instellingen › Control Plane › Integrations* → API-sleutel maken.
2. Adres van de console invullen (bv. `https://10.20.0.1`), sleutel plakken, *Certificaat controleren* uit voor een zelfondertekend certificaat.
3. Zonder rechtstreekse verbinding kan het ook via de cloud: adres `https://api.ui.com` en de Host-ID van de console.

UniFi-toestellen krijgen een turquoise rand op de kaart. Met de chips onder *Netwerk* toon of verberg je het IoT-netwerk.

## Clients per AP

Klik een AP: de verbonden clients (Aruba en UniFi) met SSID, VLAN, signaal en huidig verkeer. Beheerders klikken een client open voor:
- **Nu actief**: bestemmingen met de meeste data (IPFIX van de Barracuda),
- **Laatste verbindingen**: toegelaten verbindingen uit de syslog (Allow-regels in de logstroom),
- **Laatste blokkeringen**.

Alles blijft in het geheugen (max. 30 min), niets wordt bewaard. Kijkers zien enkel het aantal clients. Elk opvragen van een client komt in het audit log.

## Livebeeld van camera's

Klik een camera: het livebeeld start meteen (enkel voor gebruikers met camerarechten; elke opvraging staat in het audit log).
TDmap haalt het beeld op en geeft het door aan de browser. Logins van NAS of camera komen nooit in de browser.

Volgorde van bronnen:
1. **Surveillance Station**: de MJPEG-stroom als de camera die aanbiedt, anders snapshots in een lus (3–4 beelden per seconde).
2. **Camera's rechtstreeks** (Instellingen › Koppelingen): rechtstreeks op het IP van de camera, met één gedeelde camera-login. Het pad hangt af van het merk (Axis, Hikvision, Dahua, Uniview, Vivotek, Mobotix, Hanwha) of van een eigen pad. Met *Rechtstreeks gebruiken vóór Surveillance Station* draai je de volgorde om.

Per gebruiker maximaal 4 livebeelden tegelijk; elk livebeeld stopt na 15 minuten.

## Monitoring (PRTG / SmokePing)

Knop **Monitoring** bovenaan: overzicht van alle sensoren met status (in orde, waarschuwing, niet bereikbaar, gepauzeerd), uptime en laatste metingen, plus de recente gebeurtenissen.

- **Ping-sensoren** komen automatisch voor de types in *Instellingen › Algemeen › Monitoring automatisch voor types* (standaard Shelly, Loxone, Modbus, SMA en switches). Toestellen op een apart netwerk (UniFi IoT) zet je zelf aan.
- Elke meting stuurt 10 pings (SmokePing-stijl). De grafiek in het detailpaneel toont de spreiding als "rook", de mediaan als streepje in de kleur van het pakketverlies. Bereik: 3 u, 24 u, 7 d, 30 d, 1 jaar.
- Per toestel kan je ook een **TCP-poort** (bv. 502 voor Modbus) of **HTTP(S)** bewaken, drempels aanpassen, pauzeren of meteen meten.
- Na *x* mislukte metingen (standaard 3) wordt een sensor "niet bereikbaar". Met de koppeling **Meldingen** krijg je dan een bericht in Teams, Slack, Google Chat of ntfy.
- Geschiedenis: elke meting 3 dagen, uurgemiddelden 400 dagen.
- Ping in de container werkt zonder root dankzij `net.ipv4.ping_group_range` in `docker-compose.yml`. Lukt ICMP toch niet, dan meet TDmap met een TCP-verbinding.

## Gebruikers via Entra (wekelijkse CSV)

1. Entra-portaal › *Toestellen › Alle toestellen* › **Toestellen downloaden** (CSV).
2. TDmap › *Instellingen › Gegevens* › *Entra-toestellen* › bestand kiezen › **Inlezen**. Het vorige bestand wordt volledig vervangen.

TDmap koppelt de hostnaam van een client (Aruba/UniFi) aan de eigenaar, het model, het besturingssysteem en de compliance. Je ziet dat bij de clients van een AP. In de zoekbalk vind je ook personen en laptops, met het AP waarop ze nu verbonden zijn.
Na 7 dagen krijgen beheerders een herinnering om een nieuwe export in te lezen. Enkel beheerders zien namen; zoeken op een persoon komt in het audit log.

## Versiebeheer via het app dashboard

Elke push op `main` bouwt `ghcr.io/nickb-vtiz/tdmap:latest`. Staat er in `package.json` een nieuwe versie, dan bouwt de workflow ook `:<versie>` en maakt hij de GitHub Release `v<versie>` (met de notities uit `CHANGELOG.md`).
Het app dashboard toont die releases: **Bijwerken** of **Versies…** om terug te rollen. Bij elke wissel zet het dashboard `APP_VERSION` in `.env`, en TDmap bewaart eerst een kopie van de database in `data/backups/`.

Eenmalig op de NAS (de service heet nu `app`):
```bash
cd /volume1/docker/tdmap
sudo docker compose down
git pull --ff-only origin main
echo "APP_VERSION=0.13.0" >> .env
sudo docker compose pull && sudo docker compose up -d
```
In het app dashboard bij TDmap: *GitHub repo URL* `https://github.com/NickB-VTIZ/TDmap.git`, pad `/volume1/docker/tdmap`, container `tdmap`.

## Barracuda instellen

Alles in de **boxconfiguratie van de firewall in de Control Center**, telkens afsluiten met *Send Changes* en *Activate*.

1. **IPFIX** (live verkeer): Box › Infrastructure Services › General Firewall Configuration › Audit and Reporting › IPFIX Streaming:
   *Enable IPFIX Export* = yes, *Enable Intermediate Flow Report* = yes (1 min), template *Extended without proprietary fields*,
   collector: UDP, IP van de NAS, poort **4739**.
2. **Syslog** (beveiliging): Box › Infrastructure Services › Syslog Streaming: *Enable the Syslog service* = yes;
   *Logdata Filters*: nieuw filter met de firewall-logs (Firewall-Activity en Firewall-Threat);
   *Logstream Destinations*: explicit-IP = IP van de NAS, poort **5514**, UDP; *Logdata Streams*: koppel filter en bestemming.
   Zorg dat de firewall-activity-log in het formaat `key=value` staat (General Firewall Configuration).
3. **SNMP** (WAN en CPU): Box › Infrastructure Services › SNMP Service: v2c, community, en het IP van de NAS als toegelaten peer.
4. **Host firewall**: Box › Infrastructure Services › Host Firewall Rules:
   - tab **Outbound-User**: regel *TDMAP-OUT*, actie **Pass**, bron = de box (Any), bestemming = IP van de NAS, service **UDP 4739 + UDP 5514**.
   - tab **Inbound-User** (enkel als SNMP/REST geweigerd wordt): regel *TDMAP-IN*, actie **Pass**, bron = IP van de NAS, bestemming = management-IP van de box, service **UDP 161** (SNMP) en **TCP 8443** (REST).
5. **NAS**: laat UDP 4739 en 5514 toe in de Synology-firewall (Configuratiescherm › Beveiliging › Firewall), en zorg dat ze in `docker-compose.yml` staan.

In TDmap: Instellingen › Koppelingen › Barracuda, zet de gewenste bronnen aan en klik *Verbinding testen*: die toont per bron wat er binnenkomt.

## Verdieping toevoegen

1. Exporteer de verdieping uit AutoCAD als PDF.
2. `pip install pymupdf opencv-python-headless numpy && python3 scripts/plan-naar-kaart.py plan.pdf uitvoer/`
3. Zet `grondplan.webp` in `public/plans/` en `lokalen.json` in `server/` (eigen naam), en voeg de verdieping toe aan `server/floors.json`.
4. Herstart; een nieuwe Excel-import plaatst daarna de passende toestellen.

## Ontwikkelen

```bash
npm install
npm run dev              # http://localhost:3080, data in ./data
npm run import -- NetwerkVTIZ.xlsx
```

Structuur:

```
server/index.js            API en statische bestanden
server/security.js         headers, CSRF, sessies, rate limiting, installatie
server/routes/auth.js      aanmelden, account, gebruikersbeheer
server/settings.js         algemene instellingen (in de database)
server/integrations/       koppelingen + planner
server/importer.js         Excel-import en lokaal-matching
public/                    frontend (vanilla JS + Leaflet)
```
