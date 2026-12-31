/**
 * The part of the one-command installer that writes files.
 *
 * install.sh and install.ps1 only ask questions and drive Docker. They run this
 * file from the Cinephage image, so both systems share the same logic and the
 * user's computer needs nothing but Docker:
 *
 *   node scripts/install-stack.js generate --media <host folder> [...]
 *       writes docker-compose.yaml and .env in /out
 *   node scripts/install-stack.js seed
 *       runs once inside the stack, before its first start: gives every program
 *       its login and folders, and tells Cinephage about them in stack.json.
 *       It also keeps a copy of docker-compose.yaml and .env beside it
 *   node scripts/install-stack.js restore
 *       writes these two files in /out again, from the copy in /old
 *
 * On a Proxmox server the programs run without Docker, in one container of the
 * system: install-lxc.sh uses the same commands there. "generate --native" then
 * writes only .env, in /config, and STACK_NATIVE=1 makes "seed" write the
 * settings of programs that share one address.
 */

import { createHash, createHmac, pbkdf2Sync, randomBytes, randomInt } from 'node:crypto';
import { chownSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const DEFAULT_IMAGE = 'ghcr.io/cinephage/cinephage:latest';
const USERNAME = 'admin';
/** The user's folder, under the same path in every program that can take it. */
const SHARED_FOLDER = '/data';
const DOWNLOADS_FOLDER = `${SHARED_FOLDER}/downloads`;
/** Where the setup service sees the settings folder of each program. */
const SEED_ROOT = '/seed';
/** Where the setup service sees the install folder, to keep a copy of its files. */
const INSTALL_ROOT = '/install';
/** Without them nobody knows the passwords and folders of an install any more. */
const INSTALL_FILES = ['docker-compose.yaml', '.env'];
/** Holds the settings folder of each program when they run without Docker. */
const NATIVE_ROOT = '/config';

/** @typedef {'qbittorrent' | 'transmission' | 'deluge' | 'sabnzbd' | 'nzbget'} ClientId */
/** @typedef {'jellyfin' | 'plex' | 'emby'} ServerId */
/** @typedef {{ name: string, port: number, internalPort?: number, peerPort?: number }} Program */
/** @typedef {{ client: ClientId | null, server: ServerId | null }} Choice */
/** @typedef {{ client: number | null, peer: number | null, server: number | null }} ProgramPorts */

/**
 * `port` is the port of the web page on the user's computer, `internalPort` the
 * one inside the stack. qBittorrent answers only under the port it listens on,
 * so both are the same there. `peerPort` is where other torrent users connect.
 *
 * @type {Record<ClientId, Program>}
 */
export const DOWNLOAD_CLIENTS = {
	qbittorrent: { name: 'qBittorrent', port: 8080, peerPort: 6881 },
	transmission: { name: 'Transmission', port: 9091, internalPort: 9091, peerPort: 51413 },
	deluge: { name: 'Deluge', port: 8112, internalPort: 8112, peerPort: 6881 },
	sabnzbd: { name: 'SABnzbd', port: 8081, internalPort: 8080 },
	nzbget: { name: 'NZBGet', port: 6789, internalPort: 6789 }
};

/** @type {Record<ServerId, Program & { internalPort: number }>} */
export const MEDIA_SERVERS = {
	jellyfin: { name: 'Jellyfin', port: 8096, internalPort: 8096 },
	plex: { name: 'Plex', port: 32400, internalPort: 32400 },
	emby: { name: 'Emby', port: 8096, internalPort: 8096 }
};

/**
 * The port the web page of a download client listens on. Containers each have
 * their own ports; without them, the programs share those of one system.
 *
 * @param {ClientId} client
 * @param {{ ports: ProgramPorts, native?: boolean }} options
 */
function listenPort(client, { ports, native = false }) {
	return (native ? null : DOWNLOAD_CLIENTS[client].internalPort) ?? ports.client;
}

/** Letters and digits nobody mixes up when copying a password by hand. */
const PASSWORD_ALPHABET = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generatePassword(length = 16) {
	return Array.from({ length }, () => PASSWORD_ALPHABET[randomInt(PASSWORD_ALPHABET.length)]).join(
		''
	);
}

/** Reads "80,3000,50000-50059" into a test for one port. */
export function parseBusyPorts(list = '') {
	const ranges = list
		.split(',')
		.map((part) => part.trim())
		.filter((part) => /^\d+(-\d+)?$/.test(part))
		.map((part) => {
			const [first, last = first] = part.split('-').map(Number);
			return [first, last];
		});
	/** @param {number} port */
	return (port) => ranges.some(([first, last]) => port >= first && port <= last);
}

/**
 * Gives every program the first free port from its usual one.
 *
 * @param {Choice & { isBusy: (port: number) => boolean }} options
 */
export function choosePorts({ client, server, isBusy }) {
	const taken = new Set();
	const peerPort = client && DOWNLOAD_CLIENTS[client].peerPort;
	/** @param {number} wanted */
	const pick = (wanted) => {
		let port = wanted;
		while (isBusy(port) || taken.has(port)) port++;
		if (port > 65535) throw new Error(`No free port from ${wanted}`);
		taken.add(port);
		return port;
	};
	return {
		cinephage: pick(3000),
		client: client ? pick(DOWNLOAD_CLIENTS[client].port) : null,
		peer: peerPort ? pick(peerPort) : null,
		server: server ? pick(MEDIA_SERVERS[server].port) : null
	};
}

/**
 * A string for the compose file: JSON is YAML, and `$` would start a variable.
 *
 * @param {string} value
 */
const text = (value) => JSON.stringify(value).replaceAll('$', '$$$$');

/**
 * @param {string} source
 * @param {string} target
 */
function bindMount(source, target) {
	return `      - type: bind\n        source: ${text(source)}\n        target: ${target}`;
}

/**
 * Docker takes Windows paths with slashes; the root of a drive keeps its own.
 *
 * @param {string} path
 */
const hostFolder = (path, folder = '') =>
	`${path.replaceAll('\\', /^[A-Za-z]:/.test(path) ? '/' : '\\').replace(/\/+$/, '')}/${folder}`.replace(
		/([^:])\/$/,
		'$1'
	);

/**
 * `movies`, `tv`, `music` and `downloads` are the folders kept out of `media`, if any.
 * They appear in its place inside the programs, which need not know.
 *
 * @param {Choice & { media: string, movies?: string, tv?: string, music?: string, downloads?: string,
 *   storage: string }} options
 */
export function buildCompose({ media, movies, tv, music, downloads, client, server, storage }) {
	/** @param {string} service */
	const settings = (service) =>
		storage === 'volumes' ? `${service}-config` : `./config/${service}`;
	/** @param {Record<string, string | undefined>} separate */
	const mountMedia = (separate) =>
		[
			bindMount(hostFolder(media), SHARED_FOLDER),
			...Object.entries(separate).flatMap(([name, path]) =>
				path ? [bindMount(hostFolder(path), `${SHARED_FOLDER}/${name}`)] : []
			)
		].join('\n');

	const services = [
		`  cinephage:
    image: \${CINEPHAGE_IMAGE}
    container_name: cinephage
    restart: unless-stopped
    init: true
    shm_size: 256m
    security_opt:
      - no-new-privileges:true
    ports:
      - "\${CINEPHAGE_PORT}:3000"
    environment:
      TZ: \${TZ}
      PUID: \${PUID}
      PGID: \${PGID}
      BETTER_AUTH_SECRET: \${BETTER_AUTH_SECRET}
    volumes:
      - ${settings('cinephage')}:/config
${mountMedia({ movies, tv, music, downloads })}`
	];

	if (client) {
		const { internalPort = '${CLIENT_PORT}', peerPort } = DOWNLOAD_CLIENTS[client];
		const environment = ['TZ: ${TZ}', 'PUID: ${PUID}', 'PGID: ${PGID}'];
		if (client === 'qbittorrent') environment.push('WEBUI_PORT: ${CLIENT_PORT}');
		if (client === 'transmission') {
			environment.push('USER: ${STACK_USERNAME}', 'PASS: ${STACK_PASSWORD}');
		}
		if (client === 'nzbget') {
			environment.push('NZBGET_USER: ${STACK_USERNAME}', 'NZBGET_PASS: ${STACK_PASSWORD}');
		}
		const ports = [`"\${CLIENT_PORT}:${internalPort}"`];
		if (peerPort) ports.push('"${PEER_PORT}:${PEER_PORT}"', '"${PEER_PORT}:${PEER_PORT}/udp"');
		services.push(
			`  ${client}:
    image: lscr.io/linuxserver/${client}:latest
    restart: unless-stopped
    ports:
${ports.map((port) => `      - ${port}`).join('\n')}
    environment:
${environment.map((entry) => `      ${entry}`).join('\n')}
    volumes:
      - ${settings(client)}:/config
${bindMount(downloads ? hostFolder(downloads) : hostFolder(media, 'downloads'), client === 'nzbget' ? '/downloads' : DOWNLOADS_FOLDER)}`
		);
	}

	if (server) {
		const environment = ['TZ: ${TZ}', 'PUID: ${PUID}', 'PGID: ${PGID}'];
		// The claim code links the server to the owner's Plex account. It is only
		// valid for a few minutes, so the installer passes it on the first start.
		if (server === 'plex') environment.push('VERSION: docker', 'PLEX_CLAIM: ${PLEX_CLAIM:-}');
		services.push(
			`  ${server}:
    image: lscr.io/linuxserver/${server}:latest
    restart: unless-stopped
    ports:
      - "\${SERVER_PORT}:${MEDIA_SERVERS[server].internalPort}"
    environment:
${environment.map((entry) => `      ${entry}`).join('\n')}
    volumes:
      - ${settings(server)}:/config
${mountMedia({ movies, tv, music })}`
		);
	}

	const programs = ['cinephage', client, server].filter((service) => service !== null);
	services.push(
		`  # Runs once, before the first start: writes the login and the folders of
  # every program, and never changes a file that is already there.
  setup:
    image: \${CINEPHAGE_IMAGE}
    profiles: ["setup"]
    network_mode: none
    entrypoint: ["node", "scripts/install-stack.js", "seed"]
    environment:
      PUID: \${PUID}
      PGID: \${PGID}
      STACK_USERNAME: \${STACK_USERNAME}
      STACK_PASSWORD: \${STACK_PASSWORD}
      STACK_CLIENT: ${client ?? '""'}
      STACK_SERVER: ${server ?? '""'}
      CLIENT_PORT: \${CLIENT_PORT:-}
      PEER_PORT: \${PEER_PORT:-}
      SERVER_PORT: \${SERVER_PORT:-}
    volumes:
      - .:${INSTALL_ROOT}:ro
${programs.map((service) => `      - ${settings(service)}:${SEED_ROOT}/${service}`).join('\n')}`
	);

	const volumes =
		storage === 'volumes'
			? `\nvolumes:\n${programs.map((service) => `  ${service}-config:`).join('\n')}\n`
			: '';
	return `# Written by the Cinephage installer. Your changes are kept: running the
# installer again only updates the programs.
name: cinephage

services:
${services.join('\n\n')}
${volumes}`;
}

/**
 * @param {{ image: string | null, timezone: string, puid: string, pgid: string,
 *   password: string, authSecret: string,
 *   ports: ProgramPorts & { cinephage: number } }} options `image` is null without Docker
 */
export function buildEnv({ image, timezone, puid, pgid, ports, password, authSecret }) {
	const lines = [
		'# Written by the Cinephage installer. It holds a password: keep it to yourself.',
		...(image ? [`CINEPHAGE_IMAGE=${image}`] : []),
		`TZ=${timezone}`,
		`PUID=${puid}`,
		`PGID=${pgid}`,
		'',
		`CINEPHAGE_PORT=${ports.cinephage}`
	];
	if (ports.client) lines.push(`CLIENT_PORT=${ports.client}`);
	if (ports.peer) lines.push(`PEER_PORT=${ports.peer}`);
	if (ports.server) lines.push(`SERVER_PORT=${ports.server}`);
	lines.push(
		'',
		'# Protects the sessions and the passwords Cinephage stores. Never change it.',
		`BETTER_AUTH_SECRET=${authSecret}`,
		'',
		'# Login of the programs installed with Cinephage. Changing it here does not',
		'# change it in the programs.',
		`STACK_USERNAME=${USERNAME}`,
		`STACK_PASSWORD=${password}`,
		''
	);
	return lines.join('\n');
}

/**
 * @param {string} client
 * @param {string} server
 * @returns {Choice}
 */
function readChoice(client, server) {
	if (client !== 'none' && !Object.hasOwn(DOWNLOAD_CLIENTS, client)) {
		throw new Error(`Unknown download client: ${client}`);
	}
	if (server !== 'none' && !Object.hasOwn(MEDIA_SERVERS, server)) {
		throw new Error(`Unknown media server: ${server}`);
	}
	return {
		client: client === 'none' ? null : /** @type {ClientId} */ (client),
		server: server === 'none' ? null : /** @type {ServerId} */ (server)
	};
}

/** @param {string[]} argv */
export function generate(argv, outDir = argv.includes('--native') ? NATIVE_ROOT : '/out') {
	const { values } = parseArgs({
		args: argv,
		options: {
			media: { type: 'string' },
			movies: { type: 'string', default: '' },
			tv: { type: 'string', default: '' },
			music: { type: 'string', default: '' },
			downloads: { type: 'string', default: '' },
			client: { type: 'string', default: 'none' },
			server: { type: 'string', default: 'none' },
			timezone: { type: 'string', default: 'UTC' },
			puid: { type: 'string', default: '1000' },
			pgid: { type: 'string', default: '1000' },
			storage: { type: 'string', default: 'folders' },
			busy: { type: 'string', default: '' },
			image: { type: 'string', default: DEFAULT_IMAGE },
			native: { type: 'boolean', default: false }
		}
	});
	const { media, movies, tv, music, downloads, storage, image, native } = values;
	if (!media && !native) throw new Error('--media is required');
	const { client, server } = readChoice(values.client, values.server);
	if (!['folders', 'volumes'].includes(storage)) throw new Error(`Unknown storage: ${storage}`);
	for (const id of [values.puid, values.pgid]) {
		if (!/^\d+$/.test(id)) throw new Error(`Not a user or group number: ${id}`);
	}
	for (const value of [values.timezone, image]) {
		if (!/^[\w./:@+-]+$/.test(value)) throw new Error(`Unexpected value: ${value}`);
	}

	const composePath = join(outDir, 'docker-compose.yaml');
	const envPath = join(outDir, '.env');
	// Replacing them would lose the passwords the programs already use.
	const present = [composePath, envPath].filter((path) => existsSync(path));
	if (native ? present.includes(envPath) : present.length === 2) {
		throw new Error(`${envPath} already exists`);
	}
	// One without the other is of no use, but it can still hold something to look up.
	for (const path of present) renameSync(path, `${path}.old`);

	const ports = choosePorts({ client, server, isBusy: parseBusyPorts(values.busy) });
	if (media && !native)
		writeFileSync(
			composePath,
			buildCompose({ media, movies, tv, music, downloads, client, server, storage })
		);
	const env = buildEnv({
		image: native ? null : image,
		timezone: values.timezone,
		puid: values.puid,
		pgid: values.pgid,
		ports,
		password: generatePassword(),
		authSecret: randomBytes(32).toString('base64url')
	});
	// Without a compose file, nothing else says which programs were chosen.
	const programs = `STACK_CLIENT=${values.client}\nSTACK_SERVER=${values.server}\n`;
	writeFileSync(envPath, native ? env + programs : env, { mode: 0o600 });
}

/**
 * The salted hash qBittorrent keeps instead of its web password.
 *
 * @param {string} password
 */
export function hashQbittorrentPassword(password, salt = randomBytes(16)) {
	const key = pbkdf2Sync(password, salt, 100_000, 64, 'sha512');
	return `@ByteArray(${salt.toString('base64')}:${key.toString('base64')})`;
}

/**
 * Derived from the password, so running the setup twice gives the same key.
 *
 * @param {string} password
 */
export function sabnzbdApiKey(password) {
	return createHmac('sha256', password).update('sabnzbd-api-key').digest('hex').slice(0, 32);
}

/**
 * Deluge keeps its settings as two JSON documents: a version, then the values.
 *
 * @param {Record<string, unknown>} values
 */
const delugeFile = (values) =>
	`${JSON.stringify({ file: 1, format: 1 })}${JSON.stringify(values, null, 4)}`;

/**
 * The first settings of a download client: { path inside its folder: content }.
 *
 * @param {ClientId} client
 * `delugeSalt` fixes Deluge's generated salt so a test can assert the written hash.
 *
 * @param {{ username: string, password: string, ports: ProgramPorts, native?: boolean, delugeSalt?: string }} options
 * @returns {Record<string, string>}
 */
export function clientSettings(client, { username, password, ports, native = false, delugeSalt }) {
	const port = listenPort(client, { ports, native });
	switch (client) {
		case 'qbittorrent':
			return {
				'qBittorrent/qBittorrent.conf': [
					'[BitTorrent]',
					`Session\\DefaultSavePath=${DOWNLOADS_FOLDER}`,
					`Session\\Port=${ports.peer}`,
					'',
					'[LegalNotice]',
					'Accepted=true',
					'',
					'[Preferences]',
					'WebUI\\Address=*',
					`WebUI\\Port=${port}`,
					`WebUI\\Username=${username}`,
					`WebUI\\Password_PBKDF2="${hashQbittorrentPassword(password)}"`,
					''
				].join('\n')
			};
		case 'transmission':
			return {
				// The container rewrites the login lines one by one, so each setting
				// stays on its own line, and none of them comes last.
				'settings.json': `${JSON.stringify(
					{
						'download-dir': DOWNLOADS_FOLDER,
						'incomplete-dir-enabled': false,
						'peer-port': ports.peer,
						'rpc-authentication-required': true,
						'rpc-bind-address': '0.0.0.0',
						'rpc-enabled': true,
						'rpc-host-whitelist': '',
						'rpc-host-whitelist-enabled': false,
						'rpc-password': password,
						'rpc-port': port,
						'rpc-username': username,
						'rpc-whitelist': '',
						'rpc-whitelist-enabled': false,
						umask: '002'
					},
					null,
					4
				)}\n`
			};
		case 'deluge': {
			const salt = delugeSalt ?? randomBytes(20).toString('hex');
			return {
				'web.conf': delugeFile({
					port,
					pwd_salt: salt,
					pwd_sha1: createHash('sha1').update(salt).update(password).digest('hex'),
					first_login: false
				}),
				'core.conf': delugeFile({
					download_location: DOWNLOADS_FOLDER,
					move_completed_path: DOWNLOADS_FOLDER,
					torrentfiles_location: DOWNLOADS_FOLDER,
					listen_ports: [ports.peer, ports.peer],
					random_port: false,
					enabled_plugins: ['Label']
				})
			};
		}
		case 'sabnzbd':
			return {
				'sabnzbd.ini': [
					'__version__ = 19',
					'__encoding__ = utf-8',
					'[misc]',
					'host = 0.0.0.0',
					`port = ${port}`,
					`api_key = ${sabnzbdApiKey(password)}`,
					`username = ${username}`,
					`password = ${password}`,
					'host_whitelist = sabnzbd, localhost,',
					// 4 opens the web page to the local network, still behind the login.
					'inet_exposure = 4',
					`download_dir = ${DOWNLOADS_FOLDER}/incomplete`,
					`complete_dir = ${DOWNLOADS_FOLDER}`,
					''
				].join('\n')
			};
		// NZBGet has its own defaults, and gets its login another way: from its
		// environment in Docker, from install-lxc.sh without it.
		default:
			return {};
	}
}

/**
 * @param {Choice & { username: string, password: string, ports: ProgramPorts,
 *   native?: boolean }} options
 */
export function buildStackFile({ client, server, username, password, ports, native = false }) {
	/** @param {string} program */
	const hostOf = (program) => (native ? '127.0.0.1' : program);
	const hasOtherPath = client === 'nzbget' && !native;
	const downloadClient = client && {
		implementation: client,
		name: DOWNLOAD_CLIENTS[client].name,
		host: hostOf(client),
		port: listenPort(client, { ports, native }),
		webPort: ports.client,
		username: client === 'sabnzbd' ? null : username,
		password: client === 'sabnzbd' ? sabnzbdApiKey(password) : password,
		downloadPathLocal: hasOtherPath ? DOWNLOADS_FOLDER : null,
		downloadPathRemote: hasOtherPath ? '/downloads' : null
	};
	const mediaServer = server && {
		serverType: server,
		name: MEDIA_SERVERS[server].name,
		url: `http://${hostOf(server)}:${MEDIA_SERVERS[server].internalPort}`,
		webPort: ports.server,
		...(server === 'jellyfin' ? { username, password } : {})
	};
	return {
		version: 1,
		mediaRoot: SHARED_FOLDER,
		downloadClient: downloadClient || null,
		mediaServer: mediaServer || null
	};
}

/**
 * Writes a file with secrets, unless there is one: its program may use it already.
 *
 * @param {string} root
 * @param {string} name
 * @param {string} content
 * @param {{ uid: number, gid: number } | null} owner
 */
function writeOnce(root, name, content, owner) {
	const path = join(root, name);
	if (existsSync(path)) return false;
	const folder = dirname(path);
	mkdirSync(folder, { recursive: true });
	writeFileSync(path, content, { mode: 0o600 });
	if (owner) {
		for (const target of [root, folder, path]) chownSync(target, owner.uid, owner.gid);
	}
	return true;
}

/**
 * Writes the files of an install whose folder was deleted, next to the settings
 * that were kept. A file that is still there is not replaced.
 *
 * @param {string[]} argv
 */
export function restore(argv, { oldRoot = '/old', outDir = '/out' } = {}) {
	const { values } = parseArgs({
		args: argv,
		options: { puid: { type: 'string' }, pgid: { type: 'string' } }
	});
	const owner =
		process.getuid?.() === 0 && values.puid && values.pgid
			? { uid: Number(values.puid), gid: Number(values.pgid) }
			: null;
	for (const name of INSTALL_FILES) {
		writeOnce(outDir, name, readFileSync(join(oldRoot, 'install', name), 'utf8'), owner);
	}
}

/**
 * @param {Record<string, string | undefined>} env
 * @param {string} seedRoot
 * @param {string} installRoot
 */
export function seed(
	env,
	seedRoot = env.STACK_NATIVE === '1' ? NATIVE_ROOT : SEED_ROOT,
	installRoot = INSTALL_ROOT
) {
	const native = env.STACK_NATIVE === '1';
	const { client, server } = readChoice(env.STACK_CLIENT || 'none', env.STACK_SERVER || 'none');
	const username = env.STACK_USERNAME;
	const password = env.STACK_PASSWORD;
	if (!username || !password) throw new Error('STACK_USERNAME and STACK_PASSWORD are required');
	const ports = {
		client: Number(env.CLIENT_PORT),
		peer: Number(env.PEER_PORT),
		server: Number(env.SERVER_PORT)
	};
	const owner = process.getuid?.() === 0 ? { uid: Number(env.PUID), gid: Number(env.PGID) } : null;

	// Each time, because the person can have edited them since.
	if (!native && INSTALL_FILES.every((name) => existsSync(join(installRoot, name)))) {
		const copies = join(seedRoot, 'cinephage', 'install');
		mkdirSync(copies, { recursive: true, mode: 0o700 });
		for (const name of INSTALL_FILES) {
			writeFileSync(join(copies, name), readFileSync(join(installRoot, name)), { mode: 0o600 });
		}
	}

	// Cinephage's own file goes last: once it is there, everything was written.
	if (existsSync(join(seedRoot, 'cinephage', 'stack.json'))) return;
	if (client) {
		const files = clientSettings(client, { username, password, ports, native });
		for (const [name, content] of Object.entries(files)) {
			writeOnce(join(seedRoot, client), name, content, owner);
		}
	}
	const stack = buildStackFile({ client, server, username, password, ports, native });
	writeOnce(
		join(seedRoot, 'cinephage'),
		'stack.json',
		`${JSON.stringify(stack, null, 2)}\n`,
		owner
	);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const [command, ...argv] = process.argv.slice(2);
	try {
		if (command === 'generate') generate(argv);
		else if (command === 'seed') seed(process.env);
		else if (command === 'restore') restore(argv);
		else throw new Error('Usage: install-stack.js generate|seed|restore');
	} catch (error) {
		console.error(error instanceof Error ? error.message : error);
		process.exit(1);
	}
}
