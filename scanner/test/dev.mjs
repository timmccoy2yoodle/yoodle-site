// Local stand-in for Netlify: serves the same handlers on a port so the whole flow can be tested without deploying.
// LOCAL_STORE=/tmp/x ALLOW_LOCAL=1 ADMIN_KEY=a HOOK_TOKEN=h INTERNAL_KEY=i node test/dev.mjs
import http from "node:http"
import app from "../netlify/functions/app.mjs"
import run from "../netlify/functions/scan-run.mjs"

const PORT = Number(process.env.PORT) || 8799
http.createServer(async (q, s) => {
  const chunks = []; for await (const c of q) chunks.push(c)
  const req = new Request(`http://localhost:${PORT}${q.url}`, { method: q.method, headers: q.headers, body: ["GET", "HEAD"].includes(q.method) ? undefined : Buffer.concat(chunks) })
  if (q.url.startsWith("/scan-run")) { run(req).catch(console.error); s.writeHead(202); return s.end() } // background: answer now, work after
  const res = await app(req, { ip: q.socket.remoteAddress })
  s.writeHead(res.status, Object.fromEntries(res.headers)); s.end(Buffer.from(await res.arrayBuffer()))
}).listen(PORT, () => console.log("dev scanner on " + PORT))
