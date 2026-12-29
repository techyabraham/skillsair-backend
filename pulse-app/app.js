// SkillsAir Pulse: the owner's live numbers. Same origin as the API (kiwi.skillsair.com).
const API = '/api'
const POLL_MS = 20_000
const STORE = 'pulse.auth'
const COLORS = { enrolment: '#339900', applicant: '#FFD600', account: '#F97316', renewal: '#D50000' }
const SOURCE_LABELS = {
  apply: 'Offer page', quiz: 'Career quiz', curriculum_request: 'Curriculum request',
  contact: 'Contact form', employer: 'Employer enquiry', other: 'Other', direct: 'Signed up directly',
}
const STAGE_COLORS = { details: '#FFD600', account: '#F97316', paid: '#339900' }

const $ = (sel, root = document) => root.querySelector(sel)
const state = { period: 'today', date: null, day: null, dayLoadedAt: 0, source: 'all', summary: null, lastEnrolmentId: null, lastFetch: 0, timer: null }

/* ---------------------------------------------------------------- auth */

function readAuth() {
  try { return JSON.parse(localStorage.getItem(STORE) || 'null') } catch { return null }
}
function writeAuth(auth) {
  try { auth ? localStorage.setItem(STORE, JSON.stringify(auth)) : localStorage.removeItem(STORE) } catch { /* private mode */ }
}

async function refreshTokens() {
  const auth = readAuth()
  if (!auth?.refreshToken) return false
  const res = await fetch(`${API}/auth/refresh`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refreshToken: auth.refreshToken }),
  })
  if (!res.ok) return false
  const body = await res.json()
  writeAuth({ ...auth, authToken: body.data.authToken, refreshToken: body.data.refreshToken })
  return true
}

/** Calls the API with the saved token; refreshes once on 401; signs out if that fails. */
async function api(path, options = {}, retry = true) {
  const auth = readAuth()
  const res = await fetch(`${API}${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth.authToken}` } : {}), ...(options.headers || {}) },
  })
  if (res.status === 401 && retry && (await refreshTokens())) return api(path, options, false)
  if (res.status === 401 || res.status === 403) { signOut(res.status === 403 ? 'This account is not an admin account.' : 'Please sign in again.'); throw new Error('signed out') }
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(body?.error?.message || `Request failed (${res.status})`)
  return body.data
}

