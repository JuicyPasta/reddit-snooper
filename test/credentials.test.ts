// where credentials come from and go, and the oauth sign in that makes a refresh token
import assert from "node:assert/strict"
import {chmod, mkdtemp, readFile, rm, stat} from "node:fs/promises"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {afterEach, beforeEach, describe, it} from "node:test"
import {
    AuthError, authorizeUrl, codeFromRedirect, EnvStore, exchangeCode, FileStore, KeychainStore, loadCredentials, revokeToken,
    snooperHome, SnooperError, toAuth, waitForRedirect, type CredentialStore, type Runner
} from "../src/index.ts"
import {mockServer, type MockServer} from "./support/mock-reddit.ts"

let home = ""
let server: MockServer | null = null

beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "snooper-creds-"))
})

afterEach(async () => {
    await rm(home, {recursive: true, force: true})
    await server?.close()
    server = null
})

describe("credential stores", () => {
    it("finds the config folder", () => {
        assert.equal(snooperHome({REDDIT_SNOOPER_HOME: "/x/y"}), "/x/y")
        assert.equal(snooperHome({XDG_CONFIG_HOME: "/cfg"}), "/cfg/reddit-snooper")
    })

    it("reads env vars, keeping an empty secret for installed apps", async () => {
        const env = new EnvStore({REDDIT_APP_ID: "id", REDDIT_APP_SECRET: "", REDDIT_REFRESH_TOKEN: "rt", REDDIT_USERNAME: ""})
        assert.deepEqual(await env.load(), {appId: "id", appSecret: "", refreshToken: "rt"})
        await assert.rejects(env.save(), SnooperError)
    })

    it("keeps a 0600 file, merges saves, and won't read one others can", async () => {
        const path = join(home, "sub", "credentials.json")
        const file = new FileStore(path)
        assert.deepEqual(await file.load(), {})
        await file.save({appId: "id", appSecret: "secret"})
        await file.save({refreshToken: "rt", appSecret: undefined})
        assert.deepEqual(await file.load(), {appId: "id", appSecret: "secret", refreshToken: "rt"})
        assert.equal((await stat(path)).mode & 0o777, 0o600)
        assert.equal((await stat(join(home, "sub"))).mode & 0o777, 0o700)

        await file.clear(["refreshToken"])
        assert.deepEqual(await file.load(), {appId: "id", appSecret: "secret"})

        await chmod(path, 0o644)
        await assert.rejects(file.load(), /can be read by other users/)
        await chmod(path, 0o600)
        await file.clear()
        await assert.rejects(readFile(path), {code: "ENOENT"})
    })

    it("uses the keychain through security, with values on stdin and never in the arguments", async () => {
        const calls: {args: string[], input?: string}[] = []
        const stored: Record<string, string> = {appId: "id", refreshToken: "rt-123_abc"}
        const run: Runner = async (command, args, input) => {
            assert.equal(command, "security")
            calls.push({args, input})
            if (args[0] === "find-generic-password") {
                const field = args[args.indexOf("-a") + 1]!
                return field in stored ? {code: 0, stdout: stored[field] + "\n", stderr: ""} : {code: 44, stdout: "", stderr: "not found"}
            }
            return {code: 0, stdout: "", stderr: ""}
        }
        const keychain = new KeychainStore("reddit-snooper-test", run)

        assert.deepEqual(await keychain.load(), {appId: "id", refreshToken: "rt-123_abc"})
        assert.deepEqual(calls[0]!.args, ["find-generic-password", "-s", "reddit-snooper-test", "-a", "appId", "-w"])

        calls.length = 0
        await keychain.save({appSecret: "s3cr3t-value_x", refreshToken: "rt-new"})
        assert.equal(calls.length, 1)
        assert.deepEqual(calls[0]!.args, ["-i"])
        assert.ok(!calls[0]!.args.join(" ").includes("s3cr3t"))
        assert.match(calls[0]!.input!, /add-generic-password -U -s "reddit-snooper-test" -a "appSecret" -l "reddit-snooper appSecret" -w "s3cr3t-value_x"\n/)
        assert.match(calls[0]!.input!, /-a "refreshToken" .* -w "rt-new"\n/)

        await assert.rejects(keychain.save({password: 'has "quotes" and spaces'}), /can't take safely/)

        calls.length = 0
        await keychain.clear(["refreshToken"])
        assert.deepEqual(calls[0]!.args, ["delete-generic-password", "-s", "reddit-snooper-test", "-a", "refreshToken"])

        const broken = new KeychainStore("x", async () => ({code: 51, stdout: "", stderr: "User interaction is not allowed."}))
        await assert.rejects(broken.load(), /User interaction is not allowed/)
    })

    it("takes each field from the first store that has it", async () => {
        const fake = (name: string, values: Record<string, string>): CredentialStore => ({name, writable: true, load: async () => values, save: async () => {}, clear: async () => {}})
        const loaded = await loadCredentials([fake("env", {appId: "from-env"}), fake("keychain", {appId: "kc", refreshToken: "kc-rt"}), fake("file", {appSecret: "file-secret"})])
        assert.deepEqual(loaded.credentials, {appId: "from-env", refreshToken: "kc-rt", appSecret: "file-secret"})
        assert.deepEqual(loaded.sources, {appId: "env", refreshToken: "keychain", appSecret: "file"})
    })

    it("turns credentials into auth: refresh token, then password, then app only", () => {
        assert.deepEqual(toAuth({appId: "a", appSecret: "s", refreshToken: "rt", username: "u", password: "p"}), {appId: "a", appSecret: "s", refreshToken: "rt"})
        assert.deepEqual(toAuth({appId: "a", refreshToken: "rt"}), {appId: "a", appSecret: "", refreshToken: "rt"})
        assert.deepEqual(toAuth({appId: "a", appSecret: "s", username: "u", password: "p"}), {appId: "a", appSecret: "s", username: "u", password: "p"})
        assert.deepEqual(toAuth({appId: "a", appSecret: "s"}), {appId: "a", appSecret: "s"})
        assert.equal(toAuth({appId: "a", appSecret: ""}), undefined)
        assert.equal(toAuth({refreshToken: "rt"}), undefined)
    })
})

describe("oauth", () => {
    it("builds the allow link", () => {
        const url = new URL(authorizeUrl({appId: "my_app", redirectUri: "http://localhost:8080", state: "st8", scopes: ["identity", "submit"]}))
        assert.equal(url.origin + url.pathname, "https://www.reddit.com/api/v1/authorize")
        assert.deepEqual(Object.fromEntries(url.searchParams), {client_id: "my_app", response_type: "code", state: "st8", redirect_uri: "http://localhost:8080", duration: "permanent", scope: "identity submit"})
    })

    it("gets the code out of whatever gets pasted", () => {
        assert.equal(codeFromRedirect("http://localhost:8080/?state=st8&code=abcDEF123-_x#_", "st8"), "abcDEF123-_x")
        assert.equal(codeFromRedirect("?state=st8&code=abcDEF123456"), "abcDEF123456")
        assert.equal(codeFromRedirect("  abcDEF123456#_ "), "abcDEF123456")
        assert.throws(() => codeFromRedirect("http://localhost:8080/?state=st8&error=access_denied"), (err) => err instanceof AuthError && /didn't allow it/.test(err.message))
        assert.throws(() => codeFromRedirect("http://localhost:8080/?state=other&code=abcDEF123456", "st8"), /doesn't match/)
        assert.throws(() => codeFromRedirect("http://localhost:8080/?state=st8", "st8"), /there's no code/)
    })

    it("trades the code for a refresh token, and explains the usual failures", async () => {
        server = await mockServer((req) => {
            const form = Object.fromEntries(new URLSearchParams(req.body))
            if (form["code"] === "old") return {status: 400, body: {error: "invalid_grant"}}
            return {body: {access_token: "at", refresh_token: "rt", scope: "identity submit", expires_in: 86400, token_type: "bearer"}}
        })
        const options = {appId: "my_app", appSecret: "sec", redirectUri: "http://localhost:8080", userAgent: "test-agent", tokenUrl: server.url + "api/v1/access_token"}
        const token = await exchangeCode({...options, code: "good"})
        assert.deepEqual(token, {refreshToken: "rt", accessToken: "at", scope: "identity submit", expiresIn: 86400})

        const req = server.requests[0]!
        assert.equal(req.headers.authorization, "Basic " + Buffer.from("my_app:sec").toString("base64"))
        assert.equal(req.headers["user-agent"], "test-agent")
        assert.deepEqual(Object.fromEntries(new URLSearchParams(req.body)), {grant_type: "authorization_code", code: "good", redirect_uri: "http://localhost:8080"})

        await assert.rejects(exchangeCode({...options, code: "old"}), /invalid_grant \(codes work once/)

        await revokeToken({appId: "my_app", appSecret: "sec", token: "rt", userAgent: "test-agent", revokeUrl: server.url + "api/v1/revoke_token"})
        assert.deepEqual(Object.fromEntries(new URLSearchParams(server.requests.at(-1)!.body)), {token: "rt", token_type_hint: "refresh_token"})
    })

    it("catches reddit sending the browser back", async () => {
        let port = 0
        const waiting = waitForRedirect({redirectUri: "http://127.0.0.1:0/callback", state: "st8", onListening: (p) => port = p})
        while (!port) await new Promise((resolve) => setTimeout(resolve, 5))

        assert.equal((await fetch(`http://127.0.0.1:${port}/favicon.ico`)).status, 404) // not the callback, keeps waiting
        const res = await fetch(`http://127.0.0.1:${port}/callback?state=st8&code=theCode12345`)
        assert.equal(res.status, 200)
        assert.match(await res.text(), /You can close this tab/)
        assert.equal(await waiting, "theCode12345")
    })

    it("stops on a wrong state, and on the timeout", async () => {
        let port = 0
        const waiting = waitForRedirect({redirectUri: "http://127.0.0.1:0/", state: "st8", onListening: (p) => port = p})
        const failed = waiting.then(() => null, (err: Error) => err) // it rejects while the fetch is still reading
        while (!port) await new Promise((resolve) => setTimeout(resolve, 5))
        const res = await fetch(`http://127.0.0.1:${port}/?state=evil&code=theCode12345`)
        assert.equal(res.status, 400)
        assert.match(String((await failed)?.message), /doesn't match/)

        await assert.rejects(waitForRedirect({redirectUri: "http://127.0.0.1:0/", state: "st8", timeoutMs: 30}), /nobody came back/)
    })
})
