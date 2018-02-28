import {chmod, mkdir, readFile, rm, writeFile} from "node:fs/promises"
import {join} from "node:path"
import {createInterface} from "node:readline/promises"
import {Writable} from "node:stream"
import {DEFAULT_USER_AGENT} from "./api.ts"
import {FileStore, KeychainStore, type CredentialStore, type Credentials} from "./credentials.ts"
import {AuthError, ValidationError} from "./errors.ts"
import {GuardError} from "./guard.ts"
import {runMcpServer} from "./mcp.ts"
import {authorizeUrl, codeFromRedirect, DEFAULT_SCOPES, exchangeCode, newState, revokeToken, TOKEN_URL, waitForRedirect} from "./oauth.ts"
import {toolNamed, TOOLS, ToolContext, UsageError, type Schema, type ToolDef} from "./tools.ts"
import {VERSION} from "./version.ts"

// `reddit-snooper <command>`: the tools from tools.ts on the command line, plus auth and the mcp server.
// json out (pretty in a terminal, one line when piped), --text for plain text, errors as {"error": ...}.
// exit codes: 0 ok, 1 failed, 2 bad input, 3 the guard said no, 4 needs credentials

export interface CliIO {
    stdout: {write(text: string): unknown, isTTY?: boolean}
    stderr: {write(text: string): unknown}
    stdin: NodeJS.ReadableStream & {isTTY?: boolean}
    env: NodeJS.ProcessEnv
    /** asks a person something (auth login). defaults to the terminal when stdin is one, otherwise nobody is asked */
    prompt?: Prompt
}

export type Prompt = (question: string, options?: {secret?: boolean, signal?: AbortSignal}) => Promise<string>

const DEFAULT_REDIRECT = "http://localhost:8080"
const APPS_PAGE = "https://www.reddit.com/prefs/apps"
const API_REQUEST_FORM = "https://support.reddithelp.com/hc/en-us/requests/new?ticket_form_id=14868593862164"

// questions on the terminal. a secret answer is read with an output that drops readline's echo
// (the terminal's own echo is off while readline has it in raw mode)
function terminalPrompt(io: CliIO): Prompt {
    return async (question, options = {}) => {
        const output = options.secret ? new Writable({write: (_chunk, _encoding, done) => done()}) : process.stderr
        const rl = createInterface({input: io.stdin, output, terminal: true})
        if (options.secret) process.stderr.write(question)
        try {
            return (await rl.question(options.secret ? "" : question, {signal: options.signal})).trim()
        } finally {
            rl.close()
            if (options.secret) process.stderr.write("\n")
        }
    }
}

function kebab(name: string): string {
    return name.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase())
}

function camel(flag: string): string {
    return flag.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
}

interface Parsed {
    positionals: string[]
    flags: Map<string, string[]>
}

// --name value, --name=value, --flag, --no-flag. which names take a value comes from `takesValue`
function parse(argv: readonly string[], takesValue: (name: string) => boolean | undefined): Parsed {
    const positionals: string[] = []
    const flags = new Map<string, string[]>()
    const add = (name: string, value: string) => flags.set(name, [...(flags.get(name) ?? []), value])
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]!
        if (arg === "--") {
            positionals.push(...argv.slice(i + 1))
            break
        }
        if (arg === "-y") {
            add("yes", "true")
            continue
        }
        if (arg === "-h") {
            add("help", "true")
            continue
        }
        if (!arg.startsWith("--") || arg === "-") {
            positionals.push(arg)
            continue
        }
        const eq = arg.indexOf("=")
        const name = arg.slice(2, eq === -1 ? undefined : eq)
        if (eq !== -1) {
            add(name, arg.slice(eq + 1))
            continue
        }
        const wants = takesValue(name)
        if (wants === undefined) throw new UsageError(`there's no --${name} here (try --help)`)
        if (!wants) {
            if (name.startsWith("no-")) add(name.slice(3), "false")
            else add(name, "true")
            continue
        }
        const value = argv[i + 1]
        if (value === undefined) throw new UsageError(`--${name} needs a value`)
        add(name, value)
        i++
    }
    return {positionals, flags}
}

const GLOBAL_FLAGS: Record<string, boolean> = {text: false, json: false, pretty: false, yes: false, help: false, home: true}

