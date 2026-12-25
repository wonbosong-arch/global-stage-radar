# KIS API setup for private operation

## 1. Keep credentials private

Never paste your App Key or App Secret into ChatGPT, an issue, a commit, or a public file.

### Local run
Create `.streamlit/secrets.toml` in your local project folder (do not commit it):

```toml
KIS_APP_KEY = "paste-your-app-key-locally"
KIS_APP_SECRET = "paste-your-app-secret-locally"
APP_PASSWORD = "choose-a-long-unique-password-locally"
```

If you prefer environment variables, set `KIS_APP_KEY` and `KIS_APP_SECRET` in your shell.

### Streamlit Community Cloud
Open the deployed app's **Settings → Secrets** and add the same TOML entries, including a strong unique `APP_PASSWORD`. The hosted URL may be accessible to anyone who knows it; the app now requires this password before using the KIS credentials. Never share the password in ChatGPT or commit it to GitHub. Do not put secrets in repository files.

## 2. Use saved market data

The private production dashboard opens the saved daily close snapshot automatically. In a local run, choose **저장된 시장 데이터** in the sidebar. **데이터 관리** shows the last refresh, per-symbol freshness, errors and candidate coverage. To analyze your own data locally, choose **CSV 업로드** and supply both a daily OHLCV file and a universe file, including the benchmark symbols and their price histories.

## 3. Data coverage

