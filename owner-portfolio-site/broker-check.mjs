// Meritz account and orders on the private portfolio Site, against a fictional Meritz gateway (no real call, no real
// account). Run from check.mjs: access, parsing and paging, token reuse, the dry-run default, caps, single-use preview,
// repeat and race protection, warnings, unknown outcomes, and that no key, token or account number leaves the Worker.
import assert from "node:assert/strict";

const KEY = "fake-app-key-000000000000000000000000";
const SECRET = "fake-app-secret-111111111111111111111";

export function meritzFake() {
  const fake = { calls: [], tokens: 0, orders: [], token: "tok-A", killNext: false, orderReply: null, down: false };
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  fake.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const headers = init.headers || {};
    fake.calls.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), method: init.method, headers, body: init.body });
    if (fake.down) throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    if (url.pathname === "/oauth2/token") {
      const form = new URLSearchParams(init.body);
      if (form.get("client_id") !== KEY || form.get("client_secret") !== SECRET) return reply({ rsp_cd: "EGW00103", rsp_msg: "유효하지 않은 client_id입니다." }, 403);
      fake.tokens += 1;
      return reply({ access_token: fake.token, token_type: "Bearer", expires_in: 43200 });
    }
    if (headers.authorization !== "Bearer " + fake.token) return reply({ rsp_cd: "EGW00123", rsp_msg: "기간이 만료된 token 입니다." }, 500);
    if (fake.killNext) { fake.killNext = false; fake.token = "tok-B"; return reply({ rsp_cd: "EGW00123", rsp_msg: "기간이 만료된 token 입니다." }, 500); }
    switch (url.pathname) {
      case "/accounts/v1/me/overseas/holdings":
        return url.searchParams.get("tr_cont") === "1"
          ? (url.searchParams.get("tr_cont_key") === "NEXT  KEY  "
            ? reply({ rsp_cd: "0000", data: [{ iscd: "BBB.N", ovrs_stck_symb_iscd: "BBB", isnm: "가상 둘", ovrs_exch_vndr_idno: "0321", crcd: "USD", rmnd_dqty: "5",
              seln_able_dqty: "5", avrg_unpr: "20.5", psnt_prc: "22", frcr_vltn_amt: "110", vltn_prls_camt: "7.5", vltn_ert: "7.32" }] })
            : reply({ rsp_cd: "7936", rsp_msg: "연속키 오류" }, 500))
          : reply({ rsp_cd: "5762", tr_cont: "1", tr_cont_key: "NEXT  KEY  ", data: [{ iscd: "AAA.O", ovrs_stck_symb_iscd: "AAA", isnm: "가상 하나",
            ovrs_exch_vndr_idno: "0537", crcd: "USD", rmnd_dqty: "10", seln_able_dqty: "8", avrg_unpr: "80", psnt_prc: "100", frcr_vltn_amt: "1,000",
            vltn_prls_camt: "200", vltn_ert: "25.00" }] });
      case "/accounts/v1/me/overseas/currencies":
        return reply({ rsp_cd: "0000", data: [{ crcd: "USD", frcr_amt: "1234.56", estm_frcr_amt: "1200", ovrs_stck_vltn_amt: "1110", vltn_exrt: "1400", excl_wncr_vltn_amt: "3282384" }] });
      case "/trading/v1/overseas/orders/estimate":
        return reply({ rsp_cd: "0000", data: [{ crcd: "USD", oder_crnc_oder_able_camt: "1150.25", pcur_oder_able_camt: "1610350", exrt: "1400" }] });
      case "/accounts/v1/me/holdings":
        return reply({ rsp_cd: "0760", rsp_msg: "권한이 없습니다.", rsp_sub_msg: "계좌 관리점 확인" }, 500);
      case "/accounts/v1/me/deposit":
        return reply({ rsp_cd: "0000", data: { tfam: "500000", d2_aft_tfam: "450000", oder_able_cash_amt: "440000", drng_able_amt: "400000" } });
      case "/trading/v1/overseas/orders/today":
        return reply({ rsp_cd: "0000", data: fake.orders.filter(order => order.market === "us").map(order => ({ oder_no: order.no, ovrs_stck_symb_iscd: order.body.ovrs_stck_symb_iscd,
          iscd_name: "가상", seln_byov_clcd: order.side === "sell" ? "1" : "2", odqt: order.body.odqt, ovrs_stck_oder_prc: order.body.ovrs_stck_oder_prc,
          cntg_qty: "0", ncnt_qty: order.body.odqt, oder_exec_ymdh: "20261220103000" })) });
      case "/trading/v1/orders/history":
        assert.match(url.searchParams.get("oder_date"), /^\d{8}$/);
        return reply({ rsp_cd: "5820", rsp_msg: "조회 결과가 없습니다.", data: [] });
      default:
        if (/^\/trading\/v1\/(overseas\/)?orders\/(buy|sell)$/.test(url.pathname) && init.method === "POST") {
          const body = JSON.parse(init.body);
          if (fake.orderReply) { const custom = fake.orderReply(body); if (custom) return custom; }
          const no = String(1000 + fake.orders.length);
          fake.orders.push({ no, body, market: url.pathname.includes("overseas") ? "us" : "kr", side: url.pathname.endsWith("sell") ? "sell" : "buy" });
          return reply({ rsp_cd: "0001", rsp_msg: "주문이 완료되었습니다.", data: { oder_no: no, warn_cls_code: "0", warn_msg: "" } });
        }
        return reply({ rsp_cd: "9999", rsp_msg: "unknown path" }, 500);
    }
  };
  return fake;
}

