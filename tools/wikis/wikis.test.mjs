import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import net from 'node:net'
import { acquire, buildLock, chosenNames, findWikis, handler, homeAddress, hostName, ownPorts, projectsFolder, resolveFile, takeLock, upgradeHandler, wikiFor } from './wikis.mjs'

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'devpal-wikis-'))

function write(file, text = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

test('a project has a wiki when it has a .vitepress folder, in docs or at its root', () => {
  const root = scratch()
  fs.mkdirSync(path.join(root, 'addix', 'docs', '.vitepress'), { recursive: true })
  fs.mkdirSync(path.join(root, 'johnny-cyberquest', '.vitepress'), { recursive: true })
  fs.mkdirSync(path.join(root, 'numb', 'docs'), { recursive: true })
  fs.mkdirSync(path.join(root, 'Cult Of Personality', 'docs', '.vitepress'), { recursive: true })
  const found = findWikis(root).map((w) => [w.name, w.source])
  assert.deepEqual(found, [['addix', 'docs'], ['cult-of-personality', 'docs'], ['johnny-cyberquest', '.']])
})

test('a missing projects folder has no wikis', () => {
  assert.deepEqual(findWikis(path.join(scratch(), 'nothing')), [])
})

test('a name is the folder name in lowercase letters, digits and dashes', () => {
  assert.equal(hostName('Johnny_Cyberquest'), 'johnny-cyberquest')
  assert.equal(hostName('addix'), 'addix')
})

test('the projects folder comes from the machine config, else ~/dev', () => {
  const dir = scratch()
  const config = path.join(dir, 'config.json')
  write(config, JSON.stringify({ projects: '~/work' }))
  assert.equal(projectsFolder(config), path.join(os.homedir(), 'work'))
  assert.equal(projectsFolder(path.join(dir, 'none.json')), path.join(os.homedir(), 'dev'))
})

test('the name a request was sent to picks the wiki', () => {
  assert.equal(wikiFor('addix.local', ['addix']), 'addix')
  assert.equal(wikiFor('Addix.local:80', ['addix']), 'addix')
  assert.equal(wikiFor('numb.local', ['addix']), null)
  assert.equal(wikiFor('192.168.2.10', ['addix']), null)
})

test('a path finds its page the way the wiki links it', () => {
  const dir = scratch()
  write(path.join(dir, 'index.html'))
  write(path.join(dir, 'features', 'camera.html'))
  write(path.join(dir, 'features', 'index.html'))
  assert.equal(resolveFile(dir, '/'), path.join(dir, 'index.html'))
  assert.equal(resolveFile(dir, '/features/camera'), path.join(dir, 'features', 'camera.html'))
  assert.equal(resolveFile(dir, '/features/camera.html?x=1#top'), path.join(dir, 'features', 'camera.html'))
  assert.equal(resolveFile(dir, '/features/'), path.join(dir, 'features', 'index.html'))
  assert.equal(resolveFile(dir, '/missing'), null)
})

test('a path never leaves the wiki', () => {
  const dir = scratch()
  write(path.join(dir, 'index.html'))
  write(path.join(path.dirname(dir), 'secret.html'))
  assert.equal(resolveFile(dir, '/../secret.html'), null)
  assert.equal(resolveFile(dir, '/%2e%2e/secret.html'), null)
})

test('the home address is an outside IPv4 address, en0 first', () => {
  const v4 = (address, internal = false) => ({ family: 'IPv4', address, internal })
  assert.equal(homeAddress({ lo0: [v4('127.0.0.1', true)], en1: [v4('10.0.0.5')], en0: [v4('192.168.2.10')] }), '192.168.2.10')
  assert.equal(homeAddress({ lo0: [v4('127.0.0.1', true)] }), null)
})

test('each name gets its own wiki, and any other name a list of them', async () => {
  const out = scratch()
  write(path.join(out, 'addix', 'index.html'), 'addix home')
  write(path.join(out, 'addix', '404.html'), 'addix missing')
  write(path.join(out, 'devpal', 'index.html'), 'devpal home')
  const server = http.createServer(handler(out, () => ['addix', 'devpal']))
  await new Promise((resolve) => server.listen(0, resolve))
  const { port } = server.address()
  const get = (host, url = '/') =>
    new Promise((resolve, reject) => {
      http.get({ port, path: url, headers: { host } }, (response) => {
        let body = ''
        response.on('data', (chunk) => (body += chunk))
        response.on('end', () => resolve({ status: response.statusCode, body, type: response.headers['content-type'] }))
      }).on('error', reject)
    })
  try {
    assert.deepEqual(await get('addix.local'), { status: 200, body: 'addix home', type: 'text/html; charset=utf-8' })
    assert.equal((await get('devpal.local')).body, 'devpal home')
    assert.deepEqual(await get('addix.local', '/nope'), { status: 404, body: 'addix missing', type: 'text/html; charset=utf-8' })
    const list = await get('192.168.2.10')
    assert.equal(list.status, 200)
    assert.match(list.body, /addix\.local/)
    assert.match(list.body, /devpal\.local/)
  } finally {
    server.close()
  }
})

test('the machine config can give a wiki its own name', () => {
  const root = scratch()
  fs.mkdirSync(path.join(root, 'johnny-cyberquest', 'docs', '.vitepress'), { recursive: true })
  const config = path.join(root, 'config.json')
  write(config, JSON.stringify({ wikis: { 'johnny-cyberquest': 'cyberquest' } }))
  assert.deepEqual(findWikis(root, chosenNames(config)).map((w) => w.name), ['cyberquest'])
  assert.deepEqual(chosenNames(path.join(root, 'none.json')), {})
})

test("the build lock is the one a project's own build takes, in the shared git folder", () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'wikis-lock-'))
  execFileSync('git', ['init', '-q'], { cwd: folder })
  assert.equal(buildLock(folder), path.join(fs.realpathSync(folder), '.git', 'wiki-build.lock'))
  assert.equal(buildLock(os.tmpdir()), null)
})

