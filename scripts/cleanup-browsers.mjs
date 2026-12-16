// 只清理**我们自己起过**的浏览器：认 cdp-endpoint.json 里记的 pid + profileDir，
// 并核对进程命令行确实带着该 profile，别的一概不碰（PID 被复用时不会误杀）。
// 用法：node scripts/cleanup-browsers.mjs [--dry] [--clear-brake]
import fs from "node:fs"
import path from "node:path"
import { verifyOwnedProcess, killProcessTree } from "../src/chromium.mjs"

const dry = process.argv.includes("--dry")
const clearBrake = process.argv.includes("--clear-brake")
const home = process.env.USERPROFILE || process.env.HOME || ""
const dirs = [
  ...(process.env.DIA_STATE_DIR ? [process.env.DIA_STATE_DIR] : []),
  path.join(home, ".config", "magpie", "dia"),
]
const seen = new Set()
for (const dir of new Set(dirs)) {
  const file = path.join(dir, "cdp-endpoint.json")
  if (!fs.existsSync(file)) continue
  let record
  try {
    record = JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    continue
  }
  const pid = Number(record?.pid)
  const profileDir = String(record?.profileDir || "")
  if (!Number.isInteger(pid) || pid <= 0 || seen.has(pid)) continue
  seen.add(pid)
  let alive = true
  try {
    process.kill(pid, 0)
  } catch {
    alive = false
  }
  if (!alive) {
    console.log(`skip ${pid}（进程已退出）`)
    if (!dry) {
      try {
        fs.rmSync(file, { force: true })
        console.log(`removed stale ${path.basename(file)}`)
      } catch {
        // ignore
      }
    }
    continue
  }
  if (!verifyOwnedProcess(pid, profileDir)) {
    console.log(`skip ${pid}（无法核对命令行属于本插件 profile，不杀）`)
    continue
  }
  if (dry) {
    console.log(`would stop ${pid}`)
    continue
  }
  if (killProcessTree(pid)) console.log(`stopped ${pid}`)
  else console.log(`failed ${pid}`)
  try {
    fs.rmSync(file, { force: true })
  } catch {
    // ignore
  }
}
console.log("done")

if (clearBrake) {
  let removed = 0
  for (const dir of new Set(dirs)) {
    for (const name of ["refresh-brake.json", "chat-brake.json", "probe-brake.json", "probe-brake.json.lock"]) {
      const file = path.join(dir, name)
      if (!fs.existsSync(file)) continue
      if (dry) {
        console.log(`would remove ${file}`)
        continue
      }
      try {
        fs.rmSync(file, { force: true })
        removed += 1
        console.log(`removed ${file}`)
      } catch {
        console.log(`failed ${file}`)
      }
    }
  }
  console.log(removed || dry ? "brake cleared" : "no brake record")
}
