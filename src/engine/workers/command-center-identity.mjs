// Signs the owner in to Command Center. Command Center asks GET /session through its IDENTITY binding.
// Browsers reach only /api/auth/*, which a route on the Command Center address sends here.
const cookieName = '__Host-blasto-command'
const sessionSeconds = 30 * 86400
const windowMs = 15 * 60000
const maxFailures = 10

const noStore = { 'Cache-Control': 'no-store' }
const json = (data, status = 200, headers = {}) => Response.json(data, { status, headers: { ...noStore, ...headers } })
const refuse = (status, error, headers) => json({ ok: false, error }, status, headers)
const hex = data => Array.from(new Uint8Array(data), byte => byte.toString(16).padStart(2, '0')).join('')
const random = () => hex(crypto.getRandomValues(new Uint8Array(32)))
const encode = text => new TextEncoder().encode(text)
const digest = async text => hex(await crypto.subtle.digest('SHA-256', encode(text)))
const setCookie = (value, age) => ({ 'Set-Cookie': `${cookieName}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${age}` })
const text = value => typeof value === 'string' ? value.trim() : ''

/** Workers allow 100,000 iterations per call, so the rounds are chained. Blasto Core does the same. */
async function passwordHash(password, salt) {
  let input = encode(password)
  for (let round = 0; round < 6; round++) {
    const key = await crypto.subtle.importKey('raw', input, 'PBKDF2', false, ['deriveBits'])
    input = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', iterations: 100000, salt: encode(salt) }, key, 256))
  }
  return hex(input)
}

function same(a, b) {
  let difference = a.length ^ b.length
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return !difference
}

/** Uses up one invite in Admin. Returns a refusal, or nothing when the invite was accepted. */
async function redeem(env, code, { email, username }) {
  const secret = env.BLASTO_INVITE_SERVICE_SECRET?.trim()
  // Without the shared secret nobody can prove an invite, so the account stays unclaimed.
  if (!secret || !env.ADMIN_API_URL) return refuse(503, 'INVITE_SERVICE_UNAVAILABLE')
  try {
    const response = await fetch(new URL('/api/v1/invites/redeem', env.ADMIN_API_URL), {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10000),
      headers: { 'Content-Type': 'application/json', 'X-Blasto-Service-Secret': secret },
      body: JSON.stringify({ code, email, username, product: 'command-center' }),
    })
    const body = await response.json()
    if (response.status === 200 && body.ok === true && body.data?.redeemed === true) return
    if ([400, 404, 410, 429].includes(response.status)) return refuse(response.status, 'INVITE_REFUSED')
  } catch { /* reported below */ }
  return refuse(503, 'INVITE_SERVICE_UNAVAILABLE')
}

const manifest = tenant => ({
  tenant_id: tenant, revision: 1, products: ['vibe', 'pulse'], standards: ['vibe', 'pulse'], bots: ['chief', 'engineer'],
  package_tier: 'complete', monthly_allowance: 1000, policy: 'usage_pack', rpm: 60, tpm: 100000,
})

const words = {
  en: { title: 'Sign in to Command Center', user: 'Email', password: 'Password', submit: 'Sign in',
    wrong: 'The email or password is not correct.', limited: 'Too many attempts. Try again in 15 minutes.', failed: 'Something went wrong. Try again.' },
  es: { title: 'Inicie sesión en Command Center', user: 'Correo electrónico', password: 'Contraseña', submit: 'Iniciar sesión',
    wrong: 'El correo electrónico o la contraseña no son correctos.', limited: 'Demasiados intentos. Intente de nuevo en 15 minutos.', failed: 'Algo salió mal. Intente de nuevo.' },
}

// Command Center has no sign-in screen of its own.
function signInPage(request) {
  const lang = /^\s*es\b/i.test(request.headers.get('Accept-Language') ?? '') ? 'es' : 'en'
  const t = words[lang], nonce = random()
  return new Response(`<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${t.title}</title>
<style nonce="${nonce}">:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0}main{width:min(22rem,90vw)}label{display:block;margin:1rem 0}input,button{font:inherit;box-sizing:border-box;width:100%;padding:.6rem;margin-top:.25rem}</style></head>
<body><main><h1>${t.title}</h1><form method="post"><label>${t.user}<input name="username" type="email" autocomplete="username" required autofocus></label>
<label>${t.password}<input name="password" type="password" autocomplete="current-password" required></label><button>${t.submit}</button><p role="alert"></p></form></main>
<script nonce="${nonce}">
const form=document.forms[0],note=document.querySelector('[role=alert]')
form.onsubmit=async event=>{event.preventDefault();note.textContent=''
try{const response=await fetch('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(Object.fromEntries(new FormData(form)))})
if(response.ok)return location.replace('/')
note.textContent=response.status===401?${JSON.stringify(t.wrong)}:response.status===429?${JSON.stringify(t.limited)}:${JSON.stringify(t.failed)}}catch{note.textContent=${JSON.stringify(t.failed)}}}
</script></body></html>`, { headers: { ...noStore, 'Content-Type': 'text/html; charset=utf-8', Vary: 'Accept-Language, Cookie',
    'Content-Security-Policy': `default-src 'none'; connect-src 'self'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'` } })
}

