// 只清理**我们自己起过**的浏览器：认 cdp-endpoint.json 里记的 pid，别的一概不碰。
// 用法：node scripts/cleanup-browsers.mjs [--dry]
import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"

const dry = process.argv.includes("--dry")
const home = process.env.USERPROFILE || process.env.HOME || ""
const dirs = [
  path.join(home, ".config", "magpie", "dia"),
  ...(process.env.DIA_STATE_DIR ? [process.env.DIA_STATE_DIR] : []),
]

const seen = new Set()
for (const dir of dirs) {
  const file = path.join(dir, "cdp-endpoint.json")
  if (!fs.existsSync(file)) continue
  let record
  try {
    record = JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    continue
  }
  const pid = Number(record?.pid)
  if (!Number.isInteger(pid) || pid <= 0 || seen.has(pid)) continue
  seen.add(pid)
  let name = ""
  try {
    name = execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8" })
  } catch {
    name = ""
  }
  const isBrowser = /msedge\.exe|chrome\.exe|chromium/i.test(name)
  if (!isBrowser) {
    console.log(`skip ${pid}（不是浏览器，或已经退出）`)
    continue
  }
  if (dry) {
    console.log(`would stop ${pid}`)
    continue
  }
  try {
    execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" })
    console.log(`stopped ${pid}`)
  } catch {
    console.log(`failed ${pid}`)
  }
}
console.log("done")
