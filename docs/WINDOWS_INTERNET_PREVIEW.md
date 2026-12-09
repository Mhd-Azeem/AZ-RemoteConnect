> Historical 0.6.0 hosting preparation. For the deployed 0.6.1 free relay, see [cloudflare/README.md](../cloudflare/README.md).

# Windows internet preview (0.6.0)

Locally built development preview based on upstream commit
88e683c80dd34c744b70b745413ab9041ce1bd3c. This is separate from the 0.5.2 LAN/VPN
release. No public server is deployed by this package.

## Use after the server is hosted

1. Run the same Windows x64 EXE on both PCs. Users need no separate VPN, .NET,
   Node.js, Docker or router port forwarding. Keep both PCs awake and online.
2. Each app displays an eight-digit ID. Enter the other PC's ID and click Connect.
3. The receiving PC must approve screen, mouse and keyboard access. Decline is
   the default. Only approve someone you expect and trust.
4. Either side can End session. Go offline or close the app to stop access.

IDs persist for a Windows user profile on this relay. Registration credentials
are protected with Windows DPAPI. Keep the server database and the local profile
and certificate intact. Copying only the EXE to another PC creates a new ID.

## Host the server once

You operate this infrastructure; users only install your app. You need a Linux
server with Docker Compose, a domain pointing to it, and inbound TCP 80 and 443.
A new server and domain may incur costs.

1. Copy the `server` folder to your server and install Docker with Compose.
2. Copy `server/.env.example` to `server/.env`; set `AZ_DOMAIN` to your real
   hostname, for example `remote.your-domain.com` (without scheme or slash).
3. In `server`, run `docker compose up -d --build`. Caddy obtains and renews the
   public HTTPS certificate. Do not publish the internal Node port 8787.
4. Verify `https://YOUR-HOST/healthz` returns `ok`. Check service logs.
5. Securely back up the `device-data` volume and preserve Caddy's volumes.
6. Test two PCs on different external networks before relying on international
   access. Public hosting and country-to-country use have not been tested here.

The Docker/Caddy configuration is supplied but was not executed in this Windows
workspace. All traffic goes through the relay, so plan bandwidth and egress
charges. The initial limits are 10,000 registered devices and 12 concurrent
sockets per source address. Behind the included proxy, the socket limit applies
to the entire relay: this is a small private pilot. Public operation needs
enrollment controls, proxy-aware quotas, monitoring and additional security review.

## Build the final standalone app

On a Windows build PC with .NET 8 SDK, Python and Pillow, from the repository root:

    ./build-internet.ps1 -RelayUrl 'wss://YOUR-HOST'

Distribute `publish/internet/AZRemoteConnect.exe` to both users. The server address
is embedded and its setup field is hidden. The supplied unconfigured preview EXE
instead has a setup field where you can enter your deployed `wss://YOUR-HOST`
without rebuilding. Public connections require a valid HTTPS certificate. Plain
WebSockets are accepted only on loopback for local development.

## Features and limits

- Eight-digit IDs, saved identity, explicit consent, screen viewing, mouse
  movement/click/drag/right click/wheel, text and common keyboard shortcuts.
- Outbound WebSocket tunnels, one-use random tickets, bounded approval/attach
  times, basic rate limits, one session per device and disconnect cleanup.
- TLS inside the tunnel encrypts screen and input bytes. The host certificate
  must match the authenticated relay's device directory. The relay is trusted
  for device identity; there is no independent out-of-band identity check.
  This is an unaudited development preview, not a production AnyDesk replacement.
- Attended sessions only. No unattended service, login-screen or UAC secure
  desktop control, reboot, automatic reconnect, file transfer, clipboard sync
  or PC-to-PC audio. Windows may block input to elevated applications.
- JPEG screen frames rather than hardware video encoding. Start with Data saver
  on slower links. International performance has not been measured.
- After an outage, click Go online to reconnect. Every new session needs approval.
- Replacing or renewing the Windows certificate changes identity and requires a
  controlled registration reset. Current certificates last three years.
- The EXE is self-contained and unsigned.

## Validation

Run `npm ci --prefix server --ignore-scripts` and `npm test --prefix server`.
Four real relay tests cover stable/unique IDs, hashed credentials, incorrect
secret rejection, approval gating, duplex traffic, one-use tickets, disconnect
cleanup, decline, timeout, unavailable IDs and request throttling.

Build `tests/WindowsRelay/WindowsRelay.csproj`; start `node tests/run-relay.js`;
run the test DLL with `ws://127.0.0.1:18787`. The test registers two Windows
clients with separate DPAPI identities, obtains host approval, authenticates
inner TLS, receives and decodes a real desktop JPEG, ends the session, and checks
ID persistence after reconnect. No remote input is injected by this test.

The WPF app and self-contained win-x64 executable were built successfully.
Startup now opens InternetWindow; the previous LAN UI remains in source.
Android has not been adapted for this protocol and is outside this preview.

The former automatic mixed-platform release workflow now builds Windows internet
preview artifacts only. It does not publish a GitHub release or claim Android
compatibility. A manual run can embed the deployed relay URL.
