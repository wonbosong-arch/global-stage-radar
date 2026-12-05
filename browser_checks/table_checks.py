"""Real DOM contracts for the shared ticker table and chart controls."""
import re
from playwright.sync_api import expect


def settle_native_ui(page):
    # The status icon can disappear before a full sidebar rerun replaces stale
    # widgets. Interact only after the script and its streamed DOM have settled.
    page.wait_for_function('''()=>
      document.querySelector('[data-testid=stApp]')?.getAttribute('data-test-script-state')==='notRunning'
      && !document.querySelector('[data-stale=true]')
    ''', timeout=60000)


def wait_chart(page, chart_key, symbol=None):
    page.wait_for_function('''({key,symbol})=>{
      const g=document.querySelector(`.st-key-${key} .js-plotly-plot`);
      return g?._fullLayout && g.layout?.meta?.asset_symbol &&
        (!symbol || g.layout.meta.asset_symbol===symbol);
    }''', arg={'key':chart_key, 'symbol':symbol}, timeout=30000)


def check_chart_controls(card):
    day = card.get_by_role('button', name='일', exact=True)
    week = card.get_by_role('button', name='주', exact=True)
    scale = card.get_by_role('switch', name='로그', exact=True)
    expect(day).to_be_visible()
    expect(week).to_be_visible()
    expect(scale).to_be_visible()
    assert day.bounding_box()['x'] < week.bounding_box()['x'] < scale.bounding_box()['x']
    boxes = [control.bounding_box() for control in (day, week, scale)]
    assert max(box['y'] for box in boxes) - min(box['y'] for box in boxes) <= 1
    assert max(box['height'] for box in boxes) - min(box['height'] for box in boxes) <= 1
    picker = card.locator('[class*="_chart_period_picker"].stHorizontalBlock').bounding_box()
    assert abs(picker['width'] - boxes[2]['width']) <= 1
    assert abs(picker['height'] - boxes[2]['height']) <= 1
    for button, outside in ((day, 'Left'), (week, 'Right')):
        assert button.evaluate("""(button, outside) => {
            const style = getComputedStyle(button);
            return ['Top', 'Bottom', outside].every(side => parseFloat(style['border' + side + 'Width']) >= 1);
        }""", outside)
    centers = [control.evaluate("""button => {
        const range = document.createRange();
        range.selectNodeContents(button.querySelector('p') || button);
        const text = range.getBoundingClientRect();
        return text.top + text.height / 2;
    }""") for control in (day, week, scale)]
    assert max(centers) - min(centers) <= 1, centers
    assert card.locator('.radar-chart-heading').evaluate('e=>getComputedStyle(e).alignItems') == 'baseline'

def check_name_tooltip(page, panel):
    tooltip = page.locator('.radar-table-tooltip')
    names = panel.locator('.radar-table-name')
    ticker_cells = panel.locator('[class*="st-key-asset_name_"]')
    expect(panel.locator('[title], [data-testid="stTooltipHoverTarget"]')).to_have_count(0)
    def hover_clipped(label, full_text):
        label.hover()
        expect(tooltip).to_have_count(1)
        expect(tooltip).to_have_text(full_text)
        assert tooltip.evaluate("""tooltip => {
            const tip = tooltip.getBoundingClientRect();
            return [...document.querySelectorAll('[class*="_compact_list"].stVerticalBlock')].every(panel => {
                const table = panel.getBoundingClientRect();
                return tip.left >= table.right || tip.right <= table.left
                    || tip.top >= table.bottom || tip.bottom <= table.top;
            });
        }""")

    # A saved label can overflow without a separate server-rendered full label.
    # Choose a button whose rendered text actually fits for the no-tooltip check.
    tickers = ticker_cells.filter(has_not=page.locator('.radar-table-full-label')).locator('button:visible')
    fitting_index = tickers.evaluate_all("""buttons => buttons.findIndex(button => {
        const label = button.querySelector('p') || button;
        return label.clientWidth > 0 && label.scrollWidth <= label.clientWidth;
    })""")
    if fitting_index >= 0:
        tickers.nth(fitting_index).hover()
        expect(tooltip).to_have_count(0)
    elif tickers.count():
        hover_clipped(tickers.first, tickers.first.inner_text())
        page.mouse.move(0, 0)
        expect(tooltip).to_have_count(0)

    if names.count():
        # Use the actual saved-name element with a deterministic clipped width.
        name = names.first
        full_text = name.inner_text()
        name.evaluate("node => { node.style.maxWidth = '23px'; }")
        hover_clipped(name, full_text)
        page.mouse.move(0, 0)
        expect(tooltip).to_have_count(0)
        hover_clipped(name, full_text)
        panel.evaluate('node => { node.scrollLeft = 24; }')
        expect(tooltip).to_have_count(0)
        # Moving the pointer away and back after scrolling should show it again.
        panel.evaluate('node => { node.scrollLeft = 0; }')
        page.mouse.move(0, 0)
        hover_clipped(name, full_text)
        name.evaluate("node => { node.style.removeProperty('max-width'); }")
        page.mouse.move(0, 0)
        expect(tooltip).to_have_count(0)

    clipped_tickers = ticker_cells.filter(has=page.locator('.radar-table-full-label'))
    if clipped_tickers.count() >= 2:
        labels = clipped_tickers.locator('button')
        full_names = clipped_tickers.locator('.radar-table-full-label')
        hover_clipped(labels.nth(0), full_names.nth(0).text_content())
        hover_clipped(labels.nth(1), full_names.nth(1).text_content())
        if panel.evaluate('node => node.scrollHeight > node.clientHeight'):
            panel.evaluate('node => { node.scrollTop += 34; }')
            expect(tooltip).to_have_count(0)
            panel.evaluate('node => { node.scrollTop = 0; }')
            page.mouse.move(0, 0)
            hover_clipped(labels.nth(0), full_names.nth(0).text_content())
        # A keyboard-driven rerun invalidates the name at the current pointer.
        page.keyboard.press('Escape')
        expect(tooltip).to_have_count(0)


