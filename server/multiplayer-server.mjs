import http from 'node:http'
import { randomUUID } from 'node:crypto'
import { WebSocketServer } from 'ws'

const PORT = Number(process.env.PORT ?? 8787)
const HOST = process.env.HOST ?? '0.0.0.0'
const MAX_PLAYERS = 2
const ROOM_RE = /^[A-Z0-9]{4,12}$/
const NAME_RE = /^[\p{L}\p{N}_ -]{1,18}$/u
const rooms = new Map()

const json = (socket, message) => {
  if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message))
}
const safeName = value => {
  const name = String(value ?? '').trim().slice(0, 18)
  return NAME_RE.test(name) ? name : 'جندي'
}
const safeRoom = value => String(value ?? '').trim().toUpperCase().slice(0, 12)
const roomState = room => ({
  type: 'room_state',
  room: room.code,
  players: [...room.players.values()].map(p => ({ id: p.id, name: p.name, x: p.x, y: p.y, z: p.z, yaw: p.yaw, seq: p.seq })),
})
function broadcast(room, message, except) {
  for (const player of room.players.values()) if (player.socket !== except) json(player.socket, message)
}
function leave(socket) {
  const room = socket.room
  if (!room) return
  room.players.delete(socket.playerId)
  broadcast(room, { type: 'player_left', id: socket.playerId })
  if (room.players.size === 0) rooms.delete(room.code)
  socket.room = undefined
  socket.playerId = undefined
}

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, service: 'elitefps-multiplayer', rooms: rooms.size }))
    return
  }
  res.writeHead(404); res.end('Not found')
})
const wss = new WebSocketServer({ server, maxPayload: 4096 })
wss.on('connection', socket => {
  socket.on('message', raw => {
    let msg
    try { msg = JSON.parse(raw.toString()) } catch { return json(socket, { type: 'error', code: 'bad_json' }) }
    if (!msg || typeof msg.type !== 'string') return json(socket, { type: 'error', code: 'bad_message' })
    if (msg.type === 'join') {
      if (socket.room) return json(socket, { type: 'error', code: 'already_joined' })
      const code = safeRoom(msg.room)
      if (!ROOM_RE.test(code)) return json(socket, { type: 'error', code: 'bad_room' })
      let room = rooms.get(code)
      if (!room) { room = { code, players: new Map() }; rooms.set(code, room) }
      if (room.players.size >= MAX_PLAYERS) return json(socket, { type: 'error', code: 'room_full' })
      const id = randomUUID().slice(0, 8)
      const player = { id, name: safeName(msg.name), socket, x: 0, y: 0, z: 0, yaw: 0, seq: 0, lastPose: 0 }
      room.players.set(id, player); socket.room = room; socket.playerId = id
      json(socket, { type: 'welcome', protocol: 1, id, room: code, seat: room.players.size, maxPlayers: MAX_PLAYERS, players: [...room.players.values()].filter(p => p.id !== id).map(p => ({ id: p.id, name: p.name, x: p.x, y: p.y, z: p.z, yaw: p.yaw, seq: p.seq })) })
      broadcast(room, { type: 'player_joined', player: { id, name: player.name, x: 0, y: 0, z: 0, yaw: 0, seq: 0 } }, socket)
      return
    }
    if (!socket.room) return json(socket, { type: 'error', code: 'join_first' })
    const player = socket.room.players.get(socket.playerId)
    if (!player) return
    if (msg.type === 'pose') {
      const now = Date.now()
      if (now - player.lastPose < 20) return
      const x = Number(msg.x), y = Number(msg.y), z = Number(msg.z), yaw = Number(msg.yaw)
      if (![x, y, z, yaw].every(Number.isFinite) || Math.abs(x) > 31.55 || Math.abs(z) > 31.55) return json(socket, { type: 'error', code: 'pose_rejected' })
      player.lastPose = now; player.seq = Number.isInteger(msg.seq) ? msg.seq : player.seq + 1
      player.x = x; player.y = y; player.z = z; player.yaw = yaw
      broadcast(socket.room, { type: 'pose', id: player.id, name: player.name, x, y, z, yaw, seq: player.seq }, socket)
      return
    }
    if (msg.type === 'name') {
      player.name = safeName(msg.name)
      broadcast(socket.room, { type: 'name', id: player.id, name: player.name }, socket)
      return
    }
    if (msg.type === 'event' && ['shoot', 'hit', 'loot_claim'].includes(msg.event)) {
      broadcast(socket.room, { type: 'event', id: player.id, event: msg.event, data: msg.data ?? null }, socket)
      return
    }
    if (msg.type === 'ping') return json(socket, { type: 'pong', at: msg.at })
    json(socket, { type: 'error', code: 'unknown_type' })
  })
  socket.on('close', () => leave(socket))
})
server.listen(PORT, HOST, () => console.log(`elitefps multiplayer listening on http://${HOST}:${PORT}`))
