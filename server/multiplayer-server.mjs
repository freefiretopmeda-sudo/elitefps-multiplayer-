import http from 'node:http'
import { randomUUID } from 'node:crypto'
import { WebSocketServer } from 'ws'

const PORT = Number(process.env.PORT ?? 8787)
const HOST = process.env.HOST ?? '127.0.0.1'
const MAX_PLAYERS = 2
const PROTOCOL = 2
const ARENA = 31.55
const ROOM_RE = /^[A-Z0-9]{4,12}$/
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const NAME_RE = /^[\p{L}\p{N}_ -]{1,18}$/u
const rooms = new Map()
const finite = value => typeof value === 'number' && Number.isFinite(value)
const inArena = (x, y, z) => finite(x) && finite(y) && finite(z) && Math.abs(x) <= ARENA && Math.abs(z) <= ARENA && y >= -10 && y <= 30
const json = (socket, message) => { if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message)) }
const error = (socket, code) => json(socket, { type: 'error', code, protocol: PROTOCOL })
const safeName = value => { const name = String(value ?? '').trim().slice(0, 18); return NAME_RE.test(name) ? name : 'جندي' }
const safeRoom = value => String(value ?? '').trim().toUpperCase().slice(0, 12)
const safeId = value => typeof value === 'string' && ID_RE.test(value)
const publicPlayer = p => ({ id: p.id, name: p.name, x: p.x, y: p.y, z: p.z, yaw: p.yaw, seq: p.seq, down: p.down, revision: p.revision })
const publicEnemy = e => ({ id: e.id, x: e.x, y: e.y, z: e.z, health: e.health, maxHealth: e.maxHealth, dead: e.dead, revision: e.revision })
const publicLoot = l => ({ id: l.id, x: l.x, y: l.y, z: l.z, kind: l.kind, claimed: l.claimed, claimedBy: l.claimedBy ?? null, revision: l.revision })
const roomState = room => ({ type: 'room_state', protocol: PROTOCOL, room: room.code, world_seed: room.worldSeed, revision: room.revision, players: [...room.players.values()].map(publicPlayer), enemies: [...room.enemies.values()].map(publicEnemy), loot: [...room.loot.values()].map(publicLoot) })
function broadcast(room, message, except) { for (const player of room.players.values()) if (player.socket !== except) json(player.socket, message) }
function bump(room) { room.revision += 1; return room.revision }
function rate(player, key, limit, windowMs = 1000) { const now = Date.now(); const state = player.rates[key] ?? { at: now, count: 0 }; if (now - state.at >= windowMs) { state.at = now; state.count = 0 } state.count += 1; player.rates[key] = state; return state.count <= limit }
function sequence(player, key, value) { if (!Number.isInteger(value) || value < 0 || value <= (player.sequences[key] ?? -1)) return false; player.sequences[key] = value; return true }
function leave(socket) { const room = socket.room; if (!room) return; room.players.delete(socket.playerId); broadcast(room, { type: 'player_left', id: socket.playerId, protocol: PROTOCOL }); if (room.players.size === 0) rooms.delete(room.code); socket.room = undefined; socket.playerId = undefined }
function numericPosition(msg) { return [Number(msg.x), Number(msg.y), Number(msg.z)] }
function getPayload(msg) { return msg.data && typeof msg.data === 'object' ? msg.data : msg }

