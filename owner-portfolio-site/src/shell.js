// Page shell for the private portfolio Site: the small set of builders portfolio.js expects, the three-view menu,
// the address bar state (?view=, ?id=) and the header search over the GSR watchlist and holdings.
(() => {
  const main = document.getElementById("main");
  const nav = document.getElementById("navigation");
  const params = new URLSearchParams(location.search);
  const views = { portfolio: { chosen: null }, orders: { chosen: null }, records: { chosen: null } };
  // An address kept from before the order screens were joined still opens the orders.
  const viewOf = name => name === "meritz" ? "orders" : Object.hasOwn(views, name ?? "") ? name : "portfolio";
  let active = viewOf(params.get("view"));
  const phone = matchMedia("(max-width:760px)");
  views[active].chosen = params.get("id");

  function el(tag, text, props) {
    const node = document.createElement(tag);
    if (text !== null && text !== undefined) node.textContent = text;
    for (const [key, value] of Object.entries(props ?? {})) {
      if (key === "class") node.className = value; else node.setAttribute(key, value);
    }
    return node;
  }
  const div = name => el("div", null, { class: name });
  function button(label, handler, attrs) {
    const control = el("button", label, { type: "button", ...attrs });
    control.addEventListener("click", handler);
    return control;
  }
  function select(label, current, options, onChange, showLabel = true) {
    const wrapper = el("label", showLabel ? label : null);
    const input = el("select", null, { "aria-label": label });
    for (const [value, caption] of options) {
      const option = el("option", caption, { value });
      option.selected = value === current;
      input.append(option);
    }
    input.addEventListener("change", () => onChange(input.value));
    wrapper.append(input);
    return wrapper;
  }
  function check(label, checked, onChange) {
    const wrapper = el("label", label);
    const input = el("input", null, { type: "checkbox" });
    input.checked = checked;
    input.addEventListener("change", () => onChange(input.checked));
    wrapper.append(input);
    return wrapper;
  }
  const notice = message => el("p", message, { class: "notice" });
  const number = value => typeof value === "number" && Number.isFinite(value)
    ? new Intl.NumberFormat("ko", { maximumFractionDigits: 3 }).format(value) : "—";

  function render() {
    for (const item of nav.querySelectorAll("button")) {
      if (item.dataset.view === active) item.setAttribute("aria-current", "page"); else item.removeAttribute("aria-current");
    }
    document.body.dataset.view = active;
    // Every change redraws the view; the box or button in use (data-k) gets the cursor back where it was.
    const used = document.activeElement, key = main.contains(used) ? used.dataset.k : null, plan = main.querySelector(".plan")?.scrollTop ?? 0;
    const range = key && used.tagName === "INPUT" && used.type === "text" ? [used.selectionStart, used.selectionEnd] : null;
    main.replaceChildren(window.ownerPortfolio.views[active]());
    const panel = main.querySelector(".plan");
    if (panel && plan) panel.scrollTop = plan;
    const again = key ? [...main.querySelectorAll("[data-k]")].find(node => node.dataset.k === key) : null;
    if (again) { again.focus({ preventScroll: true }); if (range && again.type === "text") again.setSelectionRange(...range); }
  }
  function openView(view, changes = {}) {
    active = view;
    Object.assign(views[view], changes);
    const url = new URL(location.href);
    url.search = "";
    url.searchParams.set("view", active);
    if (views[active].chosen) url.searchParams.set("id", views[active].chosen);
    history.pushState({}, "", url);
    render();
    window.scrollTo(0, 0);
  }
  nav.addEventListener("click", event => {
    const view = event.target.closest("button")?.dataset.view;
    if (view) openView(view);
  });
  window.addEventListener("popstate", () => {
    const url = new URL(location.href);
    active = viewOf(url.searchParams.get("view"));
    views[active].chosen = url.searchParams.get("id");
    render();
  });

  // Header search: picks a watchlist entry or holding and opens its order plan.
  const form = document.getElementById("global-search");
  const input = document.getElementById("search");
  const list = document.getElementById("search-results");
  let matches = [];
  function show() {
    const query = input.value.trim().toLocaleLowerCase();
    matches = query ? window.ownerPortfolio.searchRows().filter(row => row.symbol.toLocaleLowerCase().includes(query)
      || (row.name || "").toLocaleLowerCase().includes(query)).slice(0, 8) : [];
    list.replaceChildren(...matches.map((row, index) => {
      const option = el("div", null, { role: "option", id: "search-option-" + index, class: "search-preview-option" });
      option.append(el("b", row.symbol), el("span", row.name || ""), el("small", row.currency || ""));
      option.addEventListener("mousedown", event => event.preventDefault());
      option.addEventListener("click", () => pick(row));
      return option;
    }));
    list.hidden = !matches.length;
  }
  function pick(row) {
    list.hidden = true;
    input.value = "";
    input.blur();
    window.ownerPortfolio.choose(row);
  }
  input.addEventListener("input", show);
  form.addEventListener("submit", event => { event.preventDefault(); if (matches[0]) pick(matches[0]); });
  document.addEventListener("pointerdown", event => { if (!form.contains(event.target)) list.hidden = true; });

  window.ownerPortfolio.connect({ el, div, button, select, check, notice, number, render, openView, views, active: () => active, narrow: () => phone.matches });
  phone.addEventListener("change", render);
  render();
})();
