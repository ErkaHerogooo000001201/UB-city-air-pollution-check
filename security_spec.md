# Security Specification & Payload-First TDD (`firestore.rules`)

## 1. Data Invariants
1. **Strict Ownership & PII Isolation (`/users/{userId}`)**:
   - Medical sensitivity data (`medicalConditions`), display names, and saved locations are strictly private to the authenticated user whose verified Firebase Auth UID equals `userId` (`request.auth.uid == userId && request.auth.token.email_verified == true`).
   - Blanket collection queries (`allow list` on `/users`) are explicitly denied (`false`).
2. **Master Gate & Relational Sync (`/users/{userId}/dailyLogs/{dateKey}`)**:
   - Every operation on `dailyLogs/{dateKey}` enforces `userId == request.auth.uid`, `exists(/databases/$(database)/documents/users/$(userId))`, and `dateKey` matching `^[0-9]{4}-[0-9]{2}-[0-9]{2}$`.
3. **Rate-Limited Public Air Cache (`/cache/{cacheId}`)**:
   - Publicly readable cache document (`cache/latest`) strictly constrained to `['stations', 'avgAqi', 'level', 'updatedAt']`, bounded array size (`<= 100`), numeric `avgAqi` (`0..1000`), server timestamp `request.time`, and minimum 5-minute cooldown between updates.
4. **Append-Only History & Insights (`/readings/{readingId}`, `/insights/{insightId}`)**:
   - Publicly readable; `/readings` creates require exact allowed keys, strict bounds (`avgAqi` `0..1000`), and server timestamps (`request.time`).
   - `/insights/{insightId}` document IDs must strictly match `YYYY-MM-DD-HH-<uid>-<allowedLevel>` (`isValidInsightId`), payloads must strictly contain `['text', 'level', 'station', 'createdAt']` with `text.size() <= 1200`, `station.size() <= 140`, allowed `level` enum, and `createdAt == request.time`. Updates and deletes are permanently denied (`false`).
5. **Admin-Authored Ads with Counter Integrity (`/ads/{adId}`)**:
   - Only `active == true` ads or verified `isAdmin()` can be read/listed.
   - Only `isAdmin()` can create ads (with `views == 0`, `clicks == 0`) or edit content without touching `views`/`clicks`.
   - Public increments are restricted to either `views == existing.views + 1` or `clicks == existing.clicks + 1` on single fields only.

## 2. The "Dirty Dozen" Adversarial Payloads (Must All Fail with `PERMISSION_DENIED`)
1. **Unauthenticated Read**: Anonymous client attempts `get /users/user_123`. -> Rejected by `isSignedIn()`.
2. **Unverified Email Write**: Signed-in user with `email_verified: false` attempts `create /users/user_123`. -> Rejected by `isVerifiedUser()`.
3. **Cross-User Read (PII Leak)**: Verified user `attacker_uid` attempts `get /users/victim_uid`. -> Rejected by `isOwner(userId)`.
4. **User Directory Scraping**: Verified user attempts `list /users`. -> Rejected by `allow list: if false`.
5. **Identity Spoofing on Create**: User `attacker_uid` writes `/users/attacker_uid` with `uid: "victim_uid"`. -> Rejected by `data.uid == request.auth.uid`.
6. **Ghost Field / Privilege Escalation**: User writes `/users/attacker_uid` including `"isAdmin": true`. -> Rejected by `hasOnly(...)`.
7. **Cache Shadow Field / Rapid Flood**: Client writes `/cache/latest` with extra field `hack: true` or within 5 minutes of `existing().updatedAt`. -> Rejected by `isValidAirCache` and 5-minute cooldown.
8. **Orphaned Subcollection Write**: User attempts `create /users/user_123/dailyLogs/2026-12-06` before parent `/users/user_123` exists. -> Rejected by Master Gate `exists(...)`.
9. **Client Timestamp Forgery**: Client submits `at`, `createdAt`, or `updatedAt` != `request.time`. -> Rejected by `== request.time`.
10. **Reading Mutability Bypass**: Client attempts `update` or `delete` on `/readings/r1` or `/insights/2026-12-06-07-8540-Муу`. -> Rejected by `allow update, delete: if false`.
11. **Out-of-Bounds Reading / Insight**: Client submits `/readings/r1` with `avgAqi: 9999`, `/insights/invalid-id`, or `/insights/2026-12-06-07-8540-Муу` with >1200-char `text` or missing `station`. -> Rejected by `avgAqi <= 1000`, `isValidInsightId`, and `isValidInsight`.
12. **Ad Counter Manipulation / Unauthorized Ad Create**: Non-admin creates `/ads/a1` or increments `views` by `+100`. -> Rejected by `isAdmin()` and `views == existing().views + 1`.
