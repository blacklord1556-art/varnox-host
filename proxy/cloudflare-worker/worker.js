// Varnox Host — Cloudflare Worker proxy
//
// Proxies https://varnox.blacklord.tech to the central Varnox site
// running on InstaBox, with NO VPS, NO boxd, and NO Cloudflare
// Tunnel / Zero Trust (Tunnel activation asks for a payment method
// on file, even for the Free plan — this Worker does not).
//
//   visitor → https://varnox.blacklord.tech
//     → Cloudflare Worker (this file)
//     → https://3000-<id>.instabox.tech  (published port 3000)
//     → central Varnox backend on the InstaBox machine (Node :3000)
//
// The one rule that matters: InstaBox routes a request to the right
// published port BY THE HOST HEADER, so this Worker must send the
// port's own hostname as Host — NOT varnox.blacklord.tech.
// Your custom domain is carried separately in X-Original-Host.
//
// No secrets in this file. No API keys, no tokens.

// ── Replace this if the published port ever changes ──────────────
// UPSTREAM_HOST is the hostname of the published port, WITHOUT the
// https:// and WITHOUT a trailing slash. It is the machine ID
// WITHOUT the "m_" prefix, e.g. for machine m_agrhxbjsoerweubom5ul5tk73m:
//   3000-agrhxbjsoerweubom5ul5tk73m.instabox.tech
// Get the exact value from the InstaBox dashboard / Ports tab, or
// from the URL printed when you publish port 3000. Do NOT put
// varnox.blacklord.tech here — that is CUSTOM_DOMAIN below.
const UPSTREAM_HOST = "3000-agrhxbjsoerweubom5ul5tk73m.instabox.tech";

// The domain visitors use. Used for X-Original-Host and for
// rewriting Location headers that point back at the InstaBox host.
const CUSTOM_DOMAIN = "varnox.blacklord.tech";

const UPSTREAM_ORIGIN = `https://${UPSTREAM_HOST}`;

export default {
  async fetch(request, env, ctx) {
    // Build the upstream URL: same path + query string as the
    // visitor asked for, on the InstaBox host.
    const incoming = new URL(request.url);
    const upstreamUrl = `${UPSTREAM_ORIGIN}${incoming.pathname}${incoming.search}`;

    // Copy the visitor's headers, then override the ones InstaBox
    // and the backend need. Do NOT copy Host from the visitor —
    // InstaBox would then have no way to route the request.
    const headers = new Headers(request.headers);
    headers.set("Host", UPSTREAM_HOST);
    headers.set("X-Original-Host", CUSTOM_DOMAIN);
    headers.set("X-Forwarded-Host", UPSTREAM_HOST);
    headers.set("X-Forwarded-Proto", "https");
    // X-Forwarded-For is set by Cloudflare automatically; leave it.
    // Cloudflare also adds CF-Connecting-IP (the visitor's real IP);
    // leave that header alone so the backend can see it.

    // Optional: private published port only.
    // If port 3000 is published as PRIVATE in InstaBox, uncomment
    // the next line AND set a Worker secret named
    // INSTABOX_PORT_TOKEN (Workers & Pages → your Worker → Settings
    // → Variables → Add variable, type Secret). Never hardcode the
    // token here, and never paste it in chat.
    // if (env.INSTABOX_PORT_TOKEN) {
    //   headers.set("Authorization", `Bearer ${env.INSTABOX_PORT_TOKEN}`);
    // }

    // GET / HEAD have no body; everything else forwards the body
    // as a stream — do NOT await request.text() / .json() here,
    // or uploads and SSE would break.
    const hasBody = request.method !== "GET" && request.method !== "HEAD";

    let upstreamResponse;
    try {
      upstreamResponse = await fetch(upstreamUrl, {
        method: request.method,
        headers,
        body: hasBody ? request.body : undefined,
        // Let Cloudflare follow no redirects itself: the backend's
        // redirect (e.g. /login) must reach the browser, rewritten
        // below, so the browser sees varnox.blacklord.tech.
        redirect: "manual",
      });
    } catch (err) {
      // The InstaBox machine is down / paused, or the upstream
      // could not be reached at all. The Worker cannot wake it —
      // that is keep-it-alive's job. Say so plainly, don't fake it.
      return new Response(
        "Varnox Host is temporarily unavailable — the InstaBox machine " +
          "is paused or offline. It should come back once keep-it-alive " +
          "wakes it. Please try again in a few minutes.",
        {
          status: 503,
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "no-store",
          },
        }
      );
    }

    // Pass the upstream response through unchanged: same status,
    // same headers, same BODY AS A STREAM. This is what makes the
    // live-log SSE stream work — the body is never buffered here,
    // so events flow to the browser as the backend sends them.
    const responseHeaders = new Headers(upstreamResponse.headers);

    // Rewrite redirects that point at the InstaBox host so the
    // browser stays on the custom domain.
    // e.g. Location: https://3000-...instabox.tech/login
    //   → Location: https://varnox.blacklord.tech/login
    const location = responseHeaders.get("Location");
    if (location && location.startsWith(UPSTREAM_ORIGIN)) {
      responseHeaders.set(
        "Location",
        `https://${CUSTOM_DOMAIN}${location.slice(UPSTREAM_ORIGIN.length)}`
      );
    }

    // Cookies: pass through exactly as InstaBox / the backend set
    // them. Do NOT add a Domain attribute — InstaBox strips Domain
    // and adds Secure, so the browser keeps the cookie for exactly
    // varnox.blacklord.tech, over HTTPS only. That is the correct
    // behaviour; do not "fix" it.

    return new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: responseHeaders,
    });
  },
};
