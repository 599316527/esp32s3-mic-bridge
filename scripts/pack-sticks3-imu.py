import re
import sys
from pathlib import Path

source = Path(sys.argv[1]).read_text()
configuration = source.split("const uint8_t bmi270_config_file[] = {", 1)[1].split("};", 1)[0]
data = bytes(int(value, 16) for value in re.findall(r"0x[0-9a-fA-F]{2}", configuration))
assert len(data) == 8192
Path(sys.argv[2]).write_bytes(data)
