import Bull from 'bull';
import * as fs from 'node:fs';
import { IsNull } from 'typeorm';
import { ZipFile } from '@/misc/zip.js';

import { queueLogger } from '../../logger.js';
import { createTempDir } from '@/misc/create-temp.js';
import { downloadUrl } from '@/misc/download-url.js';
import { DriveFiles, Emojis } from '@/models/index.js';
import { DbUserImportJobData } from '@/queue/types.js';
import { addFile } from '@/services/drive/add-file.js';
import { genId } from '@/misc/gen-id.js';
import { db } from '@/db/postgre.js';

const logger = queueLogger.createSubLogger('import-custom-emojis');

const MAX_META_JSON_SIZE = 64 * 1024 * 1024;
const MAX_EMOJI_FILE_SIZE = 32 * 1024 * 1024;

const MAX_NAME_LENGTH = 255;

const FILE_NAME_PATTERN = /^[a-zA-Z0-9_]+(\.[a-zA-Z0-9]+)*$/;
const EMOJI_NAME_PATTERN = /^[a-zA-Z0-9_]+$/;

type EmojiRecord = {
	fileName: string;
	downloaded: boolean;
	emoji: {
		name: string;
		category: string | null;
		aliases: string[];
	};
};

function isValidName(value: unknown, pattern: RegExp): value is string {
	return typeof value === 'string' && value.length <= MAX_NAME_LENGTH && pattern.test(value);
}

function truncateForLog(value: unknown): string {
	const text = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
	return text.length > MAX_NAME_LENGTH ? text.slice(0, MAX_NAME_LENGTH) + '...' : text;
}

export async function importCustomEmojis(job: Bull.Job<DbUserImportJobData>, done: any): Promise<void> {
	logger.info('Importing custom emojis ...');

	const file = await DriveFiles.findOneBy({
		id: job.data.fileId,
	});
	if (file == null) {
		done();
		return;
	}

	const [path, cleanup] = await createTempDir();

	logger.info(`Temp dir is ${path}`);

	const destPath = path + '/emojis.zip';

	try {
		fs.writeFileSync(destPath, '', 'binary');
		await downloadUrl(file.url, destPath);
	} catch (e) {
		if (e instanceof Error || typeof e === 'string') {
			logger.error(e);
		}
		cleanup();
		throw e;
	}

	const outputPath = path + '/emojis';
	try {
		logger.succ(`Unzipping to ${outputPath}`);
		await fs.promises.mkdir(outputPath);

		const zip = await ZipFile.open(destPath);
		try {
			const metaPath = outputPath + '/meta.json';
			let metaFound = false;
			for await (const entry of zip.entries()) {
				if (entry.filename !== 'meta.json') continue;
				await zip.extractToFile(entry, metaPath, { maxBytes: MAX_META_JSON_SIZE });
				metaFound = true;
			}
			if (!metaFound) {
				throw new Error('meta.json not found in the archive');
			}
			const metaRaw = await fs.promises.readFile(metaPath, 'utf-8');
			const meta = JSON.parse(metaRaw);

			const wanted = new Map<string, EmojiRecord[]>();
			for (const record of meta.emojis as EmojiRecord[]) {
				if (!record?.downloaded) continue;
				if (record.fileName === 'meta.json' || !isValidName(record.fileName, FILE_NAME_PATTERN)) {
					logger.error(`invalid filename: ${truncateForLog(record.fileName)}`);
					continue;
				}
				if (!isValidName(record.emoji?.name, EMOJI_NAME_PATTERN)) {
					logger.error(`invalid emojiname: ${truncateForLog(record.emoji?.name)}`);
					continue;
				}
				const records = wanted.get(record.fileName);
				if (records == null) {
					wanted.set(record.fileName, [record]);
				} else {
					records.push(record);
				}
			}

			for await (const entry of zip.entries()) {
				const records = wanted.get(entry.filename);
				if (records == null) continue;
				wanted.delete(entry.filename);

				const emojiPath = outputPath + '/' + entry.filename;
				try {
					await zip.extractToFile(entry, emojiPath, { maxBytes: MAX_EMOJI_FILE_SIZE });
				} catch (e) {
					if (e instanceof Error || typeof e === 'string') {
						logger.error(`couldn't extract ${entry.filename}: ${e}`);
					}
					continue;
				}

				try {
					for (const record of records) {
						await importEmoji(record, emojiPath);
					}
				} finally {
					await fs.promises.rm(emojiPath, { force: true });
				}
			}

			for (const fileName of wanted.keys()) {
				logger.error(`file not found in the archive: ${fileName}`);
			}
		} finally {
			await zip.close();
		}

		await db.queryResultCache!.remove(['meta_emojis']);
		cleanup();

		logger.succ('Imported');
		done();
	} catch (e) {
		if (e instanceof Error || typeof e === 'string') {
			logger.error(e);
		}
		cleanup();
		throw e;
	}
}

async function importEmoji(record: EmojiRecord, emojiPath: string): Promise<void> {
	const emojiInfo = record.emoji;
	await Emojis.delete({
		name: emojiInfo.name,
		host: IsNull(),
	});
	const driveFile = await addFile({ user: null, path: emojiPath, name: record.fileName, force: true });
	await Emojis.insert({
		id: genId(),
		updatedAt: new Date(),
		name: emojiInfo.name,
		category: emojiInfo.category,
		host: null,
		aliases: emojiInfo.aliases,
		originalUrl: driveFile.url,
		publicUrl: driveFile.webpublicUrl ?? driveFile.url,
		type: driveFile.webpublicType ?? driveFile.type,
	});
}
