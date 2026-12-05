// The client identity (ARCHITECTURE §3.3): the name and version this plugin announces as
// Vibe's ACP client, which Vibe reports upstream.
//
// It is read from the package manifest, so a release bump is the only edit that moves it.
// A literal kept here once read 0.1.0 while the package shipped 0.2.0.
//
// The `prestart` option is the other decision here: the spare child is on by default, and
// the switch that turns it off is read before any runtime is started (§3.1).

import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import {
  ALLOW_PAYG_REFUSAL,
  CLIENT_INFO,
  CONTAINMENT_REFUSAL,
  PACKAGE_NAME,
  PRESTART_REFUSAL,
  isAllowPayg,
  isContainment,
  isPrestart,
} from "../src/config.ts"

/** The manifest this package ships as, read independently of the plugin. */
const MANIFEST = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))

describe("the client identity", () => {
  test("it reports the version the package ships as", () => {
    expect(MANIFEST.version).toBeString()
    expect(CLIENT_INFO.version).toBe(MANIFEST.version)
  })

  test("it reports the package name rather than a second literal", () => {
    expect(CLIENT_INFO.name).toBe(MANIFEST.name)
    expect(PACKAGE_NAME).toBe(MANIFEST.name)
  })
})

describe("the prestart option", () => {
  // What the guard answers is whether the value is usable, not what the spare then does:
  // absent and either boolean are usable, everything else is activation's refusal. Absent
  // resolves to on at that call site, which is the one thing the guard cannot say.
  test.each([
    [undefined, true],
    [true, true],
    [false, true],
    ["yes", false],
    [1, false],
    [null, false],
  ])("isPrestart(%p) is %p", (value, expected) => {
    expect(isPrestart(value)).toBe(expected)
  })

  test("the refusal names the option and the two values it takes", () => {
    // Activation raises this exact sentence, so it is what a user has to act on. A stray
    // string is a configuration error, never a silently enabled spare.
    expect(PRESTART_REFUSAL).toBe("vibe-agent: the `prestart` plugin option must be true or false")
  })
})

describe("the allowPayg option", () => {
  // Same shape as `prestart`: absent and either boolean are usable, and the call site
  // resolves absent to off, which the guard cannot say.
  test.each([
    [undefined, true],
    [true, true],
    [false, true],
    ["true", false],
    [1, false],
    [null, false],
  ])("isAllowPayg(%p) is %p", (value, expected) => {
    expect(isAllowPayg(value)).toBe(expected)
  })

  test("the refusal names the option and keeps the gate off by default", () => {
    expect(ALLOW_PAYG_REFUSAL).toBe("vibe-agent: the `allowPayg` plugin option must be true or false")
  })
})

describe("the containment option", () => {
  // Absent is the Job Object; only the two named modes are usable, and the call site
  // resolves absent to "job", which the guard cannot say. A stray string is activation's
  // refusal, never a silent job-less spawn.
  test.each([
    [undefined, true],
    ["job", true],
    ["taskkill", true],
    ["none", false],
    ["", false],
    [true, false],
    [null, false],
    ["taskkill ", false],
  ])("isContainment(%p) is %p", (value, expected) => {
    expect(isContainment(value)).toBe(expected)
  })

  test("the refusal names the option and both values it takes", () => {
    expect(CONTAINMENT_REFUSAL).toBe('vibe-agent: the `containment` plugin option must be "job" or "taskkill"')
  })
})
