# TDmap

Eén kaart van VTI Zandhoven met alle camera's, netwerktoestellen en gebouwbeheer op het grondplan,
met live status en koppelingen naar de systemen erachter.

- **Grondplannen** gelijkvloers en eerste verdieping (uit AutoCAD-PDF), 185 lokalen herkend.
- **Control room-interface**: donkere schermvullende kaart met zwevende panelen, live tellers (internetverkeer, online/offline), filters op type en status. Sneltoets `/` om te zoeken.
- **Live internetverkeer** (Barracuda CloudGen) als gloeiende ring met Mb/s op elk AP en elke switch, plus een lijst van de grootste verbruikers.
- **Racks**: switches per rack met alle poorten en wat erop hangt (uit Excel), live status van de toestellen en live poortstatus uit Aruba.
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
| **Barracuda CloudGen Firewall** | Live internetverkeer per client, opgeteld per AP/switch (via de clientlijst van Aruba), top-verbruikers en toepassingen | **IPFIX-export** naar de NAS (UDP 4739, BigEndian, intermediate flow report 1 min) + een PASS-regel in de host firewall. Optioneel REST API (8443 + X-API-Token) voor status. Clientgegevens ziet enkel een beheerder; er wordt niets bewaard. |
| **Shelly** | Online/offline, vermogen, schakelstand, temperatuur (Gen1 en Gen2/Pro) | IP-adressen in TDmap; optioneel het wachtwoord van de Shelly's |
| **Loxone Miniserver** | Status, firmware, aantal ruimtes en functies | Adres + gebruiker met leesrechten |
| **Modbus TCP** | Registers van Logo!, Countis, PM5000, SMA (per toestel in te stellen, met sjablonen) | IP-adressen; registerlijst per toestel via *Bewerken* |
| **Bereikbaarheid** (ingebouwd) | TCP-test naar typische poorten voor elk toestel met IP | Niets; interval bij *Algemeen* |

Aanpassen of uitbreiden: elke koppeling is één bestand in `server/integrations/` met `fields`, `test()` en `sync()`.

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
