# AirMessage

Your iMessages in any browser, including the one in your VR headset.

A small Mac app reads the Messages database and sends through the Messages app. A server you own keeps a copy and serves the website. Only one Google account, yours, can sign in.

| Folder | What it is |
| --- | --- |
| `mac/` | Native macOS 26 app (SwiftUI). `mac/Core` holds the Messages database reader and its tests |
| `server/` | Node, Fastify and MongoDB |
| `web/` | React website |
| `deploy/` | Server install script |

## Install

1. Create a free [MongoDB Atlas](https://cloud.mongodb.com) cluster and a database user. Under Network Access, allow your server's IP address.
2. Point `am.707andreww.site` at your server.
3. On the server:
   ```bash
   git clone https://github.com/707andreww/airmessage && cd airmessage && ./deploy/deploy.sh
   ```
   It prints your setup PIN, or uses the one in `SETUP_PIN` if you set it.
4. Open the site, enter the PIN, and fill in your MongoDB Atlas connection string, Google login and owner email. Setup then closes for good.
5. Sign in, download the Mac app, open it, press **Connect**, and authorize. Then allow the three permissions it lists.

To update, run `git pull && ./deploy/deploy.sh`.

## Good to know

- The Mac app lives in the menu bar, never in the Dock, and keeps syncing with its window closed. Click its icon and choose Show AirMessage, or open the app again, to bring the window back. If the menu bar is full, macOS hides icons behind «. Hold Command and drag to rearrange them.
- **The Mac has to be awake** to sync and send. Messages written while it's away wait and go out when it's back.
- Apple offers no way to send tapbacks, replies, edits or typing indicators from another app. AirMessage shows tapbacks, replies, edits and unsends but can't create them.
- Reading a conversation here doesn't mark it read on your other devices.
- Attachments stay on the Mac until you open them. The server then keeps the most recent 5 GB (`ATTACHMENT_CACHE_GB`).
- **Your Mac holds the messages.** The database keeps your contacts and the last 5 messages of each conversation. Opening a conversation brings the rest over from the Mac. Search runs on the Mac too.
- The database stays under 50 MB (`MONGO_LIMIT_MB`). When it fills up, the conversations you opened longest ago shrink back to 5 messages.
- **Clear** in the Mac app empties the database, then copies your contacts and latest messages again. Nothing on your Mac or iPhone is deleted.
- The website saves recent conversations in your browser so they open right away. Signing out deletes them.
- Your message text lives in your Atlas database. Atlas encrypts its disks, but anyone with that connection string or access to your Atlas account can read your messages. Photos and files stay on your server.
- The Mac app isn't notarized. macOS blocks the first launch: go to System Settings, Privacy & Security, and choose Open Anyway. After an update you may need to allow Full Disk Access again.
- To redo setup: `docker compose exec app rm /data/config.json && docker compose restart app`

## Develop

```bash
npm install
npm test          # needs MongoDB on localhost, or set TEST_MONGO_URL
npm run build
cd mac/Core && swift test
```
