import { createHash, pbkdf2Sync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
	DOWNLOAD_CLIENTS,
	MEDIA_SERVERS,
	buildStackFile,
	choosePorts,
	clientSettings,
	generate,
	generatePassword,
	parseBusyPorts,
	restore,
	seed
} from '../../scripts/install-stack.js';
import { stackFileSchema } from '#lib/server/setup/stack-file.js';

const clients = Object.keys(DOWNLOAD_CLIENTS) as Array<keyof typeof DOWNLOAD_CLIENTS>;
const servers = Object.keys(MEDIA_SERVERS) as Array<keyof typeof MEDIA_SERVERS>;
const ports = { cinephage: 3000, client: 8080, peer: 6881, server: 8096 };
const login = { username: 'admin', password: 'secret-word' };

let out: string;
beforeEach(async () => {
	out = await mkdtemp(join(tmpdir(), 'cinephage-install-'));
});
afterEach(() => rm(out, { recursive: true, force: true }));

/** Deluge's legacy web.conf stores SHA-1(salt + password); the test checks compatibility. */
function delugePasswordHash(salt: string, password: string): string {
	return (
		createHash('sha1')
			// codeql[js/insufficient-password-hash] Deluge requires this legacy format for its own config.
			.update(salt + password)
			.digest('hex')
	);
}

const readCompose = async () => parse(await readFile(join(out, 'docker-compose.yaml'), 'utf8'));
const readEnv = async () =>
	Object.fromEntries(
		(await readFile(join(out, '.env'), 'utf8'))
			.split('\n')
			.filter((line) => /^\w+=/.test(line))
			.map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
	);

describe('ports', () => {
	it('takes the next free port, across single ports and ranges', () => {
		const isBusy = parseBusyPorts('3000, 3001,8080-8089,junk');
		expect(choosePorts({ client: 'qbittorrent', server: 'jellyfin', isBusy })).toEqual({
			cinephage: 3002,
			client: 8090,
			peer: 6881,
			server: 8096
		});
	});

	it('never gives two programs the same port', () => {
		const isBusy = parseBusyPorts('8081-8095');
		const chosen = choosePorts({ client: 'sabnzbd', server: 'emby', isBusy });
		expect(chosen).toMatchObject({ client: 8096, server: 8097, peer: null });
	});
});

describe('generate', () => {
	it('shares one folder between the programs, so that files can be linked', async () => {
		generate(['--media', 'D:/Mes $éries', '--client', 'qbittorrent', '--server', 'jellyfin'], out);
		const { services, volumes } = await readCompose();
		const bind = (service: string) =>
			services[service].volumes.find((entry: unknown) => typeof entry === 'object');

		expect(bind('cinephage')).toEqual({
			type: 'bind',
			source: 'D:/Mes $$éries',
			target: '/data'
		});
		expect(bind('qbittorrent')).toMatchObject({
			source: 'D:/Mes $$éries/downloads',
			target: '/data/downloads'
		});
		expect(bind('jellyfin').target).toBe('/data');
		expect(services.cinephage.volumes[0]).toBe('./config/cinephage:/config');
		expect(volumes).toBeUndefined();
	});

	it('mounts separate folders where the programs expect them', async () => {
		const argv = [
			'--media',
			'D:\\Main',
			'--movies',
			'E:\\Films',
			'--tv',
			'',
			'--music',
			'G:\\Musique',
			'--downloads',
			'F:\\'
		];
		generate([...argv, '--client', 'nzbget', '--server', 'jellyfin'], out);
		const { services } = await readCompose();
		const binds = (service: string) =>
			services[service].volumes
				.filter((entry: unknown) => typeof entry === 'object')
				.map(({ source, target }: Record<string, string>) => `${source} -> ${target}`);

		expect(binds('cinephage')).toEqual([
			'D:/Main -> /data',
			'E:/Films -> /data/movies',
			'G:/Musique -> /data/music',
			'F:/ -> /data/downloads'
		]);
		expect(binds('jellyfin')).toEqual([
			'D:/Main -> /data',
			'E:/Films -> /data/movies',
			'G:/Musique -> /data/music'
		]);
		expect(binds('nzbget')).toEqual(['F:/ -> /downloads']);
	});

	it('keeps the settings in Docker volumes when asked to', async () => {
		generate(['--media', 'D:/x', '--client', 'deluge', '--storage', 'volumes'], out);
		const { services, volumes } = await readCompose();
		expect(services.deluge.volumes[0]).toBe('deluge-config:/config');
		expect(Object.keys(volumes)).toEqual(['cinephage-config', 'deluge-config']);
		expect(services.setup.volumes).toEqual([
			'.:/install:ro',
			'cinephage-config:/seed/cinephage',
			'deluge-config:/seed/deluge'
		]);
	});

	it.each(clients)('gives every variable of the %s stack a value', async (client) => {
		generate(['--media', '/srv/media', '--client', client, '--server', 'plex'], out);
		const compose = await readFile(join(out, 'docker-compose.yaml'), 'utf8');
		const env = await readEnv();
		const used = [...compose.matchAll(/\$\{(\w+)\}/g)].map(([, name]) => name);
		expect(used.filter((name) => !env[name])).toEqual([]);
	});

	it('gives each install its own secret', async () => {
		generate(['--media', '/srv/media'], out);
		const { services } = await readCompose();
		expect(services.cinephage.environment.BETTER_AUTH_SECRET).toBe('${BETTER_AUTH_SECRET}');
		const { BETTER_AUTH_SECRET: secret } = await readEnv();
		expect(Buffer.from(secret, 'base64url')).toHaveLength(32);

		await rm(join(out, '.env'));
		await rm(join(out, 'docker-compose.yaml'));
		generate(['--media', '/srv/media'], out);
		expect((await readEnv()).BETTER_AUTH_SECRET).not.toBe(secret);
	});

	it('leaves out what was not chosen', async () => {
		generate(['--media', '/srv/media'], out);
		expect(Object.keys((await readCompose()).services)).toEqual(['cinephage', 'setup']);
		expect(await readEnv()).not.toHaveProperty('CLIENT_PORT');
	});

	it.each([
		['an unknown client', ['--media', '/x', '--client', 'toString']],
		['no folder', []],
		['a value that would break .env', ['--media', '/x', '--timezone', 'UTC\nPUID=0']],
		['a named user', ['--media', '/x', '--puid', 'root']]
	])('refuses %s', (_label, argv) => {
		expect(() => generate(argv, out)).toThrow();
	});
});

