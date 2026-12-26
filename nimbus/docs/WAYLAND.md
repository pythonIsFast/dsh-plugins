# Nimbus unter Wayland

Stand: 2026-12-26 · Status: teilweise verifiziert (der X11-Pfad ist gemessen, der
Wayland-Pfad ist neu und noch nicht auf einer Wayland-Sitzung durchgelaufen)

Wayland erlaubt keinen globalen Eingabe- und Fensterzugriff wie X11. Nimbus
benutzt dort einen anderen Weg für Tastatur und Maus und braucht für Fenster und
Bildschirmfotos eine GNOME-Erweiterung. Diese Seite sagt, was geht, was nicht,
und in welcher Reihenfolge man es einrichtet.

## Was geht, was nicht

| Funktion | X11 | Wayland |
|---|---|---|
| Tippen, Tasten, Klick, Scrollen | `xdotool` (XTEST) | ja, über `/dev/uinput` (`dotool` oder `ydotool`) |
| Fenster auflisten, Fokus setzen | ja | nur mit der GNOME-Erweiterung (`org.nimbus.Helper1`) |
| Bildschirmfoto für den Vision-Planer | ja (ImageMagick `import`) | nur mit der GNOME-Erweiterung |
| Overlay (Kapsel, Blob, Annotationen) | ja | läuft, aber nicht garantiert in der obersten Ebene |
| Sprechen und Planen (LLM) | ja | ja, unverändert |

- **Eingabe** ist der Teil, der unter Wayland wirklich funktioniert. Nimbus
  schreibt dafür direkt in `/dev/uinput`; das wirkt systemweit, unabhängig vom
  Compositor.
- **Fenster-Fokus und Screenshot** brauchen die GNOME-Erweiterung. Ohne sie
  arbeitet Nimbus weiter, kann aber keine Fenster ansprechen und dem Planer kein
  Bild zeigen. Der Planer läuft dann rein textlich; mit `--vision false` schaltet
  man das Bild bewusst ab.
- **Overlay** ist ein normales GTK-Fenster. GNOME hält es meist oben, garantiert
  ist das unter Wayland nicht - ein Vollbildfenster kann darüber liegen.
- **Xwayland-Fenster** werden nur ungefähr adressiert, weil die Aktivierung über
  den Wayland-Compositor läuft.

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
Erweiterungen dort nicht zur Laufzeit nach. Die Erweiterung stellt den D-Bus
`org.nimbus.Helper1` bereit (ListWindows, ActiveWindow, FocusWindow, Screenshot,
Toggle) und ist damit für Fenster und Bildschirmfotos zuständig.

### (c) Tastaturkürzel

Einstellungen → Tastatur → Eigene Kurzbefehle → `+`:

- Name: `Nimbus`
- Befehl: `nimbus toggle`

`nimbus toggle` schickt einen einzigen Umschalt-Befehl an den laufenden Daemon
(Start/Stopp des Zuhörens). Läuft kein Daemon, meldet der Befehl das und endet
mit Exit-Code 1 - er startet bewusst keinen zweiten Daemon.

### (d) Was bewusst fehlt

- Kein globaler Hotkey im Daemon: unter Wayland kann nur die GNOME-Erweiterung
  Tasten systemweit abfangen, deshalb der Umweg über das Tastaturkürzel.
- Kein Fenster-Fokus und kein Screenshot ohne die Erweiterung. Nimbus täuscht
  das nicht vor, sondern sagt es im Status (`capabilities`).
- Keine Garantie, dass das Overlay über Vollbildfenstern liegt.
- Die Bildschirmaufnahme geht über die Erweiterung durch den Compositor; sie
  liefert das, was GNOME freigibt, nicht zwingend andere Monitore oder
  geschützte Inhalte.
