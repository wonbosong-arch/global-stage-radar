# Global Stage Radar

Global Stage Radar is a private, personal, non-commercial dashboard for weekly
Stage Analysis research across markets, sectors and individual securities.
The public repository is the source of code and policy. The private Streamlit
dashboard opens saved data. Radar Sites serves protected snapshots with the
same Stage functions. See [Sites operation and recovery](sites/README.md) and
[development and integration rules](AGENTS.md).

## Run locally

```bash
python -m venv .venv
source .venv/bin/activate  # Windows: .venv\Scripts\activate
pip install -r requirements.txt
streamlit run app.py
```

## Streamlit data modes

Local runs offer the three modes below. The private dashboard selects saved
market data without a mode selector.

- **가상 데모**: synthetic prices only; never use as real market information.
- **CSV 업로드**: upload daily OHLCV data and a matching symbol universe file.
- **저장된 시장 데이터**: opens automatically in the private production dashboard and analyzes the monitoring universe using saved KIS stock and ETF prices and the separate BTC/ETH snapshot. The data status panel shows refresh details, coverage and errors.

CSV templates are in `data/`. Price history should include each stock and the benchmarks it references. Minimum history is 35 completed weekly bars; longer history is recommended. The universe template also shows optional global metadata columns such as country, currency, timezone, provider, and metadata provenance.

## Screening logic

