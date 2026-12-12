import gzip
import struct
import sys
from pathlib import Path

tables = {16: [], 32: []}
with gzip.open(sys.argv[1], "rt", encoding="ascii") as source:
    for line in source:
        code, rows = line.strip().split(":")
        codepoint = int(code, 16)
        if 0x20 <= codepoint <= 0xD7FF or 0xF900 <= codepoint <= 0xFFFD:
            glyph = bytes.fromhex(rows)
            tables[len(glyph)].append((codepoint, glyph))

with Path(sys.argv[2]).open("wb") as packed:
    packed.write(struct.pack("<HH", len(tables[16]), len(tables[32])))
    for table in tables.values():
        for codepoint, glyph in sorted(table):
            packed.write(struct.pack("<H", codepoint))
            packed.write(glyph)
