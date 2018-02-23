// fake reddit for the unit tests, records every request and answers with whatever the handler returns
import {createHash} from "node:crypto"
import http from "node:http"
import type {AddressInfo} from "node:net"
import type {Duplex} from "node:stream"
import {Snooper, formatId, parseId, type Auth, type Endpoints, type SnooperOptions} from "../../src/index.ts"

export interface MockRequest {
    method: string
    url: URL
    headers: http.IncomingHttpHeaders
    body: string
    raw: Buffer
    at: number
}

export interface MockReply {
    status?: number
    headers?: Record<string, string>
    body?: unknown
}

export type Handler = (req: MockRequest, n: number) => MockReply | null | undefined | Promise<MockReply | null | undefined>

export interface MockServer {
    url: string
    requests: MockRequest[]
    handler: Handler
    close(): Promise<void>
}

export function mockServer(handler: Handler): Promise<MockServer> {
    const server = http.createServer()
    const mock: MockServer = {
        url:      "",
        requests: [],
        handler:  handler,
        close:    () => new Promise((resolve) => {
            server.closeAllConnections()
            server.close(() => resolve())
        })
    }

    server.on("request", (req, res) => {
        const chunks: Buffer[] = []
        req.on("data", (chunk: Buffer) => chunks.push(chunk))
        req.on("end", async () => {
            const raw = Buffer.concat(chunks)
            const request: MockRequest = {
                method:  req.method ?? "GET",
                url:     new URL(req.url ?? "/", "http://localhost"),
                headers: req.headers,
                body:    raw.toString(),
                raw:     raw,
                at:      Date.now()
            }
            mock.requests.push(request)

            const reply = (await mock.handler(request, mock.requests.length)) ?? {status: 404, body: {message: "Not Found", error: 404}}
            const headers = {...reply.headers}
            let text = reply.body
            if (typeof text !== "string") {
                text = JSON.stringify(text ?? {})
                headers["content-type"] = "application/json; charset=UTF-8"
            }
            if (res.destroyed) return
            res.writeHead(reply.status ?? 200, headers)
            res.end(text)
        })
    })

    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            mock.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
            resolve(mock)
        })
    })
}

export interface MockReddit {
    www: MockServer   // public pages + token endpoint
    oauth: MockServer // oauth.reddit.com
    endpoints: Endpoints
    close(): Promise<void>
}

export async function mockReddit(www: Handler, oauth?: Handler): Promise<MockReddit> {
    const wwwServer = await mockServer(www)
    const oauthServer = await mockServer(oauth ?? (() => null))
    return {
        www:       wwwServer,
        oauth:     oauthServer,
        endpoints: {
            token:  wwwServer.url + "api/v1/access_token",
            public: wwwServer.url,
            oauth:  oauthServer.url
        },
        close: async () => {
            await wwwServer.close()
            await oauthServer.close()
        }
    }
}

export const tokenReply: MockReply = {status: 200, body: {access_token: "abc123", token_type: "bearer", expires_in: 3600, scope: "*"}}

// snooper pointed at the fake reddit with no waiting between requests, logged out unless auth is passed
export function testSnooper<A extends Auth | undefined = undefined>(reddit: MockReddit, extra: SnooperOptions<A> = {}): Snooper<A> {
    return new Snooper<A>({
        endpoints:               reddit.endpoints,
        requestsPerMinute:       Infinity,
        publicRequestsPerMinute: Infinity,
        ...extra
    })
}

// a reddit thing, ids are numbers that get turned into base 36 like reddit's
export function thing(kind: "t1" | "t3", n: number | bigint, createdUtc = Date.now() / 1000) {
    const id = formatId(BigInt(n))
    return {
        kind: kind,
        data: {id: id, name: `${kind}_${id}`, author: `user${n}`, title: `post ${n}`, body: `comment ${n}`, created_utc: createdUtc}
    }
}

export function listing(kind: "t1" | "t3", ids: (number | bigint)[], after?: string) {
    return {
        kind: "Listing",
        data: {after: after ?? null, before: null, children: ids.map((n) => thing(kind, n))}
    }
}

