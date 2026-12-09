import http from 'node:http'
import { createHash, randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import { WebSocketServer } from 'ws'

const scrypt = promisify(scryptCallback)
const PORT = Number(process.env.PORT ?? 8787)
const HOST = process.env.HOST ?? '127.0.0.1'
const ADMIN_EMAIL = String(process.env.ADMIN_EMAIL ?? 'admin@elitebattle.local').trim().toLowerCase()
const ADMIN_PASSWORD = String(process.env.ADMIN_PASSWORD ?? '5012')
const MAX_PLAYERS = 2
const MAX_PAYLOAD = 4096
const MAX_GRANT = 100_000
const DEMON_BOMB_PRICE = 100
const ROOM_RE = /^[A-Z0-9]{4,12}$/
const NAME_RE = /^[\p{L}\p{N}_ -]{1,18}$/u
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/
const rooms = new Map()
const accounts = new Map()
const sessions = new Map()
const loginAttempts = new Map()
const sockets = new Set()

const json = (socket, message) => {
  if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message))
}
const withRequestId = (message, requestId) => requestId === undefined ? message : { ...message, requestId }
const reply = (socket, message, requestId) => json(socket, withRequestId(message, requestId))
const error = (socket, code, requestId, extra = {}) => reply(socket, { type: 'error', code, ...extra }, requestId)
const safeName = value => {
  const name = String(value ?? '').trim().slice(0, 18)
  return NAME_RE.test(name) ? name : 'جندي'
}
const safeRoom = value => String(value ?? '').trim().toUpperCase().slice(0, 12)
const normalizeEmail = value => String(value ?? '').trim().toLowerCase()
const publicAccount = account => ({ email: account.email, gems: account.gems, inventory: { demon_bomb: account.demonBomb } })
const hashToken = token => createHash('sha256').update(token).digest('hex')
const constantTimeStringEqual = (a, b) => {
  const left = Buffer.from(String(a))
  const right = Buffer.from(String(b))
  return left.length === right.length && timingSafeEqual(left, right)
}
const validPassword = value => typeof value === 'string' && value.length >= 4 && value.length <= 256
const validEmail = email => email.length <= 254 && EMAIL_RE.test(email)

