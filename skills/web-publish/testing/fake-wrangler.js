// Stands in for Wrangler. It tells the fake API how it was started, and prints
// a token and an email address so that tests can prove neither gets out.
const fs = require('node:fs')
const path = require('node:path')

const { control } = JSON.parse(fs.readFileSync(path.join(__dirname, 'fake.json'), 'utf8'))
const login = path.join(process.env.HOME, '.wrangler', 'config', 'default.toml')
const args = process.argv.slice(2)

async function tell(event, body = {}) {
  const response = await fetch(`${control}/${event}`, { method: 'POST', body: JSON.stringify({ args, env: process.env, cwd: process.cwd(), cwdFiles: fs.readdirSync('.'), ...body }) })
  return response.json()
}

function files(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    return entry.isDirectory() ? files(full, base) : [[path.relative(base, full), fs.readFileSync(full, 'utf8')]]
  })
}

async function main() {
  const { mode } = await tell('started')
  console.error('noise for person@example.com with FAKE-ACCESS-TOKEN')
  if (args[0] === 'auth') {
    if (mode === 'token-slow') await new Promise((done) => setTimeout(done, 1500))
    if (mode === 'token-slow') fs.appendFileSync(login, '# renewal was saved\n')
    if (!fs.existsSync(login)) throw new Error('Not logged in.')
    console.log(JSON.stringify({ type: 'oauth', token: /oauth_token = "(.*)"/.exec(fs.readFileSync(login, 'utf8'))[1] }, null, 4))
  } else if (args[0] === 'login') {
    if (mode === 'login-broken') throw new Error('HTTP 500')
    // These two keep going after a signal, as if it arrived too late.
    if (mode === 'login-strange-url' || mode === 'login-approved-late') process.on('SIGTERM', () => {})
    const url = mode === 'login-strange-url' ? 'https://dash.cloudflare.com.evil.example/oauth2/device' : 'https://dash.cloudflare.com/oauth2/device'
    process.stdout.write(`Attempting to login via OAuth Device Authorization Grant...\nTo authorize Wrangler, please visit:\n\n  ${url}\n\nand enter`)
    await new Promise((done) => setTimeout(done, 50))
    process.stdout.write(' the code:\n\n  ABCD-1234\n\nYou have 4 minutes and 30 seconds to approve this request.\n')
    if (mode === 'login-approved-late' || mode === 'login-slow') await new Promise((done) => setTimeout(done, 1000))
    if (mode === 'login-hang') await new Promise(() => setInterval(() => {}, 1000))
    if (mode === 'login-denied') throw new Error('Consent denied. You must grant consent to Wrangler in order to login.')
    if (mode === 'login-expired') throw new Error('Device code expired before the request was approved.')
    if (mode === 'login-timeout') throw new Error('Device authorization timed out after 5 minutes.')
    fs.mkdirSync(path.dirname(login), { recursive: true })
    fs.writeFileSync(login, 'oauth_token = "FAKE-ACCESS-TOKEN"\nrefresh_token = "FAKE-REFRESH-TOKEN"\n')
    if (mode === 'login-saved-then-failed') throw new Error('something after the save')
    console.log('Successfully logged in.')
  } else if (args[0] === 'logout') {
    if (mode === 'logout-broken') throw new Error('fetch failed')
    // Like Wrangler, this ignores a file it cannot read.
    if (mode === 'logout-slow') await new Promise((done) => setTimeout(done, 1000))
    if (!/refresh_token = [^]*\n$/.test(fs.readFileSync(login, 'utf8'))) return console.log('Not logged in, exiting...')
    fs.rmSync(login, { force: true })
    console.log('Successfully logged out.')
  } else if (args[0] === 'deploy') {
    const configPath = args[args.indexOf('--config') + 1]
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'))
    const root = path.dirname(configPath)
    const result = await tell('deploy', {
      configPath, config, root: fs.readdirSync(root).sort(),
      worker: config.main ? Object.fromEntries(files(path.join(root, 'worker'))) : {},
      assets: Object.fromEntries(files(path.join(root, 'assets'))),
    })
    fs.writeFileSync(login, `oauth_token = "${result.token}"\nrefresh_token = "FAKE-REFRESH-TOKEN"\n`)
    if (!result.ok) throw new Error('A request to the Cloudflare API failed for person@example.com')
    console.log('Uploaded')
  } else {
    throw new Error(`unexpected command: ${args[0]}`)
  }
}

main().catch((error) => {
  console.error(`✘ [ERROR] ${error.message} FAKE-ACCESS-TOKEN person@example.com`)
  process.exitCode = 1
})
