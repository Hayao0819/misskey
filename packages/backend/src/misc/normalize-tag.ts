// 128 Unicode code points can occupy 256 UTF-16 code units.
const MAX_NORMALIZE_LENGTH = 128 * 2;

export function normalizeTag(tag: string): string {
	if (tag.length > MAX_NORMALIZE_LENGTH) {
		return tag.toLowerCase();
	}

	return tag.normalize('NFKC').toLowerCase();
}
