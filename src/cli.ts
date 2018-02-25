#!/usr/bin/env node
// the reddit-snooper command (package.json "bin"). everything is in run-cli.ts so tests can call it in process
import {runCli} from "./run-cli.ts"

runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code
}, (err: unknown) => {
    console.error(err)
    process.exitCode = 1
})