- Stage uses completed weekly prices and moving averages. The common engine
  remembers the last observed trend across Stage 1/3. Stage 2A and 4A mark
  the first confirmed reversal week. The reversal week counts as the first
  of the 39 weeks required for 2B and 4B. After a remembered Stage 4, an
  advance above a rising 30-week SMA that has not closed above a
  [valid prior high](docs/stage-analysis.md#stage-1-and-valid-prior-highs)
  is Stage 1+, which is never counted as Stage 2. See [Stage rules and verification](docs/stage-analysis.md).
- Candidate eligibility uses the existing 26-week return difference versus
  the market and, for stocks, versus the sector. Market ETF proxies and BTC
  retain their own-trend exceptions. ETH is compared with BTC. Volume remains
  context. A change in relative strength can qualify a candidate independently
  of a new price trend.
- Radar Sites' [breakout watch](docs/stage-analysis.md#stage-2a-breakout-watch)
  and [study discovery](docs/stage-analysis.md#leading-study-candidates)
  require a base of at least three completed weeks below the resistance high,
  exclude any traded high above it including the forming week, and limit
  stocks to the top 20% of their market by completed 26-week return. The
  breakout distance is at most 5% for the watch and 10% for study.
- Study-candidate stocks are recorded when they first appear and their first
  closing breakout is followed with a simulated trade; see
  [study-candidate outcome tracking](docs/study-tracking.md).
- A daily IBD-style RS Rating (1–99, in-house formula, not the official IBD
  Rating) is recorded per market for all eligible stocks; see
  [RS Rating](docs/rs-rating.md). Stock and sector ETF charts can overlay the RS Line (close
  ÷ market benchmark close) with an `RS` switch, described there too.
- The Radar Sites screener (`스크리너`) also judges stocks against the
  [Minervini Trend Template](docs/mtt.md) (formal and relaxed, eight
  conditions, confirmed RS Rating ≥ 70) independently of Stage; pending inputs
  are never counted as failures.

## Data operating policy

- Use KIS first for supported instruments and preserve the basic identity, price
  quality and freshness gates in the [price provider trust policy](docs/provider-trust-policy.md).
  Use existing validated alternatives for unsupported assets. BTC and ETH use the
  separate Coinbase Exchange daily snapshot. Listed ETF proxies represent markets,
  sectors and commodities where direct series are unavailable.
- For US stocks, the screening threshold is USD 1 billion. Market-cap filters
  apply to stocks. ETFs and other market or sector proxies are exempt. Verified
  market cap below the threshold excludes a stock. Missing, unverified, stale or
  conflicting data and unclear ADR or share-class bases remain pending. The KRX
  candidate workflow needs a current `USD_KRW_RATE` for USD conversion.
- Preserve candidate review and activation gates for listing identity, instrument
  type, source support and market/sector mapping. Reuse validated mappings and
  existing KIS sector ETFs. Hold ambiguous or conflicting mappings for review.
  Research ETF proposals may only replace an operational benchmark with approval.
  Research stocks with no linked sector ETF use market relative strength only;
  see [the shared rule](docs/stage-analysis.md#stocks-without-a-linked-sector-etf).
  US theme and industry ETFs follow the [region rule](docs/us-theme-industry-etfs.md).
  See [US mapping review](docs/us-sector-mapping-batch-20261105.md) and the
  [Nasdaq classification policy](docs/nasdaq-single-source-offline.md). See also
  the [private China analysis](docs/china-private-analysis.md).
- Research and operating stock coverage includes only listings a domestic (Korean)
  retail investor can newly buy through a domestic broker. Before adding a country
  or stock list, verify actual buy eligibility from official exchange/access-route
  rules and broker support, separately from KIS price availability. Unverified or
  sell-only listings are not buyable. Excluded listings are left out of collection,
  Stage analysis, lists, search and candidates; their saved prices are kept but not
  refreshed. A temporarily failed or truncated eligibility source must not remove
  normal listings in bulk; keep the last verified list. Removed listings are not
  replaced by new additions without approval.
- Ended, renamed and transferred US listings, and repeated closes without trading, follow
  [US listing status](docs/us-listing-status.md).
- Preserve previously saved data and original observation dates. Flag retained
  history as stale when the expected completed session is missing and withhold
  new Stage-2 signals. See [Sites publication and recovery](sites/README.md#data-flow).
- Keep API limits and credentials protected. See [KIS credential setup](KIS_SETUP.md).
  The owner decided (2026-12-08) that data-rights uncertainty does not block
  storing, sharing or displaying data; see the [provider notes](DATA_PROVIDER_VALIDATION.md).

### Overseas stock market-cap sources

KIS is the only automatic market-cap source. The weekly collection calls the KIS
overseas price-detail API once per stock for the US (reviewed candidates and KIS master
stocks, without ETFs, warrants, units and rights), Japan (TOPIX 500), mainland China and
Hong Kong (the buyable CSI 800/HSCI roster). Korea is outside it. Results go only to the
private Site store (`market_caps.csv.gz` and a status file in the tracking source) and
reach Sites through the normal snapshot. Nothing is committed to the repository.

- The value is KIS's market cap for the listed share class (price × listed shares). It is
  never converted to a company-wide value, so multi-class, ADR and A/H listings can differ
  from other providers. Sites shows it in the local currency; the tooltip gives the source,
  the collection date and the basis.
- KIS gives no market-cap as-of date. `collected_at` is the call time and is never used as
  the as-of date, which stays unconfirmed.
- A failed, empty or zero answer never overwrites the last good value or its collection
  date. A run resumes by skipping stocks already answered in the same cycle (rerun with the
  same `scheduled_at`). Per-market targets, stored values, coverage, failures, missing
  reasons and the last collection time are saved in the status file and shown on the data
  status screen; a market below 95% stored values fails the run.
- The USD 1 billion screen, exclusions, review gates and activation rules are unchanged. The
  KIS value alone does not verify a market cap; missing, unconfirmed, multi-class, ADR or
  conflicting values never exclude a stock automatically.
- MarketScreener, exchange and issuer data are manual supplements and cross-checks only
  (MarketScreener refuses automated access). The Yahoo Finance batch is manual-only and no
  scheduled or called run uses it; its saved observations are kept. Yahoo-only values keep
  their earlier review-priority role. A query or quote timestamp does not establish an as-of date.

Provider terms are recorded in the [provider notes](DATA_PROVIDER_VALIDATION.md) for
information; they do not gate storage, sharing or display (owner decision 2026-12-08).

## 정기 데이터 수집 일정

이 절이 정기 수집 정책의 기준이다. 통합 브랜치의 [Cloudflare Worker](automation/stage-radar-scheduler.mjs), [예약 검증](automation/check_scheduled_daily_prices.py), [워크플로](.github/workflows/)와 함께 관리한다. 시각은 한국시간(KST)으로, Cron은 UTC로 표시한다.

| KST | 요일 | 수집 대상 | Cloudflare Cron (UTC) |
| --- | --- | --- | --- |
| 미국 마감 30분 후 (겨울 06:30, 여름 05:30, 조기 폐장은 마감+30분) | 미국 거래일 (KST 화~토) | 미국 운영 유니버스 (KIS). 국내 ETF는 포함하지 않는다. 시간외 거래 중이므로 [정규장 종가를 재확인](docs/us-regular-close.md)한다. 운영 수집 단계가 종료되면 미국 연구 종목 전체 가격을 순차 수집한다. | `30 7-9,17,18,20,21 * * MON-FRI` (세 국가 종가와 공통) |
| 07:00 | 월 | KIS 주간 신규 종목 발굴 → 새로 발굴된 종목의 KIS 시가총액(`market_caps.yml`, `new` 모드). 가격은 수집하지 않는다 | `0 22 * * SUN` |
| 09:30 | 일 | 미국·일본·중국 본토·홍콩 전체 종목의 KIS 시가총액 개별 조회를 단일 워크플로에서 순차 수집 (약 3시간, 비공개 저장본, `market_caps.yml`). 중단되면 같은 `scheduled_at`으로 이어서 수집한다 | `30 0 * * SUN` |
| 09:15 | 매일 | BTC·ETH 전일 UTC 완성 일봉 (Coinbase) | `15 0 * * *` |
| 09:15 수집 후 | 토 | 미국 테마·산업 ETF 구성 종목 (발행사 공식 파일, 가격 수집 없음). 실패한 ETF는 기존 목록 유지 ([정책](docs/us-theme-industry-etfs.md#holdings-and-stock-links)) | 09:15 워크플로 완료 후 (`etf_constituents.yml`) |
| 16:30 | 월~금 | 국내 운영 ETF 종가(KIS) → 연금 ETF 종가 → 국내 연구 종목·업종 벤치마크 (`korea_prices.yml`) | `30 7-9,17,18,20,21 * * MON-FRI` (공통) |
| 17:30 | 월~금 | 일본 현지 운영·연구 ETF 및 기준 ETF 종가 (KIS) | `30 7-9,17,18,20,21 * * MON-FRI` (공통) |
| 18:30 | 월~금 | 중국 본토·홍콩 현지 ETF 종가 (KIS), 공표된 참고 환율 (Frankfurter ECB), 정기 갱신이 켜진 CSI 800·HSCI 종목 | `30 7-9,17,18,20,21 * * MON-FRI` (공통) |

- 미국 정규장 피벗 임박 Telegram 알림은 가격 수집이 아니며 이 일정과 KIS REST 큐를 바꾸지 않는다. 새 Cron 없이 평일 한국·일본·중국 종가 작업 완료 후 GitHub Actions가 시작해 장 마감까지 이어서 실행한다 ([정책](docs/us-pivot-alerts.md)).
- Cloudflare `stage-radar-scheduler`가 정기 실행을 요청하고 GitHub Actions가 실행한다. 미국 일일 워크플로(및 월요일 발굴 순서)는 끝날 때까지 기존 공유 KIS 큐를 유지한다. 한국, 일본, 중국·홍콩은 각각 독립 워크플로이며 같은 큐에서 순서대로 대기한다. 한국 워크플로는 국내 운영 ETF, 연금 ETF, 국내 연구 종목·업종 벤치마크 순서로 수집하고(한국 거래일·휴장일 기준), 일본은 일본 거래일 기준으로 별도 수집한다. 가격 수집을 위한 push 실행은 없다. 기존 운영 유니버스의 일본 현지 ETF는 당일 오후에 갱신한다. 다음 운영 수집에서는 해당 종가가 저장된 종목을 건너뛴다.
- 국내·해외 정기 수집과 통합 브랜치의 수동 KIS 수집은 공통 인증 모듈을 사용한다. 승인 후 전용 저장소를 설정하면 프로세스 간에 만료 전 토큰을 재사용한다. 저장 권한, 오류 시 동작 및 검증 범위는 [KIS 토큰 공유](KIS_SETUP.md#정기-수집의-kis-토큰-공유)를 참조한다.
- 예약 시각, 실제 API 시작 및 저장 완료를 구분한다. 일본과 중국·홍콩은 거래소별 세션을 확인하고 해당 거래일의 종가가 없는 종목을 보고한다. 중국·홍콩 환율은 FX 제공자가 공표한 최신분을 저장한다. 해당 종가 시점에 아직 공표되지 않은 당일 환율은 이후 수집에서 보완한다.

일본 업종의 게임·애니메이션(2640)과 금속·소재(2646)는 연구용 ETF로 분류한다.
2640은 [Global X Japan](https://globalxetfs.co.jp/en/funds/2640/index.html)의 Solactive Japan Games & Animation Index 상품이고,
2646은 [Global X Japan](https://globalxetfs.co.jp/en/funds/2646/index.html)의 FactSet Japan Metal Business Index 상품이다.
[JPX 상장 정보](https://www.jpx.co.jp/equities/products/etfs/issues/01-04.html) 및
[KIS TSE 종목 마스터](https://new.real.download.dws.co.kr/common/master/tsemst.cod.zip)로 확인했다.
일본 수집 작업은 2646의 저장 이력을 바탕으로 누락된 종가만 추가하며, 두 종목의 신규 일봉은 인증된 Sites 저장소에만 기록한다.
Sites는 이 저장본을 사용하고 Streamlit 일본 업종 화면은 기존 KIS 조회 경로를 사용한다.
두 화면 모두 TOPIX ETF(1306)와 완료 거래일을 기준으로 같은 Stage·수익률·상대강도 함수를 사용한다.
- 일부 저장 후 실패한 경우 Actions에서 실패한 작업을 재실행하거나 같은 `scheduled_at`을 전달한다. 수집기는 이미 완료된 종목·세션을 제외한다. 중국·홍콩은 비공개 저장본에서 누락분을 확인한다. 전체 집합을 다시 도는 수동 실행과 정상 예약을 구분한다.
- 미국 수집 시각은 NYSE/Nasdaq 거래소 달력의 공식 마감 30분 후다. Worker는 뉴욕 시각과 정규 휴장·조기 폐장 규칙으로 대상 슬롯을 고르고, 수집 전 검증(`check_scheduled_daily_prices.py`)이 `exchange_calendars`의 실제 세션·마감과 대조한다. 예고 없는 임시 휴장은 검증 단계가 KIS 요청 전에 실패로 알린다. 휴장일에는 미국 일일 워크플로를 실행하지 않는다. 국내 연구 종목·업종 벤치마크는 한국 거래일마다 16:30 국내 워크플로가 수집하므로 미국 휴장의 영향을 받지 않으며, 미국 연구 수집도 기존처럼 함께 갱신한다. 국내 경로는 종목과 벤치마크의 완료·실패를 따로 기록하고, 저장 파일의 해시와 해당 거래일 종가가 모두 확인될 때만 슬롯을 완료로 본다(미지원 종목만 예외). 같은 슬롯 재시도는 빠진 부분만 요청한다. 국내 경로가 저장 전 전체 연구 CSV의 해시 불일치·미확인을 발견하면 기존 기록은 두고 `full_revalidation_required`를 남긴다. 이 표시가 있으면 미국 슬롯을 완료로 건너뛰지 않으며, 예약된 전체 연구 수집이 검증에 성공해야 해제된다.
- 배포 시 통합 SHA의 Worker 코드와 위 네 Cron(`30 7-9,17,18,20,21 * * MON-FRI`, `0 22 * * SUN`, `15 0 * * *`, `30 0 * * SUN`)을 **함께** 반영한다(새 코드에 기존 `0 22 * * SUN-FRI`만 남으면 평일 미국 수집이 멈춘다). Cloudflare 요일 숫자는 1=일요일이므로 이름으로 지정한다. Cloudflare 무료 플랜의 계정당 Cron 5개 제한 때문에 평일 종가 시각은 하나의 Cron으로 합쳤고, Worker가 슬롯 시각으로 대상 워크플로를 고른다. 적용 후 `GET /accounts/{account_id}/workers/scripts/stage-radar-scheduler/schedules`로 네 Cron을 확인하고, 다음 예정 시각(대상이 아닌 시각은 `Skipped` 로그), 최초 예약별 Actions 실행, `scheduled_slot`, 최신 거래일 및 누락 건수를 검증한다.
- 수집 정책 변경 전에 통합 브랜치의 이 절, Worker, 워크플로 트리거 및 예약 검증을 대조한다. 승인된 변경은 기준 문서, 관련 구현과 회귀 검증을 같은 PR에서 동기화한다. 다른 매뉴얼은 이 절을 참조한다. 중국 비공개 전달은 [전달 설계](docs/china-private-delivery.md)를 참조한다.
- 정상 저장 후 일부 종목의 종가가 누락된 경우 Sites에 검증된 데이터만 게시한다. 수집 실패 기록과 같은 슬롯 재시도는 유지한다. 저장·데이터 검증 오류는 게시를 차단한다. [Sites 게시 및 복구](sites/README.md#data-flow)

### 일본 게임·애니메이션 종목 연구

첫 연구 목록은 2640의 구성 내역과 대조한 12개 종목으로 한정한다. 시장 상대강도는 TOPIX ETF 1306, 업종 상대강도는 2640을 기준으로 한다. KIS 조정 일봉과 도쿄 거래일을 검증하고, 완료 주봉 35개 이상과 1년 수익률 기준가가 있는 종목에 공통 주식 Stage 기준을 적용한다. 기존 저장 이력과 새 응답의 종가가 달라진 경우 서로 다른 조정 기준을 잇지 않고, 새 조정 이력 전체가 검증을 통과하고 저장 이력보다 짧지 않을 때에만 그 이력으로 교체한다(중국과 같은 방식, 소유자 승인 2026-12-12). 검증하지 못하면 저장 이력을 그대로 보류한다.

읽기 전용 `Japan stock read-only KIS research probe`는 기존 KIS 공유 큐에서 종목 마스터와 가격 이력을 확인한다. 실행 로그에는 지원 여부와 이력 건수만 남긴다. [12월 1일 종가 검증](https://github.com/wonbosong-arch/global-stage-radar/actions/runs/46821758774)을 통과한 최초 12개 종목은 승인 범위에 따라 기존 일본 작업(17:30)의 종목 수집에 포함한다. Actions 변수 `JAPAN_STOCK_RESEARCH_SYMBOLS`에 승인 목록의 일부만 지정하거나 `disabled`로 종목 수집을 일시 중지할 수 있다. 가격은 Sites의 별도 비공개 객체에 저장하며, 연구 종목은 운영 유니버스에 편입하지 않는다.

### TOPIX 500 종목 연구

개인·비상업 연구용 TOPIX 500은 JPX 공식 상장종목 목록의 Core30, Large70,
Mid400을 사용한다. 2026년 11월 30일 JPX 파일의 규모 코드와 분류명에는
Core30 30개, Large70 70개, Mid400 401개가 포함되어 있다. 이 기준일의 검증은
공식 파일에 기록된 전체 501개를 유지한다. 공식 파일의 기준일과 원본 SHA-256을
비공개 저장본에 기록하고,
KIS의 TSE·JPY 보통주 마스터로 종목코드와 시세 경로를 대조한다. 33업종의
공식 TOPIX-17 대응과 일치하는 종목은 기존 1617~1633 ETF를 업종 상대강도
기준으로 사용한다. 시장 기준은 1306이다. 업종 ETF가 연결되지 않은 종목은
[공통 기준](docs/stage-analysis.md#stocks-without-a-linked-sector-etf)에 따라 1306 상대강도만 사용한다. 기존 2640 연구 종목은 같은 종목 ID와
게임·애니메이션 연결을 유지한다. 새 세부업종 연결에는 사용이 허용된 공식
ETF 보유 근거가 필요하다.

공식 목록 반영과 초기 가격 수집에는 기존 일본 Actions 작업의 수동 입력을 사용한다.
`topix500_import_date`에 승인된 월말 기준일을 지정해 검증된 목록을 가져오고,
`topix500_action`의 1~7로 초기 수집을 분할한다. 같은 번호를 다시 실행하면 저장된
완료 거래일은 건너뛴다. 초기 이력이 확인되면 승인에 따라 `enable`로 기존 일본 17:30
수집에서 이력이 있는 종목의 누락 거래일 갱신을 시작한다. `disable`은 TOPIX 500
정기 갱신만 중지한다. 입력은 하나씩 사용한다. 재수집과 초기 수집은 기존 공유
KIS 큐, 인증, 호출 간격 및 재시도를 사용한다. 정기 갱신은 실행 예산 내에서 오래된
저장본을 먼저 처리한다.
정기 갱신은 새 이력 50건마다 저장한다. 시간 예산 초과·호출 제한·일시 오류가 남거나
수집 단계가 중단되면 같은 `scheduled_at`의 복구 작업(`topix500-recovery`)이 한 번만 이어
받아 기대 세션에 못 미친 종목만 다시 요청한다. 조정주가 보류·인증 실패·이력 검증 실패는
복구 사유가 아니며 로그에 상태별 건수로 남긴다. 해당 slot의 보류 종목은 비공개 명부에
기록해 복구에서 다시 요청하지 않고, 다음 정규 slot에서 새로 평가한다. 커버리지 보고 요청은
복구가 끝난 뒤 한 번 보낸다. 복구 뒤에도 남으면 실행을 실패로 표시한다.

JPX 목록과 KIS 가격은 인증된 Sites 비공개 저장 경로를 사용한다. 특화 업종
매핑과 연구 목록은 소유자 전용 Sites에서 조회한다. 운영 지수의 시계열 대신 ETF
시계열을 비교에 사용한다. [JPX 상장종목 목록](https://www.jpx.co.jp/english/markets/statistics-equities/misc/01.html),
[JPX 이용 조건](https://www.jpx.co.jp/english/term-of-use/index.html),
[JPX 지수 라이선스](https://www.jpx.co.jp/english/markets/indices/licence/index.html),
[Global X Japan 사이트 이용 조건](https://globalxetfs.co.jp/notice/index.html).

### 중국 본토·홍콩 개별 종목 연구

개인·비상업 연구용 유니버스는 중국 본토 [CSI 800](https://www.csindex.com.cn/#/indices/family/detail?indexCode=000906)
전체와 홍콩 [항셍종합지수(HSCI)](https://www.hsi.com.hk/en-hk/indexes/all-indexes/index-details/?seriesCode=hsci)
전체이며 시가총액 하한은 두지 않는다. CSI 공식 구성 파일과 항셍지수회사의 일일 구성 보고서를
비공개 저장본에 기준일·원본 SHA-256과 함께 저장하고, 구성 종목 수는 CSI 800 800개와
항셍지수회사가 공표한 HSCI 구성 수와 정확히 일치해야 한다. 중국 본토 매매 가능 여부는
[HKEX 후강퉁·선강퉁 매수·매도 가능 목록](https://www.hkex.com.hk/Mutual-Market/Stock-Connect/Eligible-Stocks/View-All-Eligible-Securities?sc_lang=en)과
KIS 종목 마스터로, 홍콩은 KIS HKS 보통주 마스터로 확인한다.

원본 유니버스(CSI 800·HSCI)는 그대로 저장하되, 국내 개인투자자가 신규 매수할 수 없는 종목은
가격 수집·Stage 분석·종목 목록·검색·돌파 확인·돌파 대기·스터디 후보에서 모두 제외한다(공통 원칙은
[데이터 운영 정책](#data-operating-policy)). 제외 사유는 세 가지로 따로 집계한다.

- `restricted_board`: 선강퉁 창업판(심천 30xxxx)·후강퉁 과창판(상해 68xxxx). 후강퉁·선강퉁에서는 기관 전문투자자만
  매수할 수 있어 HKEX 목록과 KIS 마스터에 있어도 제외한다.
- `not_connect_buy`: HKEX 매수·매도 가능 목록(보통주 EQTY)에 없는 본토 종목. 매도만 가능한 종목도 여기에 해당한다.
- `broker_unlisted`: 국내 증권사(KIS) 해외 종목 마스터에서 해당 거래소·현지 통화 보통주 1건으로 확인되지 않는 종목.

홍콩 종목은 HKEX에서 직접 거래되므로 후강퉁·선강퉁 제한을 적용하지 않고 국내 증권사 상장 확인만 요구한다.
KIS 가격 수집 가능 여부는 매매 가능의 필요조건일 뿐 충분조건이 아니다. 메리츠증권 해외 종목 목록은 자동 대조 경로가
없어 아직 대조하지 않으며, 확인되지 않은 지원 여부를 매매 가능 근거로 쓰지 않는다. `import`에서 새 HKEX 목록의
매수 가능 종목이 직전 검증 목록보다 30개 또는 5% 넘게 줄면 일시 오류로 보고 직전 검증 목록을 유지한다. 제외된 종목의
저장 가격은 비공개 저장본에 그대로 두되 갱신하지 않으며, 제외된 수만큼 다른 종목을 추가하지 않는다.

시장 기준은 중국 본토 510300(CSI 300), 홍콩 2800(항셍지수)이다. 2828(HSCEI)은 본토 기업 H주·레드칩만 포함하므로
홍콩 상장 전 종목을 포함하는 HSCI에는 기존 홍콩 넓은 범위 기준인 2800을 쓴다. 중국 본토 종목은
[CSI 지수 연계 상품 목록](https://www.csindex.com.cn/#/indices/indexProduct)에서 확인한 기존 업종 ETF의 추종 지수
구성 파일에 포함된 경우에만 그 ETF에 연결하며, 여러 ETF에 포함되면 구성 종목 수가 가장 적은 지수의 ETF를 기본 업종으로 쓴다.
같은 지수를 추종하는 512800/512700과 512170/159828은 각각 앞의 ETF로 연결한다. CSI 지수가 아닌 561380, 159755, 159732는
공식 구성 파일이 없어 종목을 연결하지 않는다. 홍콩 종목은 항셍 산업분류를 업종명으로 표시하고, 항셍 TECH(03033)·
항셍 바이오테크(03069) 구성 종목만 해당 ETF에 연결한다. 연결되지 않은 종목은 업종과 업종 상대강도를 미확인으로 두고
[공통 기준](docs/stage-analysis.md#stocks-without-a-linked-sector-etf)에 따라 시장 기준(510300·2800) 상대강도만으로 Stage와 후보를 판정한다. A주·H주는 각각 별도 상장 종목으로 유지하며, 동일 발행사 식별은
공식 근거 확인 후 추가한다.

준비와 초기 수집은 기존 중국·홍콩 Actions 작업의 수동 입력 `stock_action`을 사용한다. `import`로 공식 목록을 가져오고,
`1`~`10`으로 KIS 확인 종목의 초기 이력(조정 일봉 3쪽)을 150개씩 나눠 수집한다. 같은 번호를 다시 실행하면 이미 완료된
거래일은 건너뛴다. 확인 후 `enable`로 기존 18:30 수집에 이력이 있는 종목의 누락 거래일 갱신을 추가하고 `disable`로
종목 갱신만 멈춘다. 정기 갱신은 오래된 저장본부터 30분 예산 안에서 처리하고 남은 종목은 다음 실행에서 이어서 처리한다.
KIS가 과거 조정주가를 정정하면 서로 다른 조정 기준을 잇지 않고 최근 3쪽 이력으로 교체한다. 목록과 가격은 인증된
Sites 비공개 저장 경로(`china-source/china_stocks.json`, `china_stock_prices_{shs,szs,hks}.csv.gz`)에만 저장하고 실행 기록에는 건수만 남긴다.

## Tests

Pure Stage calculations are in `stage_engine.py`; universe validation is in `universe.py`; normalized OHLCV checks are in `market_data.py`. Tests are under `tests/`. GitHub Actions runs unit tests and Python syntax checks on relevant pushes and pull requests.

See [GLOBAL_EXPANSION_PLAN.md](GLOBAL_EXPANSION_PLAN.md) for the phased route to global markets and all target asset classes. [data/sector_coverage_matrix.csv](data/sector_coverage_matrix.csv) records which markets currently have local sector ETFs in the roster and which only have global-sector fallback proxies. [data/country_sector_proxy_candidates.csv](data/country_sector_proxy_candidates.csv) tracks evidence-backed country-sector ETF candidates and provider blockers. Coverage depends on an approved data source, not only on the dashboard code.

## Hosting

For the private Streamlit dashboard, see the [hosting guide](https://docs.streamlit.io/deploy/streamlit-community-cloud/deploy-your-app/deploy)
and [credential setup](KIS_SETUP.md). For the protected Sites snapshot and its
verification path, see [Sites operation and recovery](sites/README.md).

Stage labels are research heuristics. The rules have not been backtested or
proven profitable.
