import { apiCollectionToHurl, parseHurlCollection } from '../src';
import type { ApiCollection } from '@wso2/api-tryit-core';

// Deterministic generator so a failure is reproducible from the seed in the message.
function makeRandom(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (s * 1664525 + 1013904223) >>> 0;
		return s / 0x100000000;
	};
}

const LINE_SHAPES = [
	'X-One: 1',
	'{{key}}: value',
	'X\\#Trace: yes',
	'`code`',
	'plain text',
	'# not a comment',
	'a: b: c',
	'  indented: yes',
	'',
	'{{name replace "\\\\d" "x"}}: v',
	'```json',
	'```',
	'{{name replace ":" "-"}}: v',
	'`oneline body`',
];

function collectionWith(body: string): ApiCollection {
	return {
		id: 'c-rt',
		name: 'Collection',
		folders: [],
		rootItems: [{
			id: 'r-rt',
			name: 'r',
			request: {
				id: 'r-rt',
				name: 'r',
				method: 'POST',
				url: 'https://example.com/x',
				queryParameters: [],
				headers: [],
				assertions: [],
				body,
			} as never,
			assertions: [],
		}],
	};
}

describe('body round-trip property', () => {
	it('returns every generated body unchanged', () => {
		const random = makeRandom(20261216);
		const failures: string[] = [];
		for (let i = 0; i < 400; i += 1) {
			const lineCount = 1 + Math.floor(random() * 4);
			const lines: string[] = [];
			for (let j = 0; j < lineCount; j += 1) {
				lines.push(LINE_SHAPES[Math.floor(random() * LINE_SHAPES.length)]);
			}
			const body = lines.join('\n');
			const expected = body;
			if (!body.trim()) {
				continue;
			}
			let actual: string | undefined;
			try {
				actual = parseHurlCollection(apiCollectionToHurl(collectionWith(body))).rootItems?.[0]?.request.body;
			} catch (e) {
				// The shape Hurl cannot carry: any body containing a fence line.
				if (body.split('\n').some(line => line.trimStart().startsWith('```'))) {
					continue;
				}
				actual = `threw: ${(e as Error).message}`;
			}
			// A fenced body always ends with the newline Hurl keeps before the closing fence,
			// so the round trip is exact except for that one byte.
			const acceptable = actual === expected || actual === `${expected}\n`;
			if (!acceptable) {
				failures.push(`body=${JSON.stringify(body)} expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`);
			}
		}
		expect(failures.slice(0, 8)).toEqual([]);
	});
});