async function signIn(event) {
  event.preventDefault()
  const form = event.currentTarget
  const error = $('#signin-error')
  const button = $('button', form)
  error.textContent = ''
  button.disabled = true
  try {
    const res = await fetch(`${API}/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: form.email.value.trim(), password: form.password.value }),
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(body?.error?.message || 'Sign in failed. Check your connection and try again.')
    if (body.data.user.role !== 'admin') throw new Error('Pulse is for SkillsAir admin accounts only.')
    writeAuth({ authToken: body.data.authToken, refreshToken: body.data.refreshToken, name: body.data.user.firstName })
    form.reset()
    showApp()
  } catch (err) {
    error.textContent = err.message
  } finally {
    button.disabled = false
  }
}

function signOut(message) {
  writeAuth(null)
  clearTimeout(state.timer)
  state.summary = null
  state.lastEnrolmentId = null
  trace.data = null
  $('#app').hidden = true
  $('#signin').hidden = false
  $('#signin-error').textContent = message || ''
}

/* ---------------------------------------------------------------- numbers */

const naira = (n) => `₦${Math.round(n).toLocaleString('en-NG')}`
const plural = (n, one, many) => `${n.toLocaleString('en-NG')} ${n === 1 ? one : many}`

/* One day (Yesterday or a picked date). Dates are Lagos days, YYYY-MM-DD. */
const lagosToday = () => new Date(Date.now() + 3600e3).toISOString().slice(0, 10)
const addDays = (key, n) => new Date(Date.parse(`${key}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10)
const dayName = (key, opts) => new Date(`${key}T12:00:00Z`).toLocaleDateString('en-GB', { timeZone: 'UTC', ...opts })
const shortDay = (key) => dayName(key, { weekday: 'short', day: 'numeric', month: 'short' })
function longDay(key) {
  const sameYear = key.slice(0, 4) === lagosToday().slice(0, 4)
  return dayName(key, { weekday: 'long', day: 'numeric', month: 'long', ...(sameYear ? {} : { year: 'numeric' }) })
}
/** The date row's label: "Monday 28 December", or "Mon 28 December" on narrow phones. */
function barDay(key) {
  if (!window.matchMedia('(max-width: 400px)').matches) return longDay(key)
  const sameYear = key.slice(0, 4) === lagosToday().slice(0, 4)
  return dayName(key, { weekday: 'short', day: 'numeric', month: sameYear ? 'long' : 'short', ...(sameYear ? {} : { year: 'numeric' }) })
}
/** "yesterday" or "on Sun 28 Dec", to finish a sentence. */
const onDay = (key) => (key === addDays(lagosToday(), -1) ? 'yesterday' : `on ${shortDay(key)}`)
const dayView = () => state.period === 'day'
const dayReady = () => dayView() && state.day?.date === state.date

function compareDay(counts) {
  const diff = counts.day - counts.previousDay
  if (diff === 0) return 'Level with the day before'
  const cls = diff > 0 ? 'up' : 'down'
  return `<span class="${cls}">${Math.abs(diff).toLocaleString('en-NG')} ${diff > 0 ? 'more' : 'fewer'} than the day before</span>`
}

function compareLine(counts) {
  if (state.period === 'total') return 'Since SkillsAir began'
  const [now, then, when] = state.period === 'today'
    ? [counts.today, counts.yesterdaySoFar, 'this time yesterday']
    : [counts.month, counts.previousMonthSoFar, 'this point last month']
  const diff = now - then
  if (diff === 0) return `Level with ${when}`
  const cls = diff > 0 ? 'up' : 'down'
  const text = diff > 0 ? `${diff.toLocaleString('en-NG')} more than ${when}` : `${Math.abs(diff).toLocaleString('en-NG')} fewer than ${when}`
  return `<span class="${cls}">${text}</span>`
}

function render() {
  renderDaybar()
  if (dayView()) return renderDay()
  const s = state.summary
  if (!s) return
  for (const metric of document.querySelectorAll('.metric')) {
    metric.classList.remove('loading')
    const counts = s.counts[metric.dataset.kind]
    $('[data-value]', metric).textContent = counts[state.period].toLocaleString('en-NG')
    $('[data-compare]', metric).innerHTML = compareLine(counts)
    const max = Math.max(1, ...counts.daily)
    $('[data-spark]', metric).innerHTML = counts.daily
      .map((n, i) => `<i style="height:${Math.max(4, Math.round((n / max) * 100))}%" title="${s.days[i]}: ${n}"></i>`)
      .join('')
  }
  const money = state.period === 'today' ? s.revenue.today : s.revenue.month
  $('#revenue').innerHTML = state.period === 'total'
    ? ''
    : `<strong>${naira(money)}</strong> from enrolments and renewals ${state.period === 'today' ? 'today' : 'this month'}`
  $('#feed-title').textContent = 'Latest'
  renderFunnel()
  renderFeed(s.recent)
}

/** The numbers, money, funnel and events for the chosen day. */
function renderDay() {
  const d = dayReady() ? state.day : null
  for (const metric of document.querySelectorAll('.metric')) {
    metric.classList.toggle('loading', !d)
    if (!d) continue
    const counts = d.counts[metric.dataset.kind]
    $('[data-value]', metric).textContent = counts.day.toLocaleString('en-NG')
    $('[data-compare]', metric).innerHTML = compareDay(counts)
    const max = Math.max(1, ...counts.daily)
    $('[data-spark]', metric).innerHTML = counts.daily
      .map((n, i) => `<i style="height:${Math.max(4, Math.round((n / max) * 100))}%" title="${d.days[i]}: ${n}"></i>`)
      .join('')
  }
  $('#feed-title').textContent = state.date === addDays(lagosToday(), -1) ? 'Yesterday' : longDay(state.date)
  if (!d) return
  $('#revenue').innerHTML = `<strong>${naira(d.revenue)}</strong> from enrolments and renewals ${onDay(d.date)}`
  renderFunnel()
  renderFeed(d.events, { clock: true, more: d.moreEvents })
}

/** "Pick a date" on the other tabs; "‹ Sunday, 28 December ›" on one day. */
function renderDaybar() {
  const today = lagosToday()
  const input = $('#day-input')
  input.max = today
  const on = dayView()
  $('#daybar').classList.toggle('on', on)
  $('#day-prev').hidden = !on
  $('#day-next').hidden = !on
  $('#day-label').textContent = on ? barDay(state.date) : 'Pick a date'
  if (on) {
    input.value = state.date
    $('#day-prev').disabled = state.date <= '2020-01-01'
  }
  const yesterday = addDays(today, -1)
  for (const t of document.querySelectorAll('.period button')) {
    const p = t.dataset.period
    t.setAttribute('aria-selected', String(on ? p === 'yesterday' && state.date === yesterday : p === state.period))
  }
}

/** Shows one day: today goes back to the Today tab; any other day loads its numbers. */
function showDay(key) {
  const today = lagosToday()
  if (!key || key > today) return
  if (key === today) { state.period = 'today'; state.date = null; render(); return }
  state.period = 'day'
  state.date = key
  render()
  void loadDay(true)
}

async function loadDay(force = false) {
  if (!dayView()) return
  const date = state.date
  if (!force && state.day?.date === date && Date.now() - state.dayLoadedAt < 60_000) return
  try {
    const day = await api(`/pulse/day?date=${date}`)
    if (state.date !== date) return // moved on while it loaded
    state.day = day
    state.dayLoadedAt = Date.now()
    render()
  } catch (err) {
    if (err.message === 'signed out' || state.date !== date) return
    $('#feed').innerHTML = `<li class="empty">${escapeHtml(err.message)}</li>`
  }
}

const pct = (n, of) => (of ? Math.round((n / of) * 100) : 0)

function renderFunnel() {
  const rows = (dayView() ? (dayReady() ? state.day.funnel : []) : state.summary?.funnel?.[state.period]) ?? []
  const when = dayView() ? onDay(state.date) : { today: 'today', month: 'this month', total: 'since SkillsAir began' }[state.period]
  const everyone = rows.reduce((a, r) => a + r.details + r.account + r.paid, 0)
  $('#funnel-lede').textContent = `${plural(everyone, 'person', 'people')} came in ${when}. This is where each of them is now.`

  // Source picker: the sources seen in this period, keeping the current choice if it's gone.
  const select = $('#source-filter')
  const options = ['all', ...rows.map((r) => r.source)]
  if (state.source !== 'all' && !options.includes(state.source)) options.push(state.source)
  select.innerHTML = options.map((s) => `<option value="${s}">${s === 'all' ? 'Anywhere' : SOURCE_LABELS[s] || s}</option>`).join('')
  select.value = state.source

  const pick = state.source === 'all' ? rows : rows.filter((r) => r.source === state.source)
  const sum = pick.reduce((a, r) => ({ details: a.details + r.details, account: a.account + r.account, paid: a.paid + r.paid }), { details: 0, account: 0, paid: 0 })
  const total = sum.details + sum.account + sum.paid
  const sawOffer = state.source === 'all' || state.source === 'apply' || state.source === 'quiz'
  const stages = [
    ['details', state.source === 'direct' ? 'Gave details, went back' : sawOffer ? 'Saw the offer, went back' : 'Gave details, went back'],
    ['account', 'Created an account, stopped at payment'],
    ['paid', 'Paid'],
  ]
  $('#stages').innerHTML = total
    ? stages.map(([key, label]) => `<li>
        <span class="label">${label}</span>
        <span class="num">${sum[key].toLocaleString('en-NG')}<small>${pct(sum[key], total)}%</small></span>
        <span class="track"><span class="fill" style="width:${pct(sum[key], total)}%;background:${STAGE_COLORS[key]}"></span></span>
      </li>`).join('')
    : `<li class="empty">Nobody came in from here ${when}.</li>`

  $('#sources').innerHTML = rows.length
    ? [...rows].sort((a, b) => (b.details + b.account + b.paid) - (a.details + a.account + a.paid)).map((r) => {
        const n = r.details + r.account + r.paid
        const seg = (k) => `<i style="width:${(r[k] / n) * 100}%;background:${STAGE_COLORS[k]}"></i>`
        return `<li><button type="button" data-source="${r.source}" aria-pressed="${state.source === r.source}">
          <span class="name">${SOURCE_LABELS[r.source] || r.source}</span>
          <span class="total">${n.toLocaleString('en-NG')}</span>
          <span class="split" aria-hidden="true">${seg('details')}${seg('account')}${seg('paid')}</span>
          <span class="nums">${r.details.toLocaleString('en-NG')} went back · ${r.account.toLocaleString('en-NG')} stopped at payment · ${r.paid.toLocaleString('en-NG')} paid</span>
        </button></li>`
      }).join('')
    : `<li class="empty">Nobody yet ${when}.</li>`
}

function ago(iso) {
  const secs = Math.max(0, (Date.now() - Date.parse(iso)) / 1000)
  if (secs < 60) return 'just now'
  if (secs < 3600) return `${Math.floor(secs / 60)} min ago`
  if (secs < 86400) return `${Math.floor(secs / 3600)} h ago`
  return new Date(iso).toLocaleDateString('en-NG', { day: 'numeric', month: 'short' })
}

const escapeHtml = (text) => String(text ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

function describe(item) {
  const who = escapeHtml(item.firstName || 'Someone')
  const detail = [item.courseTitle, item.amount ? naira(item.amount) : ''].filter(Boolean).map(escapeHtml).join(', ')
  if (item.kind === 'enrolment') return [`${who} enrolled`, detail]
  if (item.kind === 'renewal') return [`${who} renewed`, detail]
  if (item.kind === 'account') return [`${who} created an account`, '']
  const from = SOURCE_LABELS[item.source] || ''
  const verb = { apply: 'applied', quiz: 'took the career quiz', curriculum_request: 'asked for a curriculum', contact: 'sent a message', employer: 'made an employer enquiry' }[item.source] || 'gave their details'
  return [`${who} ${verb}`, [from, item.courseTitle].filter(Boolean).map(escapeHtml).join(', ')]
}

const clockTime = (iso) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Lagos' })

function renderFeed(items, { clock = false, more = false } = {}) {
  const list = $('#feed')
  if (!items.length) {
    list.innerHTML = clock
      ? '<li class="empty">Nothing happened on this day.</li>'
      : '<li class="empty">Nothing yet. New applicants, accounts, enrolments and renewals appear here as they happen.</li>'
    return
  }
  const shown = clock ? items : items.slice(0, 20)
  list.innerHTML = shown.map((item) => {
    const [title, detail] = describe(item)
    return `<li><span class="k" style="background:${COLORS[item.kind]}"></span>
      <span class="what">${title}${detail ? `<small>${detail}</small>` : ''}</span>
      <time datetime="${item.at}">${clock ? clockTime(item.at) : ago(item.at)}</time></li>`
  }).join('') + (more ? '<li class="empty">Showing the latest 100 for this day.</li>' : '')
}

/* ---------------------------------------------------------------- live updates */

function setStatus(kind, message) {
  const el = $('#status')
  el.classList.toggle('live', kind === 'live')
  el.classList.toggle('stale', kind === 'stale')
  $('#status-text').textContent = kind === 'live' ? 'Live' : kind === 'stale' ? 'Offline, retrying' : 'Connecting'
  // A server message (for example a database update that hasn't run) is worth showing in full.
  const notice = $('#server-notice')
  const show = kind === 'stale' && message && !/fetch|network|Request failed \(5/i.test(message)
  notice.hidden = !show
  if (show) notice.textContent = message
}

const ALERT_KINDS = ['enrolment', 'renewal']

function celebrate(fresh) {
  for (const kind of new Set(fresh.map((r) => r.kind))) {
    const metric = $(`.metric[data-kind="${kind}"]`)
    if (!metric) continue
    metric.classList.remove('hit')
    void metric.offsetWidth // restart the animation
    metric.classList.add('hit')
  }
  if (navigator.vibrate) navigator.vibrate([60, 40, 60])
  const latest = fresh[0]
  const [title, detail] = describe(latest)
  const icon = latest.kind === 'renewal' ? '🔁' : '🎉'
  const more = fresh.length > 1 ? ` and ${plural(fresh.length - 1, 'other', 'others')}` : ''
  toast(`<strong>${icon} ${title}${more}</strong>${detail}`)
}

let toastTimer
function toast(html) {
  const el = $('#toast')
  el.innerHTML = html
  el.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { el.hidden = true }, 6000)
}

async function poll() {
  clearTimeout(state.timer)
  if (!readAuth()) return
  try {
    const summary = await api('/pulse/summary')
    const alerts = summary.recent.filter((r) => ALERT_KINDS.includes(r.kind))
    const newest = alerts.reduce((m, r) => Math.max(m, r.id), 0)
    if (state.lastEnrolmentId !== null) {
      const fresh = alerts.filter((r) => r.id > state.lastEnrolmentId)
      if (fresh.length) celebrate(fresh)
    }
    state.lastEnrolmentId = Math.max(state.lastEnrolmentId ?? 0, newest)
    state.summary = summary
    state.lastFetch = Date.now()
    setStatus('live')
    render()
    void loadDay()
    void loadTrace()
    await syncAlertsUi(summary.push?.publicKey)
    if (!state.alertsHealed) { state.alertsHealed = true; void healAlerts() }
  } catch (err) {
    if (err.message === 'signed out') return
    setStatus('stale', err.message)
  }
  if (document.visibilityState === 'visible') state.timer = setTimeout(poll, POLL_MS)
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && readAuth()) { state.alertsHealed = false; poll() }
  else clearTimeout(state.timer)
})
window.addEventListener('online', () => readAuth() && poll())
setInterval(() => state.summary && renderFeed(state.summary.recent), 60_000)

/* ---------------------------------------------------------------- push alerts */

const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent)
const isStandalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true
let registration = null
let publicKey = null

