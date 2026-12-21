import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { allShotsRoute, clearInsightsRoute, defaultInsightsRoute, lastShotRoute, readInsightsRoute, shotParent, writeInsightsRoute } from '../src/features/insights/insightsRoute.ts'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

test('history and recent brew rows show nullable dose in grams immediately before yield', () => {
  const preview = read('../review/brewing-insights/preview.tsx')
  const rows = preview.slice(preview.indexOf('const rows ='), preview.indexOf('return <ValueAdjustmentContext'))
  assert.match(rows, /<span role="columnheader">Dose<\/span><span role="columnheader">Yield<\/span>/)
  assert.match(rows, /s\.dose === null \? '—' : <>\{s\.dose\}<small className="unit"> g<\/small>/)
  assert.ok(rows.indexOf('s.dose === null') < rows.indexOf('s.yield === null'))
  assert.match(preview, /\{rows\(history\)\}/)
  assert.match(preview, /\{rows\(\[\.\.\.current\]\.reverse\(\)\.slice\(0, 3\)\)\}/)
})

test('overview charts precede the summary and use open sections instead of cards', () => {
  const preview = read('../review/brewing-insights/preview.tsx')
  const timeChart = read('../review/brewing-insights/TimeCoxcomb.tsx')
  assert.ok(preview.indexOf('className="ins-top-grid"') < preview.indexOf('aria-label="Period summary"'))
  assert.match(preview, /className="ins-top-grid"><section className="ins-chart-section"/)
  assert.match(timeChart, /className="ins-chart-section ins-time-panel"/)
  assert.doesNotMatch(preview, /Your weekly rhythm|Tap a day to see|Brews by day of the week/)
  assert.match(preview, /<h2>By day<\/h2>/)
  assert.match(timeChart, /<h2>By hour<\/h2>/)
})

test('overview charts stay side by side on tablets and stack only at the phone breakpoint', () => {
  const css = read('../review/brewing-insights/preview.css')
  const tablet = css.split('@media(max-width:999px) {')[1].split('@media(max-width:650px) {')[0]
  const phone = css.split('@media(max-width:650px) {')[1]
  assert.match(tablet, /\.ins-top-grid \{ grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/)
  assert.match(tablet, /\.ins-top-grid>\.ins-chart-section>header \{ flex-wrap:wrap/)
  assert.match(phone, /\.ins-top-grid \{ grid-template-columns:1fr/)
})

test('weekday chart fills the chart row and aligns counts with the current-period bar', () => {
  const css = read('../review/brewing-insights/preview.css')
  const preview = read('../review/brewing-insights/preview.tsx')
  assert.match(css, /\.ins-bar-pair \{[^}]*height:200px/)
  assert.match(css.split('@media(max-width:650px) {')[1], /\.ins-bar-pair \{ height:160px/)
  assert.match(preview, /className="ins-week-value"><span>\{summary.weekdays\[i\]\}<\/span>/)
  assert.match(css, /\.ins-week-value>span \{ grid-column:2/)
})

test('production sections share a named back action and only Home displays machine status', () => {
  for (const page of ['settings/SettingsScreen', 'profiles/ProfilesPanel', 'insights/InsightsScreen']) {
    const source = read(`../src/features/${page}.tsx`)
    assert.match(source, /<PageHeader [^>]*?title=/)
    assert.doesNotMatch(source, /machineStatus|<StatusPill\b/)
    assert.match(source, /<SidebarNavItem [^>]*active=/)
    assert.doesNotMatch(source, /<SidebarBrand /)
  }
  const header = read('../src/components/Navigation/PageHeader.tsx')
  assert.match(header, /onClick=\{onBack\}/)
  assert.match(header, /backLabel = t\('shell.nav.home'\)/)
  assert.match(read('../src/components/Sidebar/SidebarNavigation.tsx'), /aria-current=\{active \? 'page' : undefined\}/)
  assert.doesNotMatch(header, /StatusPill|page-header__status/)
  assert.doesNotMatch(read('../src/App.tsx'), /<StatusPill\b/)
  const home = read('../src/app/AppShell.tsx')
  assert.match(home, /<StatusPill\b/)
  assert.doesNotMatch(home, /<PageHeader /)
})

test('Last shot returns straight Home and All shots resets only history parameters', () => {
  const url = new URL('http://localhost/?gateway=local&insSearch=tea&insPrevious=1&profileId=old')
  const shortcut = lastShotRoute('shot/42')
  writeInsightsRoute(url, shortcut)
  assert.deepEqual(readInsightsRoute(url.searchParams), shortcut)
  assert.equal(shotParent(shortcut), null)
  writeInsightsRoute(url, allShotsRoute)
  assert.deepEqual(readInsightsRoute(url.searchParams), allShotsRoute)
  assert.equal(url.searchParams.get('insDays'), '0')
  assert.equal(url.searchParams.get('insDrink'), 'all')
  for (const key of ['shotFrom', 'shotId', 'profileId', 'insSearch', 'insPrevious']) assert.equal(url.searchParams.has(key), false)
  clearInsightsRoute(url)
  assert.equal(url.search, '?gateway=local&page=insights')
})

test('opening saved shots preserves the originating section, filter and search', () => {
  const filtered = { ...defaultInsightsRoute, section: 'history' as const, search: 'V2', previous: true, filter: { kind: 'weekday' as const, value: '4' } }
  for (const parent of [defaultInsightsRoute, filtered, allShotsRoute]) {
    const url = writeInsightsRoute(new URL('http://localhost/'), { ...parent, shotId: 'a' })
    assert.deepEqual(shotParent(readInsightsRoute(url.searchParams)), parent)
  }
  const legacy = readInsightsRoute(new URLSearchParams('page=previous-pull&shotId=abc'))
  assert.equal(shotParent(legacy)?.section, 'history')
})

test('standalone detail omits the history rail without changing the legacy browser default', () => {
  const screen = read('../src/features/history/PreviousShotScreen.tsx')
  const css = read('../src/styles/index.css')
  assert.match(screen, /layout = 'browser'/)
  assert.match(screen, /layout === 'browser' && <aside className="history-browser-rail"/)
  assert.match(css, /\.history-browser-screen--detail \{ --history-column-gap:0px; grid-template-columns:minmax\(0,1fr\); \}/)
})

test('Insights details use standalone layout and close back to the list, preserving list state', () => {
  const preview = read('../review/brewing-insights/preview.tsx')
  assert.match(preview, /<PreviousShotScreen layout="detail"/)
  assert.match(preview, /onDismiss=\{\(\) => \{ setSelected\(null\); setPage\('history'\) \}\}/)
  assert.match(preview, /if \(page === 'history'\) savedScroll.current = scroll.current\?\.scrollTop/)
  assert.match(preview, /if \(!selected && scroll.current\) scroll.current.scrollTop = savedScroll.current/)
})