const server = http.createServer((req, res) => { if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, service: 'elitefps-multiplayer', protocol: PROTOCOL, rooms: rooms.size })); return } res.writeHead(404); res.end('Not found') })
const wss = new WebSocketServer({ server, maxPayload: 4096 })
wss.on('connection', socket => {
  socket.on('message', raw => {
    let msg; try { msg = JSON.parse(raw.toString()) } catch { return error(socket, 'bad_json') }
    if (!msg || typeof msg.type !== 'string') return error(socket, 'bad_message')
    if (msg.type === 'join') {
      if (socket.room) return error(socket, 'already_joined')
      const code = safeRoom(msg.room); if (!ROOM_RE.test(code)) return error(socket, 'bad_room')
      let room = rooms.get(code)
      if (!room) room = { code, worldSeed: finite(Number(msg.world_seed)) ? Number(msg.world_seed) : (typeof msg.world_seed === 'string' ? msg.world_seed.slice(0, 80) : null), players: new Map(), enemies: new Map(), loot: new Map(), revision: 0 }
      if (room.players.size >= MAX_PLAYERS) return error(socket, 'room_full')
      if (room.worldSeed === null && msg.world_seed !== undefined) room.worldSeed = typeof msg.world_seed === 'string' ? msg.world_seed.slice(0, 80) : Number(msg.world_seed)
      rooms.set(code, room)
      const id = randomUUID().slice(0, 8); const player = { id, name: safeName(msg.name), socket, x: 0, y: 0, z: 0, yaw: 0, seq: 0, revision: 0, down: false, downAt: 0, rates: {}, sequences: {} }
      room.players.set(id, player); socket.room = room; socket.playerId = id; bump(room)
      json(socket, { type: 'welcome', protocol: PROTOCOL, id, room: code, seat: room.players.size, maxPlayers: MAX_PLAYERS, players: [...room.players.values()].filter(p => p.id !== id).map(publicPlayer) })
      json(socket, roomState(room)); broadcast(room, { type: 'player_joined', protocol: PROTOCOL, player: publicPlayer(player) }, socket); return
    }
    if (!socket.room) return error(socket, 'join_first')
    const room = socket.room; const player = room.players.get(socket.playerId); if (!player || player.socket !== socket) return error(socket, 'not_member')
    if (msg.type === 'pose') {
      if (!rate(player, 'pose', 30)) return error(socket, 'rate_limited')
      const [x, y, z] = numericPosition(msg); const yaw = Number(msg.yaw)
      if (!inArena(x, y, z) || !finite(yaw) || Math.abs(yaw) > Math.PI * 100 || !sequence(player, 'pose', msg.seq)) return error(socket, 'pose_rejected')
      player.x = x; player.y = y; player.z = z; player.yaw = yaw; player.seq = msg.seq; player.revision += 1
      broadcast(room, { type: 'pose', protocol: PROTOCOL, id: player.id, name: player.name, x, y, z, yaw, seq: player.seq, revision: player.revision }, socket); return
    }
    if (msg.type === 'name') { player.name = safeName(msg.name); player.revision += 1; broadcast(room, { type: 'name', protocol: PROTOCOL, id: player.id, name: player.name, revision: player.revision }, socket); return }
    if (msg.type === 'ping') return json(socket, { type: 'pong', protocol: PROTOCOL, at: msg.at })
    if (msg.type === 'event') { const event = msg.event; if (!['shoot', 'hit', 'loot_claim'].includes(event)) return error(socket, 'unknown_event'); return handleEvent(socket, player, room, { ...getPayload(msg), type: event, seq: msg.seq }) }
    return handleEvent(socket, player, room, msg)
  })
  socket.on('close', () => leave(socket))
})