function last(flags: Map<string, string[]>, name: string): string | undefined {
    return flags.get(name)?.at(-1)
}

async function readStdin(stdin: CliIO["stdin"]): Promise<string> {
    if (stdin.isTTY) throw new UsageError("pipe the value in (e.g. pbpaste | reddit-snooper ...) instead of typing it")
    const chunks: Buffer[] = []
    for await (const chunk of stdin) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk as Buffer)
    return Buffer.concat(chunks).toString("utf8")
}

// a tool's input out of the command line, using its schema for types
async function toolInput(tool: ToolDef, parsed: Parsed, io: CliIO): Promise<Record<string, unknown>> {
    const input: Record<string, unknown> = {}
    const args = tool.args ?? []
    let p = 0
    for (const arg of args) {
        if (arg.endsWith("...")) {
            const rest = parsed.positionals.slice(p)
            if (rest.length > 0) input[arg.slice(0, -3)] = rest.flatMap((item) => item.split(",")).map((item) => item.trim()).filter(Boolean)
            p = parsed.positionals.length
        } else if (p < parsed.positionals.length) {
            input[arg] = parsed.positionals[p++]
        }
    }
    if (p < parsed.positionals.length) throw new UsageError(`${tool.name} doesn't take ${JSON.stringify(parsed.positionals[p])} (try reddit-snooper help ${tool.name})`)

    for (const [flag, values] of parsed.flags) {
        if (flag in GLOBAL_FLAGS && !(camel(flag) in tool.properties)) continue
        const fromFile = flag.endsWith("-file") ? camel(flag.slice(0, -5)) : null
        if (fromFile && tool.properties[fromFile]?.type === "string") {
            const path = values.at(-1)!
            input[fromFile] = path === "-" ? await readStdin(io.stdin) : await readFile(path, "utf8")
            continue
        }
        const key = camel(flag)
        const schema = tool.properties[key]
        if (!schema) throw new UsageError(`${tool.name} doesn't take --${flag} (try reddit-snooper help ${tool.name})`)
        const value = values.at(-1)!
        if (schema.type === "array") input[key] = [...((input[key] as string[] | undefined) ?? []), ...values.flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean)]
        else if (schema.type === "integer") input[key] = Number(value)
        else if (schema.type === "boolean") input[key] = value !== "false"
        else input[key] = value === "-" ? await readStdin(io.stdin) : value
    }
    for (const key of tool.required ?? []) {
        if (input[key] === undefined || (Array.isArray(input[key]) && (input[key] as unknown[]).length === 0)) {
            throw new UsageError(`${tool.name} needs ${(tool.args ?? []).some((arg) => arg.replace("...", "") === key) ? key : "--" + kebab(key)} (try reddit-snooper help ${tool.name})`)
        }
    }
    return input
}

function usage(): string {
    const width = Math.max(...TOOLS.map((tool) => tool.name.length), 6) + 2
    return [
        `reddit-snooper ${VERSION}: read and write reddit from the command line, or as an mcp server for agents`,
        "",
        "usage: reddit-snooper <command> [args] [--flags]",
        "",
        "read (no keys needed, through the archive; with keys, reddit's api):",
        ...TOOLS.filter((tool) => !tool.write && !["ledger", "status", "me", "inbox", "check_post"].includes(tool.name)).map((tool) => `  ${tool.name.replace(/_/g, "-").padEnd(width)}${tool.summary}`),
        "",
        "as your account (needs `auth login`):",
        ...TOOLS.filter((tool) => tool.write || ["me", "inbox", "check_post"].includes(tool.name)).map((tool) => `  ${tool.name.replace(/_/g, "-").padEnd(width)}${tool.summary}`),
        "",
        "setup and records:",
        `  ${"auth".padEnd(width)}login, url, set, status, logout (reddit-snooper help auth)`,
        ...TOOLS.filter((tool) => ["ledger", "status"].includes(tool.name)).map((tool) => `  ${tool.name.padEnd(width)}${tool.summary}`),
        `  ${"mcp".padEnd(width)}run as an mcp server on stdin/stdout`,
        "",
        "every command: --text (plain text), --json (one line), --pretty, --source reddit|archive|auto where it reads",
        "writes are dry runs unless you add --yes. long text: --text-file reply.md (or --text-file - for stdin)",
        "reddit-snooper help <command> shows its flags"
    ].join("\n")
}

