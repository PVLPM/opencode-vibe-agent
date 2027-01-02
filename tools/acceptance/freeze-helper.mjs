// Process-tree control for the frozen scenarios in canned-live.mjs, run under Bun on Windows.
//
// Reads one JSON command per line on stdin and writes one JSON answer per line to stdout.
// A command names processes only by PID (or by a tree root's PID); it never searches by image
// name, so processes this run did not start are never touched.
//
//   { cmd: "tree", roots: [pid, ...] } -> { tree: [{ pid, ppid, name, path }] }  descendants only
//   { cmd: "suspend", pid }            -> { pid, pids, results }  NtSuspendProcess on pid and descendants
//   { cmd: "resume", pid }             -> { pid, pids, results }  NtResumeProcess on the same set
//   { cmd: "alive", pids: [pid, ...] } -> { alive: { <pid>: boolean } }
//   { cmd: "list" }                    -> { suspended: [[root, pids], ...] }

import { dlopen, FFIType, ptr } from "bun:ffi"

const kernel32 = dlopen("kernel32.dll", {
  OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
  CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
  CreateToolhelp32Snapshot: { args: [FFIType.u32, FFIType.u32], returns: FFIType.ptr },
  Process32FirstW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  Process32NextW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  QueryFullProcessImageNameW: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  GetProcessTimes: {
    args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
})
const ntdll = dlopen("ntdll.dll", {
  NtSuspendProcess: { args: [FFIType.ptr], returns: FFIType.i32 },
  NtResumeProcess: { args: [FFIType.ptr], returns: FFIType.i32 },
})

const TH32CS_SNAPPROCESS = 0x2
const PROCESS_TERMINATE_QUERY = 0x1000
const PROCESS_SUSPEND_RESUME = 0x0800
const ENTRY_SIZE = 568

function imagePath(pid) {
  const handle = kernel32.symbols.OpenProcess(PROCESS_TERMINATE_QUERY, 0, pid)
  if (!handle) return ""
  try {
    const buffer = Buffer.alloc(2048 * 2)
    const size = Buffer.alloc(4)
    size.writeUInt32LE(2048, 0)
    if (!kernel32.symbols.QueryFullProcessImageNameW(handle, 0, ptr(buffer), ptr(size))) return ""
    return buffer.toString("utf16le", 0, size.readUInt32LE(0) * 2)
  } finally {
    kernel32.symbols.CloseHandle(handle)
  }
}

/** Process creation time in Unix milliseconds, or null. */
function createdAt(pid) {
  const handle = kernel32.symbols.OpenProcess(PROCESS_TERMINATE_QUERY, 0, pid)
  if (!handle) return null
  try {
    const times = [Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8)]
    const ok = kernel32.symbols.GetProcessTimes(handle, ptr(times[0]), ptr(times[1]), ptr(times[2]), ptr(times[3]))
    if (!ok) return null
    return Number((times[0].readBigUInt64LE(0) - 116444736000000000n) / 10000n)
  } finally {
    kernel32.symbols.CloseHandle(handle)
  }
}

function processes() {
  const snapshot = kernel32.symbols.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
  if (!snapshot || snapshot === -1) throw new Error("CreateToolhelp32Snapshot failed")
  const entry = Buffer.alloc(ENTRY_SIZE)
  entry.writeUInt32LE(ENTRY_SIZE, 0)
  const list = []
  try {
    let ok = kernel32.symbols.Process32FirstW(snapshot, ptr(entry))
    while (ok) {
      list.push({
        pid: entry.readUInt32LE(8),
        ppid: entry.readUInt32LE(32),
        name: entry.toString("utf16le", 44, 44 + 520).split("\0")[0],
      })
      ok = kernel32.symbols.Process32NextW(snapshot, ptr(entry))
    }
  } finally {
    kernel32.symbols.CloseHandle(snapshot)
  }
  return list
}

function descendants(roots) {
  const all = processes()
  const children = new Map()
  for (const entry of all) {
    const list = children.get(entry.ppid) ?? []
    list.push(entry)
    children.set(entry.ppid, list)
  }
  const seen = new Set()
  const out = []
  const queue = [...roots]
  while (queue.length > 0) {
    const pid = queue.shift()
    if (seen.has(pid)) continue
    seen.add(pid)
    const entry = all.find((candidate) => candidate.pid === pid)
    out.push(entry ?? { pid, ppid: 0, name: "" })
    for (const child of children.get(pid) ?? []) queue.push(child.pid)
  }
  return out
}

function switchProcess(pid, call) {
  const handle = kernel32.symbols.OpenProcess(PROCESS_SUSPEND_RESUME, 0, pid)
  if (!handle) return { pid, ok: false, status: null }
  try {
    const status = call(handle)
    return { pid, ok: status === 0, status }
  } finally {
    kernel32.symbols.CloseHandle(handle)
  }
}

function alive(pid) {
  const handle = kernel32.symbols.OpenProcess(PROCESS_TERMINATE_QUERY, 0, pid)
  if (!handle) return false
  kernel32.symbols.CloseHandle(handle)
  return true
}

const suspended = new Map()

function handle(command) {
  if (command.cmd === "tree") {
    const tree = command.roots
      .map(Number)
      .flatMap((root) => descendants([root]).slice(1))
      .map(({ pid, ppid, name }) => ({ pid, ppid, name, path: imagePath(pid), created: createdAt(pid) }))
    return { tree }
  }
  if (command.cmd === "suspend") {
    const root = Number(command.pid)
    const pids = descendants([root]).map((entry) => entry.pid)
    const results = pids.map((pid) => switchProcess(pid, ntdll.symbols.NtSuspendProcess))
    suspended.set(root, pids)
    return { pid: root, pids, results }
  }
  if (command.cmd === "resume") {
    const root = Number(command.pid)
    const pids = command.pids ?? suspended.get(root) ?? [root]
    const results = pids.map((pid) => switchProcess(pid, ntdll.symbols.NtResumeProcess))
    suspended.delete(root)
    return { pid: root, pids, results }
  }
  if (command.cmd === "alive") {
    return { alive: Object.fromEntries(command.pids.map((pid) => [pid, alive(Number(pid))])) }
  }
  if (command.cmd === "list") {
    return { suspended: [...suspended.entries()] }
  }
  return { error: `unknown command ${JSON.stringify(command.cmd)}` }
}

let buffered = ""
for await (const chunk of Bun.stdin.stream()) {
  buffered += new TextDecoder().decode(chunk)
  let newline
  while ((newline = buffered.indexOf("\n")) !== -1) {
    const line = buffered.slice(0, newline).trim()
    buffered = buffered.slice(newline + 1)
    if (line === "") continue
    let answer
    try {
      answer = handle(JSON.parse(line))
    } catch (error) {
      answer = { error: String(error) }
    }
    process.stdout.write(`${JSON.stringify(answer)}\n`)
  }
}