def check_ticker_table(page, state_key, chart_key, output, *, check_star=False):
    # A sidebar rerun can resize the table between successive box measurements.
    settle_native_ui(page)
    panel = page.locator(f'.st-key-{state_key}_compact_list')
    stock = state_key == 'stocks_selected_symbol'
    stage2 = state_key == 'candidate_quick_chart_symbol'
    sectors = state_key == 'sectors_selected_symbol'
    markets = state_key.startswith('markets_commodities_')
    ticker_title = '이름' if markets else '업종 / 티커' if sectors else '티커' if stock or stage2 else '자산 / 티커'
    ticker_selector = 'button[kind]:not([class*="_table_star_"] button)'
    ticker_pick = f'{ticker_selector}:visible'
    header = page.locator(f'.st-key-{state_key}_table_header')
    rows = panel.locator('[class*="_table_row_"].stHorizontalBlock')
    expect(rows.first).to_be_attached(timeout=30000)
    page.wait_for_function('key=>document.querySelector(`.st-key-${key}_compact_list`)?.dataset.radarTableReady==="true"', arg=state_key)
    panel.scroll_into_view_if_needed()
    panel.evaluate('e=>{e.scrollTop=0;e.scrollLeft=0;}')
    page.wait_for_timeout(150)
    names = header.locator('button[kind]:visible').all_text_contents()
    if stock or stage2 or sectors or markets:
        assert '1년 수익률' in names and '13주 수익률' not in names, names
    if stock:
        # Verify the initial viewport and exact second-screen column order.
        assert [name.split(' ↓')[0] for name in names[:6]] == [
            '☆', '티커', '26주 수익률', 'Stage', '시가총액($B)', '1년 수익률',
        ], names
        fifth_column = header.locator(':scope > div').nth(4).bounding_box()
        viewport_right = panel.evaluate('e=>e.getBoundingClientRect().left + e.clientWidth')
        assert abs(viewport_right - fifth_column['x']) < 3
        expect(panel.locator('.radar-table-name')).to_have_count(0)
    elif stage2:
        assert names[:5] == ['☆', '티커', '신규', 'Stage', '26주 수익률 ↓'], names
        assert set(panel.locator('.radar-table-new').all_text_contents()) <= {'N', '—'}
        expect(panel.locator('.radar-table-name')).to_have_count(0)
        expect(panel.locator('.radar-table-ticker-context')).to_have_count(0)
        first_cell = rows.first.locator(':scope > :first-child')
        expect(first_cell.get_by_role('button', name=re.compile(r'관심 (등록|해제)'))).to_have_count(1)
    elif sectors:
        assert names[:5] == ['☆', '업종 / 티커', '신규', '26주 수익률 ↓', 'Stage'], names
        assert panel.evaluate("""table => {
            const box = table.getBoundingClientRect();
            return [...table.querySelectorAll('.radar-table-new')].every(cell => cell.getBoundingClientRect().right <= box.right);
        }""")
        expect(panel.locator('.radar-table-name')).to_have_count(0)
    elif markets:
        assert names[:6] == ['☆', '이름', '신규', '26주 수익률', 'Stage', '1년 수익률'], names
        expect(panel.locator('.radar-table-name')).to_have_count(0)
        expect(rows.first.locator(':scope > :first-child').get_by_role(
            'button', name=re.compile(r'관심 (등록|해제)'))).to_have_count(1)
    else:
        assert names[:2] == ['자산 / 티커', '26주 수익률'], names
        assert '관심' in names and not any('30주' in name for name in names)
        assert rows.first.locator('.radar-table-name').inner_text().strip()
    labels = rows.evaluate_all("(es,s)=>es.map(e=>e.querySelector(s).textContent.trim().split(' · ').at(-1))", ticker_selector)
    assert all(re.search(r'[가-힣]', label) if markets else re.fullmatch(r'[A-Za-z0-9._/-]+', label)
               for label in labels), labels
    sizes = rows.evaluate_all('es=>es.map(e=>e.getBoundingClientRect().height)')
    low, high = (30, 34) if stock or stage2 or sectors or markets else (44, 48)
    assert all(low <= height <= high for height in sizes), sizes[:3]
    if stock:
        # The header star and first row must align even though their rows differ in height.
        offsets = panel.evaluate("""table => Array.from(table.querySelectorAll(
            '[class$="__favorite"] button, [class*="_table_star_"] button'
        )).filter(button => button.offsetWidth).slice(0, 3).map(button => {
            const row = button.closest('.stHorizontalBlock').getBoundingClientRect();
            const label = button.querySelector('p').getBoundingClientRect();
            return Math.abs(row.top + row.height / 2 - label.top - label.height / 2);
        })""")
        assert len(offsets) >= 2 and max(offsets) <= 1, offsets
    # Chromium 158 serializes flex-start as flow-start in computed styles.
    ticker = rows.first.locator(ticker_pick)
    justify = ticker.evaluate('e=>getComputedStyle(e).justifyContent')
    assert justify in ('flex-start', 'flow-start'), justify
    assert ticker.locator('p').evaluate('e=>getComputedStyle(e).textAlign') == 'left'
    assert ticker.evaluate('''e=>{
      const p=e.querySelector('p'),range=document.createRange();range.selectNodeContents(p);
      return Math.abs(range.getBoundingClientRect().left-e.getBoundingClientRect().left-10)<2;
    }'''), 'Ticker glyphs must align with the left cell padding'
    assert header.locator('button[kind]:visible p').evaluate_all('es=>es.every(e=>e.scrollWidth<=e.clientWidth+1)')
    assert panel.locator('.radar-table-number').evaluate_all('es=>es.every(e=>getComputedStyle(e).textAlign==="right")')
    alignment = page.evaluate('''key=>{
      const p=document.querySelector(`.st-key-${key}_compact_list`);
      const h=p.querySelector('[class*="_table_header"].stHorizontalBlock');
      const r=p.querySelector('[class*="_table_row_"].stHorizontalBlock');
      return [...h.children].every((c,i)=>Math.abs(c.getBoundingClientRect().x-r.children[i].getBoundingClientRect().x)<1);
    }''', state_key)
    assert alignment
    outer = page.locator('[data-testid=stMain]').evaluate('e=>e.scrollTop')
    dimensions = panel.evaluate('e=>({w:e.clientWidth,sw:e.scrollWidth,h:e.clientHeight,sh:e.scrollHeight})')
    assert dimensions['sw'] > dimensions['w'], dimensions
    ticker_header = header.get_by_role('button', name=ticker_title, exact=True)
    ticker_x = ticker.bounding_box()['x']
    ticker_header_x = ticker_header.bounding_box()['x']
    panel.evaluate('e=>{e.scrollLeft=160;e.scrollTop=Math.min(68,e.scrollHeight-e.clientHeight);}')
    page.wait_for_timeout(200)
    assert panel.evaluate('e=>e.scrollLeft') > 0
    p = panel.bounding_box()
    h = header.bounding_box()
    first_header = header.locator('button[kind]:visible').first.bounding_box()
    assert abs(h['y'] - (p['y']+1)) < 2, (p,h)
    assert abs(first_header['x'] - (p['x']+1)) < 2, (p,first_header)
    assert abs(ticker.bounding_box()['x'] - ticker_x) < 1
    assert abs(ticker_header.bounding_box()['x'] - ticker_header_x) < 1
    assert abs(page.locator('[data-testid=stMain]').evaluate('e=>e.scrollTop')-outer) < 3
    panel.evaluate('e=>{e.scrollTop=0;e.scrollLeft=0;}')
    chart = page.locator(f'.st-key-{chart_key} .js-plotly-plot')
    wait_chart(page, chart_key)
    selected = chart.evaluate('e=>e.layout.meta.asset_symbol')
    check_chart_controls(page.locator(f'.st-key-{chart_key}_asset_card'))
    settle_native_ui(page)
    header.get_by_role('button', name=ticker_title, exact=True).click()
    expect(header.get_by_role('button', name=f'{ticker_title} ↑', exact=True)).to_be_visible(timeout=60000)
    settle_native_ui(page)
    page.wait_for_function('''([key,selector])=>{
      const a=[...document.querySelectorAll(`.st-key-${key}_compact_list [class*="_table_row_"].stHorizontalBlock`)]
        .map(r=>r.querySelector(selector).textContent.trim().split(' · ').at(-1));
      return a.join('|')===[...a].sort().join('|');
    }''', arg=[state_key, ticker_selector])
    wait_chart(page, chart_key, selected)
    header.get_by_role('button', name=f'{ticker_title} ↑', exact=True).click()
    expect(header.get_by_role('button', name=f'{ticker_title} ↓', exact=True)).to_be_visible(timeout=60000)
    settle_native_ui(page)
    page.wait_for_function('''([key,selector])=>{
      const a=[...document.querySelectorAll(`.st-key-${key}_compact_list [class*="_table_row_"].stHorizontalBlock`)]
        .map(r=>r.querySelector(selector).textContent.trim().split(' · ').at(-1));
      return a.join('|')===[...a].sort().reverse().join('|');
    }''', arg=[state_key, ticker_selector])
    header.get_by_role('button', name='26주 수익률', exact=True).click()
    expect(header.get_by_role('button', name='26주 수익률 ↓', exact=True)).to_be_visible(timeout=60000)
    settle_native_ui(page)
    if check_star:
        row = rows.filter(has=page.locator('button[kind="secondary"]')).first
        target = row.locator(ticker_pick).inner_text().strip().split(' · ')[-1]
        if target == selected:
            row = rows.nth(1)
        star = row.locator('[class*="_table_star_"] button[kind]:visible')
        previous = star.get_attribute('kind')
        star.click()
        expect(star).to_have_attribute('kind', 'secondary' if previous == 'primary' else 'primary', timeout=30000)
        wait_chart(page, chart_key, selected)
        star.click()
        expect(star).to_have_attribute('kind', previous, timeout=30000)
        wait_chart(page, chart_key, selected)
    # Non-button cells select the same row, independently from its star.
    row = rows.nth(min(1, len(labels)-1))
    pick = row.locator(ticker_pick)
    if markets:
        target = pick.evaluate("(e, prefix) => e.closest('[class*=\"_selected_symbol_pick_\"]')"
                               ".className.split(' ').find(c => c.startsWith(prefix)).slice(prefix.length)",
                               f'st-key-{state_key}_pick_')
    else:
        target = pick.inner_text().strip().split(' · ')[-1]
    row.locator('.radar-table-number').first.click()
    page.wait_for_function('''({key,target})=>document.querySelector(`.st-key-${key} .js-plotly-plot`)?.layout?.meta?.asset_symbol===target''',
                           arg={'key':chart_key, 'target':target})
    assert abs(page.locator('[data-testid=stMain]').evaluate('e=>e.scrollTop')-outer) < 3
    panel.scroll_into_view_if_needed()
    page.screenshot(path=str(output/f'{state_key}-ticker-table.png'))
    panel.evaluate('node => { node.scrollTop = 0; node.scrollLeft = 0; }')
    check_name_tooltip(page, panel)
    return {'columns':names, 'rows':len(labels), 'row_height':sizes[0],
            'horizontal_scroll':True, 'sticky_header_and_ticker':True,
            'sort_preserves_chart':True, 'row_click':True, 'independent_star':check_star}