function base64ToBytes(base64) {
  const padded = (base64 + '='.repeat((4 - (base64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/')
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0))
}

const bytesToBase64Url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window

async function currentSubscription() {
  return registration ? registration.pushManager.getSubscription() : null
}

/** Tells the server about this phone (safe to repeat: it updates the same row). */
async function registerWithServer(sub) {
  const json = sub.toJSON()
  await api('/pulse/push/subscribe', { method: 'POST', body: JSON.stringify({ endpoint: json.endpoint, keys: json.keys, label: navigator.userAgent.slice(0, 100) }) })
}

/** A registration this phone can actually receive on: made with the server's current keys. */
async function freshSubscription() {
  let sub = await currentSubscription()
  const key = sub?.options?.applicationServerKey
  if (sub && key && bytesToBase64Url(key) !== publicKey.replace(/=+$/, '')) {
    await sub.unsubscribe().catch(() => {}) // made with old keys: pushes to it fail
    sub = null
  }
  return sub || registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64ToBytes(publicKey) })
}

/**
 * Runs each time Pulse opens. If notifications are allowed, make sure this phone is registered
 * with the server's current keys and that the server has it, re-registering when Android dropped
 * it, the keys changed or the server removed it after a failed push.
 */
async function healAlerts() {
  if (!supported() || !registration || !publicKey || Notification.permission !== 'granted') return checkAlerts()
  try {
    const sub = await freshSubscription()
    await registerWithServer(sub)
  } catch (err) {
    if (err.message === 'signed out') return
  }
  await syncAlertsUi()
  await checkAlerts()
}

