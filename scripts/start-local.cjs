const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const web = path.join(root, 'web');
const APP_URL = 'http://localhost:3000';
// --managed: started by LifeInvader.exe. Emits machine-readable "@@" lines on
// stdout and stops when the launcher writes "stop" or closes stdin.
const managed = process.argv.includes('--managed');
const noOpen = managed || process.argv.includes('--no-open');
const children = [];
let stopping = false;

function signal(kind, ...parts) {
    if (managed) process.stdout.write(`@@${[kind, ...parts].map(p => String(p).replace(/[\r\n|]+/g, ' ')).join('|')}\n`);
}

function status(key, message) {
    console.log(message);
    signal('STATUS', key, message);
}

function openBrowser() {
    if (noOpen || process.platform !== 'win32') return;
    spawn('cmd.exe', ['/d', '/c', 'start', '', APP_URL], { windowsHide: true, stdio: 'ignore' });
}

function stop(code = 0) {
    if (stopping) return;
    stopping = true;
    for (const child of children) {
        if (child.exitCode !== null) continue;
        if (process.platform === 'win32') {
            spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        } else child.kill('SIGTERM');
    }
    process.exit(code);
}

function fail(message, code = 1) {
    if (stopping) return;
    console.error(`\n${message}`);
    signal('ERROR', message);
    stop(code);
}

process.on('SIGINT', () => stop());
process.on('SIGTERM', () => stop());
process.on('SIGBREAK', () => stop());

if (managed) {
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', data => { if (/\bstop\b/.test(data)) stop(); });
    process.stdin.on('end', () => stop());
    process.stdin.on('error', () => stop());
}

// Children never read stdin, so Ctrl+C and the launcher's "stop" reach this process only.
const childStdio = ['ignore', 'inherit', 'inherit'];

function runNpm(args, cwd = root) {
    return new Promise((resolve, reject) => {
        // All commands and arguments are fixed here; paths are passed as cwd.
        const options = { cwd, stdio: childStdio, windowsHide: true };
        const child = process.platform === 'win32'
            ? spawn(`npm ${args.join(' ')}`, { ...options, shell: true })
            : spawn('npm', args, options);
        children.push(child);
        child.on('error', reject);
        child.on('exit', code => code === 0 ? resolve() : reject(new Error(`npm ${args.join(' ')} failed (${code}).`)));
    });
}

function buildFingerprint() {
    const hash = createHash('sha256');
    hash.update(process.version);
    hash.update(process.env.NEXT_PUBLIC_API_URL || '');
    function include(file) {
        if (!fs.existsSync(file)) return;
        if (fs.statSync(file).isDirectory()) {
            for (const name of fs.readdirSync(file).sort()) include(path.join(file, name));
        } else {
            hash.update(path.relative(root, file));
            hash.update(fs.readFileSync(file));
        }
    }
    for (const file of ['package.json', 'package-lock.json', 'car_names.js', 'car_name_changes.json']) include(path.join(root, file));
    include(path.join(web, 'src'));
    for (const file of fs.readdirSync(web).sort()) {
        if (file !== 'next-env.d.ts' && (file.startsWith('.env') || /\.(json|[cm]?[jt]s)$/.test(file)) && fs.statSync(path.join(web, file)).isFile()) include(path.join(web, file));
    }
    return hash.digest('hex');
}

function portInUse(port) {
    return new Promise(resolve => {
        const socket = net.connect({ port, host: '127.0.0.1' });
        const finish = used => { socket.destroy(); resolve(used); };
        socket.setTimeout(500, () => finish(false));
        socket.once('connect', () => finish(true));
        socket.once('error', () => finish(false));
    });
}

function startServer(script, args, cwd, label) {
    const child = spawn(process.execPath, [script, ...args], {
        cwd, env: { ...process.env, NODE_ENV: 'production' }, stdio: childStdio, windowsHide: true,
    });
    children.push(child);
    // Give the game priority over these local background servers.
    try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { }
    child.once('error', error => fail(`${label}: ${error.message}`));
    child.once('exit', code => fail(`${label} stopped unexpectedly (${code}).`, code || 1));
}

async function main() {
    status('check', 'Checking environment and ports...');
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (major < 24 || (major === 24 && minor < 14)) throw new Error('Install Node.js 24.14 or newer from https://nodejs.org/');
    const [webBusy, authBusy] = await Promise.all([portInUse(3000), portInUse(4032)]);
    if (webBusy && authBusy) {
        // Both servers are already up (another launcher or a dev server): reuse them.
        console.log(`\nLifeInvader is already running at ${APP_URL}`);
        signal('EXTERNAL', APP_URL);
        openBrowser();
        return process.exit(0);
    }
    for (const [port, busy] of [[3000, webBusy], [4032, authBusy]]) {
        if (busy) throw new Error(`Port ${port} is already in use by another program. Close it and try again.`);
    }
    if (!fs.existsSync(path.join(root, 'node_modules', 'next', 'package.json'))) {
        status('install', 'Installing app dependencies (first launch)...');
        await runNpm(['ci']);
    }
    if (!fs.existsSync(path.join(root, 'auth-server', 'node_modules', 'xlsx', 'package.json'))) {
        status('install', 'Installing server dependencies (first launch)...');
        await runNpm(['ci'], path.join(root, 'auth-server'));
    }
    const fingerprint = buildFingerprint();
    const stamp = path.join(web, '.next', 'local-build.sha256');
    const built = fs.existsSync(path.join(web, '.next', 'BUILD_ID')) && fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8') === fingerprint;
    if (!built) {
        status('build', 'Building the app. This can take a minute...');
        await runNpm(['run', 'build']);
        fs.writeFileSync(stamp, fingerprint);
    } else console.log('Using the existing production build.');

    status('start', 'Starting servers...');
    startServer(path.join(root, 'auth-server', 'server.js'), [], path.join(root, 'auth-server'), 'Auth server');
    startServer(require.resolve('next/dist/bin/next', { paths: [web] }), ['start', '--port', '3000'], web, 'Web server');
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
        const [webReady, authReady] = await Promise.all([portInUse(3000), portInUse(4032)]);
        if (webReady && authReady) {
            console.log(`\nLifeInvader is ready at ${APP_URL}`);
            if (!managed) console.log('Keep this window open. Press Ctrl+C to stop both servers.\n');
            signal('READY', APP_URL);
            openBrowser();
            return;
        }
        await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw new Error('The servers did not become ready within a minute.');
}

main().catch(error => fail(error.message));
