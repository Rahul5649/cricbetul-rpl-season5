# Firebase migration — deployment checklist

## Netlify environment variables
Set these under Site configuration → Environment variables. Never commit service-account credentials.

Server-only:
- FIREBASE_ADMIN_PROJECT_ID
- FIREBASE_ADMIN_CLIENT_EMAIL
- FIREBASE_ADMIN_PRIVATE_KEY (keep literal newlines or escaped \\n)
- RPL_ADMIN_TOKEN (random secret, minimum 32 characters)

Public Firebase web config (not secret, but must match the same Firebase project):
- NEXT_PUBLIC_FIREBASE_API_KEY
- NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN
- NEXT_PUBLIC_FIREBASE_PROJECT_ID
- NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET
- NEXT_PUBLIC_FIREBASE_APP_ID

The public website initializes Firebase Auth from the config endpoint. Admin login exchanges the organizer access code for a Firebase custom token; protected endpoints verify Firebase ID tokens. Create and configure the Firebase project, enable Email/Password or custom-token authentication, Firestore and Storage before deploying.

## Netlify function routes
- GET `/.netlify/functions/firebase?resource=config`
- GET `/.netlify/functions/firebase?resource=health`
- GET `/.netlify/functions/firebase?resource=public&tournamentId=rpl-season-5-2026-27`
- GET `/.netlify/functions/firebase?resource=admin&tournamentId=rpl-season-5-2026-27` (Firebase ID token required)
- POST `?action=login` (organizer access code; returns Firebase custom token)
- POST `?action=register-player`, `register-team`, `submit-payment`
- POST `?action=upload-image`
- POST `?action=admin-save` (Firebase ID token; writes private state and sanitized public display projection)
- POST `?action=nominate`, `bid`, `close-lot`
- POST `?action=score-ball`
- POST `?action=publish-display`

## Current integration boundary — read before launch
The existing public/admin pages have been pointed at the Firebase API and Firebase Auth login. The existing admin state-save route publishes a sanitized display projection. Registration and payment submissions are written to Firestore and mirrored into the tournament state document. The dedicated transactional `bid`, `nominate`, `close-lot`, and `score-ball` endpoints exist, but the current auction/scoring UI controls have not yet been wired to call each endpoint. Do not conduct a real-money auction or live scoring event until that UI wiring and end-to-end tests are complete.

The legacy Netlify Database package and functions remain in the repository for rollback/reference. They are not called by the updated public UI, but remove them only after a verified Firebase migration and production cutover. Existing legacy database records have not yet been migrated automatically.

## Important configuration
- Tournament ID: `rpl-season-5-2026-27`
- Teams: 16
- Purse: ₹30,000 per team
- Squad cap: 15
- Auction increment: ₹100
- Player base price: per-player/admin configurable
- Overs: admin configurable; leave unset until organizers decide
- Cricket format: tennis ball

## Pre-launch acceptance checks
1. Create Firebase project; enable Auth, Firestore and Storage.
2. Set Netlify environment variables and deploy preview.
3. Verify public registration writes survive browser/device changes.
4. Verify private player phones, UTRs and admin state are absent from public reads.
5. Verify role and tournament scoping.
6. Verify bid increments, purse and squad cap under concurrent bids.
7. Verify match overs must be set before ball scoring; wides/no-balls do not consume legal balls.
8. Test OBS/LED display refresh and reconnect.
9. Deduplicate and reconcile existing CSV registrations before importing them.
10. Verify the payment beneficiary and obtain organizer authorization before displaying a payment QR.
