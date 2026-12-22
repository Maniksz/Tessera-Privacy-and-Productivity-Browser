# Entwickeln

Bauen, prüfen und die Entscheidungen dahinter. Der vollständige Aufbau steht in
[ARCHITECTURE.md](ARCHITECTURE.md), der Stand jeder Einheit in [STATUS.md](STATUS.md).

## Loslegen

```bash
pnpm install
pnpm dev
```

Node ≥ 22 und pnpm werden erwartet.

| Befehl | Zweck |
|---|---|
| `pnpm dev` | Entwicklungsmodus mit Hot Reload |
| `pnpm build` | Typprüfung und Bündelung aller drei Prozesse |
| `pnpm quality` | Typprüfung, Lint, Coverage, Metriken |
| `pnpm test` | Alle Tests (Unit, Gherkin, Architektur) |
| `pnpm run test:bdd` | Nur die Gherkin-Szenarien |
| `pnpm run test:coverage` | Mit Abdeckungsschwellen |
| `pnpm run test:mutation` | Mutationstests (mehrere Minuten) |
| `pnpm run test:smoke` | Baut und prüft die laufende Anwendung |
| `pnpm run metrics` | Qualitätsmetriken mit Grenzwerten |
| `pnpm package` | Pakete für die aktuelle Plattform |

## Warum Electron

Gegen einen eigenen Chromium-Fork und für Electron — nicht aus Bequemlichkeit,
sondern wegen der Wartbarkeit. Ein Fork bedeutet permanentes Rebase gegen Chromiums
Vier-Wochen-Takt, und Split View im Fork heißt C++ in der Views-Toolkit plus
Eingriffe in den Fullscreen-Controller. Mit Electron sind Chromium-Updates eine
Versionsnummer und Split View eine `WebContentsView` pro Kachel.

Der Preis ist ehrlich zu nennen: **Fingerprint-Maskierung läuft per Preload-Skript
statt auf C++-Ebene.** Wirksam, weil Preloads garantiert vor dem ersten Seitenskript
laufen, aber angreifbarer als eine Maskierung im Renderer selbst. Das ist die eine
bewusst akzeptierte Schwäche gegenüber Brave.

Extensions sind kein Argument für einen Fork — Abschnitt 8 der Spezifikation
schließt sie ohnehin aus, weil installierte Erweiterungen selbst ein
Erkennungsmerkmal sind. Zusätzlich liefert Electron keine Browser-Oberfläche, in die
sich eine Extension einhängen könnte: kein Toolbar-Button, kein Popup, keine
Options-Seite, kein Web Store, kein Update-Mechanismus.

## Aufbau

```
src/
  shared/          Von allen Prozessen genutzt, ohne Electron und ohne Node
    ipc/           channels.ts (Namen) + contract.ts (Typen und Schemata)
    settings/      definitions.ts — die einzige Quelle der Wahrheit
    split/         layout.ts — Kachel-Geometrie, rein und testbar
    quicklinks/    model.ts (rein) + schema.ts (Validierung, getrennt s.u.)
    url/           Adress-Erkennung, Domain-Grenzen, Parameter-Bereinigung
    shortcuts/     Drei handgepflegte Tastaturtabellen, eine pro Plattform
    i18n/          catalog.ts (rein) + schema.ts (Validierung, dieselbe Trennung)
  main/            Browser-Kern
    browser/       Tab, SplitController, BrowserWindowController, WindowRegistry
    data/          JsonStore (atomar) + QuickLinkStore
    privacy/       RequestPipeline — ein Abfangpunkt, geordnete Stufen
    session/       hardening (Electron) + headers/permission-policy (rein)
    ipc/           router (validierend) + sender-policy (wer darf was)
  preload/         index.ts — ein Skript, Rolle vom Main-Prozess gesetzt
  renderer/
    src/           Chrome-UI: Tab-Leiste, Toolbar, Adressleiste
    internal/      Startseite mit Quick Links (tessera://start)
tests/             Unit-, Architektur- und Gherkin-Tests
scripts/           Smoke-Test und Metriken
docs/              ARCHITECTURE, DEVELOPMENT, TESTING, QA
```

Die vier Stellen, an denen die Architektur eine Meinung hat:

