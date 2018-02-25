import {createHash} from "node:crypto"
import {appendFile, mkdir, readFile} from "node:fs/promises"
import {dirname, join} from "node:path"
import {SnooperError} from "./errors.ts"

// the rails for anything that writes to reddit on its own (an agent, a cron job, a bot):
// a daily cap, a gap between writes, one post or top level reply per subreddit per day, one top level reply
// per thread, no repeating yourself, and if a comment links to your own stuff it has to say it's yours.
// every write (and every dry run) goes in a ledger, one json line each, so there's a record of what went out.
//
// reddit's spam filters are what this is really about: an account that drops the same link in five subs
// an hour gets shadowbanned, and then nothing it writes shows up anywhere

export interface Policy {
    /** live writes in any 24 hours (posts, replies, edits, messages; deletes don't count). default 8 */
    maxPerDay: number
    /** minutes between live writes. default 5 */
    minGapMinutes: number
    /** hours between new posts or top level replies in the same subreddit. default 24 */
    subredditCooldownHours: number
    /** one top level reply per post. replying to replies under it is fine. default true */
    onePerThread: boolean
    /** no text that's the same or nearly the same as one sent in this many days. default 60 */
    duplicateDays: number
    /** how alike two texts can be before it counts as the same (0 to 1, word triples). default 0.7 */
    similarity: number
    /** your own sites and listings: "example.com", "apps.apple.com/app/id123". text linking one has to say it's yours */
    ownLinks: string[]
    /** what counts as saying it's yours, a case insensitive regex */
    disclosure: string
    /** never write in these subreddits */
    blockedSubreddits: string[]
    /** if not empty, only write in these */
    allowedSubreddits: string[]
}

export const DEFAULT_DISCLOSURE = String.raw`\b(?:i made|i built|i'?ve built|i'?m building|i created|i wrote|i develop|i work on|i'?m the (?:dev|developer|maker|creator|founder|author)|i am the (?:dev|developer|maker|creator|founder|author)|(?:dev|developer|maker|creator|founder) here|my (?:own )?(?:app|site|tool|website|project|extension|game)|disclosure|full disclosure|self[- ]promo)\b`

export const DEFAULT_POLICY: Policy = {
    maxPerDay:              8,
    minGapMinutes:          5,
    subredditCooldownHours: 24,
    onePerThread:           true,
    duplicateDays:          60,
    similarity:             0.7,
    ownLinks:               [],
    disclosure:             DEFAULT_DISCLOSURE,
    blockedSubreddits:      [],
    allowedSubreddits:      []
}

export type WriteAction = "reply" | "submit" | "edit" | "delete" | "message"

/** what's about to be written */
export interface WriteIntent {
    action: WriteAction
    /** the subreddit it lands in, when there is one */
    subreddit?: string
    /** the post (t3_) a reply lands under */
    post?: string
    /** what a reply answers (t1_ or t3_). a t3_ makes it a top level reply */
    parent?: string
    /** what an edit or delete changes, or who a message goes to */
    target?: string
    title?: string
    text?: string
    url?: string
}

export interface LedgerEntry extends WriteIntent {
    at: string
    live: boolean
    ok: boolean
    result?: {name?: string, url?: string}
    error?: string
    blocked?: string[]
}

export interface Verdict {
    ok: boolean
    problems: string[]
}

export class GuardError extends SnooperError {
    override name = "GuardError"
    readonly problems: string[]

    constructor(problems: string[]) {
        super(`not writing that: ${problems.join("; ")}`)
        this.problems = problems
    }
}

const URL_PATTERN = /\bhttps?:\/\/[^\s)<>\]"']+|\b(?:[a-z0-9-]+\.)+(?:com|app|dev|io|net|org|co|me|ai|so|xyz|page|site|link|ly|gg|tv)(?:\/[^\s)<>\]"']*)?/gi

/** every link in a bit of markdown, bare or [inside](these) */
export function linksIn(text: string): string[] {
    return [...new Set((text.match(URL_PATTERN) ?? []).map((link) => link.replace(/[.,;:!?]+$/, "")))]
}