function handleEvent(socket, player, room, msg) {
  const type = msg.type; const payload = getPayload(msg)
  const limits = { shared_state: 10, enemy_spawn: 10, enemy_pose: 30, enemy_hit: 20, loot_spawn: 10, loot_claim: 10, player_down: 5, revive_friend: 5, shoot: 20, hit: 20 }
  if (limits[type] && !rate(player, type, limits[type])) return error(socket, 'rate_limited')
  if (type === 'shared_state') { if (!sequence(player, 'shared_state', msg.seq)) return error(socket, 'sequence_rejected'); broadcast(room, { type: 'shared_state', protocol: PROTOCOL, from: player.id, revision: bump(room), data: payload }, socket); return }
  if (type === 'enemy_spawn') {
    if (!safeId(payload.id) || room.enemies.has(payload.id) || !inArena(Number(payload.x), Number(payload.y), Number(payload.z))) return error(socket, 'enemy_rejected')
    const maxHealth = Number(payload.maxHealth ?? payload.health ?? 100); if (!finite(maxHealth) || maxHealth <= 0 || maxHealth > 10000) return error(socket, 'enemy_rejected')
    const enemy = { id: payload.id, x: Number(payload.x), y: Number(payload.y), z: Number(payload.z), maxHealth, health: maxHealth, dead: false, revision: 1 }; room.enemies.set(enemy.id, enemy); const revision = bump(room); broadcast(room, { type: 'enemy_spawn', protocol: PROTOCOL, enemy: publicEnemy(enemy), revision }, socket); return
  }
  if (type === 'enemy_pose') {
    const enemy = room.enemies.get(payload.id); const revision = Number(payload.revision); if (!enemy || enemy.dead || !inArena(Number(payload.x), Number(payload.y), Number(payload.z)) || !Number.isInteger(revision) || revision <= enemy.revision) return error(socket, 'enemy_pose_rejected')
    enemy.x = Number(payload.x); enemy.y = Number(payload.y); enemy.z = Number(payload.z); enemy.revision = revision; broadcast(room, { type: 'enemy_pose', protocol: PROTOCOL, enemy: publicEnemy(enemy) }, socket); return
  }
  if (type === 'enemy_hit' || type === 'hit') {
    const enemy = room.enemies.get(payload.enemy_id ?? payload.id); const damage = Number(payload.damage); if (!enemy || enemy.dead || !finite(damage) || damage <= 0 || damage > 100) return error(socket, 'hit_rejected')
    const dx = player.x - enemy.x, dy = player.y - enemy.y, dz = player.z - enemy.z; const distance = Math.hypot(dx, dy, dz); if (distance > 8) return error(socket, 'hit_rejected')
    enemy.health = Math.max(0, enemy.health - damage); enemy.revision += 1; const revision = bump(room)
    if (enemy.health === 0) { enemy.dead = true; broadcast(room, { type: 'enemy_dead', protocol: PROTOCOL, enemy_id: enemy.id, by: player.id, revision }, socket) } else broadcast(room, { type: 'enemy_hit', protocol: PROTOCOL, enemy: publicEnemy(enemy), by: player.id, revision }, socket)
    return
  }
  if (type === 'loot_spawn') {
    if (!safeId(payload.id) || room.loot.has(payload.id) || !inArena(Number(payload.x), Number(payload.y), Number(payload.z))) return error(socket, 'loot_rejected')
    const loot = { id: payload.id, x: Number(payload.x), y: Number(payload.y), z: Number(payload.z), kind: String(payload.kind ?? 'unknown').slice(0, 32), claimed: false, revision: 1 }; room.loot.set(loot.id, loot); const revision = bump(room); broadcast(room, { type: 'loot_spawn', protocol: PROTOCOL, loot: publicLoot(loot), revision }, socket); return
  }
  if (type === 'loot_claim') {
    const loot = room.loot.get(payload.loot_id ?? payload.id); if (!loot) return error(socket, 'loot_not_found')
    if (loot.claimed) return json(socket, { type: 'loot_claim', protocol: PROTOCOL, loot_id: loot.id, claimed: true, claimedBy: loot.claimedBy, revision: loot.revision, idempotent: true })
    const dx = player.x - loot.x, dy = player.y - loot.y, dz = player.z - loot.z; if (Math.hypot(dx, dy, dz) > 5) return error(socket, 'loot_too_far')
    loot.claimed = true; loot.claimedBy = player.id; loot.revision += 1; const revision = bump(room); broadcast(room, { type: 'loot_claim', protocol: PROTOCOL, loot_id: loot.id, claimed: true, claimedBy: player.id, revision }, socket); return
  }
  if (type === 'player_down') {
    if (payload.id !== player.id || !Number.isInteger(Number(payload.revision)) || Number(payload.revision) <= player.revision || player.down) return error(socket, 'down_rejected')
    player.down = true; player.downAt = Date.now(); player.revision = Number(payload.revision); const revision = bump(room); broadcast(room, { type: 'player_down', protocol: PROTOCOL, id: player.id, revision: player.revision, room_revision: revision }); return
  }
  if (type === 'revive_friend') {
    const target = room.players.get(payload.id ?? payload.target_id); if (!target || target === player || !target.down || Date.now() - target.downAt > 15000 || !Number.isInteger(Number(payload.revision)) || Number(payload.revision) <= target.revision) return error(socket, 'revive_rejected')
    target.down = false; target.downAt = 0; target.revision = Number(payload.revision); const revision = bump(room); broadcast(room, { type: 'revive', protocol: PROTOCOL, id: target.id, revivedBy: player.id, revision: target.revision, room_revision: revision }); return
  }
  if (type === 'revive') return error(socket, 'revive_server_only')
  return error(socket, 'unknown_type')
}

server.listen(PORT, HOST, () => console.log(`elitefps multiplayer listening on http://${HOST}:${PORT} protocol=${PROTOCOL}`))