async function syncAlertsUi(key) {
  publicKey = key || publicKey
  const on = $('#alerts-on'), off = $('#alerts-off'), test = $('#alerts-test'), text = $('#alerts-text')
  const hideAll = () => { on.hidden = true; off.hidden = true; test.hidden = true }
  if (isIos && !isStandalone) {
    text.textContent = 'On iPhone, alerts work once Pulse is on your Home Screen. Tap Install Pulse to see how.'
    return hideAll()
  }
  if (!supported()) {
    text.textContent = 'This browser can’t receive alerts. Use Chrome on Android.'
    return hideAll()
  }
  if (!publicKey) {
    text.textContent = 'Alerts aren’t set up on the server yet. Numbers still update live while Pulse is open.'
    return hideAll()
  }
  if (Notification.permission === 'denied') {
    text.textContent = 'Notifications are blocked for Pulse. On Android: long-press the Pulse icon → App info → Notifications → allow. Then come back.'
    return hideAll()
  }
  const existing = Notification.permission === 'granted' && (await currentSubscription())
  on.hidden = Boolean(existing)
  off.hidden = !existing
  test.hidden = !existing
  text.textContent = existing
    ? 'Alerts are on. This phone gets a notification for every paid enrolment and renewal, even when Pulse is closed.'
    : 'Get a notification on this phone for every paid enrolment and renewal, even when Pulse is closed.'
}

