---
title: Speicherfehler melden - Plan
type: fix
date: 2026-12-24
topic: speicherfehler-melden
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-plan-bootstrap
execution: code
---

# Speicherfehler melden - Plan

## Goal Capsule

- **Ziel:** Wer Tessera benutzt, erfährt, wenn etwas nicht auf der Festplatte angekommen ist. Gelöschtes gilt erst als gelöscht und Gespeichertes erst als gespeichert, wenn der Schreibvorgang gelungen ist.
- **Mittel:** `flush()` lehnt bei Schreibfehlern ab, beide Stores teilen sich dafür eine Schreibschlange (KTD1).
- **Autorität:** Requirements vor Key Technical Decisions vor Implementation Units. Quelle ist Paket 05 in `docs/audits/2026-12-22-audit.md`.
- **Abbruchbedingungen:** Anhalten, wenn eine Garantie aus Paket 02 (Sperre gewinnt gegen Entsperren und Passwortänderung) oder ein Coverage-Floor nur durch Aufweichen hält.
- **Ausführung:** `ce-work` im eigenen Branch, nur lokale Commits. Die App startet niemand außer dem Nutzer.

---

## Product Contract

### Summary

Schreibfehler laufen bis zu dem Aufrufer durch, der etwas damit anfangen kann. Beim Beenden bleibt die Merknotiz, ein Backup bricht ab, Passwortseite und „Browserdaten löschen“ sagen es sichtbar. Außerdem schreibt ein Store unter Dauerlast spätestens nach etwa zwei Sekunden.

### Problem Frame

`JsonStore.flush` und `SettingsStore.flush` fangen jeden Fehler und lösen trotzdem auf. „Beim Beenden löschen“ entfernt deshalb seine Merknotiz, obwohl der Verlauf noch auf der Platte steht. Ein Backup kann einen alten Stand sichern, und ein Passwort gilt bei voller Platte als gespeichert. Dazu startet jede Änderung den 250-ms-Timer neu: Bei Änderungen alle 100 ms wird nie geschrieben, und ein Absturz verliert Sitzung oder Verlauf.

### Requirements

**Schreiben**

- R1. `flush()` lehnt ab, wenn sein Schreibvorgang scheitert; spätere Schreibvorgänge desselben Stores laufen weiter.
- R2. Eine Änderung wartet auch unter Dauerlast höchstens etwa 2 s auf ihren Schreibvorgang.
- R3. Ein Test bemerkt, wenn Store-Dateien nicht mehr mit Modus `0o600` angelegt werden.

**Folgen eines Fehlers**

- R4. Scheitert beim Beenden das Schreiben des geleerten Verlaufs, bleibt die Merknotiz.
- R5. Scheitert das Schreiben vor einem Backup, entsteht kein Backup und die Seite meldet den Fehlschlag.
- R6. Eine Sperre nullt den Tresorschlüssel auch dann, wenn ihr Schreibvorgang scheitert, und lehnt nie ab.
- R7. Ein Schreibfehler verhindert weder den Start noch das Beenden und erzeugt keine unbehandelte Ablehnung.

**Sichtbare Meldung**

- R8. Kommt eine Änderung an Passwörtern nicht auf die Platte, steht das auf der Passwortseite, nach der Speicherleiste einer Webseite in einem nativen Hinweis.
- R9. Scheitert „Browserdaten löschen“ ganz oder teilweise, erscheint ein nativer Hinweis; die übrigen gewählten Daten werden trotzdem gelöscht.
- R10. Jede Meldung gibt es auf Deutsch und Englisch.

### Scope Boundaries

- Einstellungen, Lesezeichen und andere Seiten bekommen keine eigene Meldung; ihr Fehler steht im Log und wird beim nächsten Schreiben und beim Beenden erneut versucht.
- Kein automatischer Wiederholversuch mit eigenem Timer. Geprüft und nicht gebaut: Jede weitere Änderung und das Beenden schreiben ohnehin das ganze Dokument.
- Eine schreibgeschützt geladene Datei (neuere Version) schreibt weiter nichts und meldet das wie bisher über `readOnly`.

---

## Planning Contract

### Key Technical Decisions

