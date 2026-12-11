# Tailnet access for Graphview (phone access)

## Phone URL

    https://myhost.tailnet.ts.net/

## Current `tailscale serve status`

```
https://myhost.tailnet.ts.net (tailnet only)
|-- / proxy http://127.0.0.1:4317
```

Serve was configured by this step with `tailscale serve --bg http://127.0.0.1:4317`.
No prior serve config existed, so nothing was overwritten. HTTPS was already
enabled for the tailnet; Tailscale did not ask for any admin-console step.

Note: the CLI prints a version-mismatch warning (client 1.106.4 vs tailscaled
1.104.7). It is harmless for `serve`, but updating tailscaled would remove it.

## Safety verification (done)

With the **old** server still running (it has no tailnet support yet):

    curl -sS -o /dev/null -w '%{http_code}' https://myhost.tailnet.ts.net/
    # 403
    curl -sS https://myhost.tailnet.ts.net/
    # forbidden host

This proves that `tailscale serve` forwards the `Host: myhost.tailnet.ts.net`
header unchanged, so the server's host check is effective. Anyone on the tailnet
currently gets 403, not the app. No reset was needed.

Note the converse: because the proxy forwards `Host` unchanged, a tailnet client
can spoof `Host: 127.0.0.1`. The server therefore never treats a request carrying
a `Tailscale-User-Login` header as local, whatever its `Host` says — such requests
must name an allowed remote host and an allowed user. Only requests with no
identity header and a local `Host` are local; a missing `Host` is refused when
remote access is on (with remote access off and no identity header it is treated
as local, as before).

## What you must do next (after this graph merges)

1. Stop the currently running Graphview server (the old code).
2. From the repository root, run:

       make run

   This builds the app, makes sure `tailscale serve` proxies to it, prints the
   phone URL and starts the server in tailnet mode (`GRAPHVIEW_TAILSCALE=1`).
   Ctrl+C stops it. `make serve-off` turns phone access off again. The server still binds
   `127.0.0.1` and only answers the ts.net host for your own Tailscale login
   (`me@example.com`; set the real login in local configuration). Requests from other tailnet users, including
   shared-in users, get 403.
3. On the iPhone, connect the Tailscale app, then open
   `https://myhost.tailnet.ts.net/`.
4. Optional: Safari → Share → Add to Home Screen.

## Verify the identity check

After step 2 above:

- From the Mac/desktop (your login): `curl -sS https://myhost.tailnet.ts.net/`
  should return the app (200).
- From a tailnet device signed in as another user, the same request should
  return 403 (`forbidden`/identity reason).
- Without the Tailscale app connected on the phone, the URL won't resolve at all.

With the **old** server (current state) every request returns 403 `forbidden host`.

## Turn everything off

    tailscale serve reset        # removes the HTTPS proxy entirely
    tailscale serve status       # should report "No serve config"

Then stop the Graphview server. Access is gone immediately; nothing else on the
tailnet is exposed.

## Limitations

- The container panel is not available from the phone (see README "Phone access
  over Tailscale").