async function hashPassword(password) {
  const salt = randomBytes(16)
  const derived = await scrypt(password, salt, 64)
  return { salt: salt.toString('hex'), hash: Buffer.from(derived).toString('hex') }
}
async function verifyPassword(password, account) {
  const derived = await scrypt(password, Buffer.from(account.salt, 'hex'), 64)
  const expected = Buffer.from(account.hash, 'hex')
  return expected.length === derived.length && timingSafeEqual(expected, derived)
}
function limited(key) {
  const now = Date.now()
  const current = loginAttempts.get(key)
  if (!current || now - current.started >= 60_000) {
    loginAttempts.set(key, { started: now, count: 1 })
    return false
  }
  current.count += 1
  return current.count > 5
}
function issueSession(socket, email, role = 'user') {
  const token = randomBytes(32).toString('base64url')
  sessions.set(hashToken(token), { email, role, socket })
  socket.session = { email, role, tokenHash: hashToken(token) }
  if (role === 'user') socket.accountEmail = email
  return token
}
function getSession(socket) {
  if (!socket.session) return null
  const session = sessions.get(socket.session.tokenHash)
  if (!session || session.socket !== socket) return null
  if (session.role === 'user' && accounts.get(session.email)?.banned) return null
  return session
}
function roomState(room) {
  return {
    type: 'room_state',
    room: room.code,
    players: [...room.players.values()].map(p => ({ id: p.id, name: p.name, x: p.x, y: p.y, z: p.z, yaw: p.yaw, seq: p.seq })),
  }
}
function broadcast(room, message, except) {
  for (const player of room.players.values()) if (player.socket !== except) json(player.socket, message)
}
function leave(socket) {
  const room = socket.room
  if (room) {
    room.players.delete(socket.playerId)
    broadcast(room, { type: 'player_left', id: socket.playerId })
    if (room.players.size === 0) rooms.delete(room.code)
    socket.room = undefined
    socket.playerId = undefined
  }
  if (socket.session) sessions.delete(socket.session.tokenHash)
  sockets.delete(socket)
}
function closeBanned(email) {
  for (const socket of sockets) {
    if (socket.accountEmail === email) socket.close(4003, 'banned')
  }
}

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, service: 'elitefps-multiplayer', rooms: rooms.size }))
    return
  }
  res.writeHead(404); res.end('Not found')
})
const wss = new WebSocketServer({ server, maxPayload: MAX_PAYLOAD })
wss.on('connection', socket => {
  sockets.add(socket)
  socket.messageWindow = { started: Date.now(), count: 0 }
  socket.on('message', async raw => {
    const now = Date.now()
    if (now - socket.messageWindow.started >= 10_000) socket.messageWindow = { started: now, count: 0 }
    if (++socket.messageWindow.count > 120) return error(socket, 'rate_limited')
    let msg
    try { msg = JSON.parse(raw.toString()) } catch { return error(socket, 'bad_json') }
    if (!msg || typeof msg.type !== 'string') return error(socket, 'bad_message', msg?.requestId)
    const requestId = msg.requestId

    if (msg.type === 'register') {
      const email = normalizeEmail(msg.email)
      if (!validEmail(email) || !validPassword(msg.password)) return error(socket, 'invalid_credentials', requestId)
      if (email === ADMIN_EMAIL || accounts.has(email)) return error(socket, 'account_exists', requestId)
      const credentials = await hashPassword(msg.password)
      accounts.set(email, { email, ...credentials, gems: 0, demonBomb: 0, banned: false, banReason: null })
      const account = accounts.get(email)
      const token = issueSession(socket, email)
      return reply(socket, { type: 'auth_ok', token, account: publicAccount(account) }, requestId)
    }
    if (msg.type === 'login' || msg.type === 'admin_login') {
      const email = normalizeEmail(msg.email)
      const key = `${socket._socket?.remoteAddress ?? 'unknown'}:${email}`
      if (limited(key)) return error(socket, 'rate_limited', requestId)
      if (!validEmail(email) || !validPassword(msg.password)) return error(socket, 'invalid_credentials', requestId)
      if (msg.type === 'admin_login') {
        if (email !== ADMIN_EMAIL || !constantTimeStringEqual(msg.password, ADMIN_PASSWORD)) return error(socket, 'invalid_credentials', requestId)
        const token = issueSession(socket, email, 'admin')
        return reply(socket, { type: 'auth_ok', token, account: { email, role: 'admin' } }, requestId)
      }
      const account = accounts.get(email)
      if (!account || account.banned || !(await verifyPassword(msg.password, account))) return error(socket, 'invalid_credentials', requestId)
      const token = issueSession(socket, email)
      return reply(socket, { type: 'auth_ok', token, account: publicAccount(account) }, requestId)
    }
    if (msg.type === 'admin_grant_gems' || msg.type === 'admin_ban' || msg.type === 'admin_unban') {
      const session = getSession(socket)
      if (!session || session.role !== 'admin') return error(socket, 'admin_required', requestId)
      if (msg.type === 'admin_grant_gems') {
        const email = normalizeEmail(msg.email); const amount = Number(msg.amount); const account = accounts.get(email)
        if (!account || !Number.isInteger(amount) || amount <= 0 || amount > MAX_GRANT) return error(socket, 'invalid_grant', requestId)
        account.gems += amount
        return reply(socket, { type: 'admin_result', action: 'grant_gems', account: publicAccount(account) }, requestId)
      }
      const email = normalizeEmail(msg.email); const account = accounts.get(email)
      if (!account || email === ADMIN_EMAIL) return error(socket, 'account_not_found', requestId)
      if (msg.type === 'admin_ban') {
        account.banned = true; account.banReason = String(msg.reason ?? '').slice(0, 200)
        closeBanned(email)
        return reply(socket, { type: 'admin_result', action: 'ban', email, reason: account.banReason }, requestId)
      }
      account.banned = false; account.banReason = null
      return reply(socket, { type: 'admin_result', action: 'unban', email }, requestId)
    }
    if (msg.type === 'buy_demon_bomb') {
      const session = getSession(socket); const account = session?.role === 'user' ? accounts.get(session.email) : null
      if (!account) return error(socket, 'auth_required', requestId)
      if (account.gems < DEMON_BOMB_PRICE) return error(socket, 'insufficient_gems', requestId)
      account.gems -= DEMON_BOMB_PRICE; account.demonBomb += 1
      return reply(socket, { type: 'purchase', item: 'demon_bomb', price: DEMON_BOMB_PRICE, account: publicAccount(account) }, requestId)
    }
    if (msg.type === 'revive_friend') {
      const session = getSession(socket)
      if (!session || session.role !== 'user') return error(socket, 'auth_required', requestId)
      if (!socket.room) return error(socket, 'join_first', requestId)
      const authenticated = [...socket.room.players.values()].filter(p => getSession(p.socket)?.role === 'user')
      if (authenticated.length < 2) return error(socket, 'friend_required', requestId)
      broadcast(socket.room, { type: 'revive', id: socket.playerId, by: session.email })
      return reply(socket, { type: 'revive', ok: true }, requestId)
    }

    if (msg.type === 'join') {
      if (socket.room) return error(socket, 'already_joined', requestId)
      if (socket.accountEmail && !getSession(socket)) return error(socket, 'banned', requestId)
      const code = safeRoom(msg.room)
      if (!ROOM_RE.test(code)) return error(socket, 'bad_room', requestId)
      let room = rooms.get(code)
      if (!room) { room = { code, players: new Map() }; rooms.set(code, room) }
      if (room.players.size >= MAX_PLAYERS) return error(socket, 'room_full', requestId)
      const id = randomUUID().slice(0, 8)
      const player = { id, name: safeName(msg.name), socket, x: 0, y: 0, z: 0, yaw: 0, seq: 0, lastPose: 0 }
      room.players.set(id, player); socket.room = room; socket.playerId = id
      json(socket, { type: 'welcome', protocol: 1, id, room: code, seat: room.players.size, maxPlayers: MAX_PLAYERS, players: [...room.players.values()].filter(p => p.id !== id).map(p => ({ id: p.id, name: p.name, x: p.x, y: p.y, z: p.z, yaw: p.yaw, seq: p.seq })) })
      broadcast(room, { type: 'player_joined', player: { id, name: player.name, x: 0, y: 0, z: 0, yaw: 0, seq: 0 } }, socket)
      return
    }
    if (!socket.room) return error(socket, 'join_first', requestId)
    const player = socket.room.players.get(socket.playerId)
    if (!player) return
    if (msg.type === 'pose') {
      const poseNow = Date.now()
      if (poseNow - player.lastPose < 20) return
      const x = Number(msg.x), y = Number(msg.y), z = Number(msg.z), yaw = Number(msg.yaw)
      if (![x, y, z, yaw].every(Number.isFinite) || Math.abs(x) > 31.55 || Math.abs(z) > 31.55) return error(socket, 'pose_rejected', requestId)
      player.lastPose = poseNow; player.seq = Number.isInteger(msg.seq) ? msg.seq : player.seq + 1
      player.x = x; player.y = y; player.z = z; player.yaw = yaw
      broadcast(socket.room, { type: 'pose', id: player.id, name: player.name, x, y, z, yaw, seq: player.seq }, socket)
      return
    }
    if (msg.type === 'name') {
      player.name = safeName(msg.name); broadcast(socket.room, { type: 'name', id: player.id, name: player.name }, socket); return
    }
    if (msg.type === 'event' && ['shoot', 'hit', 'loot_claim'].includes(msg.event)) {
      broadcast(socket.room, { type: 'event', id: player.id, event: msg.event, data: msg.data ?? null }, socket); return
    }
    if (msg.type === 'ping') return reply(socket, { type: 'pong', at: msg.at }, requestId)
    error(socket, 'unknown_type', requestId)
  })
  socket.on('close', () => leave(socket))
})
server.listen(PORT, HOST, () => console.log(`elitefps multiplayer listening on http://${HOST}:${PORT}`))
