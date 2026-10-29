#!/usr/bin/env node
// Publishes the scene to one World: `node scene/tools/deploy-world.mjs lowpol.dcl.eth`.
//
// scene.json names a single World and the explorer reads that name, so publishing the same
// build to a second World means swapping the name for the duration of the run and putting
// it back afterwards, whatever happens: the file is tracked, and a forgotten swap is how a
// test build would end up as the production World's scene. The dev World is the one
// scene.json names, so the common case swaps nothing.
//
// Builds with --production first: the development bundle inlines 7 MB of source maps and
// the Worlds server then fails the upload with "fetch failed". The deploy itself runs with
// --skip-build so the packaging does not eat into the 5 minute signing window.
//
// DEPLOY_DRY_RUN=1 prints the commands instead of running them.
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const CONTENT_SERVER = 'https://worlds-content-server.decentraland.org'
const sceneDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const sceneJson = join(sceneDir, 'scene.json')
const dryRun = process.env.DEPLOY_DRY_RUN === '1'

const world = process.argv[2]
if (!world || !world.endsWith('.eth')) {
  console.error('usage: deploy-world.mjs <world.dcl.eth>')
  process.exit(1)
}

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    if (dryRun) {
      console.log(`[dry run] ${cmd} ${args.join(' ')}`)
      resolve()
      return
    }
    const child = spawn(cmd, args, { cwd: sceneDir, stdio: 'inherit' })
    child.on('error', reject)
    child.on('close', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`${cmd} ${args.join(' ')} exited with ${code ?? signal}`))
    })
  })
}

const original = readFileSync(sceneJson, 'utf8')
const scene = JSON.parse(original)
const current = scene.worldConfiguration?.name
let swapped = false

// Restoring is idempotent and hangs off every way out: normal end, a failed step, Ctrl-C
// while the signing tab is open, and the exit event as the last resort.
function restore() {
  if (!swapped) return
  writeFileSync(sceneJson, original)
  swapped = false
  console.log(`scene.json: back to ${current}`)
}
process.on('SIGINT', () => {
  restore()
  process.exit(130)
})
process.on('SIGTERM', () => {
  restore()
  process.exit(143)
})
process.on('exit', restore)

try {
  if (current !== world) {
    scene.worldConfiguration = { ...scene.worldConfiguration, name: world }
    writeFileSync(sceneJson, JSON.stringify(scene, null, 2) + '\n')
    swapped = true
    console.log(`scene.json: ${current} -> ${world} for this run`)
  }
  await run('npm', ['run', 'build', '--', '--production'])
  await run('npx', ['sdk-commands', 'deploy', '--multi-scene', '--target-content', CONTENT_SERVER, '--skip-build'])
  console.log(`published to ${world}: ${CONTENT_SERVER}/world/${world}/about`)
} finally {
  restore()
}
