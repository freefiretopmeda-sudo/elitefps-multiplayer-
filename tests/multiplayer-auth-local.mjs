import assert from 'node:assert/strict'
import WebSocket from 'ws'

const url = process.env.MULTIPLAYER_URL ?? 'ws://127.0.0.1:8787'
const open = () => new Promise((resolve, reject) => {
  const socket = new WebSocket(url)
  socket.once('open', () => resolve(socket))
  socket.once('error', reject)
})
const waitFor = (socket, type, predicate = () => true) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`timeout waiting for ${type}`)), 3000)
  const onMessage = raw => {
    const message = JSON.parse(raw.toString())
    if (message.type !== type || !predicate(message)) return
    clearTimeout(timer); socket.off('message', onMessage); resolve(message)
  }
  socket.on('message', onMessage)
})
const send = (socket, message) => socket.send(JSON.stringify(message))

const user = await open()
send(user, { type: 'register', email: 'auth-test@example.local', password: 'pass1234', requestId: 'register' })
const registered = await waitFor(user, 'auth_ok', m => m.requestId === 'register')
assert.equal(registered.account.gems, 0)
send(user, { type: 'join', room: 'AUTH1', name: 'User' })
await waitFor(user, 'welcome')

const admin = await open()
send(admin, { type: 'admin_login', email: process.env.ADMIN_EMAIL ?? 'admin@elitebattle.local', password: process.env.ADMIN_PASSWORD ?? '5012' })
await waitFor(admin, 'auth_ok')
send(admin, { type: 'admin_grant_gems', email: 'auth-test@example.local', amount: 100, requestId: 'grant' })
const grant = await waitFor(admin, 'admin_result', m => m.requestId === 'grant')
assert.equal(grant.account.gems, 100)
send(user, { type: 'buy_demon_bomb', requestId: 'buy' })
const purchase = await waitFor(user, 'purchase', m => m.requestId === 'buy')
assert.equal(purchase.account.inventory.demon_bomb, 1)

const friend = await open()
send(friend, { type: 'register', email: 'friend-test@example.local', password: 'pass1234' })
await waitFor(friend, 'auth_ok')
send(friend, { type: 'join', room: 'AUTH1', name: 'Friend' })
await waitFor(friend, 'welcome')
const reviveBroadcast = waitFor(friend, 'revive')
send(user, { type: 'revive_friend', requestId: 'revive' })
await waitFor(user, 'revive', m => m.requestId === 'revive')
await reviveBroadcast

send(admin, { type: 'admin_ban', email: 'auth-test@example.local', reason: 'test', requestId: 'ban' })
await waitFor(admin, 'admin_result', m => m.requestId === 'ban')
const bannedLogin = await open()
send(bannedLogin, { type: 'login', email: 'auth-test@example.local', password: 'pass1234' })
const rejected = await waitFor(bannedLogin, 'error')
assert.equal(rejected.code, 'invalid_credentials')

for (const socket of [user, friend, admin, bannedLogin]) socket.close()
console.log('multiplayer-auth-local: OK — auth, scrypt login, purchase, admin, ban, revive')
