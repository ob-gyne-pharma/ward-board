# Ward Board — OB-Gyne

Ward patient board for shift handover, patient tracking and team communication.
Installable web app (PWA). Live at: https://ob-gyne-pharma.github.io/ward-board/

> **Not a medical record.** Ward Board is a communication aid next to the hospital
> system. It does not connect to the HIS. Keep the paper board and phone escalation
> for critical patients, especially during the pilot.

## Files (all in the repo root)

```
index.html          HTML + modals
app.css             styles (design tokens, dark mode)
app.js              application logic
firebase-sync.js    Firebase Auth + Realtime Database sync (isolated)
sw.js               Service Worker (offline cache) — bump CACHE_NAME on every deploy
manifest.json       PWA manifest
favicon.ico, icon-*.png, icon.svg, screenshot-*.png   icons (repo ROOT, not a subfolder)
firebase-rules.json Firebase security rules — paste into the console (see below)
```

## Deploy (GitHub Pages)

Upload/replace files in the repo root, commit, wait ~1 minute. Then on each device:
hard refresh (or clear site data) so the new service worker takes over.

## Security rules — IMPORTANT

**Never use rules that contain `".read": true` or `".write": true` (old v1.1 README).**
**Also not sufficient:** `auth != null` on its own — anyone can register an account, so
that lets any registered stranger read patients and approve themselves.

Use `firebase-rules.json`. In short:

- Board data (`wardBoardState/v3`): only users whose `staff/{uid}/status` is `approved`.
- `staff`: only Lead / Unit head can list or edit staff. A person can create their own
  record only as `pending` (no role), read their own record, delete their own record,
  and file a name-change request.
- `fcmTokens/{uid}`: only that user.

Before publishing, in Firebase Console → Realtime Database → Data, confirm
`staff/<lead uid>` has `status = approved` and `role = lead`, otherwise you lock yourself
out. Keep a copy of the old rules to revert. Test in **Rules Playground**, then publish,
then log in as a normal nurse (private window) and as the lead.

Also in the console: Authentication → Settings → Authorized domains = only
`ob-gyne-pharma.github.io` (+ `localhost` if you develop).

## How saving works

Each device remembers the last cloud snapshot it saw and sends **only the beds/fields it
changed** (`wards/{ward}/rooms/{bed}`; a discharge deletes that bed). A stale screen can
no longer overwrite another ward or bed. The audit log (`hodLog`) is merged, never
overwritten. Two people editing the *same patient at the same moment* is still
last-write-wins.

## Known limitations

- Push notifications only work while the app is open (no server sends FCM yet; VAPID key empty).
- Audit log keeps 30 days / 500 events — export weekly (Lead panel).
- In-app speech and photo reading are less accurate than the phone keyboard's mic;
  every result is editable and nothing saves until "Save Patient".
- Consultants/seniors cannot approve staff under the current rules (Lead / Unit head only).

## Version

v3.13.0 — per-bed saves, shared length-of-stay thresholds, authenticated-and-approved
security rules, simplified admit (⚡ Summary + More details), Quick/Dictate/Photo tools,
Labour Room, HOD dashboard, audit viewer, staff activity log.