describe('settings of the download clients', () => {
	it('stores the qBittorrent password as the hash it checks', () => {
		const conf = clientSettings('qbittorrent', { ...login, ports })['qBittorrent/qBittorrent.conf'];
		const [, salt, key] = conf.match(/Password_PBKDF2="@ByteArray\(([^:]+):([^)]+)\)"/)!;
		expect(
			pbkdf2Sync(login.password, Buffer.from(salt, 'base64'), 100_000, 64, 'sha512').toString(
				'base64'
			)
		).toBe(key);
		expect(conf).toContain('Session\\DefaultSavePath=/data/downloads');
	});

	it('stores the Deluge password as the hash it checks', () => {
		const web = clientSettings('deluge', { ...login, ports })['web.conf'];
		const values = JSON.parse(web.slice(web.indexOf('}') + 1));
		expect(values.pwd_sha1).toBe(delugePasswordHash(values.pwd_salt, login.password));
	});

	it('makes passwords that are long and never the same', () => {
		const passwords = new Set(Array.from({ length: 50 }, () => generatePassword()));
		expect(passwords.size).toBe(50);
		for (const password of passwords) expect(password).toMatch(/^[a-zA-Z2-9]{16}$/);
	});
});

describe('stack.json', () => {
	it.each(clients.flatMap((client) => servers.map((server) => [client, server] as const)))(
		'is understood by Cinephage with %s and %s',
		(client, server) => {
			const stack = buildStackFile({ client, server, ...login, ports });
			expect(stackFileSchema.parse(stack)).toMatchObject({
				downloadClient: { implementation: client, host: client },
				mediaServer: { serverType: server }
			});
		}
	);

	it('is understood by Cinephage on its own', () => {
		const stack = buildStackFile({ client: null, server: null, ...login, ports });
		expect(stackFileSchema.parse(stack)).toMatchObject({ downloadClient: null, mediaServer: null });
	});
});

describe('seed', () => {
	const env = {
		STACK_USERNAME: login.username,
		STACK_PASSWORD: login.password,
		STACK_CLIENT: 'sabnzbd',
		STACK_SERVER: 'jellyfin',
		CLIENT_PORT: '8081',
		SERVER_PORT: '8096',
		PUID: '1000',
		PGID: '1000'
	};

	it('gives Cinephage the key SABnzbd was given', async () => {
		seed(env, out);
		const stack = JSON.parse(await readFile(join(out, 'cinephage/stack.json'), 'utf8'));
		const ini = await readFile(join(out, 'sabnzbd/sabnzbd.ini'), 'utf8');
		expect(ini).toContain(`api_key = ${stack.downloadClient.password}\n`);
	});

	it('keeps the settings a program already has', async () => {
		await mkdir(join(out, 'sabnzbd'));
		await writeFile(join(out, 'sabnzbd/sabnzbd.ini'), 'mine');
		seed(env, out);
		seed({ ...env, STACK_PASSWORD: 'another' }, out);
		expect(await readFile(join(out, 'sabnzbd/sabnzbd.ini'), 'utf8')).toBe('mine');
		const stack = JSON.parse(await readFile(join(out, 'cinephage/stack.json'), 'utf8'));
		expect(stack.mediaServer.password).toBe(login.password);
	});
});