function flagHelp(name: string, schema: Schema, required: boolean): string {
    const value = schema.type === "boolean" ? "" : schema.type === "array" ? " a,b" : schema.type === "integer" ? " n" : schema.enum ? ` ${schema.enum.join("|")}` : " text"
    const range = schema.minimum !== undefined && schema.maximum !== undefined ? `${schema.minimum} to ${schema.maximum}` : ""
    const fallback = schema.default !== undefined && schema.type !== "boolean" ? `default ${schema.default}` : ""
    const notes = [range, fallback].filter(Boolean).join(", ")
    return `  --${kebab(name)}${value}${required ? " (required)" : ""}\n      ${schema.description}${notes ? ` (${notes})` : ""}`
}

function toolHelp(tool: ToolDef): string {
    const args = (tool.args ?? []).map((arg) => arg.endsWith("...") ? `<${arg.slice(0, -3)}...>` : `[${arg}]`).join(" ")
    const flags = Object.entries(tool.properties).map(([name, schema]) => flagHelp(name, schema, (tool.required ?? []).includes(name)))
    return [`reddit-snooper ${tool.name.replace(/_/g, "-")} ${args}`.trim(), "", tool.description, "", "flags (positional args can be flags too):", ...flags, ...(tool.write ? ["  --yes\n      send it (without --yes it's a dry run)"] : [])].join("\n")
}

const AUTH_HELP = [
    "reddit-snooper auth <login|url|set|status|logout>",
    "",
    "Posting needs a reddit app (https://www.reddit.com/prefs/apps, reddit approves new ones since",
    "november 2025) and an account that allowed it. Reading works without any of this.",
    "",
    "  auth set --app-id ID [--installed | --app-secret-stdin] [--store keychain|file]",
    "      save the app's id, and its secret from stdin (pbpaste | reddit-snooper auth set --app-id ID --app-secret-stdin).",
    "      also --refresh-token-stdin, --username NAME --password-stdin for a script app without 2FA",
    "  auth login [--redirect http://localhost:8080] [--code URL] [--timeout 600]",
    "      prints reddit's allow page, catches the redirect on the redirect uri's port, saves the refresh token.",
    "      in a terminal it first asks for the app's id and secret if it doesn't have them yet, and while it",
    "      waits you can paste the address the browser ended up on (allowed it on your phone? that works too).",
    "      not in a terminal: open the link anywhere, then run it again with --code 'the url it ended up on'",
    "  auth url [--redirect URI]     just the allow link (then auth login --code ...)",
    "  auth status                   same as reddit-snooper status",
    "  auth logout [--keep-app]      revokes the refresh token and forgets it (and the app unless --keep-app)",
    "",
    "The redirect uri has to match the app's exactly. Credentials go to the macOS keychain (service",
    "reddit-snooper) or a 0600 file in the config folder; REDDIT_APP_ID, REDDIT_APP_SECRET and",
    "REDDIT_REFRESH_TOKEN in the environment win over both."
].join("\n")

function writeStore(ctx: ToolContext, which: string | undefined): CredentialStore {
    const name = which ?? (process.platform === "darwin" && ctx.env.REDDIT_SNOOPER_KEYCHAIN !== "0" ? "keychain" : "file")
    if (name === "file") return new FileStore(join(ctx.home, "credentials.json"))
    if (name === "keychain") {
        const store = ctx.stores.find((s) => s.name === "keychain")
        return store ?? new KeychainStore()
    }
    throw new UsageError(`--store is keychain or file, not ${name}`)
}

interface PendingLogin {
    state: string
    redirectUri: string
    appId: string
    created: string
}

async function savePending(ctx: ToolContext, pending: PendingLogin): Promise<void> {
    await mkdir(ctx.home, {recursive: true, mode: 0o700})
    const path = join(ctx.home, "login.json")
    await writeFile(path, JSON.stringify(pending, null, 2) + "\n", {mode: 0o600})
    await chmod(path, 0o600)
}

async function loadPending(ctx: ToolContext): Promise<PendingLogin | null> {
    try {
        return JSON.parse(await readFile(join(ctx.home, "login.json"), "utf8")) as PendingLogin
    } catch {
        return null
    }
}

