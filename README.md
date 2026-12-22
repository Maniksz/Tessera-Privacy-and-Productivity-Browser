<div align="center">

<img src="build/icon.svg" width="96" height="96" alt="Tessera">

# Tessera

**Vier Seiten. Ein Fenster. Kein Konto.**

Der Browser für alle, die mehr als eine Seite gleichzeitig brauchen<br>
und dabei nicht beobachtet werden wollen.

Windows · macOS · Linux · GPL-3.0-or-later · Alpha

[Loslegen](#loslegen) · [Funktionen](#was-drin-steckt) · [Privatsphäre](#privat-ab-dem-ersten-start) · [Offene Punkte](#was-noch-nicht-da-ist)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/hero-dark.webp">
  <img src="docs/images/hero-light.webp" alt="Tessera mit vier Seiten in einem Fenster: Film, Artikel, Messwerte und Karte" width="100%">
</picture>

<sub>Die Bilder zeigen die echte Oberfläche mit Beispielseiten.</sub>

</div>

## Alles im Blick, nichts im Hintergrund

Film schauen, Artikel lesen, Messwerte verfolgen, Route planen: In Tessera laufen bis zu vier
Seiten nebeneinander. Jede Kachel ist eine vollwertige Seite mit eigenem Prozess, eigenem Ton und
eigener Navigation. Ein Video im Vollbild bleibt in seiner Kachel, die anderen laufen weiter.

<div align="center">
<img src="docs/images/layouts.svg" alt="Sieben Layouts: 1×1, 1×2, 2×1, 2×2, 1+2, 1×3 und 1×4" width="700">
</div>

Zieh einen Tab in eine Kachel, verschiebe die Trenner, und speichere die Anordnung als Arbeitsbereich.

## Was drin steckt

<table>
<tr>
<td width="33%" valign="top"><img src="docs/images/icons/layout.svg" width="28" alt=""><br><b>Geteilte Ansicht</b><br>Sieben Layouts, Arbeitsbereiche und Vollbild innerhalb der Kachel.</td>
<td width="33%" valign="top"><img src="docs/images/icons/shield.svg" width="28" alt=""><br><b>Werbe- und Trackerblocker</b><br>Eingebaut und an. Störende Elemente blendest du per Klick aus.</td>
<td width="33%" valign="top"><img src="docs/images/icons/key.svg" width="28" alt=""><br><b>Passwort-Tresor</b><br>Lokal verschlüsselt, mit Master-Passwort und automatischem Ausfüllen.</td>
</tr>
<tr>
<td valign="top"><img src="docs/images/icons/tabs.svg" width="28" alt=""><br><b>Tabs mit Ordnung</b><br>Gruppen und Tab-Suche. Lange ungenutzte Tabs geben ihren Speicher frei.</td>
<td valign="top"><img src="docs/images/icons/download.svg" width="28" alt=""><br><b>Videos speichern</b><br>Erkennt Medien auf der Seite und lädt sie. Kopierschutz bleibt unangetastet.</td>
<td valign="top"><img src="docs/images/icons/reader.svg" width="28" alt=""><br><b>Leseansicht</b><br>Nur der Artikel, ohne alles drumherum.</td>
</tr>
</table>

<table>
<tr>
<td width="50%"><img src="docs/images/private-1-plus-2.webp" alt="Privates Fenster mit einer großen und zwei kleinen Kacheln"></td>
<td width="50%"><img src="docs/images/tab-search.webp" alt="Tab-Suche über der geteilten Ansicht"></td>
</tr>
<tr>
<td align="center"><sub>Privates Fenster im Layout 1+2</sub></td>
<td align="center"><sub>Jeden offenen Tab per Tastatur finden</sub></td>
</tr>
</table>

Umziehen geht schnell: Lesezeichen und Verlauf kommen aus Chrome, Edge, Chromium oder Firefox mit,
und ein verschlüsseltes Backup nimmt deine Daten auf den nächsten Rechner.

## Privat ab dem ersten Start

Tessera hat keine Server, auf denen etwas über dich liegen könnte. Diese Schutzfunktionen sind ohne
Einrichtung aktiv:

<table>
<tr><td><img src="docs/images/icons/shield.svg" width="20" alt=""></td><td>Werbung, Tracker und Telemetrie-Adressen werden blockiert, Cookies von Drittanbietern ebenso</td></tr>
<tr><td><img src="docs/images/icons/network.svg" width="20" alt=""></td><td>Nur HTTPS, verschlüsseltes DNS und Adressen ohne Tracking-Anhängsel</td></tr>
<tr><td><img src="docs/images/icons/fingerprint.svg" width="20" alt=""></td><td>Vereinheitlichter Fingerabdruck, damit dein Gerät weniger auffällt</td></tr>
<tr><td><img src="docs/images/icons/local.svg" width="20" alt=""></td><td>Verlauf, Lesezeichen und Passwörter bleiben auf deinem Gerät</td></tr>
</table>

Von sich aus holt Tessera Filterlisten und fragt bei GitHub nach neuen Versionen. Einen Proxy trägst
du selbst ein. Fällt er aus, stoppt Tessera den Verkehr, statt ihn direkt zu schicken.

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/start-dark.webp">
  <img src="docs/images/start-light.webp" alt="Startseite mit eigenen Kacheln und einem Ordner" width="80%">
</picture>
<br><sub>Deine Startseite: eigene Kacheln, keine Nachrichten, keine Werbung.</sub>
</div>

## Loslegen

**Installieren:** Pakete für Windows, macOS und Linux liegen unter
[Releases](../../releases). Sie sind noch nicht signiert, dein System warnt deshalb beim ersten
Start. Wo unter Windows was landet, steht in [INSTALL.md](docs/INSTALL.md).

**Selbst bauen** mit Node ≥ 22 und pnpm:

```bash
pnpm install
pnpm dev
```

## Was noch nicht da ist

Tessera ist eine **Alpha**: im Alltag benutzbar, aber nicht fertig. Geprüft am 22.12.2026 gegen den
Code:

- **Schutz mit Grenzen.** Der Fingerabdruck wird in eingebetteten Rahmen und Workern nicht
  vereinheitlicht. Eine Trennung der Daten pro Website und eine Phishing-Liste fehlen.
- **Verschlüsselung unter Linux.** Ohne echten Schlüsselspeicher des Systems startet ein neues Profil
  unverschlüsselt und sagt das.
- **Kamera, Mikrofon und Bildschirmfreigabe** sind für Websites standardmäßig gesperrt. Das ist Absicht.
- **Schalter ohne Wirkung.** Position der Tab-Leiste, Vorschläge der Suchmaschine, Datentrennung pro
  Website, Schutz vor Schadsoftware und Rechtschreibsprachen tun noch nichts.
- **Updates** installiert nur die Windows-Version selbst. macOS und Linux führen zur Release-Seite.
- **Linux** ist am wenigsten geprüft, entwickelt wird auf macOS. Die offenen Prüfungen stehen in
  [QA.md](docs/QA.md).

## Mehr dazu

| Dokument | Inhalt |
|---|---|
| [DEVELOPMENT.md](docs/DEVELOPMENT.md) | Befehle, Aufbau, warum Electron, Performance |
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) | Architektur und ihre Begründungen |
| [STATUS.md](docs/STATUS.md) | Stand jeder Funktion, Qualitätswerte |
| [TESTING.md](docs/TESTING.md) | Teststrategie |

## Lizenz

GPL-3.0-or-later
