import {spawn} from "node:child_process"
import {chmod, mkdir, readFile, rm, stat, writeFile} from "node:fs/promises"
import {homedir} from "node:os"
import {join} from "node:path"
import type {Auth} from "./api.ts"
import {SnooperError} from "./errors.ts"

// where the cli and the mcp server find reddit credentials: env vars, then the macOS keychain, then a
// 0600 json file in the config folder. secrets only ever come in through env, stdin or the oauth flow,
// never as command line arguments (those show up in ps and in shell history)

export interface Credentials {
    appId?: string
    /** "" for an installed app, which has no secret */
    appSecret?: string
    refreshToken?: string
    username?: string
    password?: string
}

export type CredentialField = keyof Credentials

export const FIELDS: CredentialField[] = ["appId", "appSecret", "refreshToken", "username", "password"]

export interface CredentialStore {
    readonly name: string
    readonly writable: boolean
    load(): Promise<Credentials>
    /** merges into what's stored, a field set to undefined is left alone */
    save(credentials: Credentials): Promise<void>
    /** removes these fields, or everything */
    clear(fields?: CredentialField[]): Promise<void>
}

/** the config folder: $REDDIT_SNOOPER_HOME, else ~/.config/reddit-snooper */
export function snooperHome(env: NodeJS.ProcessEnv = process.env): string {
    return env.REDDIT_SNOOPER_HOME || join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "reddit-snooper")
}

const ENV_NAMES: Record<CredentialField, string> = {
    appId:        "REDDIT_APP_ID",
    appSecret:    "REDDIT_APP_SECRET",
    refreshToken: "REDDIT_REFRESH_TOKEN",
    username:     "REDDIT_USERNAME",
    password:     "REDDIT_PASSWORD"
}

/** REDDIT_APP_ID, REDDIT_APP_SECRET, REDDIT_REFRESH_TOKEN, REDDIT_USERNAME, REDDIT_PASSWORD. read only */
export class EnvStore implements CredentialStore {
    readonly name = "env"
    readonly writable = false
    readonly #env: NodeJS.ProcessEnv

    constructor(env: NodeJS.ProcessEnv = process.env) {
        this.#env = env
    }

    async load(): Promise<Credentials> {
        const out: Credentials = {}
        for (const field of FIELDS) {
            const value = this.#env[ENV_NAMES[field]]
            if (value !== undefined && (value !== "" || field === "appSecret")) out[field] = value
        }
        return out
    }

    async save(): Promise<void> {
        throw new SnooperError("env vars can't be saved to, use the keychain or file store")
    }

    async clear(): Promise<void> {
        // nothing to clear, they're the caller's
    }
}

/** a json file, 0600, in a 0700 folder */
export class FileStore implements CredentialStore {
    readonly name = "file"
    readonly writable = true
    readonly path: string

    constructor(path: string) {
        this.path = path
    }

    async load(): Promise<Credentials> {
        let text: string
        try {
            text = await readFile(this.path, "utf8")
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") return {}
            throw err
        }
        const mode = (await stat(this.path)).mode & 0o077
        if (mode !== 0) throw new SnooperError(`${this.path} can be read by other users, chmod 600 it first`)
        const parsed = JSON.parse(text) as Credentials
        const out: Credentials = {}
        for (const field of FIELDS) if (typeof parsed[field] === "string") out[field] = parsed[field]
        return out
    }

    async save(credentials: Credentials): Promise<void> {
        const merged = {...(await this.load())}
        for (const field of FIELDS) if (credentials[field] !== undefined) merged[field] = credentials[field]
        await mkdir(join(this.path, ".."), {recursive: true, mode: 0o700})
        await writeFile(this.path, JSON.stringify(merged, null, 2) + "\n", {mode: 0o600})
        await chmod(this.path, 0o600)
    }

    async clear(fields: CredentialField[] = FIELDS): Promise<void> {
        const kept = await this.load()
        for (const field of fields) delete kept[field]
        if (Object.keys(kept).length === 0) await rm(this.path, {force: true})
        else await writeFile(this.path, JSON.stringify(kept, null, 2) + "\n", {mode: 0o600})
    }
}

export interface CommandResult {
    code: number
    stdout: string
    stderr: string
}

export type Runner = (command: string, args: string[], input?: string) => Promise<CommandResult>