test('a lock a live process holds is not taken, and a stale one is', async () => {
  const lock = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wikis-lock-')), 'wiki-build.lock')
  fs.writeFileSync(lock, `${process.ppid}\n`)
  assert.equal(takeLock(lock), false)
  assert.equal(await acquire(lock, { poll: 10, wait: 50 }), null)
  fs.writeFileSync(lock, '999999999\n')
  const release = await acquire(lock, { poll: 10, wait: 50 })
  assert.equal(fs.readFileSync(lock, 'utf8').trim(), String(process.pid))
  release()
  assert.equal(fs.existsSync(lock), false)
})

test('the machine config can name the port of a project that serves its own wiki', () => {
  const root = scratch()
  for (const project of ['addix', 'devpal', 'numb']) fs.mkdirSync(path.join(root, project, 'docs', '.vitepress'), { recursive: true })
  const config = path.join(root, 'config.json')
  write(config, JSON.stringify({ wikiPorts: { addix: 5273, numb: 'soon' } }))
  assert.deepEqual(ownPorts(config), { addix: 5273, numb: 'soon' })
  assert.deepEqual(ownPorts(path.join(root, 'none.json')), {})
  assert.deepEqual(findWikis(root, {}, ownPorts(config)).map((w) => [w.name, w.port]), [['addix', 5273], ['devpal', null], ['numb', null]])
})

/// Listens on a free port, and closes when the test ends.
async function listening(t, server) {
  await new Promise((resolve) => server.listen(0, 'localhost', resolve))
  t.after(() => server.close())
  return server.address().port
}

/// A port nothing listens on.
async function closedPort() {
  const server = net.createServer()
  await new Promise((resolve) => server.listen(0, 'localhost', resolve))
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

function get(port, host, url = '/') {
  return new Promise((resolve, reject) => {
    http.get({ port, path: url, headers: { host } }, (response) => {
      let body = ''
      response.on('data', (chunk) => (body += chunk))
      response.on('end', () => resolve({ status: response.statusCode, body, own: response.headers['x-own'] }))
    }).on('error', reject)
  })
}

test("a wiki its project serves itself is passed on to the project's server, under the host that server knows", async (t) => {
  const own = await listening(t, http.createServer((request, response) => {
    response.writeHead(201, { 'x-own': 'yes' })
    response.end(`${request.headers.host} ${request.url}`)
  }))
  const out = scratch()
  write(path.join(out, 'devpal', 'index.html'), 'devpal home')
  const port = await listening(t, http.createServer(handler(out, () => ['addix', 'devpal'], (name) => (name === 'addix' ? own : null))))
  assert.deepEqual(await get(port, 'addix.local', '/design/laws?x=1'), { status: 201, body: `localhost:${own} /design/laws?x=1`, own: 'yes' })
  assert.equal((await get(port, 'devpal.local')).body, 'devpal home')
})

test("a wiki whose project's server is down says so", async (t) => {
  const down = await closedPort()
  const port = await listening(t, http.createServer(handler(scratch(), () => ['addix'], () => down)))
  const answer = await get(port, 'addix.local')
  assert.equal(answer.status, 502)
  assert.equal(answer.body, `addix serves its own wiki on port ${down}, and nothing answers there now`)
})

test('a websocket to a wiki its project serves itself is passed on, and any other is closed', async (t) => {
  const own = http.createServer()
  own.on('upgrade', (request, socket) => {
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Host: ${request.headers.host}\r\n\r\n`)
    socket.on('data', (chunk) => socket.write(`echo ${chunk}`))
    socket.on('end', () => socket.end())
  })
  const ownPort = await listening(t, own)
  const front = http.createServer()
  front.on('upgrade', upgradeHandler(() => ['addix', 'devpal'], (name) => (name === 'addix' ? ownPort : null)))
  const port = await listening(t, front)
  const upgrade = (host) =>
    new Promise((resolve, reject) => {
      let text = ''
      const socket = net.connect(port, 'localhost', () => socket.write(`GET /?token=t HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`))
      socket.on('data', (chunk) => {
        text += chunk
        if (text.endsWith('\r\n\r\n')) socket.write('ping')
        if (text.includes('echo ping')) socket.end()
      })
      socket.on('close', () => resolve(text))
      socket.on('error', reject)
    })
  const passed = await upgrade('addix.local')
  assert.match(passed, /^HTTP\/1\.1 101 /)
  assert.match(passed, new RegExp(`X-Host: localhost:${ownPort}\r\n`))
  assert.match(passed, /echo ping$/)
  assert.equal(await upgrade('devpal.local'), '')
})
