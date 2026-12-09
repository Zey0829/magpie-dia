// 只清理**我们自己起过**的浏览器：认 cdp-endpoint.json 里记的 pid，别的一概不碰。
// 用法：node scripts/cleanup-browsers.mjs [--dry] [--clear-brake]
//
//   --clear-brake  把续期冷却记录删掉。
//                  什么时候用：换了节点、换了账号、或者确定上游已经不拦了，却还在等冷却。
//                  只删「冷却」这一个缓存文件，不动设备身份与登录态。
import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"

const dry = process.argv.includes("--dry")
const clearBrake = process.argv.includes("--clear-brake")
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
    // 记录指向的进程已经不在了 —— 这条记录本身就是垃圾，删掉省得下一轮白探一次
    console.log(`skip ${pid}（不是浏览器，或已经退出）`)
    if (!dry) {
      try {
        fs.rmSync(file, { force: true })
        console.log(`removed stale ${path.basename(file)}`)
      } catch {
        // 删不掉就算了
      }
    }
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

if (clearBrake) {
  let removed = 0
  for (const dir of new Set(dirs)) {
    const file = path.join(dir, "refresh-brake.json")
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
  console.log(removed || dry ? "brake cleared" : "no brake record")
}