export const runCommand: Runner = (command, args, input) => new Promise((resolve, reject) => {
    const child = spawn(command, args, {stdio: ["pipe", "pipe", "pipe"]})
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk: Buffer) => stdout += chunk.toString())
    child.stderr.on("data", (chunk: Buffer) => stderr += chunk.toString())
    child.on("error", reject)
    child.on("close", (code) => resolve({code: code ?? 1, stdout, stderr}))
    child.stdin.end(input ?? "")
})

// what `security -i` can take inside double quotes without any escaping games
const KEYCHAIN_SAFE = /^[A-Za-z0-9._~+/=:@-]*$/

/**
 * the macOS login keychain, one generic password per field under the service "reddit-snooper"
 * (`security find-generic-password -s reddit-snooper -a refreshToken -w` shows one).
 * values go in through `security -i` on stdin, so they never show up in ps
 */
export class KeychainStore implements CredentialStore {
    readonly name = "keychain"
    readonly writable = true
    readonly service: string
    readonly #run: Runner

    constructor(service = "reddit-snooper", run: Runner = runCommand) {
        this.service = service
        this.#run = run
    }

    async load(): Promise<Credentials> {
        const out: Credentials = {}
        for (const field of FIELDS) {
            const res = await this.#run("security", ["find-generic-password", "-s", this.service, "-a", field, "-w"])
            if (res.code === 0) out[field] = res.stdout.replace(/\n$/, "")
            else if (res.code !== 44) throw new SnooperError(`couldn't read ${field} from the keychain: ${res.stderr.trim() || "security exited " + res.code}`)
        }
        return out
    }

    async save(credentials: Credentials): Promise<void> {
        const lines: string[] = []
        for (const field of FIELDS) {
            const value = credentials[field]
            if (value === undefined) continue
            if (!KEYCHAIN_SAFE.test(value)) throw new SnooperError(`the ${field} has characters the keychain store can't take safely, use REDDIT_${field.replace(/[A-Z]/g, (c) => "_" + c).toUpperCase()} or --store file`)
            lines.push(`add-generic-password -U -s "${this.service}" -a "${field}" -l "reddit-snooper ${field}" -w "${value}"`)
        }
        if (lines.length === 0) return
        const res = await this.#run("security", ["-i"], lines.join("\n") + "\n")
        if (res.code !== 0 || /error|could not/i.test(res.stderr)) throw new SnooperError(`couldn't save to the keychain: ${res.stderr.trim() || "security exited " + res.code}`)
    }

    async clear(fields: CredentialField[] = FIELDS): Promise<void> {
        for (const field of fields) {
            const res = await this.#run("security", ["delete-generic-password", "-s", this.service, "-a", field])
            if (res.code !== 0 && res.code !== 44) throw new SnooperError(`couldn't remove ${field} from the keychain: ${res.stderr.trim()}`)
        }
    }
}

/** env first, then the keychain (macOS, unless REDDIT_SNOOPER_KEYCHAIN=0), then the file */
export function defaultStores(env: NodeJS.ProcessEnv = process.env, home = snooperHome(env)): CredentialStore[] {
    const stores: CredentialStore[] = [new EnvStore(env)]
    if (process.platform === "darwin" && env.REDDIT_SNOOPER_KEYCHAIN !== "0") stores.push(new KeychainStore())
    stores.push(new FileStore(join(home, "credentials.json")))
    return stores
}

export interface LoadedCredentials {
    credentials: Credentials
    /** which store each field came from */
    sources: Partial<Record<CredentialField, string>>
}

export async function loadCredentials(stores: readonly CredentialStore[]): Promise<LoadedCredentials> {
    const credentials: Credentials = {}
    const sources: LoadedCredentials["sources"] = {}
    for (const store of stores) {
        const found = await store.load()
        for (const field of FIELDS) {
            if (credentials[field] === undefined && found[field] !== undefined) {
                credentials[field] = found[field]
                sources[field] = store.name
            }
        }
    }
    return {credentials, sources}
}

/** the snooper auth these credentials make, if any: a refresh token beats a password beats app only */
export function toAuth(c: Credentials): Auth | undefined {
    if (!c.appId) return undefined
    const appSecret = c.appSecret ?? ""
    if (c.refreshToken) return {appId: c.appId, appSecret, refreshToken: c.refreshToken}
    if (!appSecret) return undefined // an installed app can't do anything without a refresh token
    if (c.username && c.password) return {appId: c.appId, appSecret, username: c.username, password: c.password}
    return {appId: c.appId, appSecret}
}