/** The alert check: each thing that has to be right for a notification to reach this phone. */
async function checkAlerts() {
  const list = $('#alert-check')
  if (!readAuth()) return
  let health
  try {
    const sub = await currentSubscription().catch(() => null)
    health = await api('/pulse/health', { method: 'POST', body: JSON.stringify(sub ? { endpoint: sub.endpoint } : {}) })
  } catch (err) {
    if (err.message !== 'signed out') list.innerHTML = `<li class="bad">Couldn’t run the alert check: ${escapeHtml(err.message)}</li>`
    return
  }
  const permission = supported() ? Notification.permission : 'unsupported'
  const items = [
    [health.keys, 'Server alert keys are set', 'Server alert keys are missing. In Coolify, set PULSE_VAPID_PUBLIC_KEY, PULSE_VAPID_PRIVATE_KEY and PULSE_VAPID_SUBJECT on the API service, then redeploy.'],
    [health.database.ready, 'Database is up to date', `Database update hasn’t run (${health.database.missing.join(', ')}). In Coolify, redeploy the migration runner, then run npm run migrate in its Terminal.`],
    [permission === 'granted', 'Notifications are allowed on this phone', permission === 'denied' ? 'Notifications are blocked. Long-press the Pulse icon → App info → Notifications → allow.' : 'Notifications aren’t turned on yet. Tap Turn on alerts.'],
    [Boolean(health.thisDevice?.registered), 'This phone is registered for alerts', 'This phone isn’t registered. Tap Turn on alerts (or Turn off, then on again).'],
  ]
  if (health.thisDevice?.lastError) items.push([false, '', `Last alert to this phone failed (${ago(health.thisDevice.lastErrorAt)}): ${health.thisDevice.lastError}`])
  list.innerHTML = items.map(([ok, good, bad]) => `<li class="${ok ? 'ok' : 'bad'}">${escapeHtml(ok ? good : bad)}</li>`).join('')
  const sent = health.thisDevice?.lastSentAt
  $('#alert-last').textContent = sent ? `Last alert delivered to this phone: ${ago(sent)}.` : ''
}