**Die IPC-Grenze kann nicht auseinanderdriften.** `channels.ts` nennt die Kanäle,
`contract.ts` typisiert sie mit `satisfies Record<InvokeChannel, …>`. Ein Kanal ohne
Vertragseintrag bricht den Build, ein Eintrag ohne Kanal ebenso. Beim Start prüft
`assertAllChannelsRegistered()` zusätzlich, dass jeder Kanal einen Handler hat.

**Einstellungen haben eine Quelle.** Ein unbekannter Schlüssel führt zu einer
abgelehnten IPC-Anfrage, nicht zu einem stillen Verwerfen. Ein Schlüssel aus einer
neueren Version bleibt beim Zurückschreiben erhalten — sonst würde das Ausführen
einer älteren Version die Einstellungen einer neueren zerstören.

**Die Filterstufen sind eine Pipeline, keine Sammlung.** Electron hält pro
`webRequest`-Ereignis genau *einen* Listener — eine zweite Registrierung ersetzt die
erste ohne Fehlermeldung. Deshalb gibt es einen Abfangpunkt, die Stufen sind ein
geordnetes Array darin, und die Reihenfolge wird beim Installieren geprüft.

**Web-Inhalte haben zwei Tore vor sich.** Das Preload entscheidet, *was es
exponiert* (Rolle aus `additionalArguments`, die nur der Main-Prozess setzt); der
Main-Prozess entscheidet unabhängig, *was er annimmt* (`ipc/sender-policy.ts`). Eine
besuchte Seite bekommt nichts, eine interne Seite eine enge Erlaubnisliste, die
Chrome-UI alles. Der Smoke-Test prüft beide Tore an der laufenden Anwendung.

## Split View

Jede Kachel ist eine eigene `WebContentsView` mit eigenem Renderer-Prozess — echte
unabhängige Ansicht, keine Vorschau.

**Kacheln werden nicht gedrosselt.** Chromium drosselt Timer und Rendering in
Inhalten, die es für im Hintergrund hält. In einem 2×2-Raster sieht Chromium drei von
vier Kacheln als Hintergrund — genau die Videos, die der Nutzer anschaut. Deshalb
`backgroundThrottling: false` pro View plus die entsprechenden Kommandozeilen-Schalter.

**Vollbild bleibt in der Kachel.** Im Split-Layout wird das Fenster als nicht
vollbildfähig markiert. Die Anfrage der Seite wird trotzdem honoriert:
`enter-html-full-screen` feuert, `document.fullscreenElement` ist gesetzt, der Player
wechselt seine Oberfläche — aber das Fenster wechselt nicht, und die anderen Kacheln
laufen weiter. Bei 1×1 wird echtes Vollbild durchgelassen.

Die Trenner brauchen einen Gutter zwischen den Kacheln: native Views liegen *über*
dem DOM, ein Trenner ohne freien Streifen bekäme nie ein Mausereignis.

## Startseite und Quick Links

`tessera://start` ist eine echte Anwendung, nicht statisches Markup. Kacheln
anlegen, öffnen, umbenennen, per Drag oder Tastatur umsortieren, in Ordner ablegen
und löschen. Vollständig ohne Maus bedienbar: Enter öffnet, Strg/⌘+Pfeil sortiert,
F2 benennt um, Entf löscht.

Drei Regeln, die im Code festgenagelt sind:

- Eine Adresse wird mit **demselben Klassifizierer** aufgelöst wie in der
  Adressleiste. Ein Suchbegriff wird abgelehnt statt still in eine Suche verwandelt —
  eine Kachel, die heimlich zur Suche nach dem Eingetippten wurde, ist schlimmer als
  eine Absage.
- Ordner enthalten Kacheln, aber niemals Ordner. Eine Ebene hält die Seite navigierbar
  und die Regeln überprüfbar.
- Die Content-Security-Policy der Seite erlaubt **keine externe Herkunft**. Damit ist
  die Anforderung aus Abschnitt 1 — Favicons kommen lokal, nie von einem Dienst bei
  jedem Aufruf — strukturell garantiert und nicht nur versprochen.

## Performance

Beim Bau der Startseite fiel auf, dass der Renderer 705 kB in einem Chunk auslieferte.
Ursache: `quicklinks/model.ts` und `i18n/catalog.ts` exportierten reine Funktionen
*und* zod-Schemata aus derselben Datei, also zog ein Import der Funktion die ganze
Validierungsbibliothek mit. Dazu war die Minifizierung überhaupt nicht aktiv.

