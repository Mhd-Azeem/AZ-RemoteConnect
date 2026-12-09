# Cloudflare relay — Windows 0.6.1

Live endpoint: `wss://az-remoteconnect.azeem07.workers.dev/`

This relay was deployed to **Azeem07**, account
`2e5850f6c277ae520ab55616663cad1c`. Its Workers & Pages dashboard showed no projects
and 0/100,000 requests before deployment. The other Cloudflare account containing
the existing API Workers was not modified. Keep this account ID pinned in the
Wrangler configuration so deployments stay isolated from those applications.

## Free-tier operation

Uses Workers Free and a SQLite-backed Durable Object, with the Hibernation
WebSocket API. Device registration and session authorization live in SQLite;
socket attachments restore connections after hibernation. No polling loop or
periodic timer keeps the object awake. Pending authorization and session expiry
use Durable Object alarms. Each attended session lasts at most two hours.

This is an ongoing free tier with daily quotas, not unlimited or guaranteed
forever hosting. Workers count WebSocket upgrades as requests, not each stream
message. Durable Objects have separate request, duration and storage quotas.
On the Free plan, operations can fail until the quota resets at 00:00 UTC.
Do not activate Workers Paid or add billing products without the owner's approval.

The relay forwards opaque inner TLS records. It remains trusted for the initial
device-ID-to-certificate directory. Registration secrets and session tickets are
hashed before storage; no desktop/input payloads or credentials are logged.
This is a small personal development preview, not a security-audited public
remote-access product. Limits: 256 registered IDs, 32 open sockets, 12 sockets
per source IP and 5 MiB/s per tunnel direction. Host approval is mandatory.

## Develop and deploy

From this directory, run `npm ci`, `npm test`, and `npm run dev`. Node 24 is used
by the unit tests for SQLite. Wrangler runs the actual Workers runtime locally.
Cloudflare credentials belong in Wrangler's authentication storage, never in
this repository, the EXE or a chat message. Use a suitably scoped authenticated
Wrangler profile, verify `wrangler whoami`, and keep the configured account ID.
Then run `npm run deploy` and verify `/healthz` over HTTPS.

The Windows build embeds the endpoint via `windows/Directory.Build.props`.
`build-internet.ps1 -RelayUrl 'wss://YOUR-RELAY/'` can explicitly override it.
Distribute only the self-contained Windows executable to users.

## Validation

Five tests cover identity persistence after simulated hibernation, bad secrets,
authorization, one-use tickets, opaque duplex data, timeout, request throttling
and revocation on control disconnect. The existing Windows integration harness
also passed against Wrangler's local runtime and the **live public endpoint**:
two clients registered, host approval occurred, inner TLS authenticated, a real
desktop JPEG was received and decoded, and the viewer's ID survived reconnect.
The configured WPF app was visually checked online with an eight-digit ID and
the server setup field hidden. No cross-country physical-PC test was performed.

Deployment on 2026-12-09: `e797e32c-8fb1-4e0a-b588-58dfd5ec3c3e`.
