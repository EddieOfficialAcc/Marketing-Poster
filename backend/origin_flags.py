"""產地國旗：國家名稱及別名 → 國旗代碼（與前端 src/origin-flag.js 同一份；test_origin_flags 核對兩邊一致）。
活動表產地可填中文（繁／簡／異體）、英文或代碼；海報選國旗時存內置名稱。比較產地時按國旗代碼，不按文字。"""

FLAGS = [
    ("jp", "日本"),
    ("kr", "韓國"),
    ("th", "泰國"),
    ("my", "馬來西亞"),
    ("sg", "新加坡"),
    ("id", "印尼"),
    ("ph", "菲律賓"),
    ("vn", "越南"),
    ("cn", "中國"),
    ("fr", "法國"),
    ("it", "意大利"),
    ("es", "西班牙"),
    ("pt", "葡萄牙"),
    ("de", "德國"),
    ("gb", "英國"),
    ("ie", "愛爾蘭"),
    ("nl", "荷蘭"),
    ("be", "比利時"),
    ("ch", "瑞士"),
    ("dk", "丹麥"),
    ("pl", "波蘭"),
    ("us", "美國"),
    ("ca", "加拿大"),
    ("mx", "墨西哥"),
    ("cl", "智利"),
    ("ar", "阿根廷"),
    ("au", "澳洲"),
    ("nz", "紐西蘭")
]

ALIASES = {
    "韩国": "kr",
    "南韓": "kr",
    "泰国": "th",
    "马来西亚": "my",
    "印度尼西亞": "id",
    "印度尼西亚": "id",
    "菲律宾": "ph",
    "越南": "vn",
    "中国": "cn",
    "法国": "fr",
    "義大利": "it",
    "意大利": "it",
    "西班牙": "es",
    "葡萄牙": "pt",
    "德国": "de",
    "英国": "gb",
    "爱尔兰": "ie",
    "荷兰": "nl",
    "比利时": "be",
    "瑞士": "ch",
    "丹麦": "dk",
    "波兰": "pl",
    "美国": "us",
    "加拿大": "ca",
    "墨西哥": "mx",
    "智利": "cl",
    "阿根廷": "ar",
    "澳大利亞": "au",
    "澳大利亚": "au",
    "澳洲": "au",
    "新西蘭": "nz",
    "新西兰": "nz",
    "纽西兰": "nz",
    "japan": "jp",
    "korea": "kr",
    "south korea": "kr",
    "thailand": "th",
    "malaysia": "my",
    "singapore": "sg",
    "indonesia": "id",
    "philippines": "ph",
    "vietnam": "vn",
    "china": "cn",
    "france": "fr",
    "italy": "it",
    "spain": "es",
    "portugal": "pt",
    "germany": "de",
    "uk": "gb",
    "united kingdom": "gb",
    "england": "gb",
    "scotland": "gb",
    "ireland": "ie",
    "netherlands": "nl",
    "holland": "nl",
    "belgium": "be",
    "switzerland": "ch",
    "denmark": "dk",
    "poland": "pl",
    "usa": "us",
    "united states": "us",
    "canada": "ca",
    "mexico": "mx",
    "chile": "cl",
    "argentina": "ar",
    "australia": "au",
    "new zealand": "nz"
}

NAMES = {code: name for code, name in FLAGS}


def find_flag(value):
    """活動表／海報上的產地文字 → 國旗代碼；認不出時 None（不猜）。"""
    text = str(value or '').strip().lower()
    if not text:
        return None
    if text in NAMES:
        return text
    by_name = next((code for code, name in FLAGS if name == text), None)
    return by_name or ALIASES.get(text)
