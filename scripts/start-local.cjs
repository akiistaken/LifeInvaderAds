const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const web = path.join(root, 'web');
const children = [];
let stopping = false;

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
process.on('SIGINT', () => stop());
process.on('SIGTERM', () => stop());
process.on('SIGBREAK', () => stop());

function runNpm(args, cwd = root) {
    return new Promise((resolve, reject) => {
        // All commands and arguments are fixed here; paths are passed as cwd.
        const options = { cwd, stdio: 'inherit', windowsHide: true };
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
        cwd, env: { ...process.env, NODE_ENV: 'production' }, stdio: 'inherit', windowsHide: true,
    });
    children.push(child);
    // Give the game priority over these local background servers.
    try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { }
    child.once('error', error => { console.error(`${label}: ${error.message}`); stop(1); });
    child.once('exit', code => {
        if (!stopping) { console.error(`${label} stopped (${code}).`); stop(code || 1); }
    });
}

async function main() {
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (major < 24 || (major === 24 && minor < 14)) throw new Error('Install Node.js 24.14 or newer from https://nodejs.org/');
    for (const port of [3000, 4032]) {
        if (await portInUse(port)) throw new Error(`Port ${port} is already in use. Close the existing app/server window before starting again.`);
    }
    if (!fs.existsSync(path.join(root, 'node_modules', 'next', 'package.json'))) {
        console.log('Installing app dependencies (first launch)...');
        await runNpm(['ci']);
    }
    if (!fs.existsSync(path.join(root, 'auth-server', 'node_modules', 'xlsx', 'package.json'))) {
        console.log('Installing server dependencies (first launch)...');
        await runNpm(['ci'], path.join(root, 'auth-server'));
    }
    const fingerprint = buildFingerprint();
    const stamp = path.join(web, '.next', 'local-build.sha256');
    const built = fs.existsSync(path.join(web, '.next', 'BUILD_ID')) && fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8') === fingerprint;
    if (!built) {
        console.log('Preparing the production build. This can take a minute...');
        await runNpm(['run', 'build']);
        fs.writeFileSync(stamp, fingerprint);
    } else console.log('Using the existing production build.');

    startServer(path.join(root, 'auth-server', 'server.js'), [], path.join(root, 'auth-server'), 'Auth server');
    startServer(require.resolve('next/dist/bin/next', { paths: [web] }), ['start', '--port', '3000'], web, 'Web server');
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
        const [webReady, authReady] = await Promise.all([portInUse(3000), portInUse(4032)]);
        if (webReady && authReady) {
            console.log('\nLifeInvader is ready at http://localhost:3000');
            console.log('Keep this window open. Press Ctrl+C to stop both servers.\n');
            if (!process.argv.includes('--no-open') && process.platform === 'win32') {
                spawn('cmd.exe', ['/d', '/c', 'start', '', 'http://localhost:3000'], { windowsHide: true, stdio: 'ignore' });
            }
            return;
        }
        await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw new Error('The servers did not become ready within a minute.');
}

main().catch(error => { console.error(`\n${error.message}`); stop(1); });