Alle Größen in dezimalen kB (Bytes ÷ 1000), wie der Build-Log sie ausgibt. Diese
Tabelle mischte vorher dezimale und binäre Werte, was korrekte Zahlen widersprüchlich
aussehen ließ; `scripts/metrics.mjs` und die Budget-Tests rechnen jetzt ebenso.

| | vorher | nach der Korrektur | 24.09.2026 | Budget |
|---|---|---|---|---|
| Renderer-JS gesamt | ~750 kB | 227 kB (62 kB gzip) | **371 kB** (120 kB gzip), 26 Chunks | 320 kB |
| Chrome-UI-Einstieg | in einem 705-kB-Chunk | 11,5 kB + geteilter React-Chunk | **24,4 kB** + React-Chunk (192 kB) | 60 kB |
| Katalog-Chunk (beide Sprachen) | — | — | **45,1 kB** | 48 kB |
| Main-Prozess | 160 kB | 87,6 kB | **527,5 kB** | 320 kB |
| Preload (Tabs) | 4,0 kB + Chunk | 2,2 kB, selbstständig | **41,6 kB** | 22 kB |
| Preload (Fenster und Overlay) | — | — | **3,3 kB** | 5 kB |

Die Spalte „nach der Korrektur" ist der Stand direkt nach dem Fund oben, als der Browser noch
ein Grundgerüst war. Seitdem sind Blocker, Tresor, Autofill, Medien-Erkennung, Tab-Gruppen und
die übrigen Funktionen dazugekommen, und drei Summenbudgets stehen darüber: Renderer-JS,
Main-Prozess und Preload. Sie sind absichtlich nicht angehoben. Für die Roadmap Herbst 2026 gilt:
Main- und Renderer-Bundle dürfen wachsen, wenn jede Einheit ihren Zuwachs in kB mit dem Feature
notiert; das steht in [STATUS.md](STATUS.md#roadmap-herbst-2026). Gemessen am Build vom
24.09.2026 (`out/`), nicht geschätzt.

Das Framework liegt in einem geteilten Chunk, wird also einmal kompiliert statt zweimal
pro Fenster. Seit 25.09.2026 ist es Preact statt React: 20,3 kB statt 192,3 kB, und das
Renderer-JS insgesamt sank von 438,2 auf 260,8 kB. Gemessen wurden beide Builds auf dieselbe Weise. Build-Ziele sind auf Chromium 150 und Node 24 gepinnt — was Electron 43
mitbringt, verifiziert am ausgelieferten Framework statt angenommen. Ein
Architekturtest hält zod aus jedem Modul heraus, das der Renderer zur Laufzeit
importiert, und `pnpm run metrics` schlägt bei Überschreiten der Größenbudgets fehl.

Zur Frage nach älteren Laptops steht die vollständige Analyse in
[ARCHITECTURE.md](ARCHITECTURE.md#performance-auf-schwacher-hardware) — inklusive
der Spannung zwischen „Kacheln nie drosseln" und „vier 1080p-Streams flüssig", die auf
Hardware von 2015 nicht beides erfüllbar ist.

## Verifiziert

```
pnpm run typecheck    strict, noUncheckedIndexedAccess, exactOptionalPropertyTypes
pnpm run lint         0 Fehler, 0 Warnungen (type-aware, strictTypeChecked)
pnpm test             7934 Tests in 271 Dateien (letzter voller Lauf, 22.12.2026)
  davon Gherkin       195 Szenario-Blöcke in 14 Feature-Dateien
  davon Architektur   Fitness-Funktionen in tests/architecture.test.ts
pnpm run test:coverage Schwellen 90 % Zeilen, 85 % Zweige, dazu Untergrenzen pro Datei
pnpm run test:mutation Schwelle 70 %; der Stand des letzten Laufs steht in STATUS.md
pnpm run format:check blockierend in CI seit a57fde3
pnpm run test:smoke   läuft nur der Benutzer; Agenten starten die App nicht
```

Aktuelle Coverage- und Mutationswerte stehen mit Datum unter „Qualitätsstand" in
[STATUS.md](STATUS.md). Hier stehen sie nicht, weil eine Zahl ohne Datum im README
schneller veraltet als jede andere Stelle.

Die Teststrategie und was jede Ebene beantwortet: [TESTING.md](TESTING.md).
Was nur ein Mensch oder echte Hardware prüfen kann: [QA.md](QA.md).
