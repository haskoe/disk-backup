#!/usr/bin/env node
// disk-backup: replikér en mappe på en master-disk til én eller flere slave-diske – automatisk når en slave sættes i.
//
//   Master: <rodmappe>/.disk-backup/master.json   { id, name, exclude }   (rodmappen er det der replikeres)
//   Slave:  <slave-disk>/.disk-backup/slave.json  { master: id }          (data lægges i <slave-disk>/<master-navn>/)
//
// Ved sync spejles master til slave med rsync. Filer der slettes eller overskrives på slaven flyttes til
// <slave-disk>/.disk-backup/slettet/<tidspunkt>/, så en fejl på masteren aldrig fjerner backuppen for altid.
//
// Eksempler:
//   node disk-backup.js master ~/video          # registrér master (id skrives i mappen)
//   node disk-backup.js slave /run/media/$USER/Backup1 --master ~/video
//   node disk-backup.js sync /run/media/$USER/Backup1             # manuel backup
//   node disk-backup.js install                                  # automatisk backup når en slave sættes i
//   node disk-backup.js status

import { parseArgs } from 'node:util'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, appendFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const MARK = '.disk-backup'
const CONFIG_DIR = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'disk-backup')
const INDEX_FILE = join(CONFIG_DIR, 'masters.json')   // pr. maskine: master-id -> fs-UUID + sti i filsystemet
const RUNTIME_DIR = process.env.XDG_RUNTIME_DIR || '/tmp'
// Kopieres aldrig: registreringen selv og Windows' systemmapper
const ALWAYS_EXCLUDE = [`/${MARK}/`, '$RECYCLE.BIN/', 'System Volume Information/', '.Trash-*/']
const POSIX_FS = new Set(['ext2', 'ext3', 'ext4', 'btrfs', 'xfs', 'f2fs', 'zfs', 'jfs', 'reiserfs', 'bcachefs', 'tmpfs'])

