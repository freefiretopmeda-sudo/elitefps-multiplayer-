import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import WebSocket from 'ws'

const port = Number(process.env.MULTIPLAYER_PORT ?? 8798)
const url = process.env.MULTIPLAYER_URL ?? `ws://127.0.0.1:${port}`
let serverProcess
if (!process.env.MULTIPLAYER_URL) {
  serverProcess = spawn(process.execPath, ['server/multiplayer-server.mjs'], { cwd: new URL('..', import.meta.url), env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'inherit'] })
  await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error('server start timeout')), 3000); serverProcess.stdout.on('data', data => { if (String(data).includes('protocol=2')) { clearTimeout(timer); resolve() } }); serverProcess.once('error', reject) })
}
const open = () => new Promise((resolve, reject) => { const socket = new WebSocket(url); socket.once('open', () => resolve(socket)); socket.once('error', reject) })
const next = (socket, type, predicate = () => true) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => { socket.off('message', onMessage); reject(new Error(`timeout waiting for ${type}`)) }, 3000)
  const onMessage = raw => { const message = JSON.parse(raw.toString()); if (message.type !== type || !predicate(message)) return; clearTimeout(timer); socket.off('message', onMessage); resolve(message) }
  socket.on('message', onMessage)
})
const send = (socket, message) => socket.send(JSON.stringify(message))
try {
  const a = await open(); const b = await open()
  const welcomeA = next(a, 'welcome'); const stateA = next(a, 'room_state'); send(a, { type: 'join', room: 'TEST2', name: 'علي', world_seed: 42 });
  const wa = await welcomeA; assert.equal(wa.protocol, 2); assert.equal(wa.room, 'TEST2'); const initial = await stateA; assert.equal(initial.world_seed, 42); assert.deepEqual(initial.enemies, []); assert.deepEqual(initial.loot, [])
  const joined = next(a, 'player_joined'); const welcomeB = next(b, 'welcome'); const stateB = next(b, 'room_state'); send(b, { type: 'join', room: 'TEST2', name: 'أخي', ready: true }); await welcomeB; const state = await stateB; assert.equal(state.players.length, 2); assert.equal((await joined).player.name, 'أخي')

  const pose = next(b, 'pose'); send(a, { type: 'pose', x: 0, y: 0, z: 0, yaw: 0, seq: 1 }); assert.equal((await pose).seq, 1)
  const lootSpawn = next(b, 'loot_spawn'); send(a, { type: 'loot_spawn', id: 'crate-1', x: 0, y: 0, z: 0, kind: 'medkit' }); await lootSpawn
  const claim = next(b, 'loot_claim', m => m.loot_id === 'crate-1'); send(a, { type: 'loot_claim', loot_id: 'crate-1' }); const claimed = await claim; assert.equal(claimed.claimedBy, wa.id)
  send(a, { type: 'loot_claim', loot_id: 'crate-1' }); const idem = await next(a, 'loot_claim', m => m.loot_id === 'crate-1'); assert.equal(idem.idempotent, true)

  const enemySpawn = next(b, 'enemy_spawn'); send(a, { type: 'enemy_spawn', id: 'bot-1', x: 0, y: 0, z: 2, maxHealth: 25 }); await enemySpawn
  const hit = next(b, 'enemy_hit'); send(a, { type: 'enemy_hit', enemy_id: 'bot-1', damage: 10 }); assert.equal((await hit).enemy.health, 15)
  const dead = next(b, 'enemy_dead'); send(a, { type: 'enemy_hit', enemy_id: 'bot-1', damage: 15 }); assert.equal((await dead).enemy_id, 'bot-1')

  const down = next(b, 'player_down'); send(a, { type: 'player_down', id: wa.id, revision: 2 }); assert.equal((await down).id, wa.id)
  const revive = next(a, 'revive'); send(b, { type: 'revive_friend', id: wa.id, revision: 3 }); assert.equal((await revive).revivedBy, (await welcomeB).id)
  a.close(); b.close()
  console.log('multiplayer-local: OK — protocol 2 room state, loot idempotency, enemy hit/dead, down/revive')
} finally { if (serverProcess) serverProcess.kill('SIGTERM') }
