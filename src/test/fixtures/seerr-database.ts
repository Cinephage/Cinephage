/**
 * A small Seerr database with invented rows. The table definitions are those
 * of Seerr 3.5.2, limited to the tables the import reads.
 */

import { mkdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';

const TABLES = [
	`CREATE TABLE "user" ("id" integer PRIMARY KEY AUTOINCREMENT NOT NULL, "email" varchar NOT NULL, "username" varchar, "plexId" integer, "plexToken" varchar, "permissions" integer NOT NULL DEFAULT (0), "avatar" varchar NOT NULL, "createdAt" datetime NOT NULL DEFAULT (CURRENT_TIMESTAMP), "updatedAt" datetime NOT NULL DEFAULT (CURRENT_TIMESTAMP), "password" varchar, "userType" integer NOT NULL DEFAULT (1), "plexUsername" varchar, "resetPasswordGuid" varchar, "recoveryLinkExpirationDate" datetime, "movieQuotaLimit" integer, "movieQuotaDays" integer, "tvQuotaLimit" integer, "tvQuotaDays" integer, "jellyfinUsername" varchar, "jellyfinAuthToken" varchar, "jellyfinUserId" varchar, "jellyfinDeviceId" varchar, "avatarETag" varchar, "avatarVersion" varchar, CONSTRAINT "UQ_e12875dfb3b1d92d7d7c5377e22" UNIQUE ("email"))`,
	`CREATE TABLE "media" ("id" integer PRIMARY KEY AUTOINCREMENT NOT NULL, "mediaType" varchar NOT NULL, "tmdbId" integer NOT NULL, "tvdbId" integer, "imdbId" varchar, "status" integer NOT NULL DEFAULT (1), "status4k" integer NOT NULL DEFAULT (1), "createdAt" datetime NOT NULL DEFAULT (CURRENT_TIMESTAMP), "updatedAt" datetime NOT NULL DEFAULT (CURRENT_TIMESTAMP), "lastSeasonChange" datetime NOT NULL DEFAULT (CURRENT_TIMESTAMP), "mediaAddedAt" datetime DEFAULT (CURRENT_TIMESTAMP), "serviceId" integer, "serviceId4k" integer, "externalServiceId" integer, "externalServiceId4k" integer, "externalServiceSlug" varchar, "externalServiceSlug4k" varchar, "ratingKey" varchar, "ratingKey4k" varchar, "jellyfinMediaId" varchar, "jellyfinMediaId4k" varchar, CONSTRAINT "UQ_41a289eb1fa489c1bc6f38d9c3c" UNIQUE ("tvdbId"))`,
	`CREATE TABLE "media_request" ("id" integer PRIMARY KEY AUTOINCREMENT NOT NULL, "status" integer NOT NULL, "createdAt" datetime NOT NULL DEFAULT (CURRENT_TIMESTAMP), "updatedAt" datetime NOT NULL DEFAULT (CURRENT_TIMESTAMP), "type" varchar NOT NULL, "mediaId" integer, "requestedById" integer, "modifiedById" integer, "is4k" boolean NOT NULL DEFAULT (0), "serverId" integer, "profileId" integer, "rootFolder" varchar, "languageProfileId" integer, "tags" text, "isAutoRequest" boolean NOT NULL DEFAULT (0), "ignoreQuota" boolean NOT NULL DEFAULT (0), CONSTRAINT "FK_a1aa713f41c99e9d10c48da75a0" FOREIGN KEY ("mediaId") REFERENCES "media" ("id") ON DELETE CASCADE ON UPDATE NO ACTION, CONSTRAINT "FK_6997bee94720f1ecb7f31137095" FOREIGN KEY ("requestedById") REFERENCES "user" ("id") ON DELETE CASCADE ON UPDATE NO ACTION, CONSTRAINT "FK_f4fc4efa14c3ba2b29c4525fa15" FOREIGN KEY ("modifiedById") REFERENCES "user" ("id") ON DELETE SET NULL ON UPDATE NO ACTION)`,
	`CREATE TABLE "season_request" ("id" integer PRIMARY KEY AUTOINCREMENT NOT NULL, "seasonNumber" integer NOT NULL, "status" integer NOT NULL DEFAULT (1), "createdAt" datetime NOT NULL DEFAULT (CURRENT_TIMESTAMP), "updatedAt" datetime NOT NULL DEFAULT (CURRENT_TIMESTAMP), "requestId" integer, CONSTRAINT "FK_6f14737e346d6b27d8e50d2157a" FOREIGN KEY ("requestId") REFERENCES "media_request" ("id") ON DELETE CASCADE ON UPDATE NO ACTION)`,
	`CREATE TABLE "user_settings" ("id" integer PRIMARY KEY AUTOINCREMENT NOT NULL, "locale" varchar NOT NULL DEFAULT (''), "discoverRegion" varchar, "streamingRegion" varchar, "originalLanguage" varchar, "pgpKey" varchar, "discordIds" text, "pushbulletAccessToken" varchar, "pushoverApplicationToken" varchar, "pushoverUserKey" varchar, "pushoverSound" varchar, "telegramChatId" varchar, "telegramSendSilently" boolean, "watchlistSyncMovies" boolean, "watchlistSyncTv" boolean, "notificationTypes" text, "userId" integer, "telegramMessageThreadId" varchar, CONSTRAINT "REL_986a2b6d3c05eb4091bb8066f7" UNIQUE ("userId"), CONSTRAINT "FK_986a2b6d3c05eb4091bb8066f78" FOREIGN KEY ("userId") REFERENCES "user" ("id") ON DELETE CASCADE ON UPDATE NO ACTION)`
];

export interface SeerrFixtureUser {
	id: number;
	plexId: number | null;
	name: string;
	plexToken?: string;
	permissions?: number;
	/** No row in user_settings without it. */
	settings?: { movies?: unknown; series?: unknown };
}

export interface SeerrFixtureRequest {
	id: number;
	/** 1 pending, 2 approved, 3 declined, 4 failed, 5 completed. */
	status: number;
	tmdbId: number | null;
	by: number;
	type?: string;
	decidedBy?: number | null;
	seasons?: number[];
	is4k?: boolean;
	createdAt?: string;
	updatedAt?: string;
}

export function writeSeerrDatabase(
	path: string,
	content: { users: SeerrFixtureUser[]; requests: SeerrFixtureRequest[] }
): void {
	mkdirSync(dirname(path), { recursive: true });
	rmSync(path, { force: true });
	const sqlite = new Database(path);
	// Seerr runs its database in WAL mode, and a copy keeps that setting.
	sqlite.pragma('journal_mode = WAL');
	sqlite.pragma('foreign_keys = OFF');
	for (const statement of TABLES) sqlite.exec(statement);

	const user = sqlite.prepare(
		`INSERT INTO "user" (id, email, plexUsername, plexId, plexToken, permissions, avatar) VALUES (?, ?, ?, ?, ?, ?, '')`
	);
	const settings = sqlite.prepare(
		`INSERT INTO user_settings (userId, watchlistSyncMovies, watchlistSyncTv) VALUES (?, ?, ?)`
	);
	for (const row of content.users) {
		user.run(
			row.id,
			`person${row.id}@example.invalid`,
			row.name,
			row.plexId,
			row.plexToken ?? null,
			row.permissions ?? 0
		);
		if (row.settings) {
			settings.run(row.id, row.settings.movies ?? null, row.settings.series ?? null);
		}
	}

	const media = sqlite.prepare(`INSERT INTO media (id, mediaType, tmdbId) VALUES (?, ?, ?)`);
	const request = sqlite.prepare(
		`INSERT INTO media_request
			(id, status, createdAt, updatedAt, type, mediaId, requestedById, modifiedById, is4k)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
	);
	const season = sqlite.prepare(
		`INSERT INTO season_request (seasonNumber, requestId) VALUES (?, ?)`
	);
	for (const row of content.requests) {
		const type = row.type ?? 'movie';
		if (row.tmdbId !== null) media.run(row.id, type, row.tmdbId);
		request.run(
			row.id,
			row.status,
			row.createdAt ?? '2024-03-01 10:00:00',
			row.updatedAt ?? '2024-03-02 11:30:00',
			type,
			row.tmdbId === null ? null : row.id,
			row.by,
			row.decidedBy ?? null,
			Number(row.is4k ?? false)
		);
		for (const seasonNumber of row.seasons ?? []) season.run(seasonNumber, row.id);
	}
	sqlite.close();
}