export function n36(id: string): number {
    return Number(parseId(id))
}

// a fake slice of reddit's id space for the sitewide walker. answers /api/info and the /r/all seed listing
export class FakeIds {
    readonly kind: "t1" | "t3"
    readonly visible = new Set<bigint>()
    readonly late = new Map<bigint, number>() // id -> shows up from this /api/info request on
    infoRequests: bigint[][] = []
    listingRequests = 0
    seed: bigint | null = null // what /r/all/new says is newest, defaults to the highest visible id
    createdUtc: number | null = null
    infoReply: ((n: number) => MockReply | null) | null = null
    hideHighest = false // leave out the last id of every request, like it got deleted (it shows up as the first id of the next one)

    constructor(kind: "t1" | "t3") {
        this.kind = kind
    }

    add(from: number | bigint, to: number | bigint, except: (id: bigint) => boolean = () => false): this {
        for (let id = BigInt(from); id <= BigInt(to); id++) if (!except(id)) this.visible.add(id)
        return this
    }

    showLate(id: number | bigint, fromRequest: number): this {
        this.late.set(BigInt(id), fromRequest)
        return this
    }

    get emittedOrder(): bigint[] {
        return [...this.visible].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    }

    handler: Handler = (req) => {
        const path = req.url.pathname.replace(/\.json$/, "")
        if (path === "/api/info") {
            const ids = (req.url.searchParams.get("id") ?? "").split(",").filter(Boolean).map((fullname) => {
                if (!fullname.startsWith(this.kind + "_")) throw new Error("wrong kind: " + fullname)
                return parseId(fullname)
            })
            this.infoRequests.push(ids)
            const override = this.infoReply?.(this.infoRequests.length)
            if (override) return override

            const n = this.infoRequests.length
            const highest = ids.reduce((max, id) => id > max ? id : max, -1n)
            const children = ids
                .filter((id) => !(this.hideHighest && id === highest))
                .filter((id) => this.visible.has(id) || (this.late.has(id) && n >= this.late.get(id)!))
                .map((id) => thing(this.kind, id, this.createdUtc ?? Date.now() / 1000))
            return {body: {kind: "Listing", data: {after: null, before: null, children}}}
        }

        if (path === (this.kind === "t3" ? "/r/all/new" : "/r/all/comments")) {
            this.listingRequests++
            const newest = this.seed ?? this.emittedOrder.at(-1)
            return {body: listing(this.kind, newest === undefined ? [] : [newest])}
        }
        return null
    }
}

export interface MockWebSocket {
    url: string // ws://127.0.0.1:port/
    connections: string[] // paths that connected
    close(): Promise<void>
}

// just enough of a websocket server for reddit's media updates: on connect it sends `message` once
// (as json, after delayMs) or nothing at all when it's null
export function mockWebSocket(message: unknown, delayMs = 10): Promise<MockWebSocket> {
    const server = http.createServer((req, res) => res.writeHead(426).end())
    const sockets = new Set<Duplex>()
    const mock: MockWebSocket = {
        url:         "",
        connections: [],
        close:       () => new Promise((resolve) => {
            for (const socket of sockets) socket.destroy()
            server.close(() => resolve())
        })
    }

    server.on("upgrade", (req, socket: Duplex) => {
        mock.connections.push(req.url ?? "/")
        sockets.add(socket)
        socket.on("error", () => {})
        socket.on("data", () => {}) // the client's close frame, don't care
        const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64")
        socket.write(["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, "", ""].join("\r\n"))
        if (message === null) return

        setTimeout(() => {
            // one unmasked text frame, server to client
            const payload = Buffer.from(JSON.stringify(message))
            const header = payload.length < 126
                ? Buffer.from([0x81, payload.length])
                : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 0xff])
            if (!socket.destroyed) socket.write(Buffer.concat([header, payload]))
        }, delayMs)
    })

    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            mock.url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/`
            resolve(mock)
        })
    })
}

// the smallest png there is (1x1), for image uploads
export const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64")