function hostAndPath(link: string): string {
    return link.replace(/^https?:\/\//i, "").replace(/^www\./i, "").toLowerCase()
}

/** is `link` one of yours: "example.com" covers the domain and its subdomains, "host/path" covers urls that start there or contain the path's last part */
export function isOwnLink(link: string, ownLinks: readonly string[]): boolean {
    const target = hostAndPath(link)
    const host = target.split(/[/?#]/)[0] ?? ""
    return ownLinks.some((own) => {
        const want = hostAndPath(own.trim())
        if (!want) return false
        if (!want.includes("/")) return host === want || host.endsWith("." + want)
        const [wantHost, ...rest] = want.split("/")
        const wantPath = rest.join("/").replace(/\/+$/, "")
        const onHost = host === wantHost || host.endsWith("." + wantHost)
        if (!onHost) return false
        // apps.apple.com/app/id123 should match apps.apple.com/us/app/some-name/id123?pt=1
        const last = wantPath.split("/").filter(Boolean).at(-1) ?? ""
        return target.startsWith(want) || (last !== "" && target.includes(last))
    })
}

function normalize(text: string): string {
    return text.toLowerCase()
        .replace(URL_PATTERN, " ")
        .replace(/[*_~`>#\[\]()|\\-]+/g, " ")
        .replace(/[^\p{L}\p{N}\s']+/gu, " ")
        .replace(/\s+/g, " ")
        .trim()
}

function shingles(text: string): Set<string> {
    const words = normalize(text).split(" ").filter(Boolean)
    if (words.length < 3) return new Set([words.join(" ")])
    const out = new Set<string>()
    for (let i = 0; i + 3 <= words.length; i++) out.add(words.slice(i, i + 3).join(" "))
    return out
}

/** how alike two texts are, 0 to 1 (jaccard over word triples, links and markdown ignored) */
export function similarity(a: string, b: string): number {
    const x = shingles(a)
    const y = shingles(b)
    if (x.size === 0 || y.size === 0) return 0
    let both = 0
    for (const item of x) if (y.has(item)) both++
    return both / (x.size + y.size - both)
}

export function textHash(text: string): string {
    return createHash("sha256").update(normalize(text)).digest("hex").slice(0, 16)
}

function same(a: string | undefined, b: string | undefined): boolean {
    return !!a && !!b && a.toLowerCase().replace(/^r\//, "") === b.toLowerCase().replace(/^r\//, "")
}

function minutes(ms: number): string {
    const m = Math.ceil(ms / 60_000)
    return m >= 120 ? `${Math.round(m / 60)} h` : `${m} min`
}

export class Guard {
    readonly policy: Policy
    readonly ledgerPath: string
    readonly #disclosure: RegExp

    constructor(policy: Partial<Policy> = {}, ledgerPath: string) {
        this.policy = {...DEFAULT_POLICY, ...policy}
        this.ledgerPath = ledgerPath
        try {
            this.#disclosure = new RegExp(this.policy.disclosure, "iu")
        } catch (err) {
            throw new TypeError(`the policy's disclosure isn't a valid regex: ${(err as Error).message}`)
        }
    }

    /** the policy in `home`/policy.json over the defaults, and the ledger at `home`/ledger.jsonl */
    static async load(home: string): Promise<Guard> {
        let policy: Partial<Policy> = {}
        try {
            policy = JSON.parse(await readFile(join(home, "policy.json"), "utf8")) as Partial<Policy>
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw new SnooperError(`couldn't read ${join(home, "policy.json")}: ${(err as Error).message}`)
        }
        return new Guard(policy, join(home, "ledger.jsonl"))
    }

    async entries(): Promise<LedgerEntry[]> {
        let text: string
        try {
            text = await readFile(this.ledgerPath, "utf8")
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") return []
            throw err
        }
        const out: LedgerEntry[] = []
        for (const line of text.split("\n")) {
            if (!line.trim()) continue
            try {
                out.push(JSON.parse(line) as LedgerEntry)
            } catch {
                // a half written line, skip it
            }
        }
        return out
    }

    /** whether `intent` is ok to send now. dry runs and failed writes in the ledger don't count against anything */
    async check(intent: WriteIntent, now = Date.now()): Promise<Verdict> {
        if (intent.action === "delete") return {ok: true, problems: []}
        const p = this.policy
        const problems: string[] = []

        if (intent.subreddit && p.blockedSubreddits.some((name) => same(name, intent.subreddit))) {
            problems.push(`r/${intent.subreddit} is on the blocked list`)
        }
        if (intent.subreddit && p.allowedSubreddits.length > 0 && !p.allowedSubreddits.some((name) => same(name, intent.subreddit))) {
            problems.push(`r/${intent.subreddit} isn't on the allowed list (${p.allowedSubreddits.join(", ")})`)
        }

        const words = [intent.title, intent.text, intent.url].filter(Boolean).join("\n")
        const own = linksIn(words).filter((link) => isOwnLink(link, p.ownLinks))
        if (own.length > 0 && !this.#disclosure.test([intent.title, intent.text].filter(Boolean).join("\n"))) {
            problems.push(`it links to your own ${own.join(", ")} without saying it's yours: say so in plain words ("I made this", "dev here")`)
        }

        const sent = (await this.entries()).filter((entry) => entry.live && entry.ok && entry.action !== "delete")
        const day = sent.filter((entry) => now - Date.parse(entry.at) < 86_400_000)
        if (day.length >= p.maxPerDay) {
            const oldest = Math.min(...day.map((entry) => Date.parse(entry.at)))
            problems.push(`already ${day.length} writes in the last 24 h (the cap is ${p.maxPerDay}), the next slot opens in ${minutes(oldest + 86_400_000 - now)}`)
        }
        const last = Math.max(0, ...sent.map((entry) => Date.parse(entry.at)))
        if (now - last < p.minGapMinutes * 60_000) {
            problems.push(`the last write was ${minutes(now - last)} ago, wait ${minutes(last + p.minGapMinutes * 60_000 - now)} (gap is ${p.minGapMinutes} min)`)
        }

        const topLevel = (entry: WriteIntent) => entry.action === "submit" || (entry.action === "reply" && !!entry.parent?.startsWith("t3_"))
        if (topLevel(intent) && intent.subreddit) {
            const recent = sent.filter((entry) => topLevel(entry) && same(entry.subreddit, intent.subreddit) && now - Date.parse(entry.at) < p.subredditCooldownHours * 3_600_000)
            if (recent.length > 0) {
                const latest = Math.max(...recent.map((entry) => Date.parse(entry.at)))
                problems.push(`already posted in r/${intent.subreddit} ${minutes(now - latest)} ago, wait ${minutes(latest + p.subredditCooldownHours * 3_600_000 - now)} (cooldown is ${p.subredditCooldownHours} h)`)
            }
        }
        if (p.onePerThread && intent.action === "reply" && intent.parent?.startsWith("t3_")) {
            if (sent.some((entry) => entry.action === "reply" && entry.parent === intent.parent)) {
                problems.push(`already replied to ${intent.parent} at the top level: reply to a comment under it instead, or edit the first reply`)
            }
        }

        const body = [intent.title, intent.text].filter(Boolean).join("\n")
        if (body && intent.action !== "edit") {
            for (const entry of sent) {
                if (now - Date.parse(entry.at) > p.duplicateDays * 86_400_000) continue
                const before = [entry.title, entry.text].filter(Boolean).join("\n")
                if (!before) continue
                const alike = textHash(before) === textHash(body) ? 1 : similarity(before, body)
                if (alike >= p.similarity) {
                    problems.push(`it's ${Math.round(alike * 100)}% the same as what went to ${entry.subreddit ? "r/" + entry.subreddit : entry.target ?? "reddit"} on ${entry.at.slice(0, 10)}${entry.result?.url ? ` (${entry.result.url})` : ""}: write it fresh for this thread`)
                    break
                }
            }
        }
        return {ok: problems.length === 0, problems}
    }

    async record(entry: Omit<LedgerEntry, "at">, now = Date.now()): Promise<LedgerEntry> {
        const full: LedgerEntry = {at: new Date(now).toISOString(), ...entry}
        await mkdir(dirname(this.ledgerPath), {recursive: true, mode: 0o700})
        await appendFile(this.ledgerPath, JSON.stringify(full) + "\n", {mode: 0o600})
        return full
    }
}