describe('an install whose folder was deleted', () => {
	const files = ['docker-compose.yaml', '.env'];
	const readAll = (folder: string) =>
		Promise.all(files.map((name) => readFile(join(folder, name), 'utf8')));

	it('comes back as it was, with what was edited since', async () => {
		const [install, settings] = [join(out, 'install'), join(out, 'settings')];
		await mkdir(install);
		generate(['--media', '/srv/media', '--client', 'deluge'], install);
		const env = {
			STACK_USERNAME: login.username,
			STACK_PASSWORD: login.password,
			STACK_CLIENT: 'deluge'
		};
		seed(env, settings, install);
		await writeFile(join(install, 'docker-compose.yaml'), 'edited');
		seed(env, settings, install);
		const before = await readAll(install);

		await rm(install, { recursive: true });
		restore([], { oldRoot: join(settings, 'cinephage'), outDir: install });
		expect(await readAll(install)).toEqual(before);
		expect(before[0]).toBe('edited');
	});

	it('is never replaced where its files are still there', async () => {
		generate(['--media', '/srv/media'], out);
		const before = await readAll(out);
		expect(() => generate(['--media', '/srv/media'], out)).toThrow('already exists');
		expect(await readAll(out)).toEqual(before);
	});

	it('can be made again when only one of its files is left', async () => {
		await writeFile(join(out, '.env'), 'PASSWORD=old');
		generate(['--media', '/srv/media'], out);
		expect((await readdir(out)).sort()).toEqual(['.env', '.env.old', 'docker-compose.yaml']);
		expect(await readFile(join(out, '.env.old'), 'utf8')).toBe('PASSWORD=old');
	});
});

describe('without Docker', () => {
	it('writes only .env, with the programs that were chosen', async () => {
		generate(['--native', '--client', 'deluge', '--server', 'emby'], out);
		expect(await readdir(out)).toEqual(['.env']);
		const env = await readEnv();
		expect(env).toMatchObject({
			STACK_CLIENT: 'deluge',
			STACK_SERVER: 'emby',
			CLIENT_PORT: '8112'
		});
		expect(env).not.toHaveProperty('CINEPHAGE_IMAGE');
	});

	it.each(clients)('makes %s listen where Cinephage looks for it', async (client) => {
		generate(['--native', '--client', client, '--server', 'jellyfin'], out);
		seed({ ...(await readEnv()), STACK_NATIVE: '1' }, out);
		const stack = JSON.parse(await readFile(join(out, 'cinephage/stack.json'), 'utf8'));

		expect(stackFileSchema.parse(stack).mediaServer?.url).toBe('http://127.0.0.1:8096');
		expect(stack.downloadClient).toMatchObject({ host: '127.0.0.1', downloadPathRemote: null });
		const { port, webPort } = stack.downloadClient;
		expect(port).toBe(webPort);
		const settings = clientSettings(client, {
			...login,
			ports: { ...ports, client: port },
			native: true
		});
		// NZBGet gets its port from install-lxc.sh.
		if (client !== 'nzbget') expect(Object.values(settings).join('\n')).toContain(String(port));
	});

	it('gives no two programs the same port', async () => {
		for (const client of clients) {
			for (const server of servers) {
				await rm(join(out, '.env'), { force: true });
				generate(['--native', '--client', client, '--server', server], out);
				const env = await readEnv();
				const used = ['CINEPHAGE_PORT', 'CLIENT_PORT', 'PEER_PORT', 'SERVER_PORT']
					.map((name) => env[name])
					.filter(Boolean);
				expect(new Set(used).size).toBe(used.length);
			}
		}
	});
});

describe('texts of the installers', () => {
	const LANGUAGES = ['de', 'en', 'es', 'fr', 'ru'];

	/** The names of the texts of each language, and how many values each one takes. */
	function readTexts(script: string, start: RegExp, text: RegExp) {
		const languages: Record<string, Record<string, number>> = {};
		let current: Record<string, number> = {};
		for (const line of script.split(/\r?\n/)) {
			const language = start.exec(line);
			if (language) current = languages[language[1].replaceAll('*', 'en')] = {};
			const found = text.exec(line);
			if (found) current[found[1]] = found[2].match(/%s|\{\d\}/g)?.length ?? 0;
		}
		return languages;
	}

	it.each([
		['install.sh', /^\t\t(\w\w|(?=\*\))\*)\*?\)$/, /^\t\t\tM_(\w+)="(.*)"$/],
		['install.ps1', /^\t\t(\w\w) = @\{$/, /^\t\t\t(\w+) += '(.*)'$/]
	])('%s says the same in every language', async (file, start, text) => {
		const languages = readTexts(await readFile(file, 'utf8'), start, text);
		expect(Object.keys(languages).sort()).toEqual(LANGUAGES);
		expect(Object.keys(languages.en).length).toBeGreaterThan(40);
		for (const language of LANGUAGES) expect(languages[language]).toEqual(languages.en);
	});

	it('keeps install.ps1 readable for Windows PowerShell 5.1', async () => {
		// Without a byte order mark, 5.1 reads anything but ASCII in the old code page.
		expect(await readFile('install.ps1', 'utf8')).toMatch(/^[\t\r\n -~]*$/);
	});
});