- KTD1. **Eine gemeinsame Schreibschlange `DocumentWriter`.** Entprellung, Höchstwartezeit, Reihenfolge und Fehlerweitergabe stehen heute doppelt in `JsonStore` und `SettingsStore`; zwei Kopien würden wieder auseinanderlaufen. Der Aufrufer bekommt den ablehnenden Lauf, in der Schlange bleibt dessen gefangene Fassung, wie in `ExitNote`.
- KTD2. **Höchstwartezeit als zweiter Timer, nie kürzer als die Entprellung.** Ein Timer braucht keine Uhr, die springen kann, und Tests mit `debounceMs: 60_000` meinen weiter „schreibt nicht von selbst“.
- KTD3. **Der Zustand „nicht geschrieben“ steht im `VaultStatus` als `notWritten`.** Die Passwortseite lädt den Status nach jeder Änderung ohnehin; ein Feld deckt so Anlegen, Ändern, Löschen, Import und Sperren ab, statt sechs Antworten zu erweitern. `PasswordApi` wartet nach jeder Änderung auf `flush`, damit der Status stimmt.
- KTD4. **`#finishLock` liefert den Fehler als Wert.** `lock()` lehnt weiter nie ab, darauf bauen `sweepIdle`, `#unlock` und `#resetVault`. Nur `flush()` macht daraus eine Ablehnung, wenn es auf eine laufende Sperre wartet.
- KTD5. **Start geht vor.** `JsonStore.open` und `SessionStore.beginRun` protokollieren einen Schreibfehler und machen weiter wie bisher; ablehnen hieße, dass der Browser bei voller Platte nicht startet.
- KTD6. **Löschen versucht jeden Schritt und meldet den ersten Fehler am Ende**, wie `clearFilesOf` es schon tut. Sonst blieben bei einem nicht schreibbaren Verlauf auch die Cookies stehen.

### Assumptions

- Die Speicherleiste bekommt ihren Hinweis im Kern, nicht in der Webseite: Die Seite soll über den Tresor nichts erfahren.
- „Gesamten Verlauf löschen“ und die Downloads-Liste zeigen heute den englischen Fehlertext. Sie bekommen einen übersetzten Satz.
- Texte nativer Dialoge des Menüs liegen in `src/main/menu/menu-text.*.ts`, nicht im Katalog; so ist es im Projekt geregelt.

---

## Implementation Units

### U1. Schreibschlange mit Fehlerweitergabe und Höchstwartezeit

- **Goal:** Beide Stores melden Schreibfehler und schreiben unter Dauerlast.
- **Requirements:** R1, R2, R3, R7
- **Dependencies:** keine
- **Files:** `src/main/data/document-writer.ts` (neu), `src/main/data/JsonStore.ts`, `src/main/settings/SettingsStore.ts`, `src/main/data/SessionStore.ts`, `stryker.config.json`, `tests/document-writer.test.ts` (neu), `tests/json-store.test.ts`, `tests/settings-store-edges.test.ts`, `tests/session-store.test.ts`
- **Approach:** KTD1, KTD2, KTD5. `discardCopies` entfernt die Kopien auch nach einem gescheiterten Schreibvorgang und lehnt danach ab.
- **Execution note:** Zuerst die Tests, die auf dem heutigen Stand scheitern. Nicht beschreibbares Ziel: ein Verzeichnis am Dateipfad, damit es ohne `chmod` auf allen Plattformen scheitert.
- **Test scenarios:**
  - `flush` auf ein nicht beschreibbares Ziel lehnt ab; nach dem Freiräumen gelingt der nächste.
  - Ein gescheiterter Schreibvorgang aus dem Timer erzeugt keine unbehandelte Ablehnung.
  - Änderungen alle 100 ms: spätestens nach 2 s ist einmal geschrieben; danach beginnt die Frist neu.
  - `discardCopies` lehnt nach gescheitertem Schreiben ab und hat die Kopien trotzdem entfernt.
  - `open` mit nötiger Umschreibung und `beginRun` überstehen einen Schreibfehler.
  - Dateimodus `0o600` nach `flush`, für beide Stores, außer unter Windows.
- **Verification:** Alle Store-Tests grün, kein `void …flush()` ohne `catch`.

### U2. Tresor: Schlüssel weg, Fehler sichtbar

- **Goal:** Eine Sperre mit Schreibfehler bleibt vollständig, und der Status nennt den Fehler.
- **Requirements:** R6, R8
- **Dependencies:** U1
- **Files:** `src/main/passwords/PasswordVault.ts`, `src/main/data/PasswordStore.ts`, `src/shared/passwords/vault.ts`, `src/shared/passwords/schema.ts`, `tests/password-vault.test.ts`
- **Approach:** KTD3, KTD4. Nach einer Sperre mit Schreibfehler bleibt `notWritten` stehen, bis der Tresor wieder offen oder zurückgesetzt ist.
- **Test scenarios:**
  - Sperre bei nicht beschreibbarem Dokument: `lock()` löst auf, der Schlüsselpuffer ist null, die Zuhörer laufen.
  - `flush()` während dieser Sperre lehnt ab; danach lässt sich der Tresor entsperren und wieder schreiben.
  - Zwei Sperren hintereinander: der Fehler der ersten geht nicht verloren.
  - `copyTo` lehnt ab, solange Änderungen nicht auf die Platte kommen.
  - `notWritten` erscheint nach dem Fehler und verschwindet nach dem nächsten gelungenen Schreiben.
