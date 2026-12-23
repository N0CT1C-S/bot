import sys
from pdf2docx import Converter

inp, out = sys.argv[1], sys.argv[2]
cv = Converter(inp)
cv.convert(out)
cv.close()
