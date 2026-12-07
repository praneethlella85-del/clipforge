# ClipForge
YouTube link -> download (<=1080p) -> Whisper transcript -> Claude picks clips -> ffmpeg renders captioned 1080x1920 MP4s.

## Deploy (Render, Railway or Fly.io)
1. Push this folder to GitHub. Create a new web service from the repo using the Dockerfile.
2. Set env vars from `.env.example` (ACCESS_CODE, OPENAI_API_KEY, ANTHROPIC_API_KEY).
3. Use a plan with at least 2 GB RAM and 2 vCPU. Rendering is CPU heavy.

## Run locally
Install Node 20, ffmpeg and yt-dlp. Copy `.env.example` to `.env`, fill in your API keys and `ADMIN_EMAIL`, then run `npm install && npm start` and open http://localhost:3000.

## Notes
- Only clip videos you own or have permission to use.
- YouTube often blocks cloud IPs. If downloads fail, add a cookies file to yt-dlp or use a residential proxy.
- Jobs are kept in memory; a restart clears them. Add a database and a queue (Redis) before opening to the public.

## Accounts, uploads and payments
- Accounts use email + password (scrypt) and a session cookie. Data lives in `data/app.db`; mount a persistent disk at `/app/data`.
- 1 credit = 1 rendered clip. New accounts get FREE_CREDITS once. The paid plan resets to PRO_CREDITS on each paid invoice.
- Payments: create a monthly Price in Stripe, set the env vars, and add a webhook to `https://your-domain/api/stripe/webhook` for `checkout.session.completed`, `invoice.paid` and `customer.subscription.deleted`.
- Uploads stream to disk (2 GB max). Put the site behind HTTPS (Render/Railway/Fly do this) so cookies are secure.

## AI video maker (/create.html)
Uses Replicate's API. Pick any text-to-video model, set `VIDEO_MODEL` to its `owner/name`, and open its API tab to see which inputs it takes (put extras in `VIDEO_EXTRA_INPUT`). Output is cropped and upscaled to 1080p with ffmpeg. Each video costs VIDEO_COST credits, charged only on success. Check the model's pricing and licence before charging users.

## Email verification and password reset
Sign-ups get a confirmation email; clipping and video making stay locked until it is confirmed. Reset links last 1 hour and sign the user out everywhere. Emails go through Resend (resend.com): verify your sending domain there, then set RESEND_API_KEY and EMAIL_FROM. Without a key, links print in the server log (fine for local testing). Existing users are marked verified automatically.

## Longer outputs
- Clips from YouTube/uploads can now run up to 2 minutes (user picks 1, 1.5 or 2 min).
- AI videos up to 2 minutes are built from up to 24 scenes: Claude plans the scenes, the model renders them (3 at a time), and ffmpeg joins them into one 1080p file. Set VIDEO_SCENE_SECONDS to the length your model really produces (and VIDEO_EXTRA_INPUT duration to match). Cost = VIDEO_COST x scenes, charged only on success. A 2-minute video can take 15-40 minutes and costs real money per scene, so price credits accordingly.

## Free mode
Everything is free. Each user gets FREE_CREDITS every day (default 30). A 2-minute AI video uses 24 credits; a clip uses 1. Raise or lower FREE_CREDITS to control your provider bill. The Upgrade button is hidden; Stripe code remains if you want paid plans later.
## Tools page (/tools.html)
Trim, vertical/square/wide resize (blurred background), shrink, extract MP3, speed, GIF, thumbnail, AI subtitles (.srt) and burned-in captions.
## One-click deploy
Push to GitHub, then in Render choose New > Blueprint and select the repo (it reads render.yaml).

## Connect YouTube and Instagram (/accounts.html)
Users connect their own channels with OAuth, then press Post on any clip or AI video. Tokens are encrypted (AES-256-GCM) with TOKEN_KEY.
- YouTube: in Google Cloud, create a project, enable YouTube Data API v3, configure the OAuth consent screen, and create a Web OAuth client with redirect `BASE_URL/auth/youtube/callback`. Scopes: youtube.upload and youtube.readonly. Until Google audits your project, uploads from API projects may be forced to private, and each upload uses a large quota share (default quota allows only a few a day). Request an audit and quota increase before launch.
- Instagram: in Meta for Developers, create an app, add Instagram API with Instagram Login, set redirect `BASE_URL/auth/instagram/callback`, scopes instagram_business_basic and instagram_business_content_publish. Accounts must be Business or Creator. In development mode only added testers can connect; other people need App Review. Reels are fetched by Instagram from a signed, expiring public URL on your site, so BASE_URL must be public https.
- Reel and Short length limits change; check each platform's current rules.


## Owner dashboard
Set `ADMIN_EMAIL` to the exact email address used by your owner account. Sign in with that email and open `/admin.html` to view usage, see which integrations are configured, and manage user credits and free/pro plan flags. Keep API keys in deployment environment variables; they are never editable or displayed in the browser.
