# SC Overlay widgets in GameGlass on iPad

This optional companion serves the existing SC Overlay widget pages over local HTTPS. It adds a landscape layout when the URL contains `?tablet=1`. SC Overlay continues running normally on the gaming PC, and its desktop windows use the existing layout.

## Choose an access mode

| Mode | What someone on an allowed device can do |
| --- | --- |
| Read-only (default) | View Mission Tracker, Mining Scanner, Hauling, and the selected infographic. Page-local controls such as Fit and 1:1 still work. Hauling views that require submitting a plan request need pairing. |
| Paired | Use those displays plus Journal, Twitch Chat, and SC Overlay Chat. A paired link permits only the listed widget actions, including sending chat, editing the Journal, changing mining targets, and requesting hauling plans. Unpaired visitors retain the read-only displays. |

Both modes run on the LAN. Pairing authorizes actions in SC Overlay, independent of game controls. Twitch uses the channel and account already configured on the desktop. Journal saves replace the full note list, so edit notes from one device at a time. Global settings and Twitch login/logout stay on the desktop.

## Set up HTTPS

1. Start SC Overlay on the gaming PC. The helper connects to its usual local port, 8778. Reserve a LAN IP for this PC in your router. The example below uses `192.168.1.50`.
2. Install Node.js 22 or later and [mkcert](https://github.com/FiloSottile/mkcert). Run the following from this directory in a POSIX shell (Linux examples).

   ```sh
   export SC_GAMEGLASS_HOST=192.168.1.50
   export SC_GAMEGLASS_STATE="$HOME/.local/state/sc-overlay-gameglass"
   umask 077
   mkdir -p "$SC_GAMEGLASS_STATE"
   mkcert -cert-file "$SC_GAMEGLASS_STATE/server.pem" -key-file "$SC_GAMEGLASS_STATE/server.key" "$SC_GAMEGLASS_HOST"
   node server.cjs
   ```

3. Permit inbound TCP 8443 on your home LAN in the PC firewall. Leave router port forwarding off. Where you want the HTTPS gateway to be the only LAN route, restrict incoming TCP 8778 to the PC itself. SC Overlay deliberately provides its own HTTP browser-source routes, independently of this helper.
4. Transfer only the CA certificate, `rootCA.pem` from the directory printed by `mkcert -CAROOT`, to each iPad. Install the downloaded certificate profile in Settings, then enable full trust under **Settings → General → About → Certificate Trust Settings**. Keep the CA signing key and the server key private. [Apple's certificate trust instructions](https://support.apple.com/en-us/102390)
5. Open `https://192.168.1.50:8443/missions.html?tablet=1` directly in iPad Safari. After it opens without a certificate warning, paste it into **GameGlass Forge → Insert → WebEmbed**. Size the embed to fill the Shard. A 1024 × 768 landscape Shard matches a 4:3 iPad. [GameGlass WebEmbed guide](https://support.gameglass.gg/en/articles/8438331-webembeds)

Other read-only paths are `/mining.html?tablet=1`, `/hauling.html?tablet=1`, and `/bindingwidget.html?tablet=1`. The infographic uses the image selected in desktop settings.

## Pair up to four iPads

Keep the same host and state environment variables from setup. Stop the read-only helper, then run:

```sh
node pair.cjs "$SC_GAMEGLASS_HOST" "$SC_GAMEGLASS_STATE"
SC_GAMEGLASS_MODE=paired node server.cjs
```

Open `ipad-links.md` in the private state directory. For each iPad, paste the URLs from its section into its private GameGlass Shards, including the full `#pair=…` fragment. Treat a paired URL like a password: anyone who has it can act as that iPad, including reading private chat. Keep links out of public Shards, screenshots, and Git. To revoke one iPad, remove its entry from `paired-devices.json` and restart the helper. To keep the service running after reboot, start the same command and environment from your desktop launcher or user service.