export async function brokerChecks({ site, env, call, expect, siteDb }) {
  const logs = [];
  const original = { error: console.error, log: console.log, warn: console.warn };
  const realFetch = globalThis.fetch;
  for (const name of ["error", "warn"]) console[name] = (...args) => { logs.push(args.map(String).join(" ")); };
  try {
    const post = (path, body, headers = {}) => call("owner", path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
    const order = { market: "us", side: "buy", symbol: "AAA", exchange: "0537", qty: 3, price: "101.25" };

    // Not configured: status says so, nothing is called, orders refused.
    const blank = await (await call("owner", "/api/broker/status")).json();
    assert.deepEqual([blank.configured, blank.mode], [false, "dry_run"]);
    assert.equal((await post("/api/broker/orders/preview", order)).status, 503);

    const fake = meritzFake();
    globalThis.fetch = fake.fetch;
    Object.assign(env, { MERITZ_READ_ENABLED: "true", MERITZ_APP_KEY: KEY, MERITZ_APP_SECRET: SECRET });

    // Access: only the owner; another account 404, signed out 401, for every broker route.
    for (const [label, path, options, ok] of [
      ["메리츠 잔고 GET /api/meritz", "/api/meritz", {}, 200], ["메리츠 주문 상태", "/api/broker/status", {}, 200], ["메리츠 주문 목록", "/api/broker/orders", {}, 200],
      ["메리츠 주문 미리보기", "/api/broker/orders/preview", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(order) }, 200],
      ["메리츠 주문 전송", "/api/broker/orders/send", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: "x", confirm: true }) }, 404],
    ]) {
      await expect("owner", label, path, options, ok);
      await expect("other", label, path, options, 404);
      await expect("signedOut", label, path, options, 401);
    }
    assert.equal(fake.calls.filter(entry => /orders\/(buy|sell)$/.test(entry.path)).length, 0, "access checks never send an order");

    // The shared read (meritz.mjs) with the derived device header: both holdings pages, cash, orderable.
    const account = await (await call("owner", "/api/meritz")).json();
    assert.equal(account.status, "ok");
    assert.deepEqual(account.holdings.map(row => [row.symbol, row.qty, row.average, row.market]), [["AAA", 10, 80, "0537"], ["BBB", 5, 20.5, "0321"]]);
    assert.deepEqual([account.currencies[0].cash, account.buying_power[0].amount], [1234.56, 1150.25]);
    // Today's orders: a 5820 with no rows is empty, not an error.
    const firstOrders = await (await call("owner", "/api/broker/orders")).json();
    assert.deepEqual([firstOrders.sections.domestic_today.ok, firstOrders.sections.domestic_today.rows.length], [true, 0]);
    // Every gateway call: Bearer token, one fixed 12-hex mac_address, a User-Agent, never an account number.
    const apiCalls = fake.calls.filter(entry => entry.path !== "/oauth2/token");
    const macs = new Set(apiCalls.map(entry => entry.headers.mac_address));
    assert.equal(macs.size, 1);
    assert.match([...macs][0], /^02[0-9A-F]{10}$/);
    assert.ok(fake.calls.every(entry => entry.headers["User-Agent"] && !/acno|asno|acnt_pwd/.test(JSON.stringify(entry))));
    assert.equal(fake.tokens, 1, "reads and orders share one reused token");

    // A token rejected by the gateway is renewed once and the read succeeds.
    fake.killNext = true;
    const renewed = await (await call("owner", "/api/broker/orders")).json();
    assert.equal(renewed.sections.overseas_today.ok, true);
    assert.equal(fake.tokens, 2);

    // Dry run is the default: preview, confirm, recorded as a dry run, nothing sent.
    const preview = await (await post("/api/broker/orders/preview", order)).json();
    assert.deepEqual([preview.mode, preview.order.status, preview.order.amount, preview.order.exchange_name], ["dry_run", "preview", 303.75, "나스닥"]);
    const dry = await (await post("/api/broker/orders/send", { id: preview.order.id, confirm: true })).json();
    assert.equal(dry.order.status, "dry_run");
    assert.equal(fake.calls.filter(entry => /orders\/(buy|sell)$/.test(entry.path)).length, 0, "dry run sends nothing");
    assert.equal((await post("/api/broker/orders/send", { id: preview.order.id, confirm: true })).status, 409, "a preview is single use");
    assert.equal((await post("/api/broker/orders/send", { id: (await (await post("/api/broker/orders/preview", order)).json()).order.id })).status, 400,
      "send needs confirm: true");

    // Input and caps, checked on the server.
    for (const [bad, why] of [
      [{ ...order, price: null }, "market orders are not accepted"], [{ ...order, price: "0" }, "zero price"], [{ ...order, qty: 1.5 }, "fractional qty"],
      [{ ...order, qty: 0 }, "zero qty"], [{ ...order, exchange: "9999" }, "unknown exchange"], [{ ...order, price: "1.23456" }, "five decimals"],
      [{ ...order, qty: 1001, price: "1" }, "quantity cap"], [{ ...order, qty: 50, price: "101" }, "USD amount cap 5,000"],
      [{ ...order, market: "kr", symbol: "12345", price: "70000" }, "KR code"], [{ ...order, market: "kr", symbol: "005930", price: "70000.5" }, "KR integer price"],
      [{ ...order, market: "kr", symbol: "005930", qty: 100, price: "70000" }, "KRW amount cap"], [{ ...order, side: "short" }, "side"],
      [{ ...order, symbol: "<b>" }, "symbol"],
    ]) assert.equal((await post("/api/broker/orders/preview", bad)).status, 400, why);
    assert.equal((await post("/api/broker/orders/preview", order, { Origin: "https://elsewhere.example.invalid" })).status, 403, "cross-site");
    assert.equal((await call("owner", "/api/broker/orders/preview", { method: "POST", headers: { "Content-Type": "text/plain" }, body: JSON.stringify(order) })).status, 415);

    // Mode change between preview and send is refused.
    const beforeLive = await (await post("/api/broker/orders/preview", order)).json();
    env.MERITZ_ORDER_MODE = "live";
    assert.equal((await post("/api/broker/orders/send", { id: beforeLive.order.id, confirm: true })).status, 409);

    // Live: accepted with the gateway order number; body as the spec says (limit, no account fields).
    const live = await (await post("/api/broker/orders/preview", order)).json();
    assert.equal(live.mode, "live");
    const sent = await (await post("/api/broker/orders/send", { id: live.order.id, confirm: true })).json();
    assert.deepEqual([sent.order.status, sent.order.order_no], ["accepted", "1000"]);
    assert.deepEqual(fake.orders[0].body, { ovrs_stck_symb_iscd: "AAA", ovrs_exch_vndr_idno: "0537", oder_cls_code: "01", oder_cond_cls_code: "0",
      odqt: "3", ovrs_stck_oder_prc: "101.25" });
    // The same order again within two minutes is refused; a different quantity goes through.
    const again = await (await post("/api/broker/orders/preview", order)).json();
    assert.equal((await post("/api/broker/orders/send", { id: again.order.id, confirm: true })).status, 409);
    const other = await (await post("/api/broker/orders/preview", { ...order, qty: 4 })).json();
    assert.equal((await (await post("/api/broker/orders/send", { id: other.order.id, confirm: true })).json()).order.status, "accepted");
    // Two confirmations racing for two previews of one order: exactly one is sent.
    const raceA = await (await post("/api/broker/orders/preview", { ...order, qty: 5 })).json();
    const raceB = await (await post("/api/broker/orders/preview", { ...order, qty: 5 })).json();
    const raced = await Promise.all([raceA, raceB].map(item => post("/api/broker/orders/send", { id: item.order.id, confirm: true })));
    assert.deepEqual(raced.map(response => response.status).sort(), [200, 409]);
    assert.equal(fake.orders.filter(entry => entry.body.odqt === "5").length, 1);
    // An expired preview is refused.
    const stale = await (await post("/api/broker/orders/preview", { ...order, qty: 6 })).json();
    siteDb.prepare("UPDATE broker_orders SET expires_at = ? WHERE id = ?").run(Date.now() - 1, stale.order.id);
    assert.equal((await post("/api/broker/orders/send", { id: stale.order.id, confirm: true })).status, 409);

    // Korean limit order body.
    const kr = await (await post("/api/broker/orders/preview", { market: "kr", side: "sell", symbol: "A005930", qty: 2, price: "70000" })).json();
    assert.equal((await (await post("/api/broker/orders/send", { id: kr.order.id, confirm: true })).json()).order.status, "accepted");
    assert.deepEqual(fake.orders.at(-1).body, { iscd: "A005930", oder_unpr: "70000", odqt: "2", oder_cls_code: "01", oder_cond_cls_code: "0",
      orgl_oder_no: "0", whol_rctf_cncl_yn: "N", warn_cnfr_yn: "N", exch_kind_code: "01" });

    // A warning with rsp_cd 0001 is not an accepted order; after the owner acknowledges, the new preview sends warn_cnfr_yn Y.
    fake.orderReply = body => body.ovrs_stck_symb_iscd === "PTP" && body.warn_cnfr_yn !== "Y"
      ? new Response(JSON.stringify({ rsp_cd: "0001", rsp_msg: "주문이 완료되었습니다.", data: { oder_no: "0", warn_cls_code: "3", warn_msg: "PTP 과세 확인" } }), { status: 200 })
      : null;
    const ptp = await (await post("/api/broker/orders/preview", { ...order, symbol: "PTP" })).json();
    const warned = await (await post("/api/broker/orders/send", { id: ptp.order.id, confirm: true })).json();
    assert.deepEqual([warned.order.status, warned.resend, warned.order.order_no], ["warning", true, null]);
    const ack = await (await post("/api/broker/orders/preview", { ...order, symbol: "PTP", warn_ack: true })).json();
    assert.equal((await (await post("/api/broker/orders/send", { id: ack.order.id, confirm: true })).json()).order.status, "accepted");
    assert.equal(fake.orders.at(-1).body.warn_cnfr_yn, "Y");
    fake.orderReply = null;

    // No response: outcome unknown, and the same order is blocked until checked.
    const lost = await (await post("/api/broker/orders/preview", { ...order, qty: 7 })).json();
    fake.down = true;
    const unknown = await (await post("/api/broker/orders/send", { id: lost.order.id, confirm: true })).json();
    fake.down = false;
    assert.equal(unknown.order.status, "unknown");
    assert.match(unknown.order.result_message, /오늘 주문 목록/);
    const retry = await (await post("/api/broker/orders/preview", { ...order, qty: 7 })).json();
    const blocked = await post("/api/broker/orders/send", { id: retry.order.id, confirm: true });
    assert.equal(blocked.status, 409);
    assert.match((await blocked.json()).error, /접수 여부를 아직 모릅니다/);

    // Daily cap.
    env.MERITZ_MAX_DAILY_ORDERS = "1";
    const capped = await (await post("/api/broker/orders/preview", { ...order, qty: 9 })).json();
    assert.equal((await post("/api/broker/orders/send", { id: capped.order.id, confirm: true })).status, 429);
    delete env.MERITZ_MAX_DAILY_ORDERS;

    // Today's orders from the gateway and this Site's log.
    const orders = await (await call("owner", "/api/broker/orders")).json();
    assert.ok(orders.sections.overseas_today.rows.some(row => row.order_no === "1000" && row.symbol === "AAA"));
    assert.ok(orders.log.some(row => row.status === "unknown") && orders.log.some(row => row.status === "dry_run"));

    // Wrong key: a clear auth error per section.
    const wrong = await (await site.fetch(new Request("https://portfolio.example.invalid/api/broker/orders",
      { headers: { "oai-authenticated-user-email": "owner@example.invalid" } }), { ...env, MERITZ_APP_KEY: "other-key" })).json();
    assert.equal(wrong.sections.overseas_today.kind, "auth");

    // Nothing the page or the logs receive carries the key, secret or token.
    const everything = JSON.stringify([account, firstOrders, renewed, preview, dry, live, sent, warned, unknown, orders, wrong]) + logs.join("\n")
      + await (await call("owner", "/app.js")).text();
    for (const secret of [KEY, SECRET, "tok-A", "tok-B"]) assert.ok(!everything.includes(secret), secret + " leaked");
    const stored = JSON.stringify(siteDb.prepare("SELECT * FROM broker_orders").all());
    for (const secret of [KEY, SECRET, "tok-A", "tok-B"]) assert.ok(!stored.includes(secret), secret + " stored");
    console.log("Meritz account and order checks passed (" + fake.orders.length + " fictional orders accepted by the fake gateway).");
  } finally {
    Object.assign(console, original);
    globalThis.fetch = realFetch;
    for (const name of ["MERITZ_ORDER_MODE", "MERITZ_READ_ENABLED", "MERITZ_APP_KEY", "MERITZ_APP_SECRET"]) delete env[name];
  }
}

