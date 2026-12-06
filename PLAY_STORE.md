# Publishing on Google Play

Everything the code needs is already in place. What only you can do is below.

## What the build does
* Every push to `main` builds the GitHub APK (self-updating) and a permanent release `v1.N`.
* When the four secrets below exist, it also builds a signed Play bundle (`.aab`) and attaches it to that release.
* The Play build removes the self-installer (Google Play forbids apps installing their own updates).

## One-time steps
1. Create a Google Play developer account (https://play.google.com/console, one-time fee about US$25). Personal accounts must also run a **closed test with 12 testers for 14 days** before production.
2. Make your **private upload key** (never commit it). On any computer with Java:
   `keytool -genkeypair -v -keystore upload.jks -alias upload -keyalg RSA -keysize 2048 -validity 10000`
   then `base64 -w0 upload.jks` to get text.
3. In the GitHub repo → Settings → Secrets and variables → Actions, add:
   `PLAY_KEYSTORE_B64` (that base64 text), `PLAY_KS_PASS`, `PLAY_KEY_ALIAS` (upload), `PLAY_KEY_PASS`.
4. Push any change (or run the workflow). Download `KomakiX1RangePro-v1.N.aab` from the release.
5. Play Console → Create app → upload the `.aab` to a closed test. Keep **Play App Signing** on.
6. Fill the store listing from `store/listing.md`, use `store/icon-512.png` and `store/feature-graphic.png`, add 2+ phone screenshots, and set the privacy policy URL to:
   https://github.com/Bhumiha22/komaki-range-pro--choudhary/blob/main/PRIVACY.md
7. Data safety form: location (approximate/precise) collected = **No** (processed on device; sent only to map/routing services you choose), no data shared for ads, no account.

## Important
* The key in `app/komaki-debug.keystore` is public. It is only for the GitHub APK. Never use it for Play.
* People who installed the GitHub APK cannot update to the Play version over it (different signing key); they must uninstall once (use Back up data first).
