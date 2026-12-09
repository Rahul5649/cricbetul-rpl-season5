# RPL Season 5 scoring + OBS

Admin page: `/admin-score.html`.

Four transparent overlay pages: `/overlays/ipl-pro.html`, `/overlays/t20-red.html`, `/overlays/classic-white.html`, `/overlays/dark-cinematic.html`.

OBS Browser Source: 1920 x 1080. Each theme polls the sanitized public display projection every 1.5 seconds. Admin match creation, innings setup, ball events and publish use authenticated Firebase Admin endpoints.

Sign in currently uses server-side `RPL_ADMIN_TOKEN` (minimum 32 random characters). Do not set this API secret to `rpl2222`. That weak password has not been provisioned as a Firebase Auth credential; individual users, role claims and forced password rotation are required before enabling it safely. Firebase service-account keys belong only in Netlify environment variables. No production deployment or merge is performed.