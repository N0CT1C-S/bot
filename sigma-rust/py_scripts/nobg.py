import sys
from pathlib import Path
from rembg import remove

inp, out = sys.argv[1], sys.argv[2]
Path(out).write_bytes(remove(Path(inp).read_bytes()))
