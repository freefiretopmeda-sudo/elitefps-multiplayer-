# Elite Battle Multiplayer Server

WebSocket server for the Arabic first-person game **معركة النخبة**.

## Endpoints

- `GET /health` — JSON health check
- `wss://<host>` — WebSocket multiplayer endpoint

The service listens on `0.0.0.0` and reads the port from Render's `PORT` environment variable.

## Local run

```bash
npm install
npm start
```
