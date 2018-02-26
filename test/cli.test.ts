// the reddit-snooper command, run in process against a fake archive and a fake reddit
import assert from "node:assert/strict"
import {readFile, stat, writeFile} from "node:fs/promises"
import {join} from "node:path"
import {Readable} from "node:stream"
import {afterEach, describe, it} from "node:test"
import {runCli, VERSION, type Prompt} from "../src/index.ts"
import {fakeWorld, form, type World} from "./support/world.ts"

let world: World | null = null

afterEach(async () => {
    await world?.close()
    world = null
})

interface Ran {
    code: number
    out: string
    err: string
    json: Record<string, any>
}

async function cli(w: World, argv: string[], stdin = "", prompt?: Prompt): Promise<Ran> {
    let out = ""
    let err = ""
    const code = await runCli(argv, {
        stdout: {write: (text: string) => out += text},
        stderr: {write: (text: string) => err += text},
        stdin:  Readable.from(stdin ? [Buffer.from(stdin)] : []),
        env:    w.env,
        prompt
    })
    let json: Record<string, any> = {}
    try {
        json = JSON.parse(out)
    } catch {
        // --text
    }
    return {code, out, err, json}
}

const THREAD = "https://www.reddit.com/r/fearofflying/comments/abc12/is_there_an_app_that_predicts_turbulence/"

describe("cli, reading", () => {
    it("has help for everything and its version", async () => {
        world = await fakeWorld()
        const help = await cli(world, ["help"])
        assert.equal(help.code, 0)
        for (const command of ["search", "thread", "find", "rules", "reply", "submit", "auth", "mcp", "ledger"]) assert.match(help.out, new RegExp(`\\n  ${command} `))
        assert.match((await cli(world, ["help", "find"])).out, /--terms a,b/)
        assert.match((await cli(world, ["reply", "--help"])).out, /--yes\n\s+send it/)
        assert.equal((await cli(world, ["--version"])).out, VERSION + "\n")
    })

    it("reads through the archive with no keys at all", async () => {
        world = await fakeWorld()
        const search = await cli(world, ["search", "turbulence app", "--subreddit", "r/fearofflying", "--since", "7d"])
        assert.equal(search.code, 0, search.out)
        assert.equal(search.json["source"], "archive")
        assert.equal(search.json["posts"][0].url, "https://www.reddit.com" + "/r/fearofflying/comments/abc12/is_there_an_app_that_predicts_turbulence/")
        const asked = world.archive.requests.at(-1)!.url.searchParams
        assert.equal(asked.get("subreddit"), "fearofflying")
        assert.equal(asked.get("query"), "turbulence app")
        assert.ok(Number(asked.get("after")) > Date.now() / 1000 - 8 * 86_400)

        const rules = await cli(world, ["rules", "fearofflying", "--text"])
        assert.match(rules.out, /r\/fearofflying\n {2}1\. Advertising\/solicitation \[all\]\n {5}Do not advertise/)

        const about = await cli(world, ["subreddit", "fearofflying"])
        assert.equal(about.json["subreddit"].subscribers, 52_000)

        const comments = await cli(world, ["comments", "turbli", "--subreddit", "fearofflying"])
        assert.equal(comments.json["comments"][0].author, "pilot_pete")
    })

    it("reads a thread from a link, as json or text", async () => {
        world = await fakeWorld()
        const json = await cli(world, ["thread", THREAD])
        assert.equal(json.json["post"].title, "Is there an app that predicts turbulence?")
        assert.deepEqual(json.json["comments"].map((c: {id: string, depth: number}) => `${c.id}@${c.depth}`), ["c1@0", "c2@1"])

        const text = await cli(world, ["thread", "t3_abc12", "--text"])
        assert.match(text.out, /^r\/fearofflying · u\/nervous_flyer/)
        assert.match(text.out, /\n- u\/pilot_pete · 3 · .* · t1_c1\n  Turbli works ok for this\n  - u\/nervous_flyer \(OP\)/)

        // a link to a comment starts there
        await cli(world, ["thread", "t1_c1"])
        assert.equal(world.archive.requests.at(-1)!.url.searchParams.get("parent_id"), "t1_c1")
    })

    it("finds people asking", async () => {
        world = await fakeWorld()
        const found = await cli(world, ["find", "fearofflying", "--terms", "turbulence", "--since", "7d"])
        assert.equal(found.code, 0, found.out)
        assert.deepEqual(found.json["candidates"].map((c: {id: string}) => c.id), ["abc12"]) // the locked one is left out
        assert.deepEqual(found.json["searched"], [{subreddit: "fearofflying", term: "*", found: 2}])

        const all = await cli(world, ["find", "fearofflying", "--terms", "turbulence", "--include-closed", "--text"])
        assert.match(all.out, /^\[\d+\] r\/fearofflying · .* · is there an app/m)
        assert.match(all.out, /Any turbulence app recommendations\?/)
    })

    it("says what's wrong with the input, with exit code 2", async () => {
        world = await fakeWorld()
        for (const argv of [["search", "turbulence"], ["search"], ["find"], ["search", "x", "--subreddit", "a", "--nope"], ["nonsense"], ["thread", "https://example.com/x"], ["search", "x", "--subreddit", "a", "--limit", "500"]]) {
            const ran = await cli(world, argv)
            assert.equal(ran.code, 2, argv.join(" ") + ": " + ran.out)
            assert.ok(ran.json["error"]?.message, ran.out)
        }
        assert.match((await cli(world, ["search", "turbulence"])).json["error"].message, /only searches inside a subreddit/)
    })
})

