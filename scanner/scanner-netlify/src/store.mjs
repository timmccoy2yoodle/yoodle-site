// Where requests and reports are kept: Netlify Blobs in production, a local folder when LOCAL_STORE is set (tests).
import { getStore } from "@netlify/blobs"
import fs from "node:fs"
import path from "node:path"

export const env = (k) => globalThis.Netlify?.env?.get(k) ?? process.env[k]
const local = () => process.env.LOCAL_STORE
const blobs = () => getStore({ name: "scanner", consistency: "strong" })
const file = (key) => path.join(local(), encodeURIComponent(key) + ".json")

export async function get(key) {
  if (local()) return fs.existsSync(file(key)) ? JSON.parse(fs.readFileSync(file(key), "utf8")) : null
  return await blobs().get(key, { type: "json" })
}
export async function set(key, value) {
  if (local()) { fs.mkdirSync(local(), { recursive: true }); fs.writeFileSync(file(key), JSON.stringify(value)); return }
  await blobs().setJSON(key, value)
}
export async function del(key) {
  if (local()) { fs.rmSync(file(key), { force: true }); return }
  await blobs().delete(key)
}
export async function keys(prefix) {
  if (local()) return fs.existsSync(local()) ? fs.readdirSync(local()).map((f) => decodeURIComponent(f.replace(/\.json$/, ""))).filter((k) => k.startsWith(prefix)) : []
  const { blobs: list } = await blobs().list({ prefix })
  return list.map((b) => b.key)
}
