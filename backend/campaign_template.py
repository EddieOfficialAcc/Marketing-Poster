"""Downloadable example matching the existing campaign importer exactly."""
from io import BytesIO
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill, Alignment
from openpyxl.comments import Comment
from openpyxl.worksheet.datavalidation import DataValidation

HEADERS = ['活動名稱','商品名稱','code','規格','優惠總價','優惠件數','開始日期','結束日期','適用門店','原價','原價上限','原價刪除線','平均價取整','促銷角標','code2','price2','originalPrice2','code3','code4','擺法','品牌','產地','每行商品數']

def template_bytes():
    workbook = Workbook()
    sheet = workbook.active
    sheet.title = '活動商品'
    sheet.append(HEADERS)
    sheet.append(['示例活動（請修改）','','BD-101643','',33,2,'2026-11-01','2026-11-07','指定門店（請修改）',20,'','是','一位小數',''])
    widths = [28,30,22,22,18,18,20,20,30,18,18,18,18,18,22,20,20,22,22,16,16,14,16]
    for col, width in enumerate(widths, 1):
        letter = sheet.cell(1,col).column_letter
        sheet.column_dimensions[letter].width = width
        cell = sheet.cell(1,col)
        cell.fill = PatternFill('solid', fgColor='296B47')
        cell.font = Font(name='Microsoft JhengHei', bold=True, color='FFFFFF', size=11)
        cell.alignment = Alignment(vertical='center', wrap_text=True)
        for row in range(2,14):
            cell = sheet.cell(row,col)
            cell.font = Font(name='Microsoft JhengHei', size=11, color='234B72')
            cell.fill = PatternFill('solid', fgColor='FFF5DF')
            cell.alignment = Alignment(vertical='center', wrap_text=True)
            cell.number_format = '0.00' if col == 5 else '0' if col == 6 else '@'
    sheet['A2'].comment = Comment('此行僅為填寫示例。請替換為真實活動及商品資料後再上傳。','優品360')
    sheet['C1'].comment = Comment('填 POS item.code，例如 BD-101643，並非數字 productid。自動查詢名稱及商品圖片，名稱可留空。示例價格不代表真實售價。','優品360')
    sheet['E1'].comment = Comment('填寫優惠總價（HK$），最多兩位小數。例如 2 件合計 $33，此欄填 33，優惠件數填 2。','優品360')
    sheet['G1'].comment = Comment('日期格式 YYYY-MM-DD。開始日期、結束日期（以及活動名稱、適用門店）整張表相同，只須在第一行商品填寫，下面各行留空會沿用。最多 12 行商品；公式請先貼上數值。','優品360')
    sheet['J1'].comment = Comment('以下五欄為選填，使用至優價商品排版時顯示。原價上限僅用於價格區間。','優品360')
    sheet['M1'].comment = Comment('填整元、一位小數或兩位小數。僅控制平均每件顯示，不改動優惠總價。','優品360')
    sheet['V1'].comment = Comment('選填：產地國家名（例如 日本、西班牙），海報商品圖右上角顯示產地國旗。酒類及油類必須填寫。','優品360')
    sheet['W1'].comment = Comment('選填：海報每行放幾件商品，只須在第一行填寫，例如 3、3、4（每行 1–6 件，最多 5 行）。留空按版式預設。','優品360')
    sheet.freeze_panes = 'A2'
    sheet.auto_filter.ref = 'A1:T13'
    sheet['P1'].comment = Comment('第二件獨立售價：對應 code2。兩件各自售價時填寫，優惠件數填 1；留空表示共用優惠。', 'User')
    sheet['Q1'].comment = Comment('第二件原價：對應 code2，配合 price2 使用。', 'User')
    sheet['O1'].comment = Comment('選填第二件商品的 item.code。同一行兩件商品的圖片會放在同一格；名稱、規格、總價與件數仍使用這一行，請按實際優惠填寫。','User')
    for col in ('R1','S1'):
        sheet[col].comment = Comment('同一格的第三／第四件商品 code；共用本行優惠資料，圖片張數不代表優惠件數。', 'User')
    sheet['T1'].comment = Comment('選填：同一格多張商品圖的擺法。留空或「自動」按商品形狀自動選擇（瓶罐並排、袋／盒斜向錯疊、扁長上下錯開）。'
                                  '並排：底部對齊；斜向錯疊：前左下、後右上；上下錯開：下面一件在前；瓶配禮盒：盒在後、瓶在前偏右；'
                                  '階梯：三至四件由左下向右上；金字塔：三件方罐／盒，兩件在前一件在後；層疊：三件以上長條包裝。'
                                  '斜向錯疊、上下錯開、瓶配禮盒只用於兩件。', '優品360')
    layouts = DataValidation(type='list', formula1='"自動,並排,斜向錯疊,上下錯開,瓶配禮盒,階梯,金字塔,層疊"', allow_blank=True,
                             errorTitle='擺法', error='請從清單選擇擺法，或留空自動擺放')
    sheet.add_data_validation(layouts)
    layouts.add('T2:T13')
    sheet.row_dimensions[1].height = 32
    for row in range(2,14):
        sheet.row_dimensions[row].height = 32
    sheet.sheet_view.showGridLines = False
    output = BytesIO()
    workbook.save(output)
    return output.getvalue()
