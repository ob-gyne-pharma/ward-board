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

## Moving a patient between wards

Tap **🔀 Transfer** on the patient's card (also under ⋯, and in the Labour form), pick the ward
(free beds are shown) and the bed, then **Transfer**. A taken bed is never overwritten.
Into the Labour Room she becomes a *Labour* patient (LMP / EDD / gestation carried over). Out of the
Labour Room she becomes *Postnatal* if a mode of delivery is recorded, otherwise *Antenatal*.
Every move is written to the audit log (ward, bed, anonymous ID — no name).

## Privacy and data-size controls (Lead Panel → 🔐 Privacy & data size)

- **Sign-out wipes the phone:** whenever nobody is signed in (manual sign-out, idle sign-out,
  removed or deactivated user) the local copy of patient data is deleted from that device.
- **Idle auto sign-out:** default 30 minutes (0 = off), set once for every device.
- **Lock-screen alerts** show only the ward and bed ("Bed 1A marked URGENT") — never a name or diagnosis.
- **Audit log** records the bed, action, staff member and a short anonymous patient ID — no names,
  no clinical text. (Entries written by older versions keep their old text until they expire, or delete
  the `hodLog` node in the Firebase console.)
- **Bounded size:** at most 14 progress notes per patient (adjustable 5–60; older notes are deleted),
  and long text boxes are capped (600 characters; diagnosis 300).
- **Smoother screen:** quick bursts of updates are drawn once; identical updates are skipped.
- No photos or audio are stored in the database. Photo reading runs on the phone. The app has no
  voice recording; if you want dictation, use the microphone on your phone's own keyboard.

## Known limitations

- Push notifications only work while the app is open (no server sends FCM yet; VAPID key empty).
- Audit log keeps 30 days / 500 events — export weekly (Lead panel).
- In-app speech and photo reading are less accurate than the phone keyboard's mic;
  every result is editable and nothing saves until "Save Patient".
- Consultants/seniors cannot approve staff under the current rules (Lead / Unit head only).

## Version

v3.15.0 — full-screen add/edit on phones, easier ward-to-ward transfer, voice removed, privacy & data-size controls, per-bed saves, shared length-of-stay thresholds, authenticated-and-approved
security rules, simplified admit (⚡ Summary + More details), Quick/Dictate/Photo tools,
Labour Room, HOD dashboard, audit viewer, staff activity log.
