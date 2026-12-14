"""CFF（OTF）字體轉 TrueType：把每個字形的三次曲線轉為二次曲線（誤差 1 單位內），其餘表格保留。"""
# 用法：pip install fonttools；python3 scripts/fonts/otf2ttf.py 原檔.otf 輸出.ttf（2026-12-13 用於 MHeiHK-Bold：Chrome 拒絕其 CFF 資料）
import sys
from fontTools.ttLib import TTFont, newTable
from fontTools.pens.cu2quPen import Cu2QuPen
from fontTools.pens.ttGlyphPen import TTGlyphPen

src, dst = sys.argv[1:3]
font = TTFont(src)
order = font.getGlyphOrder()
glyphs = font.getGlyphSet()
glyf = newTable('glyf'); glyf.glyphOrder = order; glyf.glyphs = {}
for name in order:
    pen = TTGlyphPen(glyphs)
    glyphs[name].draw(Cu2QuPen(pen, 1.0, reverse_direction=True))
    glyf.glyphs[name] = pen.glyph()
font['glyf'] = glyf
font['loca'] = newTable('loca')
font['maxp'].tableVersion = 0x00010000
for attr in ('maxZones', 'maxTwilightPoints', 'maxStorage', 'maxFunctionDefs', 'maxInstructionDefs', 'maxStackElements',
             'maxSizeOfInstructions', 'maxComponentElements'):
    setattr(font['maxp'], attr, 0)
font['maxp'].maxZones = 1
font['head'].glyphDataFormat = 0
font['post'].formatType = 3.0          # 不寫入字形名稱（CID 字體的 cid00001 等名稱沒有用途）
del font['CFF ']
if 'VORG' in font:
    del font['VORG']                   # 直排原點表只屬 CFF 字體
font.sfntVersion = '\x00\x01\x00\x00'
font.save(dst)
print('saved', dst, len(order), 'glyphs')
