import {randomBytes} from "node:crypto"
import http from "node:http"
import {AuthError, SnooperError} from "./errors.ts"
import {httpRequest} from "./http.ts"

// getting a refresh token for an account: send the person to reddit's authorize page, catch the redirect
// back with a tiny local server (or have them paste the url they land on), trade the code for a refresh
// token. once is enough, the refresh token works until it's revoked

export const AUTHORIZE_URL = "https://www.reddit.com/api/v1/authorize"
export const TOKEN_URL = "https://www.reddit.com/api/v1/access_token"
export const REVOKE_URL = "https://www.reddit.com/api/v1/revoke_token"

/** what an agent needs to read, post, reply, edit, delete and use its inbox */
export const DEFAULT_SCOPES = ["identity", "read", "submit", "edit", "flair", "history", "privatemessages", "mysubreddits"]

export interface AuthorizeOptions {
    appId: string
    /** has to match the app's redirect uri on https://www.reddit.com/prefs/apps exactly */
    redirectUri: string
    scopes?: readonly string[]
    state?: string
    /** "permanent" gets a refresh token, default */
    duration?: "permanent" | "temporary"
    authorizeUrl?: string
}

export function newState(): string {
    return randomBytes(12).toString("hex")
}

export function authorizeUrl(options: AuthorizeOptions): string {
    const url = new URL(options.authorizeUrl ?? AUTHORIZE_URL)
    url.searchParams.set("client_id", options.appId)
    url.searchParams.set("response_type", "code")
    url.searchParams.set("state", options.state ?? newState())
    url.searchParams.set("redirect_uri", options.redirectUri)
    url.searchParams.set("duration", options.duration ?? "permanent")
    url.searchParams.set("scope", (options.scopes ?? DEFAULT_SCOPES).join(" "))
    return url.toString()
}