const die = msg => { console.error(`✗ ${msg}`); process.exit(2) }
const sleep = ms => new Promise(r => setTimeout(r, ms))
const expandHome = p => resolve(p.replace(/^~(?=\/|$)/, homedir()))
const readJson = f => { try { return JSON.parse(readFileSync(f, 'utf8')) } catch { return null } }
const writeJson = (f, v) => { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, JSON.stringify(v, null, 2) + '\n') }
const isDir = p => { try { return statSync(p).isDirectory() } catch { return false } }
const under = (p, root) => p === root || p.startsWith(root.endsWith('/') ? root : root + '/')
const safeName = s => s.replace(/[\/\\:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim()
const stamp = () => new Date().toISOString().slice(0, 19).replace('T', '_').replace(/:/g, '-')

const { values: opt, positionals: [cmd, ...args] } = (() => {
    try {
        return parseArgs({
            allowPositionals: true,
            options: {
                master: { type: 'string' },                 // slave: master-mappe eller id
                name: { type: 'string' },                   // master: navn på mappen på slaven
                exclude: { type: 'string', multiple: true },// master: rsync-mønstre der ikke kopieres
                'dry-run': { type: 'boolean', short: 'n' }, // sync: vis kun hvad der ville ske
                notify: { type: 'boolean' },                // sync: vis notifikationer (udev gør det altid)
                help: { type: 'boolean', short: 'h' },
            },
        })
    } catch (err) { die(`${err.message.split('\n')[0]} (se --help)`) }
})()

// --- Filsystemer -------------------------------------------------------------

const findmnt = (...a) => {
    const r = spawnSync('findmnt', ['-J', '-o', 'TARGET,SOURCE,FSTYPE,UUID', ...a], { encoding: 'utf8' })
    return r.status === 0 ? JSON.parse(r.stdout).filesystems ?? [] : []
}
const mountOf = path => findmnt('-T', path)[0] ?? null        // filsystemet en sti ligger på
const mountedAt = dev => findmnt('-S', dev)[0]?.target ?? null // hvor en enhed er mountet
const blockMounts = () => findmnt('-l').filter(m => m.source?.startsWith('/dev/'))

// --- Notifikationer ----------------------------------------------------------

let notifyOn = false
function notify(summary, body = '', urgency = 'normal') {
    console.log(`${summary}${body ? ` – ${body.replace(/\n/g, ' · ')}` : ''}`)
    if (notifyOn) spawnSync('notify-send', ['-a', 'disk-backup', '-i', 'drive-harddisk', '-u', urgency, summary, body])
}

// --- Master ------------------------------------------------------------------

const masterFile = root => join(root, MARK, 'master.json')
const index = () => readJson(INDEX_FILE) ?? {}

function rememberMaster(root, info) {
    const m = mountOf(root)
    const idx = index()
    idx[info.id] = { name: info.name, path: root, uuid: m?.uuid ?? null, rel: m ? relative(m.target, root) : null }
    writeJson(INDEX_FILE, idx)
}

function registerMaster(dir) {
    const root = expandHome(dir)
    if (!isDir(root)) die(`${root} er ikke en mappe`)
    const old = readJson(masterFile(root))
    const info = {
        id: old?.id ?? randomUUID(),                // id bevares ved genregistrering – slaverne peger på det
        name: safeName(opt.name ?? old?.name ?? basename(root)),
        exclude: opt.exclude ?? old?.exclude ?? [],
        created: old?.created ?? new Date().toISOString(),
    }
    if (!info.name) die('Master skal have et navn (--name)')
    writeJson(masterFile(root), info)
    rememberMaster(root, info)
    console.log(`${old ? 'Opdateret' : 'Registreret'} master "${info.name}" (${info.id})\n  rod: ${root}\n  data på slaver: <slave>/${info.name}/`)
    if (info.exclude.length) console.log(`  springes over: ${info.exclude.join(' ')}`)
}

// Find en mountet master: først via maskinens indeks (fs-UUID + relativ sti, så det virker selvom
// mountpunktet skifter), ellers ved at kigge op til 3 niveauer ned i /run/media/$USER/* og /mnt/*.
function findMaster(id) {
    const check = root => readJson(masterFile(root))?.id === id ? root : null
    const known = index()[id]
    if (known) {
        for (const m of known.uuid ? blockMounts().filter(m => m.uuid === known.uuid) : []) {
            const r = check(join(m.target, known.rel ?? ''))
            if (r) return r
        }
        if (known.path && check(known.path)) return known.path
    }
    const user = process.env.USER || basename(homedir())
    for (const base of [join('/run/media', user), '/mnt']) {
        for (const disk of isDir(base) ? readdirSync(base).map(d => join(base, d)) : []) {
            const found = search(disk, 0)
            if (found) { rememberMaster(found, readJson(masterFile(found))); return found }
        }
    }
    return null
    function search(dir, depth) {
        if (check(dir)) return dir
        if (depth >= 3) return null
        let entries = []
        try { entries = readdirSync(dir, { withFileTypes: true }) } catch { }
        for (const e of entries) {
            if (!e.isDirectory() || e.name.startsWith('.') || e.name.startsWith('$')) continue
            const r = search(join(dir, e.name), depth + 1)
            if (r) return r
        }
        return null
    }
}

// --- Slave -------------------------------------------------------------------

const slaveFile = root => join(root, MARK, 'slave.json')

function resolveMasterId(spec) {
    if (!spec) die('Angiv master med --master <master-mappe eller id>')
    if (/^[0-9a-f-]{36}$/i.test(spec)) return spec
    const info = readJson(masterFile(expandHome(spec)))
    if (!info?.id) die(`${expandHome(spec)} er ikke registreret som master (kør "master" først)`)
    return info.id
}

function registerSlave(dir) {
    const given = expandHome(dir)
    const m = mountOf(given)
    if (!m) die(`${given} findes ikke`)
    if (m.target !== given) die(`${given} er ikke roden af en disk – brug mountpunktet ${m.target}`)
    if (m.target === '/' || m.target === '/home') die(`${given} er en systemdisk – en slave skal være en disk der kan sættes i`)
    const id = resolveMasterId(opt.master)
    const masterRoot = findMaster(id)
    if (masterRoot && mountOf(masterRoot)?.target === m.target) die('Slaven kan ikke ligge på samme disk som masteren')
    const old = readJson(slaveFile(given))
    writeJson(slaveFile(given), { master: id })
    const name = masterRoot ? readJson(masterFile(masterRoot)).name : null
    console.log(`${old ? 'Opdateret' : 'Registreret'} slave ${given} (${m.fstype}${m.uuid ? `, UUID ${m.uuid}` : ''})\n  master: ${name ?? '(ikke mountet nu)'} ${id}`)
    if (name) console.log(`  data lægges i: ${join(given, name)}/`)
    if (!m.source?.match(/^\/dev\/sd/)) console.log('  (bemærk: automatisk backup reagerer kun på USB-diske)')
}

// --- Sync --------------------------------------------------------------------

// Én backup ad gangen pr. slave
function lock(key) {
    const f = join(RUNTIME_DIR, `disk-backup-${key.replace(/[^\w-]/g, '_')}.lock`)
    const pid = Number(existsSync(f) && readFileSync(f, 'utf8'))
    if (pid) { try { process.kill(pid, 0); return null } catch { } }
    writeFileSync(f, String(process.pid))
    return () => rmSync(f, { force: true })
}

const runRsync = rsArgs => new Promise(res => {
    const p = spawn('rsync', rsArgs, { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = ''
    p.stdout.on('data', d => { out += d; process.stdout.write(d) })
    p.stderr.on('data', d => { err += d; process.stderr.write(d) })
    p.on('close', code => res({ code, out, err }))
})

const stat = (out, label) => out.match(new RegExp(`^${label}: (.+)$`, 'm'))?.[1]?.trim()
const fmtDuration = s => s < 60 ? `${Math.round(s)} s` : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.floor(s / 3600)} t ${Math.round((s % 3600) / 60)} min`

async function sync(dir) {
    const slaveRoot = expandHome(dir)
    const slave = readJson(slaveFile(slaveRoot))
    if (!slave?.master) die(`${slaveRoot} er ikke registreret som slave`)
    const sm = mountOf(slaveRoot)
    const diskName = basename(slaveRoot)

    const masterRoot = findMaster(slave.master)
    if (!masterRoot) {
        notify(`Backup sprunget over: ${diskName}`, `Masteren (${index()[slave.master]?.name ?? slave.master}) er ikke tilsluttet`, 'low')
        return 0
    }
    const info = readJson(masterFile(masterRoot))
    const dest = join(slaveRoot, info.name)
    if (under(slaveRoot, masterRoot) || under(masterRoot, slaveRoot)) die('Master og slave overlapper')

    const release = lock(sm?.uuid ?? slaveRoot)
    if (!release) { console.log(`Der kører allerede en backup til ${slaveRoot}`); return 0 }
    try {
        const posix = POSIX_FS.has(sm?.fstype)
        const when = stamp()
        const rsArgs = [
            // exFAT/NTFS/FAT: ingen rettigheder/ejere/symlinks, og tidsstempler har 2 sekunders opløsning
            ...(posix ? ['-aH'] : ['-rt', '--modify-window=2']),
            '--delete', '--delete-delay', '--backup', `--backup-dir=${join(slaveRoot, MARK, 'slettet', when)}`,
            '--partial-dir=.rsync-partial', '--stats', '--human-readable', '--info=progress2',
            ...[...ALWAYS_EXCLUDE, ...(info.exclude ?? [])].map(e => `--exclude=${e}`),
            ...(opt['dry-run'] ? ['--dry-run', '--itemize-changes'] : []),
            `${masterRoot}/`, `${dest}/`,
        ]
        notify(`Backup startet: ${info.name} → ${diskName}`, `${masterRoot} → ${dest}`)
        if (!opt['dry-run']) mkdirSync(dest, { recursive: true })
        const t0 = Date.now()
        const r = await runRsync(rsArgs)
        const secs = (Date.now() - t0) / 1000
        // 24 = filer forsvandt undervejs (fx en download der blev færdig) – ikke en fejl
        const ok = r.code === 0 || r.code === 24
        const files = stat(r.out, 'Number of regular files transferred') ?? '0'
        const size = stat(r.out, 'Total transferred file size')?.replace(/ bytes$/, 'B') ?? '0B'
        const deleted = stat(r.out, 'Number of deleted files')?.replace(/ \(.*$/, '') ?? '0'
        const body = ok
            ? `${files} filer (${size}) kopieret, ${deleted} fjernet${deleted !== '0' ? ' (gemt i .disk-backup/slettet)' : ''} · ${fmtDuration(secs)}`
            : `rsync fejlede (kode ${r.code}): ${(r.err.trim().split('\n').at(-1) ?? '').slice(0, 200)}`
        notify(ok ? `Backup færdig: ${info.name} → ${diskName}` : `Backup FEJLEDE: ${info.name} → ${diskName}`, body, ok ? 'normal' : 'critical')
        if (!opt['dry-run']) {
            appendFileSync(join(slaveRoot, MARK, 'log.tsv'), [when, info.name, info.id, ok ? 'ok' : `fejl ${r.code}`, files, size, deleted, Math.round(secs)].join('\t') + '\n')
            if (ok) writeJson(join(slaveRoot, MARK, 'last.json'), { at: new Date().toISOString(), master: info.id, name: info.name, files, size, deleted, seconds: Math.round(secs) })
        }
        return ok ? 0 : 1
    } finally { release() }
}

// --- udev: en disk er sat i ----------------------------------------------------

async function onInsert(devName) {
    notifyOn = true
    const dev = `/dev/${devName.replace(/^\/dev\//, '')}`
    // Skrivebordets automounter kan nå det først – vent lidt, ellers mount selv
    let mnt = null
    for (let i = 0; i < 5 && !(mnt = mountedAt(dev)); i++) await sleep(1000)
    let mountedByUs = false
    if (!mnt) {
        const r = spawnSync('udisksctl', ['mount', '-b', dev, '--no-user-interaction'], { encoding: 'utf8' })
        mnt = mountedAt(dev)
        mountedByUs = !!mnt
        if (!mnt) { console.log(`Kunne ikke mounte ${dev}: ${(r.stderr || r.stdout).trim()}`); return 0 }
    }
    if (!existsSync(slaveFile(mnt))) {
        console.log(`${dev} (${mnt}) er ikke en slave`)
        if (mountedByUs) spawnSync('udisksctl', ['unmount', '-b', dev, '--no-user-interaction'])
        return 0
    }
    return sync(mnt)
}

// --- Status og installation ----------------------------------------------------

function status() {
    const idx = index()
    console.log('Masters (kendt på denne maskine):')
    if (!Object.keys(idx).length) console.log('  ingen')
    for (const [id, m] of Object.entries(idx)) {
        const root = findMaster(id)
        console.log(`  ${m.name}  ${root ? `mountet: ${root}` : `ikke mountet (sidst: ${m.path})`}  ${id}`)
    }
    console.log('Slaver (mountet nu):')
    const slaves = blockMounts().filter(m => existsSync(slaveFile(m.target)))
    if (!slaves.length) console.log('  ingen')
    for (const m of slaves) {
        const s = readJson(slaveFile(m.target)), last = readJson(join(m.target, MARK, 'last.json'))
        console.log(`  ${m.target} (${m.fstype})  master: ${idx[s.master]?.name ?? s.master}  sidste backup: ${last ? `${last.at.slice(0, 16).replace('T', ' ')}, ${last.files} filer, ${last.size}` : 'aldrig'}`)
    }
}

// Node-sti til servicen. Versionsmanagere (mise, asdf, nvm, fnm, volta) installerer Node i en mappe med
// versionsnummer, der forsvinder ved opgradering – brug deres faste shim, ellers systemets node.
// Hver kandidat prøves i et miljø som systemd's (uden brugerens PATH), og skal være mindst Node 20.
function stableNode() {
    const versioned = /\/(mise|asdf|nvm|fnm|volta)\//.test(process.execPath)
    const candidates = [
        ...(versioned ? [] : [process.execPath]),
        join(homedir(), '.local/share/mise/shims/node'),
        join(homedir(), '.asdf/shims/node'),
        join(homedir(), '.volta/bin/node'),
        '/usr/bin/node', '/usr/local/bin/node',
    ]
    for (const node of candidates) {
        if (!existsSync(node)) continue
        const r = spawnSync(node, ['-e', 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)'],
            { cwd: homedir(), env: { HOME: homedir(), PATH: '/usr/local/bin:/usr/bin:/bin' } })
        if (r.status === 0) return node
    }
    return null
}

function install() {
    const script = fileURLToPath(import.meta.url)
    const node = stableNode()
    if (!node) die(`Fandt ingen Node ≥ 20 med en fast sti (${process.execPath} skifter ved opgradering) – installér fx systemets nodejs`)
    const unitDir = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd', 'user')
    const unit = join(unitDir, 'disk-backup@.service')
    mkdirSync(unitDir, { recursive: true })
    writeFileSync(unit, `[Unit]
Description=disk-backup: backup til /dev/%I hvis den er en registreret slave

[Service]
Type=oneshot
ExecStart=${node} ${script} udev %I
TimeoutStartSec=infinity
# Scriptet giver selv besked om backupfejl (kode 1). Alt andet – fx at node eller scriptet ikke kan findes
# efter en opgradering eller flytning – ville ellers fejle uden at nogen opdager det.
ExecStopPost=/bin/sh -c '[ "$$SERVICE_RESULT" = success ] || [ "$$EXIT_STATUS" = 1 ] || notify-send -a disk-backup -i drive-harddisk -u critical "disk-backup kunne ikke køre" "Se journalctl --user -u %n"'
`)
    spawnSync('systemctl', ['--user', 'daemon-reload'])
    const rule = join(CONFIG_DIR, '99-disk-backup.rules')
    mkdirSync(CONFIG_DIR, { recursive: true })
    // Kun USB-diske med et filsystem; brugerens systemd starter servicen, så den kan mounte via udisks og vise notifikationer
    writeFileSync(rule, 'ACTION=="add", SUBSYSTEM=="block", ENV{ID_BUS}=="usb", ENV{ID_FS_USAGE}=="filesystem", TAG+="systemd", ENV{SYSTEMD_USER_WANTS}+="disk-backup@%k.service"\n')
    console.log(`Node: ${node}${node !== process.execPath ? ` (i stedet for ${process.execPath}, der skifter ved opgradering)` : ''}`)
    console.log(`Skrev ${unit}\nSkrev ${rule}\n\nUdev-reglen skal installeres som root (én gang pr. maskine):\n  sudo cp ${rule} /etc/udev/rules.d/ && sudo udevadm control --reload\n\nLog: journalctl --user -u 'disk-backup@*'`)
}

function help() {
    return `Brug: node disk-backup.js KOMMANDO [options]

  master MAPPE [--name NAVN] [--exclude MØNSTER ...]
                    Registrér MAPPE som master (det der replikeres). Id og navn skrives i MAPPE/${MARK}/master.json.
                    Køres igen på en ny maskine eller for at ændre navn/udeladelser; id'et bevares.
  slave DISK --master MAPPE|ID
                    Registrér disken mountet på DISK som slave for masteren. Kun master-id'et gemmes på disken.
  sync DISK [-n] [--notify]
                    Replikér masteren til slaven nu (-n: vis kun hvad der ville ske).
  install           Opsæt automatisk backup når en slave sættes i (systemd-brugerservice + udev-regel).
  status            Vis kendte masters og mountede slaver.

Data lægges i <slave>/<master-navn>/. Filer der slettes eller overskrives på slaven gemmes i
<slave>/${MARK}/slettet/<tidspunkt>/ – slet gamle mapper der, når pladsen skal bruges.`
}

if (opt.help || !cmd) { console.log(help()); process.exit(0) }
if (opt.notify) notifyOn = true
const need = n => { if (args.length < n) die(`"${cmd}" mangler argument (se --help)`) }
switch (cmd) {
    case 'master': need(1); registerMaster(args[0]); break
    case 'slave': need(1); registerSlave(args[0]); break
    case 'sync': need(1); process.exitCode = await sync(args[0]); break
    case 'udev': need(1); process.exitCode = await onInsert(args[0]); break
    case 'status': status(); break
    case 'install': install(); break
    default: die(`Ukendt kommando: ${cmd} (se --help)`)
}
