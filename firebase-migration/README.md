# CRICBETUL RPL Season 5 — Firebase Migration Workstream

Status: migration foundation only. The existing Netlify application remains the production baseline until the Firebase adapter, data migration, automated tests, and deployment acceptance checks are complete.

## Confirmed tournament configuration
- Tournament: Raghuwanshi Premier League Season 5 (2026–27)
- Dates: 27 December 2026 – 4 January 2027
- Venue: Gram Mahatpur, Tehsil Multai, District Betul, Madhya Pradesh, India
- Format: tennis-ball cricket
- Overs: undecided; must remain a tournament-admin setting
- Teams: 16
- Team purse: INR 30,000
- Squad limit: 15 players per team
- Auction increment: INR 100
- Player base price: configurable per player / admin setting; no default value is assumed
- Languages: Hindi and English
- Outputs: OBS browser overlays, LED display and YouTube broadcast graphics

## Why this is a migration, not a configuration change
The current application under `CRICBETUL_RPL5_NETLIFY/` uses Netlify Functions, Netlify Database (PostgreSQL JSONB) and Netlify Blobs. Adding Firebase environment variables does not switch its persistence layer. Existing UI calls the Netlify API and must be migrated to a Firebase-backed server API before Netlify Database can be removed.

## Target architecture
- Existing HTML/CSS sports UI and branding are retained initially.
- Firebase Authentication for user identity.
- Firestore for tournament, player, franchise, auction, match, innings, ball, payment metadata and public display state.
- Firebase Storage for approved player photos and team logos.
- Trusted server-side Firebase Admin SDK functions for all writes, auction bids, scoring events, approvals and payment verification.
- Netlify hosts the existing static UI and server endpoints; Firebase is the data/auth platform.
- OBS/LED pages read a minimized public-display projection only. Never expose private player contact details, UTRs, admin claims or full internal records to public display clients.

## Proposed Firestore collections
- `tournaments/{tournamentId}`: tournament metadata and configurable format/overs.
- `users/{uid}`: display profile only; authorization comes from verified custom claims.
- `players/{playerId}`: private player registration and approval state.
- `publicPlayers/{playerId}`: explicitly allow-listed public player fields.
- `franchises/{franchiseId}`: owner and private purse data.
- `teams/{teamId}`: team metadata and approval state.
- `auctionLots/{lotId}`: nomination, status, current bid and winner.
- `auctionLots/{lotId}/bids/{bidId}`: append-only bid events.
- `matches/{matchId}`: fixture, status and innings configuration.
- `matches/{matchId}/innings/{inningsId}`: innings totals and state.
- `matches/{matchId}/innings/{inningsId}/balls/{ballId}`: append-only ball events.
- `payments/{paymentId}`: private payer and UTR details; manual verification state.
- `sponsors/{sponsorId}`, `advertisements/{adId}`: sponsor and ad booking data.
- `publicDisplay/{tournamentId}`: minimized read-only OBS/LED snapshot.
- `auditLogs/{eventId}`: append-only administrative event log.

## Security model
1. Firestore client writes are denied by default. All mutations go through authenticated, validated server endpoints using Firebase Admin SDK.
2. Authorization uses Firebase custom claims (for example `superAdmin`, `tournamentAdmin`, `auctionOperator`, `scorer`, `broadcaster`, `franchiseId`); never trust a role supplied in request JSON.
3. Public clients read only explicit public projections, never private `players`, `payments`, `users` or `franchises` documents.
4. Auction bids are serialized in a Firestore transaction. Validate active lot, player availability, franchise purse, squad capacity and the exact INR 100 increment inside the transaction.
5. Scoring events are append-only and idempotent. Overs remain unset until the organizer chooses a format-specific value.
6. Public display access is read-only and contains only broadcast-safe fields.
7. Payment UTR remains pending until an authorized admin checks the receiving account. No automatic bank confirmation is implied.
8. Admin SDK service credentials must exist only in server environment variables / secret manager, never in the browser or repository.

## Auction invariants
- 16 teams maximum.
- INR 30,000 initial purse per team.
- 15-player maximum squad.
- INR 100 minimum increment over the current valid bid.
- Base price is configurable; do not hardcode a value.
- Total theoretical franchise purse: INR 480,000.
- A player can be sold once only.
- A bid is accepted only if the franchise can afford it and has a free squad slot.
- Every accepted/rejected administrative auction action should be traceable in audit history.

## Migration sequence
1. Create a new Firebase project and configure Auth, Firestore and Storage.
2. Deploy these deny-by-default rules before enabling any client integration.
3. Implement server-side Firebase Admin endpoints and custom-claim provisioning.
4. Add a compatibility API adapter for the existing pages; preserve UI and routes.
5. Migrate existing registrations and teams only after a reviewed export, deduplication and organizer approval. Do not copy payment UTRs into public collections.
6. Replace Netlify API calls in the current UI and implement Firestore public display projection.
7. Implement transactional auction endpoints, then ball-by-ball scoring.
8. Add automated tests, deploy to a staging Netlify site, and complete cross-device / OBS / LED acceptance tests.
9. Only after sign-off, switch production traffic and retire Netlify Database/Blobs.

## Netlify deployment note
The current root `netlify.toml` and app build still target the Netlify Database implementation. Do not deploy this migration directory as a production replacement. The final Firebase adapter and build config must be tested together before changing the production site.

## Current limitations to close
- Existing organizer uses a single shared token; replace with individual authenticated roles.
- Existing app's whole-state save can lose concurrent changes; replace with narrow server-side transactions.
- Existing app does not contain a complete ball-by-ball scoring engine.
- Existing payment workflow is manual UTR submission/review, not a payment gateway.
- Existing public registration and media upload require abuse throttling and idempotency controls.
