// Owner-only portfolio and order-plan calculations (owner-portfolio-site/README.md). Pure functions with no network or
// storage access. The page, the Worker (validation and CSV import) and check.mjs share this file.
// Amounts are kept in the listing's own currency and converted to USD only for account totals.
const portfolioCore = (() => {
  const SCHEMA = 1;
  const STALE_DAYS = 3;
  const CURRENCIES = ["USD", "KRW", "JPY", "HKD", "CNY", "EUR", "GBP", "CAD", "AUD", "TWD", "SGD", "INR"];
  const TX_TYPES = ["buy", "sell", "dividend", "interest", "fx", "fee"];
  const FLOW_KINDS = ["deposit", "withdrawal"];
  const TIER_MODES = ["price", "atr", "pct", "initial"];
  const LIMITS = { holdings: 300, transactions: 5000, flows: 2000, adjustments: 1000, valuations: 4000, plans: 300, cash: 20 };
  const datePattern = /^\d{4}-\d{2}-\d{2}$/;
  const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/;
  const finite = value => typeof value === "number" && Number.isFinite(value);
  const positive = value => finite(value) && value > 0;
  const text = (value, max = 80) => typeof value === "string" ? value.trim().slice(0, max) : "";
  const keyOf = item => text(item.asset_id, 100) || text(item.symbol, 40).toUpperCase();

  function ageDays(stamp, now) {
    const at = Date.parse(stamp);
    if (!Number.isFinite(at)) return null;
    return (now - at) / 86400000;
  }

  // ---- Matching a holding to a GSR watchlist row (issue #456). GSR often leaves a row's currency empty, so a listed
  // exchange code supplies it; a stated currency always wins and an unknown code supplies nothing. A Meritz market code
  // that is confirmed (the order relay uses the same three) must also name the row's exchange. Anything but exactly one
  // candidate is left unlinked.
  const EXCHANGE_CURRENCY = { NAS: "USD", NYS: "USD", AMS: "USD", TSE: "JPY", HKS: "HKD", SHS: "CNY", SZS: "CNY", KRX: "KRW" };
  const BROKER_VENUES = { "0321": "NYS", "0537": "NAS", "0066": "AMS" };
  const watchCurrency = row => row.currency || (Object.hasOwn(EXCHANGE_CURRENCY, row.exchange) ? EXCHANGE_CURRENCY[row.exchange] : "");
  // rows carry the currency from watchCurrency. A saved asset ID is the owner's own link and is taken as it is.
  function matchWatch(item, rows) {
    const linked = item.asset_id ? rows.find(row => row.id === item.asset_id) : null;
    if (linked) return { row: linked, reason: null };
    const named = rows.filter(row => row.symbol === item.symbol);
    const venue = Object.hasOwn(BROKER_VENUES, item.market) ? BROKER_VENUES[item.market] : null;
    const same = named.filter(row => row.currency === item.currency && (!venue || row.exchange === venue));
    if (same.length === 1) return { row: same[0], reason: null };
    return { row: null, reason: same.length ? "ambiguous" : named.length ? "mismatch" : "absent" };
  }
  // Old prices, an unverified venue move, carried closes and ended listings are not linked by ticker alone.
  const watchHeld = row => row.data_stale === true || Boolean(row.hold);

  // Exchange rates are local currency units per 1 USD, entered by the owner with the time they were read.
  function fxRate(currency, fx, now) {
    if (currency === "USD") return { rate: 1, ok: true, stale: false, source: "base" };
    const entry = fx?.[currency];
    if (!entry || !positive(entry.rate)) return { rate: null, ok: false, stale: false, missing: true };
    const age = ageDays(entry.as_of, now);
    return { rate: entry.rate, ok: true, stale: age === null || age > STALE_DAYS, as_of: entry.as_of, source: "manual" };
  }

  // ---- Validation shared by the page and the Worker. Unknown fields are dropped; invalid records reject the save.
  function fail(message) { throw Object.assign(new Error(message), { invalid: true }); }
  function num(value, label, { min = -Infinity, allowNull = false, exclusiveMin = false } = {}) {
    if ((value === null || value === undefined || value === "") && allowNull) return null;
    if (!finite(value) || value < min || (exclusiveMin && value === min)) fail(label + " 값을 확인하세요.");
    return value;
  }
  function day(value, label, allowNull = false) {
    if ((value === null || value === undefined || value === "") && allowNull) return null;
    if (typeof value !== "string" || !datePattern.test(value) || Number.isNaN(Date.parse(value))) fail(label + " 날짜를 확인하세요.");
    return value;
  }
  function currency(value, label = "통화") {
    if (!CURRENCIES.includes(value)) fail(label + "를 확인하세요.");
    return value;
  }
  function id(value) {
    const result = text(value, 40);
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(result)) fail("기록 ID를 확인하세요.");
    return result;
  }
  function list(value, name) {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > LIMITS[name]) fail(name + " 목록 크기를 확인하세요.");
    return value;
  }

  function cleanHolding(item) {
    const symbol = text(item?.symbol, 40).toUpperCase();
    if (!symbol) fail("종목 심볼이 필요합니다.");
    return {
      id: id(item.id), asset_id: text(item.asset_id, 100) || null, symbol, name: text(item.name, 80),
      currency: currency(item.currency), qty: num(item.qty, "보유량", { min: 0 }),
      avg_price: num(item.avg_price, "평균 진입가", { min: 0, exclusiveMin: true }), entry_date: day(item.entry_date, "진입일"),
      lot: num(item.lot ?? 1, "거래단위", { min: 1 }),
    };
  }
  function cleanTransaction(item) {
    const type = TX_TYPES.includes(item?.type) ? item.type : fail("거래 종류를 확인하세요.");
    const result = { id: id(item.id), date: day(item.date, "거래일"), type, currency: currency(item.currency), note: text(item.note, 120) };
    if (type === "buy" || type === "sell") {
      result.symbol = text(item.symbol, 40).toUpperCase() || fail("거래 종목 심볼이 필요합니다.");
      result.asset_id = text(item.asset_id, 100) || null;
      result.qty = num(item.qty, "거래 수량", { min: 0, exclusiveMin: true });
      result.price = num(item.price, "거래 가격", { min: 0, exclusiveMin: true });
      result.fee = num(item.fee ?? 0, "수수료", { min: 0 });
    } else if (type === "fx") {
      result.amount = num(item.amount, "환전 금액", { min: 0, exclusiveMin: true });
      result.to_currency = currency(item.to_currency, "환전 후 통화");
      result.to_amount = num(item.to_amount, "환전 후 금액", { min: 0, exclusiveMin: true });
      if (result.to_currency === result.currency) fail("같은 통화로 환전할 수 없습니다.");
    } else {
      result.amount = num(item.amount, "금액", { min: 0, exclusiveMin: true });
      if (type === "dividend") result.symbol = text(item.symbol, 40).toUpperCase() || null;
      result.amount_usd = num(item.amount_usd, "USD 환산 금액", { allowNull: true });
    }
    return result;
  }
  // External deposits and withdrawals. amount is signed by kind; amount_usd is the USD value at the time of the move.
  function cleanFlow(item) {
    const kind = FLOW_KINDS.includes(item?.kind) ? item.kind : fail("입출금 종류를 확인하세요.");
    const result = { id: id(item.id), date: day(item.date, "입출금일"), kind, currency: currency(item.currency),
      amount: num(item.amount, "입출금 금액", { min: 0, exclusiveMin: true }), note: text(item.note, 120) };
    result.amount_usd = result.currency === "USD" ? result.amount : num(item.amount_usd, "입출금 USD 환산", { min: 0, exclusiveMin: true });
    return result;
  }
  // Manual balance corrections: they fix a recorded cash balance and are never counted as deposits or returns.
  function cleanAdjustment(item) {
    const result = { id: id(item.id), date: day(item.date, "수정일"), currency: currency(item.currency),
      amount: num(item.amount, "수정 금액"), note: text(item.note, 120) };
    result.amount_usd = result.currency === "USD" ? result.amount : num(item.amount_usd, "수정 USD 환산", { allowNull: true });
    return result;
  }
  function cleanValuation(item) {
    return { date: day(item?.date, "평가일"), value_usd: num(item.value_usd, "평가액", { min: 0, exclusiveMin: true }),
      source: item.source === "auto" ? "auto" : "manual", price_basis: day(item.price_basis, "가격 기준일", true),
      // The automatic value an edited record replaced, so the owner can go back to it.
      ...(positive(item.auto_usd) && item.source !== "auto" ? { auto_usd: item.auto_usd } : {}) };
  }
  function cleanTier(item, index) {
    const mode = TIER_MODES.includes(item?.mode) ? item.mode : "price";
    return {
      tier: index + 1, mode, price: num(item.price, (index + 1) + "차 스탑 가격", { min: 0, exclusiveMin: true, allowNull: true }),
      atr_mult: num(item.atr_mult, "ATR 배수", { min: 0, exclusiveMin: true, allowNull: true }),
      pct: num(item.pct, "트레일링 %", { min: 0, exclusiveMin: true, allowNull: true }),
      qty_mode: item.qty_mode === "share" ? "share" : "qty",
      qty: num(item.qty, (index + 1) + "차 수량", { min: 0, allowNull: true }),
      share: num(item.share, (index + 1) + "차 비중", { min: 0, allowNull: true }),
    };
  }
  function cleanPositionPlan(item) {
    const tiers = Array.isArray(item?.tiers) ? item.tiers.slice(0, 4) : [];
    return {
      high: item?.high && positive(item.high.price) ? { price: item.high.price, date: day(item.high.date, "최고가 날짜", true) } : null,
      atr_override: num(item?.atr_override, "ATR 수동값", { min: 0, exclusiveMin: true, allowNull: true }),
      atr_mult: num(item?.atr_mult ?? 3, "ATR 배수", { min: 0, exclusiveMin: true }),
      trail_pct: num(item?.trail_pct ?? 10, "트레일링 %", { min: 0, exclusiveMin: true }),
      method: item?.method === "pct" ? "pct" : "atr",
      initial_pct: num(item?.initial_pct, "초기 손절 %", { min: 0, exclusiveMin: true, allowNull: true }),
      price_override: item?.price_override && positive(item.price_override.price)
        ? { price: item.price_override.price, as_of: text(item.price_override.as_of, 30) } : null,
      tiers: tiers.map(cleanTier),
    };
  }
  function cleanSlice(item) {
    const status = ["filled", "unfilled", "unsent"].includes(item?.status) ? item.status : "unsent";
    return { status, fill_qty: num(item?.fill_qty, "체결 수량", { min: 0, allowNull: true }),
      fill_price: num(item?.fill_price, "체결 가격", { min: 0, exclusiveMin: true, allowNull: true }), note: text(item?.note, 80) };
  }
  function cleanOrderPlan(item) {
    return {
      symbol: text(item?.symbol, 40).toUpperCase(), side: item?.side === "sell" ? "sell" : "buy",
      mode: item?.mode === "qty" ? "qty" : "pct",
      pct: num(item?.pct, "주문 비중", { min: 0, allowNull: true }), qty: num(item?.qty, "주문 수량", { min: 0, allowNull: true }),
      limit: num(item?.limit, "지정가", { min: 0, exclusiveMin: true, allowNull: true }),
      lot: num(item?.lot ?? 1, "거래단위", { min: 1 }), count: num(item?.count ?? 1, "분할 횟수", { min: 1 }),
      start: timePattern.test(item?.start) ? item.start : "09:30", duration: num(item?.duration ?? 0, "분할 시간", { min: 0 }),
      stop: num(item?.stop, "신규 물량 스탑", { min: 0, exclusiveMin: true, allowNull: true }),
      applied: item?.applied ? { nav_usd: num(item.applied.nav_usd, "적용 순자산", { allowNull: true }),
        fx: num(item.applied.fx, "적용 환율", { allowNull: true }), limit: num(item.applied.limit, "적용 지정가", { allowNull: true }),
        at: text(item.applied.at, 30) } : null,
      slices: Array.isArray(item?.slices) ? item.slices.slice(0, 100).map(cleanSlice) : [],
      saved_at: text(item?.saved_at, 30),
    };
  }
  function cleanFx(value) {
    const result = {};
    for (const [code, entry] of Object.entries(value || {})) {
      if (code === "USD" || !CURRENCIES.includes(code)) continue;
      if (!entry || !positive(entry.rate)) continue;
      result[code] = { rate: entry.rate, as_of: text(entry.as_of, 30) };
    }
    return result;
  }
  // The last good Meritz balance (owner decision 2026-12-23: Meritz is the reference, read on every open). Holdings, cash
  // and exchange rates only; no account number or identifier is ever in it.
  function cleanBroker(value) {
    if (!value) return null;
    const holdings = list(value.holdings, "holdings").map(item => ({ key: text(item?.key, 100) || fail("메리츠 종목을 확인하세요."), symbol: text(item.symbol, 40).toUpperCase(),
      currency: currency(item.currency), market: text(item.market, 6), qty: num(item.qty, "메리츠 보유량", { min: 0, exclusiveMin: true }),
      avg_price: positive(item.avg_price) ? item.avg_price : null, last: positive(item.last) ? item.last : null }));
    if (new Set(holdings.map(item => item.key)).size !== holdings.length) fail("메리츠 종목이 중복되었습니다.");
    // basis "estimated": cash is the estimated deposit. A record without it was saved from the current deposit.
    return { at: text(value.at, 30), basis: value.basis === "estimated" ? "estimated" : null, holdings,
      cash: list(value.cash, "cash").map(item => ({ currency: currency(item?.currency), amount: num(item.amount, "메리츠 현금"),
        current: finite(item.current) ? item.current : null })),
      unknown: Array.isArray(value.unknown) ? value.unknown.slice(0, 50).map(item => text(item, 3)).filter(Boolean) : [],
      cross_margin: value.cross_margin === true, mismatched: Array.isArray(value.mismatched) ? value.mismatched.slice(0, 50).map(item => text(item, 3)) : [],
      fx: cleanFx(value.fx), skipped: Array.isArray(value.skipped) ? value.skipped.slice(0, 50).map(item => text(item, 60)) : [] };
  }
  function cleanEntry(item) {
    return { entry_date: day(item?.entry_date, "매수일", true), auto: item?.auto === true, gone: day(item?.gone, "매도 확인일", true),
      gone_avg: positive(item?.gone_avg) ? item.gone_avg : null };
  }
  function plainObject(value, name) {
    if (value === undefined || value === null) return {};
    if (typeof value !== "object" || Array.isArray(value)) fail(name + " 형식을 확인하세요.");
    return value;
  }
  function cleanMap(value, name, clean) {
    const entries = Object.entries(plainObject(value, name));
    if (entries.length > LIMITS.plans) fail(name + " 개수를 확인하세요.");
    return Object.fromEntries(entries.map(([key, item]) => {
      if (!/^[A-Za-z0-9._:/-]{1,120}$/.test(key)) fail(name + " 키를 확인하세요.");
      return [key, clean(item)];
    }));
  }

  function emptyState() {
    return { schema: SCHEMA, settings: { start_date: null, include_interest: false, broker_sync: true, fx: {} }, broker: null, broker_entries: {}, cash: [], holdings: [],
      transactions: [], flows: [], adjustments: [], valuations: [], manual_extremes: { peak: null, trough: null },
      position_plans: {}, order_plans: {} };
  }

  function cleanState(value) {
    if (!value || typeof value !== "object" || value.schema !== SCHEMA) fail("포트폴리오 형식 버전을 확인하세요.");
    const settings = plainObject(value.settings, "설정");
    const extremes = plainObject(value.manual_extremes, "수동 고저점");
    const extreme = point => point && positive(point.value) ? { value: point.value, date: day(point.date, "수동 고저점") } : null;
    const state = {
      schema: SCHEMA,
      settings: { start_date: day(settings.start_date, "기록 시작일", true), include_interest: settings.include_interest === true,
        broker_sync: settings.broker_sync !== false, fx: cleanFx(settings.fx) },
      broker: cleanBroker(value.broker), broker_entries: cleanMap(value.broker_entries, "메리츠 매수일", cleanEntry),
      cash: list(value.cash, "cash").map(item => ({ currency: currency(item?.currency), amount: num(item.amount, "현금") })),
      holdings: list(value.holdings, "holdings").map(cleanHolding),
      transactions: list(value.transactions, "transactions").map(cleanTransaction),
      flows: list(value.flows, "flows").map(cleanFlow),
      adjustments: list(value.adjustments, "adjustments").map(cleanAdjustment),
      valuations: list(value.valuations, "valuations").map(cleanValuation),
      manual_extremes: { peak: extreme(extremes.peak), trough: extreme(extremes.trough) },
      position_plans: cleanMap(value.position_plans, "종목 스탑 계획", cleanPositionPlan),
      order_plans: cleanMap(value.order_plans, "주문 계획", cleanOrderPlan),
    };
    if (new Set(state.cash.map(item => item.currency)).size !== state.cash.length) fail("통화별 현금이 중복되었습니다.");
    if (new Set(state.holdings.map(keyOf)).size !== state.holdings.length) fail("같은 종목의 초기 보유가 중복되었습니다.");
    if (new Set(state.valuations.map(item => item.date)).size !== state.valuations.length) fail("같은 날짜의 평가액이 중복되었습니다.");
    for (const name of ["holdings", "transactions", "flows", "adjustments"]) {
      if (new Set(state[name].map(item => item.id)).size !== state[name].length) fail("기록 ID가 중복되었습니다.");
    }
    state.valuations.sort((a, b) => a.date.localeCompare(b.date));
    return state;
  }

  // ---- Meritz balance as the reference. Until the first good read, or with the setting off, the typed ledger is used.
  const brokerOn = state => Boolean(state.broker) && state.settings.broker_sync;
  const ratesOf = state => brokerOn(state) ? { ...state.settings.fx, ...state.broker.fx } : state.settings.fx;
  const brokerKey = (symbol, code) => (symbol + (code === "USD" ? "" : "." + code)).replace(/[^A-Za-z0-9._:/-]/g, "-");

  // Currencies that had cash (or an unknown amount) and that neither inquiry mentions any more. Leaving a list is not a
  // zero: only a stated zero estimate, or the owner's own check (zero), says so.
  function brokerVanished(state, snapshot, zero = []) {
    if (!state.broker) return [];
    const seen = new Set([...snapshot.currencies.map(item => item.currency),
      ...(snapshot.buying_power ?? []).filter(item => item.estimated === 0).map(item => item.currency),
      ...(snapshot.krw_missing ? ["KRW"] : []), ...zero]);
    const held = [...state.broker.cash.filter(item => item.amount !== 0).map(item => item.currency), ...state.broker.unknown];
    return [...new Set(held)].filter(code => !seen.has(code)).sort();
  }
  // Currencies whose estimated cash is not stated: missing figures and vanished currencies.
  const unknownCash = (state, snapshot, zero) => [...new Set([...snapshot.currencies.filter(item => !finite(item.estimated)).map(item => item.currency),
    ...(snapshot.krw_missing ? ["KRW"] : []), ...brokerVanished(state, snapshot, zero)])].sort();
  // Why the cash of a balance is not confirmed, beyond the currencies it is missing altogether.
  const doubts = ({ mismatched, cross_margin }) => [
    mismatched?.length ? mismatched.join(", ") + " 추정 예수금이 메리츠의 두 조회에서 다름" : null,
    cross_margin ? "다른 통화를 증거금으로 쓰는 주문이 있음" : null].filter(Boolean);
  const unverified = broker => [...broker.basis === "estimated" ? [] : ["현재 예수금 기준의 이전 잔고"], ...doubts(broker)];
  // A read that is not fully confirmed does not replace a confirmed one: that balance stays in use as a whole.
  function brokerHeld(state, snapshot, zero) {
    if (!state.broker || state.broker.unknown.length || unverified(state.broker).length) return [];
    const unknown = unknownCash(state, snapshot, zero);
    return [...unknown.length ? [unknown.join(", ") + " 추정 예수금 확인 불가"] : [], ...doubts(snapshot)];
  }

  // Takes over a snapshot (/api/meritz). Stop plans and entry dates stay with their holding. dateOf(currency) is today's
  // date in that market: a holding first seen after the first read gets it as its entry date, marked automatic. One that
  // was sold and comes back on a later day is a new position: a new entry date and no old stop plan. The same average
  // price as before means it was only missing from a reply, so everything is kept.
  function applyBroker(state, snapshot, dateOf, zero) {
    const next = JSON.parse(JSON.stringify(state));
    if (brokerHeld(state, snapshot, zero).length) return next;
    const first = !state.broker, merged = new Map(), skipped = [];
    for (const item of snapshot.holdings) {
      if (!positive(item.qty)) continue;
      const symbol = text(item.symbol, 40).toUpperCase();
      if (!CURRENCIES.includes(item.currency)) { skipped.push(symbol + " (" + item.currency + ")"); continue; }
      const key = brokerKey(symbol, item.currency), known = merged.get(key);
      // Meritz can list one stock in several rows (kinds of balance): add them up at the weighted average price.
      if (known) {
        known.avg_price = positive(known.avg_price) && positive(item.average) ? (known.avg_price * known.qty + item.average * item.qty) / (known.qty + item.qty) : null;
        known.qty += item.qty;
        known.last ??= positive(item.last) ? item.last : null;
      } else merged.set(key, { key, symbol, currency: item.currency, market: item.market ?? "", qty: item.qty, avg_price: positive(item.average) ? item.average : null, last: positive(item.last) ? item.last : null });
    }
    const cash = [];
    // Estimated cash, so that it stands on the same basis as the holdings; current cash is kept for reference only.
    for (const item of snapshot.currencies) {
      if (!finite(item.estimated)) continue;
      if (CURRENCIES.includes(item.currency)) cash.push({ currency: item.currency, amount: item.estimated, current: item.cash });
      else if (item.estimated !== 0) skipped.push(item.currency + " 현금");
    }
    const fx = Object.fromEntries((snapshot.fx?.rates ?? []).map(item => [item.currency, { rate: item.rate, as_of: item.stale ? item.date : snapshot.fetched_at }]));
    next.broker = { at: snapshot.fetched_at, basis: "estimated", holdings: [...merged.values()], cash, unknown: unknownCash(state, snapshot, zero),
      cross_margin: snapshot.cross_margin === true, mismatched: snapshot.mismatched ?? [], fx, skipped };
    const entries = next.broker_entries ??= {};
    for (const [key, entry] of Object.entries(entries)) if (!merged.has(key) && !entry.gone) {
      entry.gone = dateOf("USD");
      entry.gone_avg = state.broker?.holdings.find(item => item.key === key)?.avg_price ?? null;
    }
    for (const item of merged.values()) {
      const entry = entries[item.key], date = dateOf(item.currency);
      if (!entry) {
        // The first read cannot know when a holding was bought; one already in the typed ledger keeps its date and plan.
        const typed = first ? positions(state).list.find(position => position.symbol === item.symbol && position.currency === item.currency) : null;
        entries[item.key] = { entry_date: first ? typed?.entry_date ?? null : date, auto: !first, gone: null };
        if (typed && next.position_plans[typed.key] && !next.position_plans[item.key]) next.position_plans[item.key] = next.position_plans[typed.key];
      } else if (entry.gone && entry.gone < date && !(positive(entry.gone_avg) && entry.gone_avg === item.avg_price)) {
        entries[item.key] = { entry_date: date, auto: true, gone: null };
        delete next.position_plans[item.key];
      } else entry.gone = entry.gone_avg = null;
    }
    // Keep the sold ones only as long as there is room.
    const old = Object.entries(entries).filter(([, entry]) => entry.gone).sort((a, b) => a[1].gone.localeCompare(b[1].gone));
    for (const [key] of old.slice(0, Math.max(0, Object.keys(entries).length - LIMITS.plans))) delete entries[key];
    return next;
  }

  // ---- Positions and cash: the initial holdings plus every recorded trade; cash adds external moves and corrections.
  function positions(state) {
    if (brokerOn(state)) {
      return { list: state.broker.holdings.map(item => ({ ...item, asset_id: null, name: "", lot: 1, broker: true, entry_auto: state.broker_entries[item.key]?.auto === true,
        entry_date: state.broker_entries[item.key]?.entry_date ?? null })), errors: [...state.broker.skipped.map(item => item + "은(는) 지원하지 않는 통화라 빠져 있습니다."),
        ...state.broker.unknown.map(code => code + " 추정 예수금을 확인하지 못해 현금에서 빠져 있습니다.")] };
    }
    const result = new Map();
    const errors = [];
    for (const holding of state.holdings) {
      result.set(keyOf(holding), { key: keyOf(holding), asset_id: holding.asset_id, symbol: holding.symbol, name: holding.name,
        currency: holding.currency, qty: holding.qty, avg_price: holding.avg_price, entry_date: holding.entry_date, lot: holding.lot });
    }
    const trades = state.transactions.filter(item => item.type === "buy" || item.type === "sell")
      .slice().sort((a, b) => a.date.localeCompare(b.date));
    for (const trade of trades) {
      const key = keyOf(trade);
      const position = result.get(key) || { key, asset_id: trade.asset_id, symbol: trade.symbol, name: "", currency: trade.currency,
        qty: 0, avg_price: null, entry_date: null, lot: 1 };
      if (position.currency !== trade.currency) { errors.push(trade.symbol + " 거래 통화가 보유 통화와 다릅니다."); continue; }
      if (trade.type === "buy") {
        position.avg_price = position.qty > 0 ? (position.qty * position.avg_price + trade.qty * trade.price) / (position.qty + trade.qty) : trade.price;
        if (position.qty === 0) position.entry_date = trade.date;
        position.qty += trade.qty;
      } else {
        if (trade.qty > position.qty + 1e-9) { errors.push(trade.symbol + " " + trade.date + " 매도 수량이 보유량보다 많습니다."); continue; }
        position.qty -= trade.qty;
        if (position.qty <= 1e-9) { position.qty = 0; position.entry_date = null; }
      }
      result.set(key, position);
    }
    return { list: [...result.values()].filter(item => item.qty > 0), errors };
  }

  function cashBalances(state) {
    if (brokerOn(state)) return state.broker.cash.filter(item => item.amount !== 0);
    const cash = new Map(state.cash.map(item => [item.currency, item.amount]));
    const add = (code, amount) => cash.set(code, (cash.get(code) || 0) + amount);
    for (const flow of state.flows) add(flow.currency, flow.kind === "deposit" ? flow.amount : -flow.amount);
    for (const item of state.adjustments) add(item.currency, item.amount);
    for (const tx of state.transactions) {
      if (tx.type === "buy") add(tx.currency, -(tx.qty * tx.price + tx.fee));
      else if (tx.type === "sell") add(tx.currency, tx.qty * tx.price - tx.fee);
      else if (tx.type === "fx") { add(tx.currency, -tx.amount); add(tx.to_currency, tx.to_amount); }
      else if (tx.type === "fee") add(tx.currency, -tx.amount);
      else add(tx.currency, tx.amount);
    }
    return [...cash].map(([code, amount]) => ({ currency: code, amount }));
  }

  // ---- Stops (owner decision 2026-12-23). Each tier has its own method, value and quantity. ATR, high and cost stops
  // are recalculated from the current inputs, so they follow the high and ATR (an ATR stop can also go down when only
  // the ATR grows); a typed price stays. When an input is missing, the price saved with the tier is used and marked.
  // Long risk per tier = (current price − stop) × assigned quantity, in the listing currency.

  // feed.highs holds [date, high] for each session whose high no later session reached (GSR stop inputs), so the first
  // one on or after the entry day is the highest high since entry, entry day included as in the owner's sheet.
  function feedHigh(feed, entryDate) {
    if (!feed || !entryDate || !Array.isArray(feed.highs) || !(feed.from <= entryDate)) return null;
    const found = feed.highs.find(([date]) => date >= entryDate);
    return found && positive(found[1]) ? { price: found[1], date: found[0] } : null;
  }

  function stopContext(position, plan, feed) {
    const autoHigh = feedHigh(feed, position.entry_date);
    const autoAtr = positive(feed?.atr20) ? feed.atr20 : null;
    return { auto_high: autoHigh, auto_atr: autoAtr, feed_date: feed?.date ?? null, high: plan?.high ?? autoHigh, atr: plan?.atr_override ?? autoAtr,
      atr_mult: plan?.atr_mult ?? 3, trail_pct: plan?.trail_pct ?? 10, initial_pct: plan?.initial_pct ?? null, avg_price: position.avg_price };
  }

  function stopCandidate(tier, context) {
    const high = context.high?.price;
    let result = null;
    if (tier.mode === "atr") {
      const mult = tier.atr_mult ?? context.atr_mult;
      if (positive(high) && positive(context.atr) && positive(mult)) result = high - context.atr * mult;
    } else if (tier.mode === "pct") {
      const pct = tier.pct ?? context.trail_pct;
      if (positive(high) && positive(pct)) result = high * (1 - pct / 100);
    } else if (tier.mode === "initial") {
      const pct = tier.pct ?? context.initial_pct;
      if (positive(context.avg_price) && positive(pct)) result = context.avg_price * (1 - pct / 100);
    }
    return positive(result) ? result : null;
  }

  function tierStop(tier, context) {
    const saved = positive(tier.price) ? tier.price : null;
    if (!tier.mode || tier.mode === "price") return { stop: saved, from_saved: false };
    const candidate = stopCandidate(tier, context);
    return candidate === null ? { stop: saved, from_saved: saved !== null } : { stop: candidate, from_saved: false };
  }

  function tierQuantity(tier, holdingQty, lot = 1) {
    if (tier.qty_mode === "share") {
      if (!finite(tier.share)) return null;
      return Math.floor(holdingQty * tier.share / 100 / lot + 1e-9) * lot;
    }
    return finite(tier.qty) ? tier.qty : null;
  }

  function stopRisk(position, price, plan, context = stopContext(position, plan, null)) {
    const tiers = (plan?.tiers || []).map((tier, index) => {
      const qty = tierQuantity(tier, position.qty, position.lot);
      const { stop, from_saved } = tierStop(tier, context);
      let status, loss = null;
      if (!qty) status = "empty";
      else if (stop === null) status = "unset";
      else if (!positive(price)) status = "no_price";
      else if (price <= stop) status = "breached";
      else { status = "ok"; loss = (price - stop) * qty; }
      return { tier: index + 1, qty: qty || 0, stop, from_saved, status, loss };
    });
    const assigned = tiers.reduce((sum, tier) => sum + tier.qty, 0);
    const errors = [];
    if (assigned > position.qty + 1e-9) errors.push("차수별 수량 합계가 보유량을 넘습니다.");
    const sum = status => tiers.filter(tier => tier.status === status).reduce((total, tier) => total + tier.qty, 0);
    const unassessed = Math.max(0, position.qty - assigned) + sum("unset") + sum("no_price");
    return {
      tiers, assigned, errors, loss: errors.length ? null : tiers.reduce((total, tier) => total + (tier.loss || 0), 0),
      unassessed_qty: errors.length ? position.qty : unassessed, breached_qty: sum("breached"),
    };
  }

  // ---- Account valuation. quotes: key -> { price, date, stale, source }; missing values are reported, never zeroed.
  function valuate(state, quotes, now, plans = state.position_plans) {
    const { list: open, errors } = positions(state), rates = ratesOf(state);
    const rows = open.map(position => {
      const quote = quotes.get(position.key) || {};
      const fx = fxRate(position.currency, rates, now);
      const price = positive(quote.price) ? quote.price : null;
      const local = price === null ? null : price * position.qty;
      const usd = local !== null && fx.ok ? local / fx.rate : null;
      const context = stopContext(position, plans[position.key], quote.feed);
      const risk = stopRisk(position, price, plans[position.key], context);
      const gain = price !== null && positive(position.avg_price) ? price - position.avg_price : null;
      const riskUsd = risk.loss !== null && fx.ok ? risk.loss / fx.rate : null;
      return { ...position, price, quote, fx, value_local: local, value_usd: usd, risk, risk_usd: riskUsd, context,
        gain_usd: gain !== null && fx.ok ? gain * position.qty / fx.rate : null, gain_pct: gain === null ? null : gain / position.avg_price * 100 };
    });
    const cash = cashBalances(state).map(item => {
      const fx = fxRate(item.currency, rates, now);
      return { ...item, fx, value_usd: fx.ok ? item.amount / fx.rate : null };
    });
    const missingValue = rows.filter(row => row.value_usd === null).length + cash.filter(item => item.value_usd === null).length + (brokerOn(state) ? state.broker.skipped.length + state.broker.unknown.length : 0);
    // Unconfirmed cash is shown, but it is not a complete total: no automatic record and no order sizing from it.
    const doubtful = brokerOn(state) ? unverified(state.broker) : [];
    const equity = rows.reduce((sum, row) => sum + (row.value_usd || 0), 0);
    const cashUsd = cash.reduce((sum, item) => sum + (item.value_usd || 0), 0);
    const total = equity + cashUsd;
    const riskUsd = rows.reduce((sum, row) => sum + (row.risk_usd || 0), 0);
    const unassessed = rows.filter(row => row.risk.unassessed_qty > 0 || row.risk_usd === null).length;
    const breached = rows.filter(row => row.risk.breached_qty > 0).length;
    const stale = rows.some(row => row.quote.stale || row.fx.stale) || cash.some(item => item.fx.stale);
    rows.sort((a, b) => (b.value_usd ?? -Infinity) - (a.value_usd ?? -Infinity));
    for (const row of rows) row.weight = row.value_usd !== null && total > 0 ? row.value_usd / total * 100 : null;
    return {
      rows, cash, errors, total_usd: total, equity_usd: equity, cash_usd: cashUsd,
      equity_pct: total > 0 ? equity / total * 100 : null, risk_usd: riskUsd,
      risk_pct: total > 0 ? riskUsd / total * 100 : null, after_risk_usd: total - riskUsd,
      complete: missingValue === 0 && !doubtful.length, missing: missingValue, unverified: doubtful, unassessed_positions: unassessed, breached_positions: breached, stale,
    };
  }

  // ---- Performance index. Each recorded valuation (USD, end of day, after that day's moves) links to the previous one:
  // r = (V_d − external flows − excluded income) / V_prev − 1 for events after the previous valuation through day d.
  // A move dated strictly between two valuations has no valuation just before it, so that step is marked estimated.
  function performance(state) {
    const points = [];
    const valuations = state.valuations.slice().sort((a, b) => a.date.localeCompare(b.date));
    const interest = state.transactions.filter(tx => tx.type === "interest");
    const missing = [];
    const neutral = [
      ...state.flows.map(flow => ({ date: flow.date, usd: flow.kind === "deposit" ? flow.amount_usd : -flow.amount_usd })),
      ...state.adjustments.map(item => ({ date: item.date, usd: item.amount_usd })),
      ...(state.settings.include_interest ? [] : interest.map(tx => ({ date: tx.date, usd: tx.currency === "USD" ? tx.amount : tx.amount_usd }))),
    ];
    let index = 100, movedTotal = 0;
    valuations.forEach((valuation, position) => {
      if (position === 0) { points.push({ date: valuation.date, index, usd: 0, estimated: false }); return; }
      const previous = valuations[position - 1];
      const events = neutral.filter(event => event.date > previous.date && event.date <= valuation.date);
      if (events.some(event => !finite(event.usd))) missing.push(valuation.date);
      const moved = events.reduce((sum, event) => sum + (finite(event.usd) ? event.usd : 0), 0);
      movedTotal += moved;
      index *= (valuation.value_usd - moved) / previous.value_usd;
      points.push({ date: valuation.date, index, usd: valuation.value_usd - valuations[0].value_usd - movedTotal, estimated: events.some(event => event.date < valuation.date) || missing.includes(valuation.date) });
    });
    if (points.length < 2) return { points, missing, enough: false };
    let peak = points[0];
    for (const point of points) if (point.index > peak.index) peak = point;
    const after = points.filter(point => point.date >= peak.date);
    let trough = after[0];
    for (const point of after) if (point.index < trough.index) trough = point;
    const last = points.at(-1);
    let low = points[0];
    for (const point of points) if (point.index < low.index) low = point;
    const netFlow = state.flows.filter(flow => flow.date > points[0].date && flow.date <= last.date)
      .reduce((sum, flow) => sum + (flow.kind === "deposit" ? flow.amount_usd : -flow.amount_usd), 0);
    return { points, missing, enough: true, peak, trough, last, low, net_flow_usd: netFlow, peak_usd: Math.max(...points.map(point => point.usd)), drawdown_pct: (last.index / peak.index - 1) * 100,
      recovery_pct: (last.index / trough.index - 1) * 100, estimated: points.some(point => point.estimated) };
  }

  // Where the account stands against the lowest point of its record: now, and if every planned stop is hit.
  function lowPosition(result, riskPct) {
    if (!result.enough) return null;
    const now = result.last.index / result.low.index;
    return { date: result.low.date, now_pct: (now - 1) * 100, after_pct: finite(riskPct) ? (now * (1 - riskPct / 100) - 1) * 100 : null };
  }

  // The performance record as one editable row per date: the valuation and that day's net external move in USD.
  // A day with several moves or a non-USD one keeps them as they are (flow_locked); they are edited in 기록.
  function performanceRows(state) {
    const dates = [...new Set([...state.valuations.map(item => item.date), ...state.flows.map(item => item.date)])].sort();
    return dates.map(date => {
      const valuation = state.valuations.find(item => item.date === date);
      const flows = state.flows.filter(item => item.date === date);
      return { key: date, date, value: valuation?.value_usd ?? null, source: valuation?.source ?? null,
        auto: valuation?.source === "auto" ? valuation.value_usd : valuation?.auto_usd ?? null,
        flow: flows.reduce((sum, item) => sum + (item.kind === "deposit" ? item.amount_usd : -item.amount_usd), 0),
        flow_locked: flows.length > 1 || flows.some(item => item.currency !== "USD") };
    });
  }

  // Applies edited rows ({ key, date, value, flow }); a missing key is a removed row, a null key a new one.
  function applyPerformanceRows(state, rows, makeId) {
    const next = JSON.parse(JSON.stringify(state));
    const original = new Map(performanceRows(state).map(row => [row.key, row]));
    const kept = new Set(rows.map(row => row.key));
    const dropFlows = new Set();
    for (const [key, row] of original) if (!kept.has(key) && !row.flow_locked) dropFlows.add(key);
    next.valuations = [];
    const added = [];
    for (const row of rows) {
      const before = original.get(row.key) ?? null;
      const date = day(row.date, "기록");
      const saved = before ? state.valuations.find(item => item.date === before.key) : null;
      if (finite(row.value)) {
        if (saved && saved.value_usd === row.value && before.date === date) next.valuations.push(saved);
        else {
          const auto = before && before.date === date ? before.auto : null;
          next.valuations.push(auto !== null && auto === row.value
            ? { date, value_usd: row.value, source: "auto", price_basis: saved?.price_basis ?? null }
            : { date, value_usd: row.value, source: "manual", ...(auto !== null ? { auto_usd: auto } : {}) });
        }
      }
      const flow = finite(row.flow) ? row.flow : 0;
      if (before?.flow_locked || (before && before.flow === flow && before.date === date)) continue;
      if (before) dropFlows.add(before.key);
      if (flow !== 0) added.push({ id: makeId(), date, kind: flow > 0 ? "deposit" : "withdrawal", currency: "USD", amount: Math.abs(flow),
        note: state.flows.find(item => item.date === before?.key)?.note ?? "" });
    }
    next.flows = [...next.flows.filter(item => !dropFlows.has(item.date)), ...added];
    return cleanState(next);
  }

  // The record with today's value as it stands now, for display; a value typed for today is kept.
  function withToday(state, valuation, today) {
    if (!valuation.complete || !(valuation.total_usd > 0)) return state;
    if (state.valuations.some(item => item.date === today && item.source === "manual")) return state;
    return { ...state, valuations: [...state.valuations.filter(item => item.date !== today), { date: today, value_usd: valuation.total_usd, source: "auto" }] };
  }

  // Manual past peak and trough: reference values only, not adjusted for external moves.
  function manualReference(extremes, totalUsd) {
    const result = {};
    if (extremes?.peak && positive(totalUsd)) result.drawdown_pct = (totalUsd / extremes.peak.value - 1) * 100;
    if (extremes?.trough && positive(totalUsd)) result.recovery_pct = (totalUsd / extremes.trough.value - 1) * 100;
    return result;
  }

  // One automatic valuation per day, only when every price and exchange rate is available; it replaces that day's
  // earlier automatic value and never a manual one.
  function recordValuation(state, valuation, today, priceBasis) {
    if (!valuation.complete || !(valuation.total_usd > 0)) return null;
    const existing = state.valuations.find(item => item.date === today);
    if (existing?.source === "manual") return null;
    if (existing && Math.abs(existing.value_usd - valuation.total_usd) < 0.005 && existing.price_basis === priceBasis) return null;
    const next = state.valuations.filter(item => item.date !== today);
    next.push({ date: today, value_usd: Math.round(valuation.total_usd * 100) / 100, source: "auto", price_basis: priceBasis });
    next.sort((a, b) => a.date.localeCompare(b.date));
    return next;
  }

  // ---- Order plans. pct = order amount as a share of USD net assets (not a target holding weight).
  function orderQuantity({ mode, pct, qty, nav_usd, fx_rate, limit, lot = 1 }) {
    if (!positive(limit)) return { error: "지정가를 입력하세요." };
    if (!positive(lot) || !Number.isInteger(lot)) return { error: "거래단위를 확인하세요." };
    let quantity;
    if (mode === "qty") {
      if (!finite(qty) || qty <= 0) return { error: "수량을 입력하세요." };
      if (!Number.isInteger(qty / lot)) return { error: "수량이 거래단위(" + lot + "주)의 배수가 아닙니다." };
      quantity = qty;
    } else {
      if (!positive(pct)) return { error: "주문 비중을 입력하세요." };
      if (!positive(nav_usd)) return { error: "USD 순자산을 확인할 수 없습니다." };
      if (!positive(fx_rate)) return { error: "환율을 확인할 수 없습니다." };
      const notional = nav_usd * pct / 100 * fx_rate;
      quantity = Math.floor(notional / limit / lot + 1e-9) * lot;
      if (quantity <= 0) return { error: "비중이 작아 거래단위 1개도 되지 않습니다." };
    }
    const amount = quantity * limit;
    const amountUsd = positive(fx_rate) ? amount / fx_rate : null;
    return { qty: quantity, amount, amount_usd: amountUsd,
      pct: amountUsd !== null && positive(nav_usd) ? amountUsd / nav_usd * 100 : null };
  }

  // Fixed quantity at fixed intervals. Remainder lots go one each to the earliest slices so the total always matches.
  function splitSchedule({ qty, count, lot = 1, start = "09:30", duration = 0 }) {
    if (!Number.isInteger(count) || count < 1 || count > 100) return { error: "분할 횟수는 1~100회입니다." };
    if (!positive(qty) || !Number.isInteger(qty / lot)) return { error: "총 수량이 거래단위의 배수가 아닙니다." };
    const lots = qty / lot;
    if (lots < count) return { error: "총 수량이 분할 횟수보다 적습니다." };
    if (!timePattern.test(start)) return { error: "시작 시각을 확인하세요." };
    if (!finite(duration) || duration < 0) return { error: "분할 시간을 확인하세요." };
    const base = Math.floor(lots / count), extra = lots % count;
    const [hour, minute] = start.split(":").map(Number);
    const startSeconds = (hour * 60 + minute) * 60;
    const step = duration * 60 / count;
    const clock = seconds => {
      const value = Math.round(seconds) % 86400;
      const part = n => String(n).padStart(2, "0");
      const text = part(Math.floor(value / 3600)) + ":" + part(Math.floor(value / 60) % 60);
      return value % 60 ? text + ":" + part(value % 60) : text;
    };
    const slices = Array.from({ length: count }, (_, index) => ({
      index: index + 1, time: clock(startSeconds + step * index), offset_min: step * index / 60,
      qty: (base + (index < extra ? 1 : 0)) * lot,
    }));
    return { slices, interval_min: step / 60, end: clock(startSeconds + duration * 60),
      total: slices.reduce((sum, slice) => sum + slice.qty, 0) };
  }

  // Full-fill projection at the limit price. A buy without a stop for the new shares leaves the added risk unassessed.
  function projection(valuation, { key, side, qty, limit, currency, stop, fx_rate }) {
    const row = valuation.rows.find(item => item.key === key);
    const nav = valuation.complete ? valuation.total_usd : null;
    const currentUsd = row?.value_usd ?? 0;
    const tradeUsd = positive(fx_rate) ? qty * limit / fx_rate : null;
    const result = { weight_before: nav > 0 ? currentUsd / nav * 100 : null, risk_before: valuation.risk_usd,
      risk_complete_before: valuation.unassessed_positions === 0 && valuation.breached_positions === 0 };
    if (tradeUsd === null || !(nav > 0)) return { ...result, weight_after: null, risk_after: null, note: "환율 또는 순자산 미확인" };
    if (side === "sell") {
      if (!row || qty > row.qty + 1e-9) return { ...result, weight_after: null, risk_after: null, note: "보유량보다 많은 매도" };
      const remaining = row.qty - qty;
      const sold = row.price ? qty * row.price / (row.fx.rate || fx_rate) : tradeUsd;
      return { ...result, weight_after: (currentUsd - sold) / nav * 100,
        risk_after: remaining === 0 ? valuation.risk_usd - (row.risk_usd || 0) : null,
        note: remaining === 0 ? "전량 매도" : "매도 후 차수별 스탑 수량 재배정 필요(미산정)" };
    }
    const added = positive(stop) && stop < limit ? (limit - stop) * qty / fx_rate : null;
    return { ...result, weight_after: (currentUsd + tradeUsd) / nav * 100,
      risk_after: added === null ? null : valuation.risk_usd + added, added_risk: added,
      note: added === null ? (positive(stop) ? "스탑이 지정가 이상" : "신규 매수분 스탑 미설정 · 추가 위험 미산정") : "" };
  }

  // ---- CSV import and export.
  function parseCsv(source) {
    const input = String(source).replace(/^\uFEFF/, "");
    const rows = [];
    let row = [], field = "", quoted = false;
    for (let i = 0; i < input.length; i++) {
      const char = input[i];
      if (quoted) {
        if (char === '"' && input[i + 1] === '"') { field += '"'; i++; }
        else if (char === '"') quoted = false;
        else field += char;
      } else if (char === '"') quoted = true;
      else if (char === ",") { row.push(field); field = ""; }
      else if (char === "\n" || char === "\r") {
        if (char === "\r" && input[i + 1] === "\n") i++;
        row.push(field); rows.push(row); row = []; field = "";
      } else field += char;
    }
    if (field || row.length) { row.push(field); rows.push(row); }
    return rows.filter(cells => cells.some(cell => cell.trim()));
  }

  const CSV_COLUMNS = {
    holdings: ["symbol", "name", "currency", "qty", "avg_price", "entry_date", "lot", "asset_id"],
    transactions: ["date", "type", "symbol", "currency", "qty", "price", "fee", "amount", "amount_usd", "to_currency", "to_amount", "asset_id", "note"],
    flows: ["date", "kind", "currency", "amount", "amount_usd", "note"],
    cash: ["currency", "amount"],
  };
  const NUMERIC = new Set(["qty", "avg_price", "lot", "price", "fee", "amount", "amount_usd", "to_amount"]);

  function fingerprint(kind, record) {
    if (kind === "holdings") return keyOf(record);
    if (kind === "cash") return record.currency;
    if (kind === "flows") return [record.date, record.kind, record.currency, record.amount].join("|");
    return [record.date, record.type, record.symbol || "", record.currency, record.qty ?? "", record.price ?? "", record.amount ?? "",
      record.to_currency || "", record.to_amount ?? ""].join("|");
  }

  // Preview of a CSV against the saved state: each row is valid, duplicate (already saved or repeated in the file) or an error.
  function previewImport(state, kind, source, makeId) {
    const columns = CSV_COLUMNS[kind];
    if (!columns) return { error: "가져오기 종류를 확인하세요." };
    const table = parseCsv(source);
    if (!table.length) return { error: "CSV에 행이 없습니다." };
    if (table.length > 2001) return { error: "한 번에 2,000행까지 가져올 수 있습니다." };
    const header = table[0].map(cell => cell.trim().toLowerCase());
    const unknown = header.filter(name => !columns.includes(name));
    if (unknown.length) return { error: "알 수 없는 열: " + unknown.join(", ") };
    const existing = new Set((kind === "cash" ? state.cash : state[kind]).map(item => fingerprint(kind, item)));
    const seen = new Set();
    const rows = table.slice(1).map((cells, index) => {
      const raw = Object.fromEntries(header.map((name, at) => [name, (cells[at] ?? "").trim()]));
      const item = {};
      const errors = [];
      for (const [name, value] of Object.entries(raw)) {
        if (value === "") continue;
        if (NUMERIC.has(name)) {
          const parsed = Number(value.replace(/,/g, ""));
          if (!Number.isFinite(parsed)) errors.push(name + " 숫자 형식");
          item[name] = parsed;
        } else item[name] = name === "currency" || name === "to_currency" ? value.toUpperCase() : value;
      }
      if (kind === "flows" && item.amount < 0) { item.amount = -item.amount; item.kind ||= "withdrawal"; }
      let record = null;
      if (!errors.length) {
        try {
          if (kind === "holdings") record = cleanHolding({ ...item, id: makeId() });
          else if (kind === "transactions") record = cleanTransaction({ ...item, type: String(item.type || "").toLowerCase(), id: makeId() });
          else if (kind === "flows") record = cleanFlow({ ...item, kind: String(item.kind || "").toLowerCase(), id: makeId() });
          else record = { currency: currency(item.currency), amount: num(item.amount, "현금") };
        } catch (error) { errors.push(error.message); }
      }
      const print = record ? fingerprint(kind, record) : null;
      const duplicate = print !== null && (existing.has(print) || seen.has(print));
      if (print !== null) seen.add(print);
      return { line: index + 2, raw, record, errors, duplicate, status: errors.length ? "error" : duplicate ? "duplicate" : "ok" };
    });
    return { kind, rows, counts: { ok: rows.filter(row => row.status === "ok").length,
      duplicate: rows.filter(row => row.status === "duplicate").length, error: rows.filter(row => row.status === "error").length } };
  }

  // Applies only the valid, non-duplicate rows of a preview. Cash rows replace that currency's starting balance.
  function applyImport(state, preview) {
    const next = JSON.parse(JSON.stringify(state));
    const records = preview.rows.filter(row => row.status === "ok").map(row => row.record);
    if (preview.kind === "cash") {
      for (const record of records) next.cash = [...next.cash.filter(item => item.currency !== record.currency), record];
    } else next[preview.kind] = [...next[preview.kind], ...records];
    return cleanState(next);
  }

  function toCsv(state, kind) {
    const columns = CSV_COLUMNS[kind];
    if (!columns) return null;
    const records = kind === "cash" ? state.cash : state[kind];
    const cell = value => {
      if (value === null || value === undefined) return "";
      const result = String(value);
      // Spreadsheet formula characters are prefixed so an exported value is never executed on open.
      const safe = /^[=+\-@\t\r]/.test(result) && !/^-?\d/.test(result) ? "'" + result : result;
      return /[",\n\r]/.test(safe) ? '"' + safe.replace(/"/g, '""') + '"' : safe;
    };
    return [columns.join(","), ...records.map(record => columns.map(name => cell(record[name])).join(","))].join("\n") + "\n";
  }

  return { SCHEMA, STALE_DAYS, CURRENCIES, CSV_COLUMNS, LIMITS, fxRate, emptyState, cleanState, brokerOn, ratesOf, brokerHeld, brokerVanished, applyBroker, positions, cashBalances,
    feedHigh, stopContext, stopCandidate, tierStop, tierQuantity, stopRisk, valuate, performance, lowPosition,
    performanceRows, applyPerformanceRows, withToday,
    manualReference, recordValuation, orderQuantity, splitSchedule, projection, parseCsv, previewImport, applyImport, toCsv, keyOf,
    watchCurrency, matchWatch, watchHeld };
})();
if (typeof module !== "undefined") module.exports = portfolioCore;
