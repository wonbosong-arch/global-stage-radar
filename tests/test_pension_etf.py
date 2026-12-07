from io import BytesIO
import unittest

import openpyxl

from pension_etf import UNCLASSIFIED, classify, parse_pension_etf_workbook, summarize


def workbook(rows):
    book = openpyxl.Workbook()
    sheet = book.active
    sheet.title = "ETF"
    sheet.append(["한국투자증권 퇴직연금 ETF 상품 현황"])
    sheet.append(["2026-09-30 기준"])
    sheet.append(["대분류", "중분류", "소분류", "ETF 명", "종목코드", "운용사", "퇴직연금\n투자한도"])
    sheet.append([None] * 7)
    for row in rows:
        sheet.append(row)
    buffer = BytesIO()
    book.save(buffer)
    return buffer.getvalue()


class PensionEtfTests(unittest.TestCase):
    def test_parse_fills_merged_labels_and_limits(self):
        frame = parse_pension_etf_workbook(workbook([
            ["국내주식", "시장대표", "KOSPI200", "KODEX 200", "069500", "삼성", 0.7],
            [None, None, None, "TIGER 200", "102110", "미래에셋", 0.7],
            ["해외주식", "인덱스", "미국", "TIGER 미국S&P500", "360750", "미래에셋", 1],
            ["해외주식", "기타", "한국-대만", "복합", "000001", "x", None],
        ]))
        self.assertEqual(list(frame.symbol), ["069500", "102110", "360750", "000001"])
        self.assertEqual(list(frame.limit_pct.fillna(-1)), [70, 70, 100, -1])
        self.assertEqual(frame.country[1], "대한민국")
        self.assertEqual(frame.country[2], "미국")
        self.assertEqual(frame.country[3], UNCLASSIFIED)
        self.assertEqual(summarize(frame, {"069500"}),
                         {"total": 4, "limit_70": 2, "limit_100": 1, "limit_unconfirmed": 1,
                          "country_unclassified": 1, "priced": 1})

    def test_bad_layout_is_rejected(self):
        with self.assertRaises(ValueError):
            parse_pension_etf_workbook(workbook([]).replace(b"ETF", b"XYZ", 1))

    def test_unknown_labels_are_not_guessed(self):
        self.assertEqual(classify("해외주식", "새분류", "?")[0], UNCLASSIFIED)
        self.assertEqual(classify("채권", "해외채권", "종합채권")[0], UNCLASSIFIED)


if __name__ == "__main__":
    unittest.main()