- **Verification:** Die Tests aus Paket 02 laufen unverändert.

### U3. Meldung beim Speichern von Passwörtern

- **Goal:** Passwortseite und Speicherleiste sagen, wenn nichts gespeichert wurde.
- **Requirements:** R8, R10
- **Dependencies:** U2
- **Files:** `src/main/passwords/PasswordApi.ts`, `src/main/passwords/AutofillService.ts`, `src/main/passwords/install-autofill.ts`, `src/main/index.ts`, `src/renderer/internal/PasswordsPage.tsx`, `src/shared/i18n/catalog.de.ts`, `src/shared/i18n/catalog.en.ts`, `tests/password-api.test.ts`, `tests/autofill-service.test.ts`, vorhandener Komponententest der Passwortseite
- **Test scenarios:**
  - `create`, `update`, `remove`, `forgetNeverSaved` und `import` warten auf `flush` und lehnen bei einem Schreibfehler nicht ab.
  - „Speichern“ und „Nie“ auf der Leiste rufen bei Schreibfehler den Hinweis für genau diese Ansicht auf, sonst nicht.
  - Die Seite zeigt bei `notWritten` den Warnsatz statt „Eintrag gespeichert“, gesperrt einen eigenen Satz.
- **Verification:** Beide Kataloge haben dieselben Schlüssel, das Größenbudget hält.

### U4. Browserdaten löschen, Beenden und Backup

- **Goal:** Kein Löschen und kein Backup meldet Erfolg nach einem Schreibfehler.
- **Requirements:** R4, R5, R9, R10
- **Dependencies:** U1
- **Files:** `src/main/data/clear-data.ts`, `src/main/menu/menu-actions.ts`, `src/main/menu/menu-text.de.ts`, `src/main/menu/menu-text.en.ts`, `src/renderer/internal/HistoryPage.tsx`, `src/renderer/internal/DownloadsPage.tsx`, beide Kataloge, `tests/clear-data.test.ts`, `tests/menu-actions.test.ts`, Test des Backup-Dienstes
- **Approach:** KTD6. `src/main/shutdown.ts` und `src/main/backup/backup-service.ts` brauchen keine Änderung, sie reagieren schon auf Ablehnungen; die Tests belegen es mit echten Stores.
- **Test scenarios:**
  - Beenden mit nicht beschreibbarer Verlaufsdatei: Merknotiz liegt noch da, der nächste Start löscht nach.
  - Löschen jetzt mit nicht beschreibbarem Verlauf: Downloads und Chromium-Daten gehen trotzdem, das Ergebnis lehnt ab.
  - Das Menü zeigt danach den Hinweis; ohne Fehler zeigt es keinen.
  - Backup mit nicht beschreibbarem Lesezeichen-Store: Ergebnis `failed`, keine Backup-Datei.
- **Verification:** Floors für `clear-data.ts`, `menu-actions.ts` und `src/main/backup/**` bleiben bei 100 %.

### U5. Doku

- **Goal:** `docs/ARCHITECTURE.md` beschreibt das neue Verhalten von `flush()`, Höchstwartezeit und Sperre.
- **Requirements:** R1, R2, R6
- **Dependencies:** U1 bis U4
- **Files:** `docs/ARCHITECTURE.md`
- **Test expectation:** none -- nur Dokumentation

---

## Verification Contract

| Prüfung                                      | Befehl                                       |
| -------------------------------------------- | -------------------------------------------- |
| Betroffene Tests, höchstens 5 Dateien        | `pnpm exec vitest run <Dateien>`             |
| Typen                                        | `~/.claude/bin/heavy pnpm run typecheck`     |
| Lint                                         | `~/.claude/bin/heavy pnpm run lint`          |
| Build, vor den Tests wegen der Größenbudgets | `~/.claude/bin/heavy pnpm run build`         |
| Volle Suite mit Floors                       | `~/.claude/bin/heavy pnpm run test:coverage` |
| Format                                       | `pnpm run format:check`                      |

---

## Definition of Done

- R1 bis R10 sind durch Tests belegt, die auf dem alten Stand scheitern.
- Alle Prüfungen oben sind grün, kein Floor und kein Budget ist gesenkt.
- Kein Rest aus verworfenen Ansätzen im Diff.
- Commits liegen auf dem eigenen Branch, ohne Push und ohne Selbstzuschreibung.
