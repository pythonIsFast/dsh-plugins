# Nimbus Helper — GNOME-Shell-Erweiterung (Wayland)

Kleine Erweiterung für GNOME 45–47, die *in* der Shell läuft und einem
normalen Programm die Dinge erlaubt, die Wayland ihm verweigert: Fenster
auflisten, Fenster fokussieren, Bildschirm aufnehmen, die Nimbus-Kapsel
zeichnen und einen Hotkey aus der Shell heraus auslösen.

## Was sie kann

| D-Bus-Methode (`org.nimbus.Helper1`, Pfad `/org/nimbus/Helper`, Busname `org.nimbus.Helper`) | Rückgabe |
|---|---|
| `ListWindows()` | JSON-Liste `[{id,title,class,focused}]`, nur normale Fenster und Dialoge |
| `ActiveWindow()` | JSON `{id,title,class}` oder `{}` |
| `FocusWindow(id)` | `true`/`false`; minimierte Fenster werden vorher entminimiert |
| `Screenshot()` | PNG des aktuellen Monitors als Base64; leerer String, wenn die Shell-API fehlt |
| `Overlay(state, transcript, detail)` | zeichnet die Kapsel und blendet sie ein (Zustände siehe unten) |
| `HideOverlay()` | blendet die Kapsel aus und räumt den Shell-Akteur wieder ab |
| `Toggle()` | löst das Signal `org.nimbus.Helper1.Toggle` aus |

Dazu ein Hotkey `toggle-nimbus` (Vorgabe `<Super><Shift>n`), der dasselbe
Signal auslöst. Das Plugin hört auf das Signal, statt die Taste selbst global
zu greifen — unter Wayland geht das nur aus der Shell heraus.

## Kapsel in der Shell (Wayland)

Bisher hat ein Python-Prozess die Kapsel mit GTK3 und Cairo in einem eigenen
Fenster gemalt (`overlay/overlay.py`). Unter Wayland ist ein solches Fenster
nicht verlässlich oberste Ebene. Deshalb zeichnet die Erweiterung die Kapsel
jetzt selbst: `overlayActor.js` legt einen nicht interaktiven Shell-Akteur per
`Main.layoutManager.addChrome()` über den Desktop und malt ihn mit
`St.DrawingArea` und Cairo.

Gezeichnet wird:

- **Kapsel** — abgerundetes Rechteck (Radius = Höhe/2) mit Lineargradient
  `#70DAFD → #9EE5FE`, Rim `#B2FDFE`, Text `#001016` (Platzhalter `#00486D`),
  Mikrofon-Symbol rechts; Höhe und Ränder sind dieselben Verhältnisse wie im
  GTK-Overlay (Höhe `0.058 × Bildschirmhöhe`, geklemmt auf 44–66 px, Oberkante
  bei `0.061 × Bildschirmhöhe`, Mindestbreite `0.26 × Bildschirmbreite` = 665 px
  bei 2560 px).
- **Wolke** — sechslappige Blase (`#42C7FC … #C7FAFF`), die beim Einblenden per
  Clutter-Animation aus der Unterkante der Kapsel wächst und beim Zuhören pulsiert.
- **Statuszeile und Antwortzeile** — direkt unter der Kapsel, im gleichen
  Kapsel-Verlauf; links ein Spinner, solange gearbeitet wird.

Zustände (`Overlay()`): `arming`, `listening`, `decoding`, `thinking`,
`acting`, `done`, `error`, `cancelled`, `hide`.

| Zustand | Statuszeile | Kapselzeile / Antwortzeile |
|---|---|---|
| `arming` | `Mikrofon …` | `transcript`, sonst Platzhalter `Sprich oder tippe …` |
| `listening` | `Hört zu …` | dito, Mikrofon wird zur Wellenform |
| `decoding` | `Verstehe …` | dito |
| `thinking` | `detail`, sonst `Denke nach …` | `transcript` |
| `acting` | `detail`, sonst `Schreibe …` | `transcript` |
| `done` | `Fertig`, bei reiner Dauer `Fertig · 1240 ms` | `transcript` + `detail` als Antwortzeile |
| `error` | `Fehler` | `transcript` + `detail` als Antwortzeile |
| `cancelled` | `Gestoppt` | `transcript` + `detail` als Antwortzeile |

