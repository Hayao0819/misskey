/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// Requires PostgreSQL standard_conforming_strings; use ARRAY[...] for arrays.
export function sqlStringEscape(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}
