# Nimbus unter Wayland

Stand: 2026-12-26 · Status: Der X11-Pfad ist gemessen. Die Wayland-Verdrahtung
ist implementiert und syntaktisch geprüft, aber noch auf keiner Wayland-Sitzung
durchgelaufen (dieser Rechner läuft unter X11).

Wayland erlaubt keinen globalen Eingabe- und Fensterzugriff wie X11. Nimbus
benutzt dort für Tastatur und Maus `/dev/uinput` und für Fenster und
Bildschirmfotos die GNOME-Erweiterung `nimbus-helper`. Diese Seite sagt, was
geht, was nicht, wie man es einrichtet und wo die Grenzen liegen.

## Was geht, was nicht

| Funktion | X11 | Wayland |
|---|---|---|
| Tippen, Tasten, Klick, Scrollen | `xdotool` (XTEST) | ja, über `/dev/uinput` (`dotool` oder `ydotool`) |
| Fenster auflisten, Titel/Klasse lesen, Fokus setzen | ja (`xdotool`) | ja, über die GNOME-Erweiterung (`org.nimbus.Helper1`) |
| Auf ein neu gestartetes Fenster warten | ja (`xdotool`-Polling) | ja, über die GNOME-Erweiterung |
| Bildschirmfoto für den Vision-Planer | ja (ImageMagick `import`, JPEG, verkleinert) | ja, über die GNOME-Erweiterung (PNG, aktueller Monitor) |
| Overlay (Kapsel, Blob, Annotationen) | ja | eigenes GTK-Fenster; Zeichnung in der obersten Shell-Ebene fehlt noch |
| Sprechen und Planen (LLM) | ja | ja, unverändert |

- **Fenster und Screenshots sind verdrahtet.** `lib/wayland.mjs` spricht die
  Erweiterung über `gdbus` an, `lib/driver.mjs` schaltet die Fenster-Primitive
  automatisch um. Ohne Erweiterung arbeitet Nimbus weiter, kann aber keine
  Fenster ansprechen und dem Planer kein Bild zeigen; der Planer läuft dann rein
  textlich (`--vision false` schaltet das Bild bewusst ab).
- **Overlay** ist unter Wayland ein normales GTK-Fenster. GNOME hält es meist
  oben, garantiert ist das nicht: ein Vollbildfenster kann darüber liegen. Die
  Zeichnung direkt in der Shell ist noch nicht umgesetzt.
- **Xwayland-Fenster** werden über den Compositor aktiviert. Das funktioniert
  meist, ist aber nicht garantiert.

## Umschaltung X11 / Wayland

### Fenster

`lib/driver.mjs` entscheidet pro Aufruf, welcher Weg gilt:

- `sessionType() === 'x11'`: exakt der bisherige `xdotool`-Pfad für
  `findWindows`, `windowTitle`, `windowClass`, `focusWindow`, `allWindows` und
  `waitForNewWindow` — unverändert.
- Wayland: `lib/wayland.mjs` prüft mit `ActiveWindow()` (Timeout 1,5 s, Ergebnis
  5 s gecacht), ob `org.nimbus.Helper` antwortet. Wenn ja, laufen dieselben
  Funktionen über `ListWindows()`/`FocusWindow()`; Signaturen und Rückgabeformen
  bleiben gleich: Fenster-IDs als Strings, `findWindows` liefert
  `{id, title, className}` mit kleingeschriebenen Titel/Klasse und überspringt das
  eigene Overlay-Fenster.
- Wayland ohne Erweiterung: altes Verhalten (leere Liste, Fokus schlägt fehl)
  plus genau eine Hinweiszeile im Log pro Prozess.

`gdbus` wird immer mit einer Argumentliste gestartet (kein `sh -c`), jeder Aufruf
hat ein Timeout, und keine Funktion wirft: Fehler kommen als `{ok: false, ...}`
oder `null` zurück. Der Fenster-Pfad pollt die Erweiterung mit 100 ms statt mit
den 25 ms des xdotool-Pfads, weil jeder Poll ein Roundtrip in die Shell ist.

### Screenshot

`captureScreen()` in `lib/vision.mjs`:

- X11: unverändert über ImageMagick (`import -window root`, JPEG, auf
  `--vision-width` verkleinert).
- Wayland: `Screenshot()` liefert Base64-PNG des aktuellen Monitors; Breite und
  Höhe werden aus dem IHDR-Block gelesen (Bytes 16..24, Big-Endian),
  `mediaType` ist `image/png`. Eine Verkleinerung findet nicht statt — in diesem
  Pfad gibt es keinen ImageMagick-Schritt.

`scaleClickPlan()` rechnet Modell-Koordinaten in Bildschirm-Koordinaten um.
Unter Wayland fehlt die Display-Abfrage (`xdotool getdisplaygeometry`), deshalb
prüft die Funktion, ob das Seitenverhältnis von Bild und übergebener
Bildschirmgröße zusammenpasst. Passt es nicht, gelten die Bildpixel als native
Bildschirmpixel, statt alle Klicks zu verzerren.

### Doctor

`nimbus doctor` hat zusätzlich den Check `wayland helper`:

- X11: Hinweiszeile `not needed on X11`.
- Wayland: `ok`, wenn `gdbus` vorhanden ist und der Helfer antwortet; sonst
  Fehlschlag mit Verweis auf `wayland/gnome-extension/install.sh`.

Der Check `display + input backend` bleibt daneben bestehen und zeigt
Sitzungsart und Eingabe-Backend.

## Einrichtung

### (a) Eingabe-Backend und udev-Regel

Entweder `dotool` oder `ydotool` installieren - Nimbus erkennt, was vorhanden
ist. Danach braucht der Benutzer Schreibzugriff auf
`/dev/uinput`:

```bash
# /etc/udev/rules.d/60-nimbus-uinput.rules
KERNEL=="uinput", GROUP="input", MODE="0660"
```

```bash
sudo udevadm control --reload-rules && sudo udevadm trigger
```

Danach prüfen:

```bash
nimbus doctor
```

Der Check `display + input backend` zeigt die Sitzungsart und das erkannte
Backend. Steht dort `lib/uinput.mjs missing` oder kein Backend, fehlt noch die
Installation oder die udev-Regel greift erst nach einem erneuten Anmelden.

### (b) GNOME-Erweiterung

```bash
cd wayland/gnome-extension && ./install.sh
gnome-extensions enable nimbus-helper@pythonIsFast
```

Unter Wayland muss man sich danach einmal ab- und wieder anmelden - GNOME lädt
Erweiterungen dort nicht zur Laufzeit nach. Die Erweiterung stellt auf dem
Sitzungsbus `org.nimbus.Helper` bereit (Pfad `/org/nimbus/Helper`, Schnittstelle
`org.nimbus.Helper1`) mit `ListWindows`, `ActiveWindow`, `FocusWindow`,
`Screenshot` und `Toggle` und ist damit für Fenster und Bildschirmfotos
zuständig.

Prüfen:

```bash
nimbus doctor
```

Der Check `wayland helper` muss `ok` melden. Fehlt die Erweiterung, steht dort
der Hinweis auf `wayland/gnome-extension/install.sh`. Manuell, rein lesend:

```bash
gdbus call --session --dest org.nimbus.Helper --object-path /org/nimbus/Helper \
  --method org.nimbus.Helper1.ListWindows
```

### (c) Tastaturkürzel

Einstellungen → Tastatur → Eigene Kurzbefehle → `+`:

- Name: `Nimbus`
- Befehl: `nimbus toggle`

`nimbus toggle` schickt einen einzigen Umschalt-Befehl an den laufenden Daemon
(Start/Stopp des Zuhörens). Läuft kein Daemon, meldet der Befehl das und endet
mit Exit-Code 1 - er startet bewusst keinen zweiten Daemon.

## Bekannte Grenzen

- **Overlay-Zeichnung in der Shell fehlt weiterhin.** Das GTK-Overlay kann von
  einem Vollbildfenster verdeckt werden; die oberste Shell-Ebene ist ein eigener
  Arbeitsschritt.
- **Vollbild-Apps:** Der Screenshot liefert, was GNOME für den aktuellen Monitor
  freigibt. Vollbildspiele und geschützte Inhalte können fehlen oder schwarz
  sein; der Fokus auf ein Vollbildfenster kann von der Anwendung verweigert
  werden.
- **Multi-Monitor:** `Screenshot()` nimmt nur den aktuellen Monitor (Monitor mit
  dem Mauszeiger, sonst Primärmonitor). `ListWindows`/`FocusWindow` sehen alle
  Monitore, der Vision-Planer sieht aber nur einen — Fenster auf anderen
  Monitoren lassen sich nicht per Bild ansteuern.
- **Keine Display-Geometrie:** Unter Wayland gibt es kein
  `getdisplaygeometry`; `displayGeometry()` liefert den X11-Fallback (1280x800).
  Deshalb der Seitenverhältnis-Check in `scaleClickPlan()`.
- **Kein Verkleinern des Screenshots:** `--vision-width` wirkt unter Wayland
  nicht; das PNG geht in voller Monitorauflösung an das Modell (größere Bilder,
  schwerere Anfragen).
- **Fenster ohne App-ID** (leere `WM_CLASS`) werden ignoriert — dieselbe Regel
  wie auf X11 (`xdotool search --class .`).
- **„Zuletzt benutztes Fenster“:** Der Engine-Code fragt dafür weiterhin direkt
  `xdotool getwindowfocus`; unter Wayland greift der Fallback auf das oberste
  Fenster der Helfer-Liste.
- **Erweiterung erst nach dem Start aktiviert:** Nimbus merkt das innerhalb von
  5 s (Probe-Cache), ohne Neustart.
- **`gdbus` muss installiert sein** (`libglib2.0-bin`). Ohne gdbus bleiben
  Fenster und Screenshots aus, und der Doctor-Check schlägt fehl.
- **Kein Hotkey im Daemon** (unverändert): unter Wayland kann nur die
  GNOME-Erweiterung Tasten systemweit abfangen, deshalb der Umweg über das
  Tastaturkürzel.
- **Bildschirmaufnahme** geht über die Erweiterung durch den Compositor; sie
  liefert das, was GNOME freigibt, nicht zwingend andere Monitore oder
  geschützte Inhalte.