`transcript` ist also das Gehörte/Gefragte, `detail` der Fortschritt („Schritt
2/4 · …") bzw. die Antwort. Beispiel:

```bash
gdbus call --session --dest org.nimbus.Helper \
  --object-path /org/nimbus/Helper \
  --method org.nimbus.Helper1.Overlay listening "open the calculator" ""

gdbus call --session --dest org.nimbus.Helper \
  --object-path /org/nimbus/Helper \
  --method org.nimbus.Helper1.Overlay done "open the calculator" "1240 ms"

gdbus call --session --dest org.nimbus.Helper \
  --object-path /org/nimbus/Helper \
  --method org.nimbus.Helper1.HideOverlay
```

Ein unbekannter Zustand wird protokolliert und ignoriert (`[nimbus-helper] …`),
die Shell bekommt nie eine Exception zu sehen.

## Installation

```bash
cd wayland/gnome-extension
./install.sh
```

Das kopiert die Dateien (`metadata.json`, `extension.js`, `overlayActor.js`,
`README.md`, `schemas/`) nach
`~/.local/share/gnome-shell/extensions/nimbus-helper@pythonIsFast/`
und kompiliert die GSettings-Schemas. Kein `sudo`, mehrfach ausführbar.

Danach einmal ab- und wieder anmelden: unter Wayland lässt sich die Shell
nicht neu starten, sie lädt die Erweiterung erst mit der neuen Sitzung.

```bash
gnome-extensions enable nimbus-helper@pythonIsFast
```

Prüfen, ob der Dienst antwortet:

```bash
gdbus call --session --dest org.nimbus.Helper \
  --object-path /org/nimbus/Helper \
  --method org.nimbus.Helper1.ListWindows
```

## Was das Plugin damit macht

Der Nimbus-Agent fragt über D-Bus, welche Fenster offen sind, bringt das
gemeinte Fenster nach vorn, holt sich für die Bilderkennung einen Screenshot,
bekommt den Hotkey als Signal und schiebt seinen Zustand samt Text an die
Kapsel in der Shell — ohne global key grabs, ohne X11-Fenster.

## Grenzen

- **Nur Primärmonitor.** Die Kapsel sitzt oben mittig auf
  `Main.layoutManager.primaryMonitor`; auf weiteren Monitoren erscheint nichts.
- **Keine Klick-Interaktion.** Der Akteur ist `reactive = false`, nicht
  fokussierbar und ohne Eingaberegion — Klicks und Tasten gehen durch ihn
  hindurch. Es gibt deshalb auch keinen Stop-Knopf und keinen klickbaren
  Mikrofon-Knopf; Stoppen bleibt beim Plugin (Signal/Hotkey/Escape).
- **Keine Cursor-Zeichnung und keine Annotationen in der Shell.** Der
  Nimbus-Punktcursor, die grünen Schritt-Pills und die Sprechblasen aus
  `overlay/overlay.py` zeichnet die Erweiterung nicht; sie malt nur Kapsel,
  Wolke und die beiden Textzeilen.
- **Kein Auto-Ausblenden.** Nach `done`, `error` oder `cancelled` bleibt die
  Kapsel stehen, bis das Plugin `HideOverlay()` ruft.
- Die Wolke hängt unter der Kapsel (im GTK-Overlay sitzt sie darüber), damit
  die Kapsel auf den vorgesehenen ~6 % der Bildschirmhöhe bleibt.
- Screenshot ist immer nur der **aktuell benutzte Monitor**, kein Fenster- oder
  Bereichsfoto.
- Auf echter Hardware ist davon noch nichts getestet: die Screenshot-API
  (`Shell.Screenshot`) unterscheidet sich zwischen GNOME-Versionen, die
  Erweiterung probiert mehrere Varianten und liefert notfalls einen leeren
  String statt zu werfen.
- Vorgesehen für GNOME **45–47**. Neuere Versionen können die internen APIs
  erneut geändert haben (`addChrome`, `St.DrawingArea`, `get_surface_size()`,
  PangoCairo-Import).
- Ob Transparenz, Glow und HiDPI-Skalierung auf echter Wayland-Hardware so
  aussehen wie im Vorschaubild, ist offen: die Cairo-Fläche wird gegen die
  Skalierung des Monitors gerechnet (`get_surface_size()` / Akteursbreite),
  geprüft ist das bisher nur mit einem Test-Harness, nicht in der Sitzung.
- Fehlt die Schrift `Inter`, zeichnet Pango mit der Systemschrift; das ändert
  Textbreite und damit die Kapselbreite leicht.
- Vollbild-Apps, eigene Wayland-Fenster ohne `wm_class` und Spiele liefern
  teils leere Titel oder Klassen; Fenster anderer Sitzungen (Xwayland,
  Fremdnutzer) werden nicht erfasst.
- Der Hotkey wirkt nur, solange die Erweiterung aktiviert ist; startet GNOME
  im „unlock-dialog"-Modus, ist er abgeschaltet (deshalb `session-modes: user`).

## Sicherheit

Jedes Programm im **gleichen Nutzerkonto** kann diese Methoden auf dem
Session-Bus aufrufen: Fensterliste, Fokuswechsel, Screenshot des Bildschirms —
und seit dem Overlay auch beliebigen Text oben auf dem Bildschirm einblenden.
Das ist derselbe Vertrauensbereich wie ein X11-Screenshot — die Erweiterung
prüft bewusst nicht, wer da fragt. Wer fremde Programme im selben Konto
startet, sollte sie deaktivieren.