/** the code out of what the person pasted: the whole redirect url, its query string, or the bare code */
export function codeFromRedirect(input: string, expectedState?: string): string {
    const raw = input.trim().replace(/#_?$/, "")
    if (/^[A-Za-z0-9_-]{10,}$/.test(raw)) return raw
    let params: URLSearchParams
    try {
        params = new URL(raw).searchParams
    } catch {
        params = new URLSearchParams(raw.replace(/^\?/, ""))
    }
    const error = params.get("error")
    if (error) throw new AuthError(error === "access_denied" ? "reddit says the account didn't allow it (access_denied)" : `reddit sent back an error: ${error}`)
    const state = params.get("state")
    if (expectedState && state && state !== expectedState) throw new AuthError("the state in that url doesn't match this login, start over with a fresh link")
    const code = params.get("code")?.replace(/#_?$/, "")
    if (!code) throw new AuthError("there's no code in that, paste the whole url the browser ended up on")
    return code
}

export interface TokenResult {
    refreshToken: string | null
    accessToken: string
    scope: string
    expiresIn: number
}

export interface ExchangeOptions {
    appId: string
    appSecret?: string
    code: string
    redirectUri: string
    userAgent: string
    tokenUrl?: string
}

export async function exchangeCode(options: ExchangeOptions): Promise<TokenResult> {
    const res = await httpRequest({
        url:     options.tokenUrl ?? TOKEN_URL,
        method:  "POST",
        form:    {grant_type: "authorization_code", code: options.code, redirect_uri: options.redirectUri},
        headers: {
            "Authorization": "Basic " + Buffer.from(`${options.appId}:${options.appSecret ?? ""}`).toString("base64"),
            "User-Agent":    options.userAgent
        }
    })
    const body = (typeof res.body === "object" && res.body !== null ? res.body : {}) as Record<string, unknown>
    if (res.status !== 200 || typeof body["access_token"] !== "string") {
        const why = String(body["error"] ?? body["message"] ?? res.status)
        const hint = why === "invalid_grant" ? " (codes work once and only for a few minutes, get a fresh one)" : why === "401" ? " (check the app id and secret)" : ""
        throw new AuthError(`reddit wouldn't trade the code for a token: ${why}${hint}`)
    }
    return {
        refreshToken: typeof body["refresh_token"] === "string" ? body["refresh_token"] : null,
        accessToken:  body["access_token"],
        scope:        String(body["scope"] ?? ""),
        expiresIn:    Number(body["expires_in"] ?? 3600)
    }
}

export async function revokeToken(options: {appId: string, appSecret?: string, token: string, userAgent: string, revokeUrl?: string}): Promise<void> {
    const res = await httpRequest({
        url:     options.revokeUrl ?? REVOKE_URL,
        method:  "POST",
        form:    {token: options.token, token_type_hint: "refresh_token"},
        headers: {
            "Authorization": "Basic " + Buffer.from(`${options.appId}:${options.appSecret ?? ""}`).toString("base64"),
            "User-Agent":    options.userAgent
        }
    })
    if (res.status !== 200 && res.status !== 204) throw new SnooperError(`reddit didn't revoke the token (${res.status})`)
}

export interface WaitOptions {
    redirectUri: string
    state: string
    /** default 10 minutes */
    timeoutMs?: number
    /** where to listen, default 127.0.0.1 for localhost redirects and 0.0.0.0 otherwise */
    host?: string
    signal?: AbortSignal
    /** called once the server is up, with the port it got */
    onListening?: (port: number) => void
}

function escapeHtml(text: string): string {
    return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
}

const PAGE = (title: string, line: string) => `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:16px system-ui;margin:3em"><h1>${title}</h1><p>${line}</p></body>`

/** listens on the redirect uri's port for reddit sending the browser back, resolves with the code */
export function waitForRedirect(options: WaitOptions): Promise<string> {
    const redirect = new URL(options.redirectUri)
    if (redirect.protocol !== "http:") throw new TypeError("the local catcher only does http redirect uris (reddit allows http://localhost)")
    const port = Number(redirect.port || 80)
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(redirect.hostname)
    const host = options.host ?? (local ? "127.0.0.1" : "0.0.0.0")
    const path = redirect.pathname.replace(/\/+$/, "") || "/"

    return new Promise((resolve, reject) => {
        let done = false
        const server = http.createServer((req, res) => {
            const url = new URL(req.url ?? "/", "http://localhost")
            if ((url.pathname.replace(/\/+$/, "") || "/") !== path) {
                res.writeHead(404).end()
                return
            }
            // answer first, stop listening once the page went out
            const headers = {"content-type": "text/html; charset=utf-8", "connection": "close"}
            try {
                const code = codeFromRedirect(url.toString(), options.state)
                if (!url.searchParams.get("state")) throw new AuthError("reddit's redirect came back without a state, start over")
                res.on("finish", () => finish(null, code))
                res.writeHead(200, headers).end(PAGE("Done", "reddit-snooper has the code. You can close this tab."))
            } catch (err) {
                res.on("finish", () => finish(err as Error))
                res.writeHead(400, headers).end(PAGE("That didn't work", escapeHtml((err as Error).message)))
            }
        })
        const timer = setTimeout(() => finish(new AuthError(`nobody came back from reddit within ${Math.round((options.timeoutMs ?? 600_000) / 60_000)} minutes`)), options.timeoutMs ?? 600_000)
        const onAbort = () => finish(options.signal?.reason as Error)
        options.signal?.addEventListener("abort", onAbort, {once: true})

        function finish(err: Error | null, code?: string) {
            if (done) return
            done = true
            clearTimeout(timer)
            options.signal?.removeEventListener("abort", onAbort)
            server.close()
            server.closeIdleConnections?.()
            if (err) reject(err)
            else resolve(code!)
        }

        server.on("error", (err) => finish(new SnooperError(`couldn't listen on ${host}:${port} for reddit's redirect: ${err.message}`)))
        server.listen(port, host, () => {
            const address = server.address()
            options.onListening?.(typeof address === "object" && address ? address.port : port)
        })
    })
}
