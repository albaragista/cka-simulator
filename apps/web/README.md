# Web frontend configuration

Local development keeps the API same-origin by default (`/api/...` and
`ws(s)://<frontend-host>/ws/terminal`); Vite's existing `/api` and `/ws` proxy
handles the local backend. For a production build, set both build-time values:

```text
VITE_API_BASE_URL=https://<backend-host>
VITE_WS_BASE_URL=wss://<backend-host>
```

Production rejects missing, malformed, insecure, credential-bearing, queried,
or fragmented endpoint URLs. These values only select network destinations;
they are not a security boundary and must not contain secrets. The backend
must allow the deployed frontend origin in CORS, set
`Access-Control-Allow-Credentials: true`, and return a specific
`Access-Control-Allow-Origin` (never `*`) for credentialed REST requests. The
WebSocket endpoint must likewise authenticate the browser session and accept
the deployed frontend origin according to the backend's origin policy.

Vercel Preview and Production builds both require these values as owner-supplied
Vercel Project Environment Variables available to the Docker build. `VERCEL_URL`
and `VERCEL_BRANCH_URL` are never used as backend origins; missing values fail
closed, so hosted previews require the real backend origins before building.