async function alertsOn() {
  const button = $('#alerts-on')
  button.disabled = true
  try {
    const permission = await Notification.requestPermission()
    if (permission !== 'granted') { await syncAlertsUi(); await checkAlerts(); return }
    await registerWithServer(await freshSubscription())
    toast('<strong>Alerts turned on</strong>You’ll get a notification for every paid enrolment and renewal.')
  } catch (err) {
    if (err.message !== 'signed out') toast(`<strong>Alerts didn’t turn on</strong>${escapeHtml(err.message)}`)
  } finally {
    button.disabled = false
    await syncAlertsUi()
    await checkAlerts()
  }
}

async function alertsOff() {
  const sub = await currentSubscription()
  if (sub) {
    await api('/pulse/push/unsubscribe', { method: 'POST', body: JSON.stringify({ endpoint: sub.endpoint }) }).catch(() => {})
    await sub.unsubscribe()
  }
  toast('<strong>Alerts turned off</strong>This phone won’t get notifications.')
  await syncAlertsUi()
  await checkAlerts()
}

async function alertsTest() {
  try {
    await healAlerts() // make sure the server has this phone first
    const result = await api('/pulse/push/test', { method: 'POST', body: '{}' })
    if (result.sent) toast('<strong>Test alert sent</strong>It should arrive in a few seconds. If it doesn’t, check Android’s notification settings for Pulse.')
    else if (result.removed) toast('<strong>Fixing this phone’s registration</strong>Its old registration stopped working. Tap Send a test alert again.')
    else toast(`<strong>Test alert didn’t send</strong>${escapeHtml(result.errors?.[0]?.message || 'This phone isn’t registered. Turn alerts off and on again.')}`)
    if (result.removed) await healAlerts()
  } catch (err) {
    if (err.message !== 'signed out') toast(`<strong>Test alert failed</strong>${escapeHtml(err.message)}`)
  } finally {
    await checkAlerts()
  }
}

// The service worker re-registers itself if Android rotates the registration; tell the server.
navigator.serviceWorker?.addEventListener('message', (event) => {
  if (event.data?.type === 'pulse-resubscribed' && readAuth()) void healAlerts()
})

/* ---------------------------------------------------------------- install */

// Android/desktop Chrome fire beforeinstallprompt, which we hold and replay from our own button.
// iPhone has no install prompt, so the button opens the Share → Add to Home Screen steps.
const INSTALL_LATER = 'pulse.installLater'
const LATER_MS = 3 * 24 * 3600 * 1000
let installPrompt = null

const installed = () => isStandalone
const canInstall = () => !installed() && (Boolean(installPrompt) || isIos)
function laterActive() {
  try { return Date.now() - Number(localStorage.getItem(INSTALL_LATER) || 0) < LATER_MS } catch { return false }
}

function syncInstallUi() {
  const available = canInstall()
  $('#install').hidden = !available || laterActive()
  $('#install-footer').hidden = !available
}

async function install() {
  if (installPrompt) {
    const prompt = installPrompt
    installPrompt = null
    prompt.prompt()
    const { outcome } = await prompt.userChoice.catch(() => ({ outcome: 'dismissed' }))
    if (outcome === 'accepted') toast('<strong>Installing Pulse</strong>You’ll find it on your Home Screen.')
    syncInstallUi()
    return
  }
  if (isIos) {
    $('#ios-sheet').hidden = false
    $('#ios-done').focus()
  }
}

window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault()
  installPrompt = event
  syncInstallUi()
})
window.addEventListener('appinstalled', () => {
  installPrompt = null
  $('#install').hidden = true
  $('#install-footer').hidden = true
  toast('<strong>Pulse installed</strong>Open it from your Home Screen.')
})
$('#install-btn').addEventListener('click', install)
$('#install-footer').addEventListener('click', install)
$('#install-later').addEventListener('click', () => {
  try { localStorage.setItem(INSTALL_LATER, String(Date.now())) } catch { /* private mode */ }
  $('#install').hidden = true
})
const closeSheet = () => { $('#ios-sheet').hidden = true }
$('#ios-done').addEventListener('click', closeSheet)
$('#ios-sheet').addEventListener('click', (event) => { if (event.target === event.currentTarget) closeSheet() })
document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeSheet() })
syncInstallUi()

/* ---------------------------------------------------------------- where every person came from */

const KIND_LABELS = { enrolment: 'Enrolment', applicant: 'Applicant', account: 'Account' }
const trace = { period: 'month', kind: 'all', from: 'all', data: null, shown: 100, loadedAt: 0, loading: false }
const TRACE_REFRESH_MS = 60_000