export class IdentityDO {
  constructor(ctx, env) {
    this.env = env
    this.sql = ctx.storage.sql
    this.sql.exec('CREATE TABLE IF NOT EXISTS owner(id INTEGER PRIMARY KEY CHECK(id=1), user_id TEXT NOT NULL, email TEXT NOT NULL, username TEXT NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL)')
    this.sql.exec('CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY, expires INTEGER NOT NULL)')
    this.sql.exec('CREATE TABLE IF NOT EXISTS failures(address TEXT PRIMARY KEY, count INTEGER NOT NULL, expires INTEGER NOT NULL)')
  }

  first(sql, ...values) { return [...this.sql.exec(sql, ...values)][0] }
  owner() { return this.first('SELECT * FROM owner WHERE id=1') }

  async token(request) {
    const value = (request.headers.get('Cookie') ?? '').split(/;\s*/).find(part => part.startsWith(cookieName + '='))?.slice(cookieName.length + 1)
    return value && digest(value)
  }

  /** The signed-in owner of this request, if any. */
  async user(request) {
    const hash = await this.token(request)
    return hash && this.first('SELECT hash FROM sessions WHERE hash=? AND expires>?', hash, Date.now()) ? this.owner() : undefined
  }

  async startSession() {
    const value = random(), hash = await digest(value)
    this.sql.exec('DELETE FROM sessions WHERE expires<=?', Date.now())
    this.sql.exec('INSERT INTO sessions VALUES(?,?)', hash, Date.now() + sessionSeconds * 1000)
    return json({ ok: true }, 200, setCookie(value, sessionSeconds))
  }

  async setup(body) {
    if (this.owner() || this.claiming) return refuse(409, 'ALREADY_SET_UP')
    const email = text(body.email).toLowerCase(), username = text(body.username) || email
    const code = text(body.invite_code).toUpperCase()
    if (!/^[^\s@]+@[^\s@]+$/.test(email) || typeof body.password !== 'string' || body.password.length < 12) return refuse(400, 'INVALID_DETAILS')
    if (!code) return refuse(400, 'INVITE_REQUIRED')
    // Other requests can run while this one waits for Admin.
    this.claiming = true
    try {
      const salt = random(), hash = await passwordHash(body.password, salt)
      const refusal = await redeem(this.env, code, { email, username })
      if (refusal) return refusal
      this.sql.exec('INSERT INTO owner VALUES(1,?,?,?,?,?)', crypto.randomUUID(), email, username, salt, hash)
    } finally { this.claiming = false }
    return this.startSession()
  }

  async login(body, request) {
    const address = request.headers.get('CF-Connecting-IP') ?? 'unknown', now = Date.now()
    this.sql.exec('DELETE FROM failures WHERE expires<=?', now)
    // Counted before the slow password check, so parallel guesses count too.
    this.sql.exec('INSERT INTO failures VALUES(?,1,?) ON CONFLICT(address) DO UPDATE SET count=count+1', address, now + windowMs)
    if (this.first('SELECT count FROM failures WHERE address=?', address).count > maxFailures)
      return refuse(429, 'TOO_MANY_ATTEMPTS', { 'Retry-After': String(windowMs / 1000) })
    const owner = this.owner(), name = text(body.username ?? body.email).toLowerCase()
    const hash = await passwordHash(typeof body.password === 'string' ? body.password : '', owner?.salt ?? 'none')
    if (!owner || ![owner.email, owner.username.toLowerCase()].includes(name) || !same(hash, owner.hash)) return refuse(401, 'INVALID_LOGIN')
    this.sql.exec('DELETE FROM failures WHERE address=?', address)
    return this.startSession()
  }

  async fetch(request) {
    const url = new URL(request.url)
    const route = request.method + ' ' + url.pathname
    if (route === 'GET /session') {
      const user = await this.user(request)
      if (!user) return refuse(401, 'SIGN_IN_REQUIRED')
      const tenant = this.env.LICENSE_TENANT_ID || 'default'
      return json({ identity: { tenant_id: tenant, user_id: user.user_id, role: 'owner', store_ids: [], team_ids: [] },
        manifest: manifest(tenant), surface: 'web' })
    }
    if (route === 'GET /api/auth/me') {
      const user = await this.user(request)
      return json({ ok: true, setup_required: !this.owner(), user: user ? { email: user.email, username: user.username, role: 'owner' } : null })
    }
    if (route === 'GET /api/auth/login')
      return await this.user(request) ? new Response(null, { status: 302, headers: { ...noStore, Location: '/' } }) : signInPage(request)
    if (!['POST /api/auth/setup', 'POST /api/auth/login', 'POST /api/auth/logout'].includes(route)) return refuse(404, 'NOT_FOUND')

    const origin = request.headers.get('Origin')
    if (origin && origin !== url.origin) return refuse(403, 'FORBIDDEN')
    if (!request.headers.get('Content-Type')?.startsWith('application/json')) return refuse(415, 'EXPECTED_JSON')
    const raw = await request.text()
    let body
    try { body = raw.length <= 16384 && JSON.parse(raw || '{}') } catch { /* reported below */ }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return refuse(400, 'INVALID_JSON')
    if (url.pathname.endsWith('/setup')) return this.setup(body)
    if (url.pathname.endsWith('/login')) return this.login(body, request)
    const hash = await this.token(request)
    if (hash) this.sql.exec('DELETE FROM sessions WHERE hash=?', hash)
    return json({ ok: true }, 200, setCookie('', 0))
  }
}

export default {
  fetch: (request, env) => env.OWNER.get(env.OWNER.idFromName('default')).fetch(request),
}