For current scheduled collection times and execution rules, use the [canonical schedule](README.md#정기-데이터-수집-일정), not historical setup instructions.

See the [data operating policy](README.md#data-operating-policy) for price sources,
ETF proxies and provider rights. ETF prices can differ from the underlying
market because of fees, currency effects, futures roll, tracking error and market hours.

## 정기 수집의 KIS 토큰 공유

### 저장과 접근 권한

Sites의 비공개 R2와 수집 API는 가격 데이터를 보관한다. 기존 Sites
서비스 토큰과 수집 비밀로는 KIS 토큰 버킷에 접근할 수 없다. 승인
후 같은 Cloudflare 계정에 전용 비공개 R2 버킷을 만들고, 그 버킷에만
**Object Read & Write** 권한을 가진 S3 자격증명을 발급한다. 공개
개발 URL, 공개 도메인, Sites Worker 바인딩을 설정하지 않는다.
버킷과 요청 사용량이 계정의 기존 무료 한도 안에 들어가는지 먼저 확인한다.
[R2 토큰 권한](https://developers.cloudflare.com/r2/api/tokens/) ·
[R2 요금과 무료 한도](https://developers.cloudflare.com/r2/pricing/)

수집 프로세스만 사용하는 GitHub Actions 비밀 `KIS_TOKEN_STORE_CONFIG`에
`account_id`, `bucket`, `access_key_id`, `secret_access_key`,
`encryption_key`의 JSON 값을 넣는다. 암호화 키는 독립적으로 생성한
32바이트 난수의 표준 Base64 문자열이다. R2에는 AES-256-GCM으로 암호화된
레코드만 쓴다. 앱키와 실전·모의 도메인의 조합마다 HMAC으로 별도 객체명을
만든다. KIS 앱키·앱시크릿은 기존 KIS 요청에 사용하며 저장 레코드에는 포함하지 않는다. 권한이 다른 앱 운영자에게는 전용 버킷과 별도의 암호화
키를 사용한다.

워크플로는 통합 브랜치의 KIS 요청 단계에만 새 비밀을 전달한다. 저장
비밀을 등록하기 전에 해당 저장소의 쓰기 권한과 실행 가능한 워크플로를
검토한다. 저장소 비밀은 해당 저장소의 신뢰 경계 안에 있다. 새 비밀이
비어 있으면 기존 인스턴스 메모리 방식을 사용하고, 값이 잘못되면 인증을
중단한다. 과거 커밋에 고정된 NASDAQ 비공개 캡처와 별도로 실행하는
로컬·Streamlit 앱은 공유 저장소를 자동으로 사용하지 않는다. 토큰,
앱 자격증명, 저장 비밀은 Git, Actions 캐시·아티팩트, 로그, 가격
스냅샷 및 사용자 조회 API에 남기지 않는다. 인증 요청의 디버그 로깅을
켜지 않는다.

### 발급과 장애 복구

- 정기 수집은 기존 KIS 공유 큐를 사용한다. 같은 앱과 환경에서 큐 밖 요청이
  겹쳐도 R2 조건부 쓰기로 한 프로세스만 발급을 예약한다. 객체가 없을
  때는 `If-None-Match: *`, 존재할 때는 읽은 ETag의 `If-Match`를 보낸다.
  대기 프로세스는 최대 8초 동안 새 토큰을 확인한 뒤 안전하게 종료한다.
  [R2 조건부 쓰기](https://developers.cloudflare.com/r2/api/s3/conditional-operations/)
- `access_token_token_expired`의 한국시간을 절대 만료 시각으로 사용한다.
  새 공유 레코드의 만료 시각을 증명할 수 없으면 발급 응답을 사용하지
  않는다. KIS가 같은 값을 다시 반환해도 이전에 확인한 만료를 연장하지
  않는다. 조회는 실제 만료 전까지 토큰을 재사용한다.
  [KIS REST 접근토큰 발급](https://apiportal.koreainvestment.com/apiservice-apiservice%3F/tryitout/H0STCNT0)
- 실제 만료 또는 KIS의 명시적 무효·만료 코드 `EGW00121`, `EGW00123`에서만
  갱신한다. 인증 실패한 조회는 교체된 토큰으로 한 번만 재시도한다.
  토큰 발급 제한 `EGW00133`에서는 65초 대기 후 발급을 한 번 더 요청한다.
  연결 시간 초과(`connect_timeout`, 요청이 KIS에 닿지 않음)는 5·15·30·60초 뒤
  최대 4번 다시 요청한다. 그 밖의 네트워크 오류는 다시 보내지 않는다.
  `EGW00133` 재요청까지 합쳐 최대 6번이다. 공유 저장소를 쓸 때는 첫 요청과 다시 보내기
  직전에 자기 예약이 남아 있고 만료까지 105초 넘게 남았는지 확인하며,
  아니면 보내지 않고 실패로 끝낸다. 105초는 여유분이며 요청 전체 시간의
  상한은 아니다.
  상태 코드 401·403만으로는 토큰을 갱신하지 않는다.
- 저장 읽기 또는 발급 예약이 실패하면 이미 확보한 유효 토큰만 사용한다.
  유효 토큰이 없다면 실패를 기록하고 수집의 기존 재시도·누락 처리 경로를
  따른다. 발급 직후 저장에 실패한 프로세스는 해당 실행에서만 받은
  값을 재사용한다. 이 경우 다음 프로세스는 예약이 만료될 때까지
  발급을 보류한다. 예약 기본값은 5분이다. 실패한 인스턴스는 65초 동안
  갱신을 반복하지 않는다.
- 수집 로그의 고정 이벤트는 값 없이 `count=1`만 기록한다.
  `shared_reuse`는 공유 저장본 사용, `issuance_request`는 발급 요청,
  `issuance_success`는 이 레코드에서 처음 보는 유효 값 수신만 센다.
  초기 저장 시 KIS가 이미 발급한 값을 돌려줬는지는 확인할 수 없다.
  `provider_reuse`, `refresh_failed`, `store_unavailable`은 각각
  동일 값 응답, 갱신 실패, 발급 후 저장 또는 거부 기록 실패를 나타낸다.

### 활성화와 확인

승인 후 전용 R2 권한을 점검한다. 별도의 합성 객체에서 조건부 생성·수정과
경합 실패를 확인한 뒤 수집 비밀을 등록한다. 운영 확인은 기존 정기 실행들
가운데 같은 앱의 유효기간이 겹치는 두 실행에서 `shared_reuse`와
`issuance_request` 건수를 비교하고, 예정된 종가 저장과 누락 상태를
함께 확인한다. 운영 확인을 위해 수집을 수동 재실행하거나 KIS에 추가
발급을 요청하지 않는다. 장애 시 유효한 공유 레코드를 보존하고 저장 권한을
복구한다. 공유를 중지하거나 권한·암호화 키를 교체해야 하면 수집 중인
작업이 끝난 뒤 비밀을 교체하거나 제거하고 이전 R2 접근키를 폐기한다.
계획된 교체는 현재 토큰 만료 시점에 맞춘다.

## Official references

- [KIS Developers API documentation](https://apiportal.koreainvestment.com/docs)
- [KIS API service introduction](https://apiportal.koreainvestment.com/intro)
- [KIS official sample code repository](https://github.com/koreainvestment/open-trading-api)

## US market-cap ranking request discrepancy (2026-10-28)

The [official sample](https://github.com/koreainvestment/open-trading-api/blob/d8c7f7936793f85dc1e9c364ba5dc66832353f8c/examples_llm/overseas_stock/market_cap/market_cap.py)
for `HHDFS76350100` omits `CURR_GB`. Actual saved live observations disagree:

- At commit `0c8c9ce`, the request includes `CURR_GB="0"`. Its stored
  `data/candidate_collection_status.json` records successful NAS/NYS/AMS
  responses with `output1.curr="USD"`, 100 unique rows per exchange and no
  market errors. Page 2 repeats those rows and is explicitly marked stalled.
- At commit `928bc43`, the request omits that field. All three US exchanges
  fail with `OPSQ2001: ERROR INPUT FIELD NOT FOUND [CURR_GB]`; diagnostics
  confirm the sent parameter names exclude it.

The collector therefore retains the empirically accepted single-character `0`
selector. This fixes the observed request-schema regression; it does not prove
complete ranking pagination, market-cap units, instrument identity or activation
eligibility. Keep the repeated-page guard and review gates. A fresh live run is
required to confirm current server behavior after any request change.