function shortLink(url) {
  try {
    const u = new URL(url)
    return `${u.host.replace(/^www\./, '')}${u.pathname === '/' ? '' : u.pathname}${u.search}`
  } catch { return url }
}
const dateTime = (iso) => (iso ? new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Lagos' }) : '')

async function loadTrace(force = false) {
  if (trace.loading) return
  if (!force && trace.data && Date.now() - trace.loadedAt < TRACE_REFRESH_MS) return
  trace.loading = true
  if (force) $('#trace-people').innerHTML = '<li class="empty">Loading…</li>'
  try {
    trace.data = await api(`/pulse/sources?period=${trace.period}&kind=${trace.kind}`)
    trace.loadedAt = Date.now()
    renderTrace()
  } catch (err) {
    if (err.message !== 'signed out') $('#trace-people').innerHTML = `<li class="empty">${escapeHtml(err.message)}</li>`
  } finally {
    trace.loading = false
  }
}

function visibleRows() {
  const rows = trace.data?.rows ?? []
  return trace.from === 'all' ? rows : rows.filter((r) => r.from === trace.from)
}

function tallyTable(rows, first, firstCell) {
  const cols = trace.kind === 'all' ? ['enrolment', 'applicant', 'account'] : [trace.kind]
  const head = `<thead><tr><th scope="col">${first}</th>${cols.map((k) => `<th scope="col">${KIND_LABELS[k]}s</th>`).join('')}</tr></thead>`
  const body = rows.length
    ? rows.map((r) => `<tr><td>${firstCell(r)}</td>${cols.map((k) => `<td>${r[k].toLocaleString('en-NG')}</td>`).join('')}</tr>`).join('')
    : `<tr><td class="empty" colspan="${cols.length + 1}">Nothing recorded for this period.</td></tr>`
  return `${head}<tbody>${body}</tbody>`
}

function renderTrace() {
  const d = trace.data
  if (!d) return
  $('#trace-totals').innerHTML = tallyTable(d.totals, 'Came from', (r) => escapeHtml(r.from))
  $('#trace-campaigns').innerHTML = tallyTable(d.campaigns, 'Campaign · ad', (r) => `${escapeHtml(r.campaign)}${r.ad ? `<small>${escapeHtml(r.ad)}</small>` : ''}<small>${escapeHtml(r.from)}</small>`)

  const select = $('#trace-from')
  const froms = d.totals.map((t) => t.from)
  if (trace.from !== 'all' && !froms.includes(trace.from)) trace.from = 'all'
  select.innerHTML = ['all', ...froms].map((f) => `<option value="${escapeHtml(f)}">${f === 'all' ? 'Anywhere' : escapeHtml(f)}</option>`).join('')
  select.value = trace.from

  const rows = visibleRows()
  $('#trace-people-title').textContent = `People (${rows.length.toLocaleString('en-NG')}${d.truncated ? '+' : ''})`
  $('#trace-people').innerHTML = rows.length
    ? rows.slice(0, trace.shown).map((r) => {
        const extra = [r.detail, r.amount ? naira(r.amount) : '', r.email].filter(Boolean).map(escapeHtml).join(' · ')
        const campaign = [r.campaign, r.ad].filter(Boolean).map(escapeHtml).join(' · ')
        const latestDiffers = r.latestLink && r.latestLink !== r.firstLink
        return `<li>
          <div class="who"><span><span class="kind ${r.kind}">${KIND_LABELS[r.kind]}</span><strong>${escapeHtml(r.name)}</strong></span><span class="when">${dateTime(r.at)}</span></div>
          ${extra ? `<p class="meta">${extra}</p>` : ''}
          <p class="from">Came from <b>${escapeHtml(r.from)}</b>${campaign ? ` · ${campaign}` : ''}</p>
          ${r.firstLink ? `<a class="link" href="${escapeHtml(r.firstLink)}" target="_blank" rel="noopener noreferrer nofollow"><span>First link: </span>${escapeHtml(shortLink(r.firstLink))}</a>` : ''}
          ${r.referrer ? `<p class="link"><span>Site before: </span>${escapeHtml(shortLink(r.referrer))}</p>` : ''}
          ${latestDiffers ? `<a class="link" href="${escapeHtml(r.latestLink)}" target="_blank" rel="noopener noreferrer nofollow"><span>Latest (${escapeHtml(r.latestFrom || '')}): </span>${escapeHtml(shortLink(r.latestLink))}</a>` : ''}
        </li>`
      }).join('')
    : '<li class="empty">Nobody in this period.</li>'
  $('#trace-more').hidden = rows.length <= trace.shown
  if (d.truncated) $('#trace-note').textContent = 'This period has more people than Pulse lists at once (1,500). Pick a shorter period to copy them all.'
}

const TRACE_HEADERS = ['Type', 'Name', 'Email', 'Programme / form', 'Amount (₦)', 'Date', 'Came from', 'Campaign', 'Ad / post', 'First link', 'Site before', 'First visit', 'Latest from', 'Latest campaign', 'Latest ad / post', 'Latest link', 'Latest visit']
function traceTable() {
  return visibleRows().map((r) => [
    KIND_LABELS[r.kind], r.name, r.email || '', r.detail || '', r.amount ?? '', dateTime(r.at),
    r.from, r.campaign || '', r.ad || '', r.firstLink || '', r.referrer || '', dateTime(r.firstVisitAt),
    r.latestFrom || '', r.latestCampaign || '', r.latestAd || '', r.latestLink || '', dateTime(r.latestVisitAt),
  ].map((v) => String(v)))
}

async function copyText(text, done) {
  const note = $('#trace-note')
  try {
    await navigator.clipboard.writeText(text)
    note.textContent = done
    note.classList.add('ok')
  } catch {
    // Older browsers: select a hidden textarea and copy.
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.append(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    note.textContent = ok ? done : 'Couldn’t copy on this device. Use Download CSV instead.'
    note.classList.toggle('ok', ok)
  }
  setTimeout(() => note.classList.remove('ok'), 5000)
}

$('#trace-copy').addEventListener('click', () => {
  const rows = traceTable()
  if (!rows.length) return
  const tsv = [TRACE_HEADERS, ...rows].map((r) => r.map((v) => v.replace(/[\t\r\n]+/g, ' ')).join('\t')).join('\n')
  void copyText(tsv, `Copied ${rows.length.toLocaleString('en-NG')} ${rows.length === 1 ? 'person' : 'people'}. Paste into Google Sheets or Excel.`)
})
$('#trace-copy-links').addEventListener('click', () => {
  const links = visibleRows().map((r) => r.firstLink).filter(Boolean)
  if (!links.length) { $('#trace-note').textContent = 'No links recorded for these people.'; return }
  void copyText(links.join('\n'), `Copied ${links.length.toLocaleString('en-NG')} links, one per line.`)
})
$('#trace-csv').addEventListener('click', () => {
  const rows = traceTable()
  const cell = (v) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)
  const csv = [TRACE_HEADERS, ...rows].map((r) => r.map(cell).join(',')).join('\r\n')
  const url = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' }))
  const a = document.createElement('a')
  a.href = url
  a.download = `skillsair-where-they-came-from-${trace.period}.csv`
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
})
for (const group of ['period', 'kind']) {
  $(`#trace-${group}`).addEventListener('click', (event) => {
    const button = event.target.closest('button[data-value]')
    if (!button) return
    trace[group] = button.dataset.value
    trace.shown = 100
    for (const b of $(`#trace-${group}`).querySelectorAll('button')) b.setAttribute('aria-checked', String(b === button))
    $('#trace-note').textContent = 'Copy all pastes into Google Sheets or Excel with each detail in its own column.'
    void loadTrace(true)
  })
}
$('#trace-from').addEventListener('change', (event) => { trace.from = event.target.value; trace.shown = 100; renderTrace() })
$('#trace-more').addEventListener('click', () => { trace.shown += 200; renderTrace() })

/* ---------------------------------------------------------------- start */

function showApp() {
  $('#signin').hidden = true
  $('#app').hidden = false
  setStatus('connecting')
  state.lastEnrolmentId = null
  state.alertsHealed = false
  poll()
}

for (const tab of document.querySelectorAll('.period button')) {
  tab.addEventListener('click', () => {
    if (tab.dataset.period === 'yesterday') return showDay(addDays(lagosToday(), -1))
    state.period = tab.dataset.period
    state.date = null
    render()
  })
}
$('#day-prev').addEventListener('click', () => showDay(addDays(state.date, -1)))
$('#day-next').addEventListener('click', () => showDay(addDays(state.date, 1)))
const dayInput = $('#day-input')
dayInput.addEventListener('click', () => { try { dayInput.showPicker() } catch { /* the browser opens it itself */ } })
dayInput.addEventListener('change', () => { if (dayInput.value) showDay(dayInput.value) })
$('#signin-form').addEventListener('submit', signIn)
$('#signout').addEventListener('click', () => signOut())
$('#source-filter').addEventListener('change', (event) => { state.source = event.target.value; renderFunnel() })
$('#sources').addEventListener('click', (event) => {
  const button = event.target.closest('button[data-source]')
  if (!button) return
  state.source = state.source === button.dataset.source ? 'all' : button.dataset.source
  renderFunnel()
  $('#funnel-title').scrollIntoView({ behavior: 'smooth', block: 'start' })
})
$('#alerts-on').addEventListener('click', alertsOn)
$('#alerts-off').addEventListener('click', alertsOff)
$('#alerts-test').addEventListener('click', alertsTest)

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js', { scope: './' })
    .then((reg) => { registration = reg; return syncAlertsUi() })
    .catch(() => {})
}

if (readAuth()) showApp()
else $('#signin').hidden = false
