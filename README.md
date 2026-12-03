# Manifest

A sky of ideas for the Alternet. Anyone can send an idea up in 30 characters. It becomes a cloud. Click a cloud (or its row in the ranking) to puff it up.

## Rules

- **Ideas:** up to 30 characters. "ZK email", "zk-email" and "zk email!" count as the same idea; sending a duplicate puffs the existing one.
- **Puffs:** each visitor gets 10 a day (resets at 00:00 UTC). Sending an idea is free.
- **Fading:** a cloud nobody clicks for 3 days starts to shrink and grey; after 14 days it drifts out of the sky. One click from anyone restores it, even after it has drifted off (it stays in the All-time list).
- **The sky holds 50 clouds.** When a 51st arrives, the earliest cloud nobody has puffed is bumped. If every cloud has been puffed, the one left alone longest goes.
- **"I am building this":** press "Claim an idea" under the sky, then click a cloud, and it is yours (the first time, a box asks for a name of up to 20 characters; after that the browser remembers it). The "Build it" button next to any idea in the ranking does the same through the box. Free, one name per visitor per idea, and they can take it off again from the same browser. The cloud then comes down and grows as a **tree** on the ground, with the builders' names on a sign. Trees still grow with puffs, do not fade, are never bumped and do not count towards the 50 clouds. When the last builder leaves, the tree goes back up as a fresh cloud.
- **Visitors are anonymous:** a random cookie, stored only as a hash. No wallet, no sign-in.

## Settings (environment)

| Name | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | | Postgres connection URL |
| `PORT` | 3000 | |
| `SKY_LIMIT` | 50 | Clouds the sky holds |
| `PUFFS_PER_DAY` | 10 | Per visitor |
| `FADE_START_HOURS` | 72 | Untouched this long: starts fading |
| `FADE_END_HOURS` | 336 | Untouched this long: leaves the sky |

## API

- `GET /api/state` → ideas, rules and your puffs left
- `POST /api/ideas` `{ "text": "..." }`
- `POST /api/ideas/:id/puff`
- `POST /api/ideas/:id/build` `{ "name": "..." }` and `POST /api/ideas/:id/unbuild`
- `GET /events` → server-sent events with the full state on every change

Writes need the header `X-Manifest: 1`.

## Run

```
npm install
DATABASE_URL=postgres://... npm start
DATABASE_URL=postgres://throwaway... npm test   # drops and recreates the tables
```

Node.js + Express + Postgres. No build step.
