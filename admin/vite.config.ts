import { defineConfig } from "vite"

const listen = process.env.SANGUINE_LISTEN ?? "127.0.0.1:8080"
const address = /^(127\.0\.0\.1|\[::1\]):([0-9]{1,5})$/.exec(listen)
if (!address || Number(address[2]) < 1 || Number(address[2]) > 65535) {
  throw new Error("SANGUINE_LISTEN must be a loopback address and port.")
}

const server = {
  host: "127.0.0.1",
  strictPort: true,
  cors: false,
  proxy: { "^/v1(?:/|\\?|$)": "http://" + listen },
}

export default defineConfig({
  base: "/admin/",
  appType: "spa",
  server,
  preview: server,
})