describe("cli, writing", () => {
    it("is a dry run without --yes, and says when nobody's signed in", async () => {
        world = await fakeWorld()
        const dry = await cli(world, ["reply", THREAD, "--text", "Turbulence is mostly about the jet stream this time of year"])
        assert.equal(dry.code, 0)
        assert.match(dry.err, /dry run, nothing sent: add --yes/)
        assert.equal(dry.json["dryRun"], true)
        assert.equal(dry.json["ok"], false)
        assert.match(dry.json["problems"].join(), /no reddit account is signed in/)
        assert.equal(dry.json["wouldSend"].parent, "t3_abc12")
        assert.equal(dry.json["wouldSend"].subreddit, "fearofflying")

        const live = await cli(world, ["reply", THREAD, "--text", "hello", "--yes"])
        assert.equal(live.code, 4)
        assert.equal(live.json["error"].type, "AuthError")
        assert.equal(world.reddit.oauth.requests.filter((req) => req.method === "POST").length, 0)
    })

    it("sends a reply once, keeps it in the ledger, and stops a second top level reply", async () => {
        world = await fakeWorld({signedIn: true})
        const sent = await cli(world, ["reply", THREAD, "--text", "I made Jetcalm for this, it shows the forecast for your route: jetcalm.app", "--yes"])
        assert.equal(sent.code, 0, sent.out)
        assert.equal(sent.json["ok"], true)
        assert.equal(sent.json["url"], "https://www.reddit.com/r/fearofflying/comments/abc12/_/new1/")
        const posted = world.reddit.oauth.requests.filter((req) => req.url.pathname.startsWith("/api/comment"))
        assert.equal(posted.length, 1)
        assert.deepEqual(form(posted[0]!), {api_type: "json", thing_id: "t3_abc12", text: "I made Jetcalm for this, it shows the forecast for your route: jetcalm.app"})

        const again = await cli(world, ["reply", "t3_abc12", "--text", "Also the seats over the wing are the smoothest", "--yes"])
        assert.equal(again.code, 3)
        assert.equal(again.json["error"].type, "GuardError")
        assert.match(again.json["error"].problems.join(), /already replied to t3_abc12 at the top level/)

        // a reply to a comment under it is fine, and long text can come from a file
        const file = join(world.home, "reply.md")
        await writeFile(file, "Glad it helped! It's free for one flight")
        const nested = await cli(world, ["reply", "https://www.reddit.com/r/fearofflying/comments/abc12/x/c1/", "--text-file", file, "--yes"])
        assert.equal(nested.code, 0, nested.out)
        assert.equal(form(world.reddit.oauth.requests.filter((req) => req.url.pathname.startsWith("/api/comment")).at(-1)!)["thing_id"], "t1_c1")

        const ledger = await cli(world, ["ledger"])
        assert.deepEqual(ledger.json["entries"].map((e: {live: boolean, ok: boolean}) => `${e.live}/${e.ok}`), ["true/true", "false/false", "true/true"])
        assert.match((await cli(world, ["ledger", "--text"])).out, /SENT reply r\/fearofflying https:\/\/www\.reddit\.com\/r\/fearofflying\/comments\/abc12\/_\/new2\/\n.*BLOCKED reply r\/fearofflying\n(?: {2}.*\n)*? {2}already replied to t3_abc12.*\n.*SENT reply .*\/new1\/\n$/)
        assert.equal((await stat(join(world.home, "ledger.jsonl"))).mode & 0o777, 0o600)
    })

    it("wants your own links disclosed, and won't reply to locked threads", async () => {
        world = await fakeWorld({signedIn: true})
        const hidden = await cli(world, ["reply", THREAD, "--text", "jetcalm.app does exactly this"])
        assert.equal(hidden.json["ok"], false)
        assert.match(hidden.json["problems"].join(), /links to your own jetcalm\.app without saying it's yours/)

        const store = await cli(world, ["reply", THREAD, "--text", "There's an app for it: https://apps.apple.com/us/app/jetcalm/id6838153728", "--yes"])
        assert.equal(store.code, 3)

        const locked = await cli(world, ["reply", "t3_lock1", "--text", "dev here, I made jetcalm.app for this"])
        assert.match(locked.json["problems"].join(), /the thread is locked/)
        assert.equal(world.reddit.oauth.requests.filter((req) => req.method === "POST").length, 0)
    })

    it("messages, inbox and me", async () => {
        world = await fakeWorld({signedIn: true})
        assert.equal((await cli(world, ["me"])).json["name"], "jetcalm_dev")
        const inbox = await cli(world, ["inbox", "--mark-read"])
        assert.equal(inbox.json["items"][0].text, "does it work on android?")
        assert.equal(form(world.reddit.oauth.requests.find((req) => req.url.pathname.startsWith("/api/read_message"))!)["id"], "t1_r1")

        const message = await cli(world, ["message", "r/fearofflying", "--subject", "Can a developer mention their app?", "--text", "Hi mods, I made a turbulence forecast app. Is it ok to mention it when someone asks?", "--yes"])
        assert.equal(message.code, 0, message.out)
        assert.deepEqual(form(world.reddit.oauth.requests.find((req) => req.url.pathname.startsWith("/api/compose"))!), {
            api_type: "json", to: "/r/fearofflying", subject: "Can a developer mention their app?", text: "Hi mods, I made a turbulence forecast app. Is it ok to mention it when someone asks?"
        })
    })
})

describe("cli, auth", () => {
    it("saves an app from stdin, signs in with a pasted redirect, and signs out", async () => {
        world = await fakeWorld()
        const set = await cli(world, ["auth", "set", "--app-id", "my_app", "--app-secret-stdin", "--store", "file"], "sekrit_value\n")
        assert.equal(set.code, 0, set.out)
        assert.deepEqual(set.json, {saved: ["appId", "appSecret"], store: "file"})
        assert.ok(!set.out.includes("sekrit"))
        const file = join(world.home, "credentials.json")
        assert.deepEqual(JSON.parse(await readFile(file, "utf8")), {appId: "my_app", appSecret: "sekrit_value"})
        assert.equal((await stat(file)).mode & 0o777, 0o600)

        const url = await cli(world, ["auth", "url", "--store", "file"])
        const link = new URL(url.json["url"])
        assert.equal(link.searchParams.get("client_id"), "my_app")
        assert.equal(link.searchParams.get("redirect_uri"), "http://localhost:8080")
        assert.equal(link.searchParams.get("duration"), "permanent")
        const state = link.searchParams.get("state")!

        const wrong = await cli(world, ["auth", "login", "--store", "file", "--code", `http://localhost:8080/?state=nope&code=theCode12345`])
        assert.equal(wrong.code, 4)

        const login = await cli(world, ["auth", "login", "--store", "file", "--code", `http://localhost:8080/?state=${state}&code=theCode12345#_`])
        assert.equal(login.code, 0, login.out + login.err)
        assert.equal(login.json["account"], "jetcalm_dev")
        const exchange = world.reddit.www.requests.find((req) => form(req)["grant_type"] === "authorization_code")!
        assert.deepEqual(form(exchange), {grant_type: "authorization_code", code: "theCode12345", redirect_uri: "http://localhost:8080"})
        assert.equal(exchange.headers.authorization, "Basic " + Buffer.from("my_app:sekrit_value").toString("base64"))
        assert.equal(JSON.parse(await readFile(file, "utf8")).refreshToken, "rt-from-code")

        const status = await cli(world, ["status", "--no-check"])
        assert.deepEqual(status.json["credentials"], {appId: "file", appSecret: "file", refreshToken: "file"})
        assert.equal(status.json["canWrite"], true)
        assert.ok(!JSON.stringify(status.json).includes("sekrit") && !JSON.stringify(status.json).includes("rt-from-code"))

        const logout = await cli(world, ["auth", "logout"])
        assert.equal(logout.json["revoked"], true)
        assert.equal(form(world.reddit.www.requests.at(-1)!)["token"], "rt-from-code")
        await assert.rejects(readFile(file), {code: "ENOENT"})
    })

    it("asks for the app in a terminal, then takes the address pasted from a phone", async () => {
        world = await fakeWorld()
        const asked: string[] = []
        const answers = ["my_app", "sekrit_value", "http://localhost:0"]
        const prompt: Prompt = async (question, options = {}) => {
            asked.push(question + (options.secret ? " (hidden)" : ""))
            if (answers.length) return answers.shift()!
            // waiting now: first an address from some older login, then the right one
            const {state} = JSON.parse(await readFile(join(world!.home, "login.json"), "utf8"))
            return asked.length === 4 ? "http://localhost:0/?state=old_login&code=staleCode1234" : `http://localhost:0/?state=${state}&code=theCode12345#_`
        }
        const login = await cli(world, ["auth", "login", "--store", "file"], "", prompt)
        assert.equal(login.code, 0, login.out + login.err)
        assert.equal(login.json["account"], "jetcalm_dev")
        assert.equal(asked.length, 5)
        assert.match(asked[1]!, /secret.*\(hidden\)$/)
        assert.match(login.err, /reddit\.com\/prefs\/apps/)
        assert.match(login.err, /that didn't work \(the state in that url doesn't match/)
        assert.ok(!login.err.includes("sekrit") && !login.out.includes("sekrit"))

        const exchange = world.reddit.www.requests.find((req) => form(req)["grant_type"] === "authorization_code")!
        assert.deepEqual(form(exchange), {grant_type: "authorization_code", code: "theCode12345", redirect_uri: "http://localhost:0"})
        assert.equal(exchange.headers.authorization, "Basic " + Buffer.from("my_app:sekrit_value").toString("base64"))
        assert.deepEqual(JSON.parse(await readFile(join(world.home, "credentials.json"), "utf8")), {appId: "my_app", appSecret: "sekrit_value", refreshToken: "rt-from-code"})
    })

    it("stops when the account says no on the allow page", async () => {
        world = await fakeWorld()
        await cli(world, ["auth", "set", "--app-id", "my_app", "--installed", "--store", "file"])
        const login = await cli(world, ["auth", "login", "--store", "file", "--redirect", "http://localhost:0"], "", async () => "http://localhost:0/?state=x&error=access_denied")
        assert.equal(login.code, 4)
        assert.match(login.json["error"].message, /didn't allow it/)
    })

    it("says how to set an app up when nobody can be asked", async () => {
        world = await fakeWorld()
        const login = await cli(world, ["auth", "login", "--store", "file"])
        assert.equal(login.code, 2)
        assert.match(login.json["error"].message, /auth set --app-id/)
    })

    it("takes one secret from stdin at a time", async () => {
        world = await fakeWorld()
        const both = await cli(world, ["auth", "set", "--app-secret-stdin", "--refresh-token-stdin", "--store", "file"], "x\n")
        assert.equal(both.code, 2)
    })
})
