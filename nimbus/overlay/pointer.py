#!/usr/bin/env python3
"""Absolute pointer through /dev/uinput.

Relative pointer motion is unusable for agents: the compositor applies pointer
acceleration, so "move 960 px" lands somewhere else. This creates a virtual
pointer with absolute axes and clicks at the requested position, which libinput
maps linearly onto the screen.

Usage:
  pointer.py click <abs_x> <abs_y> [button]   # absolute coords in 0..32767
  pointer.py move  <abs_x> <abs_y>
  pointer.py scroll <up|down> <steps>

The device is created, used and destroyed within one call; ~100 ms in total.
"""
import fcntl
import struct
import sys
import time

UINPUT = "/dev/uinput"
EV_SYN, EV_KEY, EV_ABS = 0, 1, 3
SYN_REPORT = 0
ABS_X, ABS_Y = 0, 1
BTN_LEFT, BTN_RIGHT, BTN_MIDDLE = 0x110, 0x111, 0x112
BTN_4, BTN_5 = 0x114, 0x115
UI_SET_EVBIT = 0x40045564
UI_SET_KEYBIT = 0x40045565
UI_SET_ABSBIT = 0x40045567
UI_ABS_SETUP = 0x401c5504   # _IOW('U', 4, struct uinput_abs_setup)
UI_DEV_SETUP = 0x405c5503   # _IOW('U', 3, struct uinput_setup)
UI_DEV_CREATE = 0x5501
UI_DEV_DESTROY = 0x5502

BUTTONS = {1: BTN_LEFT, 2: BTN_MIDDLE, 3: BTN_RIGHT}


class Device:
    def __init__(self, maximum=32767):
        self.fd = open(UINPUT, "wb", buffering=0)
        for event in (EV_KEY, EV_ABS):
            fcntl.ioctl(self.fd.fileno(), UI_SET_EVBIT, event)
        for key in (BTN_LEFT, BTN_RIGHT, BTN_MIDDLE, BTN_4, BTN_5):
            fcntl.ioctl(self.fd.fileno(), UI_SET_KEYBIT, key)
        for axis in (ABS_X, ABS_Y):
            fcntl.ioctl(self.fd.fileno(), UI_SET_ABSBIT, axis)
        # struct uinput_abs_setup: code(u16) pad(u16) absinfo{value,min,max,fuzz,flat,res}=6*i32
        for axis in (ABS_X, ABS_Y):
            payload = struct.pack("<HH6i", axis, 0, 0, 0, maximum, 0, 0, 0)
            fcntl.ioctl(self.fd.fileno(), UI_ABS_SETUP, payload)
        # struct uinput_setup: id{bustype,vendor,product,version}=4*u16, name[80], ff_effects_max(u32)
        setup = struct.pack("<4H80sI", 0x03, 0x1209, 0x0001, 1,
                            b"nimbus-absolute-pointer", 0)
        fcntl.ioctl(self.fd.fileno(), UI_DEV_SETUP, setup)
        fcntl.ioctl(self.fd.fileno(), UI_DEV_CREATE)
        time.sleep(0.15)  # let libinput pick the device up

    def emit(self, kind, code, value):
        self.fd.write(struct.pack("<qqHHi", 0, 0, kind, code, value))

    def sync(self):
        self.emit(EV_SYN, SYN_REPORT, 0)

    def move(self, x, y):
        self.emit(EV_ABS, ABS_X, int(x))
        self.emit(EV_ABS, ABS_Y, int(y))
        self.sync()
        time.sleep(0.03)

    def click(self, button):
        self.emit(EV_KEY, BUTTONS.get(button, BTN_LEFT), 1)
        self.sync()
        time.sleep(0.02)
        self.emit(EV_KEY, BUTTONS.get(button, BTN_LEFT), 0)
        self.sync()

    def wheel(self, up, steps):
        code = BTN_4 if up else BTN_5
        for _ in range(max(1, steps)):
            self.emit(EV_KEY, code, 1)
            self.sync()
            self.emit(EV_KEY, code, 0)
            self.sync()
            time.sleep(0.02)

    def close(self):
        try:
            fcntl.ioctl(self.fd.fileno(), UI_DEV_DESTROY)
        finally:
            self.fd.close()


def main(argv):
    if len(argv) < 2:
        print(__doc__, file=sys.stderr)
        return 2
    action = argv[1]
    device = Device()
    try:
        if action in ("click", "move"):
            x, y = int(argv[2]), int(argv[3])
            button = int(argv[4]) if len(argv) > 4 else 1
            device.move(x, y)
            if action == "click":
                device.click(button)
        elif action == "scroll":
            device.wheel(argv[2] == "up", int(argv[3]))
        else:
            print(f"unknown action {action}", file=sys.stderr)
            return 2
    finally:
        device.close()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
