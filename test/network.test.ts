import { describe, expect, test } from "vitest"
import { readSettings } from "../src/network.js"

describe("readSettings", () => {
  test("defaults to Rabdi on the public endpoint, which is rate limited", () => {
    const settings = readSettings({})
    expect(settings.chain.id).toBe(7794095)
    expect(settings).toMatchObject({ accessKey: "", rpcUrl: undefined, rateLimited: true, secrets: [] })
  })

  test("an access key goes into the chain's URL and is kept secret", () => {
    const settings = readSettings({ ARKIV_ACCESS_KEY: " my-key \n" })
    expect(settings).toMatchObject({ accessKey: "my-key", rateLimited: false, secrets: ["my-key"] })
    expect(settings.chain.rpcUrls.default.http[0]).toContain("my-key")
  })

  test("localhost needs no key and is not rate limited", () => {
    const settings = readSettings({ ARKIV_NETWORK: "Localhost" })
    expect(settings.chain.id).toBe(1337)
    expect(settings.rateLimited).toBe(false)
  })

  test("a custom RPC URL replaces the endpoint and is kept secret, since it can carry a key", () => {
    const settings = readSettings({ ARKIV_RPC_URL: "https://node.example/secret-path" })
    expect(settings).toMatchObject({
      rpcUrl: "https://node.example/secret-path",
      rateLimited: false,
      secrets: ["https://node.example/secret-path"],
    })
  })

  test("refuses an unknown network or a URL that is not http", () => {
    expect(() => readSettings({ ARKIV_NETWORK: "mainnet" })).toThrow(/Use one of: rabdi, localhost/)
    expect(() => readSettings({ ARKIV_RPC_URL: "ws://node.example" })).toThrow(/http/)
  })
})
