"""商品資料的比對規則：匯入、預檢、活動表核對、A3 核對及付印 Excel 都用這裡的寫法，各處口徑一致。
（之前各處各寫一套：匯入時貨號不分大小寫，付印 Excel 卻分，同一件商品在不同步驟結果不同。）"""


def code_key(value):
    """貨號比對用的寫法：去掉前後空白、不分大小寫（活動表 abc 與 POS 的 ABC 是同一件）。顯示時仍用原本的寫法。"""
    return str(value or '').strip().casefold()


def same_code(a, b):
    """兩個貨號是否同一件（空白不算相同）。"""
    return bool(code_key(a)) and code_key(a) == code_key(b)


def code_keys(values):
    """一組貨號的比對寫法（空白略去）。"""
    return {code_key(v) for v in values} - {''}