// The page: balances, prefilled sell from a holding, preview, dry-run confirm, result and log. 1440 and 390 px.
export async function brokerBrowser({ browser, origin, env, setAccount }) {
  const fake = meritzFake();
  const realFetch = globalThis.fetch;
  globalThis.fetch = fake.fetch;
  Object.assign(env, { MERITZ_READ_ENABLED: "true", MERITZ_APP_KEY: KEY, MERITZ_APP_SECRET: SECRET });
  delete env.MERITZ_ORDER_MODE;
  try {
  for (const width of [1440, 390]) {
    setAccount("owner");
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    const page = await context.newPage();
    const failures = [];
    page.on("pageerror", error => failures.push(error.message));
    await page.goto(origin + "/?view=broker");
    await page.getByRole("heading", { name: "메리츠 주문" }).waitFor();
    await page.getByText("연습 모드 · 주문이 나가지 않음").waitFor();
    await page.getByRole("table", { name: "메리츠 보유 종목" }).getByText("BBB").waitFor();
    await page.getByText(/달러 주문가능액\(일반 기준\) 1,150.25 USD/).waitFor();
    await page.getByRole("button", { name: "AAA 매도 준비" }).click();
    assert.equal(await page.getByLabel("심볼").inputValue(), "AAA");
    assert.equal(await page.getByLabel("수량(주)").inputValue(), "10");
    await page.getByRole("button", { name: "미리보기", exact: true }).click();
    await page.getByText("확인: 미국 나스닥 · AAA · 매도 10주 × 지정가 100.00 USD = 1,000.00 USD").waitFor();
    if (process.env.RADAR_SHOTS) await page.screenshot({ path: process.env.RADAR_SHOTS + "/site-broker-" + width + ".png", fullPage: true });
    await page.getByRole("button", { name: "연습 전송(보내지 않음)" }).click();
    await page.getByText(/^연습\(전송 안 함\) · 미국 나스닥 · AAA · 매도 10주/).waitFor();
    await page.getByRole("table", { name: "이 화면에서 보낸 기록" }).getByText("연습", { exact: true }).first().waitFor();
    assert.equal(fake.calls.filter(entry => /orders\/(buy|sell)$/.test(entry.path)).length, 0);
    // A market order (no price) is refused with a message.
    await page.getByLabel("지정가").fill("");
    await page.getByRole("button", { name: "미리보기", exact: true }).click();
    await page.getByText("지정가를 입력하세요. 시장가 주문은 받지 않습니다.").waitFor();
    assert.doesNotMatch(await page.content(), new RegExp(KEY + "|" + SECRET + "|tok-A"));
    setAccount("other");
    assert.deepEqual(await page.evaluate(async () => [(await fetch("/api/meritz")).status,
      (await fetch("/api/broker/orders/preview", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status]), [404, 404]);
    assert.deepEqual(failures, []);
    await context.close();
  }
  } finally {
    globalThis.fetch = realFetch;
    for (const name of ["MERITZ_READ_ENABLED", "MERITZ_APP_KEY", "MERITZ_APP_SECRET"]) delete env[name];
  }
}
