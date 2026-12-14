# Wijzigingen

## [0.17.1]
- Dubbele AP's (Excel + Aruba) herkend via de switchpoort: Excel zegt "AP op switch X poort 8" en de switch ziet daar live (LLDP) het Aruba-AP.
- Ook voorstel als een Excel-toestel zonder netwerkgegevens in hetzelfde lokaal staat als het enige live toestel van dat type.
- Knop "Alle zekere samenvoegen" (70% of meer): het Aruba/UniFi/Synology-toestel blijft, de Excel-naam wordt een alias en de plaats op de kaart wordt overgenomen.

## [0.17.0]
- Toestellen verwijderen: ze komen niet terug bij een volgende Excel-import of synchronisatie (terugzetten via Instellingen › Opschonen).
- Samenvoegen: twee toestellen worden er één (bv. "Camera ZB" uit Excel = "Ziekenboeg" uit Surveillance Station). Latere imports van beide bronnen werken dat ene toestel bij; de andere naam blijft als alias.
- Instellingen › Opschonen: voorstellen voor dubbels op basis van IP, MAC, serienummer, afkortingen ("ZB" ↔ "Ziekenboeg") en lokaal.
- Offline toestellen negeren tot een datum, met reden: tellen niet mee bij offline, monitoring en meldingen.

## [0.16.0]
- Racks op de kaart in plaats van losse switches. Met de muis erover zie je de inhoud: switches met status, poorten up, clients en verkeer, plus de patchpanelen. Klik om het rack te openen.
- Positie van een rack: zelf slepen in Bewerken, anders afgeleid uit het lokaal van het rack, de geplaatste switches of de racknaam (gestreepte rand = afgeleid).
- Verbindingslijnen en verkeer van switches vertrekken nu vanaf het rack. Racks zonder plaats staan bij "Nog te plaatsen".

## [0.15.0]
- Klik op een client opent een apart venster met tabbladen: Overzicht, Verkeer, Verbindingen en Blokkeringen.
- Blokkeringen gegroepeerd per firewallregel, met de reden (Barracuda-infocode vertaald, bv. 4002 expliciet geblokkeerd, 4003 geen passende regel, 7xxx applicatie) en de bestemmingen.
- Toegelaten verbindingen tonen de regel die ze doorliet.

## [0.14.0]
- Detailpaneel met tabbladen (Clients/Livebeeld/Overzicht, Monitoring, Gegevens) en kerncijfers bovenaan.
- Clients van een AP: één lijst met eigenaar uit Entra, laptopnaam, IP en verkeer; zoekveld bij veel clients; melding als de Entra-export ontbreekt of verouderd is.
- Instellingen opnieuw ingedeeld: overzicht, koppelingen per groep (uitklapbaar), aparte pagina Importeren met de Entra-CSV bovenaan (slepen of kiezen), algemene instellingen per onderwerp.

## [0.13.0]
- Versiebeheer via het app dashboard: elke nieuwe versie wordt automatisch een GitHub Release met een eigen image (`ghcr.io/nickb-vtiz/tdmap:<versie>`).
- `docker-compose.yml`: service heet nu `app` en volgt `APP_VERSION` uit `.env`.
- Bij een versiewissel maakt TDmap eerst een kopie van de database in `data/backups/` (laatste 5).

## [0.12.0]
- Entra-export (CSV) inlezen: eigenaar, model en compliance per laptop bij de clients van een AP.
- Zoeken op persoon of laptop in de zoekbalk, met het AP waarop die nu verbonden is.

## [0.11.0]
- Monitoring in PRTG/SmokePing-stijl: ping-, TCP- en HTTP-sensoren, grafieken tot 1 jaar, uptime en gebeurtenissen.
- Meldingen via webhook (Teams, Slack/Google Chat, ntfy).

## [0.10.1]
- UniFi: status niet meer overschreven door de TCP-test; clients gekoppeld via AP-MAC.

## [0.10.0]
- Livebeeld van camera's via Surveillance Station of rechtstreeks op de camera.

## [0.9.0]
- UniFi-koppeling (IoT-netwerk) en clients per AP met verkeer en blokkeringen.

## [0.8.0]
- Verbindingslijnen op de kaart, poortkleuren per rol/VLAN en rackbeheer.

## [0.7.1]
- Aruba New Central v1 voor live poorten; Excel- en Aruba-switches samengevoegd op IP.

## [0.7.0]
- Lichte interface, clients op AP's, grootverbruikers op de kaart, patchkasten.
