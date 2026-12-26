# Nimbus Helper — GNOME-Shell-Erweiterung (Wayland)

Kleine Erweiterung für GNOME 45–47, die *in* der Shell läuft und einem
normalen Programm die Dinge erlaubt, die Wayland ihm verweigert: Fenster
auflisten, Fenster fokussieren, Bildschirm aufnehmen.

## Was sie kann

| D-Bus-Methode (`org.nimbus.Helper1`, Pfad `/org/nimbus/Helper`, Busname `org.nimbus.Helper`) | Rückgabe |
|---|---|
| `ListWindows()` | JSON-Liste `[{id,title,class,focused}]`, nur normale Fenster und Dialoge |
| `ActiveWindow()` | JSON `{id,title,class}` oder `{}` |
| `FocusWindow(id)` | `true`/`false`; minimierte Fenster werden vorher entminimiert |
| `Screenshot()` | PNG des aktuellen Monitors als Base64; leerer String, wenn die Shell-API fehlt |
| `Toggle()` | löst das Signal `org.nimbus.Helper1.Toggle` aus |

Dazu ein Hotkey `toggle-nimbus` (Vorgabe `<Super><Shift>n`), der dasselbe
Signal auslöst. Das Plugin hört auf das Signal, statt die Taste selbst global
zu greifen — unter Wayland geht das nur aus der Shell heraus.

## Installation

```bash
cd wayland/gnome-extension
./install.sh
```

Das kopiert die Dateien nach `~/.local/share/gnome-shell/extensions/nimbus-helper@pythonIsFast/`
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
gemeinte Fenster nach vorn, holt sich für die Bilderkennung einen Screenshot
und bekommt den Hotkey als Signal — ohne global key grabs, ohne X11.

## Grenzen

- Screenshot ist immer nur der **aktuell benutzte Monitor**, kein Fenster- oder
  Bereichsfoto.
- Auf echter Hardware ist davon noch nichts getestet: die Screenshot-API
  (`Shell.Screenshot`) unterscheidet sich zwischen GNOME-Versionen, die
  Erweiterung probiert mehrere Varianten und liefert notfalls einen leeren
  String statt zu werfen.
- Vorgesehen für GNOME **45–47**. Neuere Versionen können die internen APIs
  erneut geändert haben.
- Vollbild-Apps, eigene Wayland-Fenster ohne `wm_class` und Spiele liefern
  teils leere Titel oder Klassen; Fenster anderer Sitzungen (Xwayland,
  Fremdnutzer) werden nicht erfasst.
- Der Hotkey wirkt nur, solange die Erweiterung aktiviert ist; startet GNOME
  im „unlock-dialog"-Modus, ist er abgeschaltet (deshalb `session-modes: user`).

## Sicherheit

Jedes Programm im **gleichen Nutzerkonto** kann diese Methoden auf dem
Session-Bus aufrufen: Fensterliste, Fokuswechsel, Screenshot des Bildschirms.
Das ist derselbe Vertrauensbereich wie ein X11-Screenshot — die Erweiterung
prüft bewusst nicht, wer da fragt. Wer fremde Programme im selben Konto
startet, sollte sie deaktivieren.
