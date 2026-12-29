import { defineConfig, type ServerOptions } from "vite"

const listen = process.env.SANGUINE_LISTEN ?? "127.0.0.1:8080"
const address = /^(127\.0\.0\.1|\[::1\]):([0-9]{1,5})$/.exec(listen)
if (!address || Number(address[2]) < 1 || Number(address[2]) > 65535) {
  throw new Error("SANGUINE_LISTEN must be a loopback address and port.")
}

const server = {
  host: "127.0.0.1",
  strictPort: true,
  cors: false,
  headers: {
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  },
  proxy: {
    "^/v1(?:/|\\?|$)": {
      target: "http://" + listen,
      configure(proxy) {
        // Blood rejects every Origin. Only translate this listener's own browser requests.
        proxy.on("proxyReq", (outgoing, request) => {
          const host = "127.0.0.1:" + request.socket.localPort
          if (request.headers.host === host && request.headers.origin === "http://" + host) {
            outgoing.removeHeader("origin")
          }
        })
      },
    },
  },
} satisfies ServerOptions

export default defineConfig({
  base: "/admin/",
  appType: "spa",
  server,
  preview: server,
})