// whichever comes first: reddit sending this machine's browser back, or someone pasting the address it ended up on
// (allowed on a phone, the redirect to localhost goes nowhere there, but the address bar has the code)
async function browserOrPaste(options: {redirectUri: string, state: string, timeoutMs: number, host?: string, ask: Prompt, io: CliIO}): Promise<string> {
    const stop = new AbortController()
    let browser: Promise<string>
    try {
        browser = waitForRedirect({redirectUri: options.redirectUri, state: options.state, timeoutMs: options.timeoutMs, host: options.host, signal: stop.signal})
    } catch {
        browser = new Promise(() => {}) // not an http redirect uri, pasting is the only way back
    }
    const paste = (async () => {
        for (;;) {
            const text = await options.ask(`waiting for the browser to come back to ${options.redirectUri}\non another device? paste the address it ended up on: `, {signal: stop.signal})
            if (!text) continue
            try {
                return codeFromRedirect(text, options.state)
            } catch (err) {
                if (/[?&#]error=/.test(text)) throw err
                options.io.stderr.write(`that didn't work (${(err as Error).message}), paste the address the link above ends up on\n`)
            }
        }
    })()
    try {
        return await Promise.race([browser, paste])
    } finally {
        stop.abort(new Error("signed in another way"))
        browser.catch(() => {})
        paste.catch(() => {})
    }
}

async function auth(ctx: ToolContext, argv: string[], io: CliIO): Promise<unknown> {
    const [sub, ...rest] = argv
    const valueFlags = new Set(["app-id", "store", "redirect", "code", "timeout", "host", "scopes", "username", "home"])
    const parsed = parse(rest, (name) => valueFlags.has(name) ? true : ["app-secret-stdin", "refresh-token-stdin", "password-stdin", "installed", "keep-app", "text", "json", "pretty", "help", "no-wait"].includes(name) ? false : undefined)
    const flag = (name: string) => last(parsed.flags, name)
    const tokenUrl = ctx.env.REDDIT_SNOOPER_TOKEN_URL || TOKEN_URL

    switch (sub) {
        case "status":
            return toolNamed("status")!.run(ctx, {})

        case "set": {
            const store = writeStore(ctx, flag("store"))
            const save: Credentials = {}
            if (flag("app-id")) save.appId = flag("app-id")
            if (flag("installed") === "true") save.appSecret = ""
            const stdinFields = ["app-secret-stdin", "refresh-token-stdin", "password-stdin"].filter((name) => flag(name) === "true")
            if (stdinFields.length > 1) throw new UsageError("only one value can come from stdin at a time")
            if (stdinFields.length === 1) {
                const value = (await readStdin(io.stdin)).trim()
                if (!value) throw new UsageError("nothing came in on stdin")
                if (stdinFields[0] === "app-secret-stdin") save.appSecret = value
                if (stdinFields[0] === "refresh-token-stdin") save.refreshToken = value
                if (stdinFields[0] === "password-stdin") save.password = value
            }
            if (flag("username")) save.username = flag("username")!.replace(/^\/?u\//, "")
            if (Object.keys(save).length === 0) throw new UsageError("nothing to save: --app-id, --installed, --app-secret-stdin, --refresh-token-stdin, --username, --password-stdin")
            await store.save(save)
            ctx.reset()
            return {saved: Object.keys(save), store: store.name}
        }

        case "url":
        case "login": {
            // in a terminal, login asks for whatever it's missing and takes a pasted address too
            const ask = sub === "login" && !flag("code") ? io.prompt ?? (io.stdin.isTTY ? terminalPrompt(io) : undefined) : undefined
            const {credentials} = await ctx.credentials()
            const store = writeStore(ctx, flag("store"))
            let appId = flag("app-id") ?? credentials.appId
            let appSecret = credentials.appId === appId ? credentials.appSecret ?? "" : ""
            let redirectUri = flag("redirect") ?? DEFAULT_REDIRECT
            if (!appId && ask) {
                io.stderr.write(`posting needs a reddit app. open ${APPS_PAGE} signed in as the account that should post.\nno app there? reddit approves new ones since november 2025: ${API_REQUEST_FORM}\n\n`)
                appId = await ask("app id (the string under the app's name): ")
                if (!appId) throw new UsageError("no app id, nothing saved")
                appSecret = await ask("secret (leave it blank for an installed app): ", {secret: true})
                if (!flag("redirect")) redirectUri = await ask(`redirect uri, exactly as the app has it [${DEFAULT_REDIRECT}]: `) || DEFAULT_REDIRECT
                await store.save({appId, appSecret})
                ctx.reset()
            }
            if (!appId) throw new UsageError(`no app id yet: reddit-snooper auth set --app-id ID (from ${APPS_PAGE}) first, or pass --app-id, or run auth login in a terminal`)
            if (flag("app-id") && flag("app-id") !== credentials.appId) await store.save({appId})
            const scopes = flag("scopes")?.split(",").map((s) => s.trim()).filter(Boolean) ?? DEFAULT_SCOPES

            let code: string
            let pending = await loadPending(ctx)
            if (flag("code")) {
                code = codeFromRedirect(flag("code")!, pending?.appId === appId ? pending.state : undefined)
            } else {
                const state = newState()
                pending = {state, redirectUri, appId, created: new Date().toISOString()}
                await savePending(ctx, pending)
                const url = authorizeUrl({appId, redirectUri, scopes, state, authorizeUrl: ctx.env.REDDIT_SNOOPER_AUTHORIZE_URL || undefined})
                if (sub === "url") return {url, redirectUri, next: "open the url signed in as the account, press Allow, then: reddit-snooper auth login --code '<the url it lands on>'"}
                const timeoutMs = Number(flag("timeout") ?? 600) * 1000
                if (ask) {
                    io.stderr.write(`\nopen this signed in as the reddit account that should post, and press Allow:\n\n  ${url}\n\n`)
                    code = await browserOrPaste({redirectUri, state, timeoutMs, host: flag("host"), ask, io})
                } else {
                    io.stderr.write(`open this signed in as the reddit account the agents should use, and press Allow:\n\n  ${url}\n\nwaiting for reddit to send the browser back to ${redirectUri} ... (on another device? run auth login --code '<the url it lands on>' instead)\n`)
                    code = await waitForRedirect({redirectUri, state, timeoutMs, host: flag("host")})
                }
            }

            const token = await exchangeCode({appId, appSecret, code, redirectUri: flag("redirect") ?? pending?.redirectUri ?? redirectUri, userAgent: ctx.userAgent, tokenUrl})
            if (!token.refreshToken) throw new AuthError("reddit didn't send a refresh token back (the link has to ask for duration=permanent)")
            await store.save({appId, refreshToken: token.refreshToken})
            await rm(join(ctx.home, "login.json"), {force: true})
            ctx.reset()
            let account: string | null = null
            try {
                account = (await (await ctx.userSnooper()).read.me()).name
            } catch (err) {
                io.stderr.write(`saved, but reading the account back failed: ${(err as Error).message}\n`)
            }
            return {ok: true, account, scopes: token.scope.split(/[\s,]+/).filter(Boolean), store: store.name}
        }

        case "logout": {
            const {credentials} = await ctx.credentials()
            let revoked = false
            if (credentials.refreshToken && credentials.appId) {
                try {
                    await revokeToken({appId: credentials.appId, appSecret: credentials.appSecret, token: credentials.refreshToken, userAgent: ctx.userAgent, revokeUrl: ctx.env.REDDIT_SNOOPER_REVOKE_URL || undefined})
                    revoked = true
                } catch (err) {
                    io.stderr.write(`couldn't revoke the token at reddit (forgetting it anyway): ${(err as Error).message}\n`)
                }
            }
            const fields = flag("keep-app") === "true" ? ["refreshToken", "username", "password"] as const : ["appId", "appSecret", "refreshToken", "username", "password"] as const
            for (const store of ctx.stores.filter((s) => s.writable)) await store.clear([...fields])
            ctx.reset()
            return {revoked, forgot: fields}
        }

        default:
            throw new UsageError(AUTH_HELP)
    }
}

function exitCode(err: unknown): number {
    if (err instanceof GuardError) return 3
    if (err instanceof AuthError) return 4
    if (err instanceof UsageError || err instanceof ValidationError || err instanceof TypeError || err instanceof RangeError) return 2
    return 1
}

export async function runCli(argv: readonly string[], partial: Partial<CliIO> = {}): Promise<number> {
    const io: CliIO = {stdout: process.stdout, stderr: process.stderr, stdin: process.stdin, env: process.env, ...partial}
    const [command = "help", ...rest] = argv
    const name = command.replace(/-/g, "_")
    let mode: "json" | "pretty" | "text" = io.stdout.isTTY ? "pretty" : "json"

    const print = (value: unknown, text?: (result: never) => string) => {
        if (mode === "text" && text) io.stdout.write(text(value as never) + "\n")
        else if (mode === "text" && typeof value === "string") io.stdout.write(value + "\n")
        else io.stdout.write(JSON.stringify(value, null, mode === "pretty" || mode === "text" ? 2 : undefined) + "\n")
    }

    try {
        if (command === "--version" || command === "version" || command === "-v") {
            io.stdout.write(VERSION + "\n")
            return 0
        }
        if (command === "help" || command === "--help" || command === "-h") {
            const topic = rest[0]
            if (topic === "auth") io.stdout.write(AUTH_HELP + "\n")
            else if (topic && toolNamed(topic)) io.stdout.write(toolHelp(toolNamed(topic)!) + "\n")
            else io.stdout.write(usage() + "\n")
            return 0
        }

        const home = (() => {
            const i = rest.indexOf("--home")
            return i !== -1 ? rest[i + 1] : rest.find((arg) => arg.startsWith("--home="))?.slice(7)
        })()
        const ctx = new ToolContext({env: io.env, home})

        if (command === "mcp") {
            const unknown = rest.filter((arg) => arg.startsWith("--") && !["--read-only", "--home"].includes(arg) && !arg.startsWith("--home="))
            if (unknown.length > 0) throw new UsageError(`mcp takes --read-only and --home, not ${unknown.join(" ")}`)
            const readOnly = rest.includes("--read-only") || io.env.REDDIT_SNOOPER_READ_ONLY === "1"
            await runMcpServer({input: io.stdin, output: io.stdout, log: io.stderr, context: ctx, readOnly})
            return 0
        }

        if (command === "auth") {
            const sub = rest[0]
            if (!sub || sub === "--help" || sub === "help") {
                io.stdout.write(AUTH_HELP + "\n")
                return 0
            }
            if (rest.includes("--text")) mode = "text"
            if (rest.includes("--json")) mode = "json"
            print(await auth(ctx, rest, io))
            return 0
        }

        const tool = toolNamed(name)
        if (!tool) throw new UsageError(`there's no ${JSON.stringify(command)} command\n\n${usage()}`)
        const parsed = parse(rest, (flag) => {
            if (flag in GLOBAL_FLAGS && !(camel(flag) in tool.properties)) return GLOBAL_FLAGS[flag]
            const base = flag.startsWith("no-") ? camel(flag.slice(3)) : camel(flag)
            if (flag.endsWith("-file") && tool.properties[camel(flag.slice(0, -5))]?.type === "string") return true
            const schema = tool.properties[base]
            if (!schema) return undefined
            return schema.type !== "boolean"
        })
        if (last(parsed.flags, "help") === "true") {
            io.stdout.write(toolHelp(tool) + "\n")
            return 0
        }
        if (last(parsed.flags, "pretty") === "true") mode = "pretty"
        if (last(parsed.flags, "json") === "true") mode = "json"
        if (last(parsed.flags, "text") === "true" && !("text" in tool.properties)) mode = "text"

        const input = await toolInput(tool, parsed, io)
        if (tool.write && input["dryRun"] === undefined) {
            input["dryRun"] = last(parsed.flags, "yes") !== "true"
            if (input["dryRun"]) io.stderr.write("dry run, nothing sent: add --yes to send it\n")
        }
        // progress goes to stderr, so stdout stays the result
        print(await tool.run(ctx, input, undefined, {log: (line) => io.stderr.write(line + "\n")}), tool.text)
        return 0
    } catch (err) {
        const error = err as Error & {problems?: unknown[]}
        const out: Record<string, unknown> = {type: error.name ?? "Error", message: error.message}
        if (error.problems) out["problems"] = error.problems
        io.stdout.write(JSON.stringify({error: out}, null, mode === "json" ? undefined : 2) + "\n")
        return exitCode(err)
    }
}

export {DEFAULT_REDIRECT, DEFAULT_USER_AGENT}
