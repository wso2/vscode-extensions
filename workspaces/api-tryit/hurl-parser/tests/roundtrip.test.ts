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
				// The one shape Hurl cannot carry: a body whose first line opens a fence.
				const firstLine = body.split('\n').find(line => line.trim() !== '') || '';
				if (firstLine.trimStart().startsWith('```')) {
					continue;
				}
				actual = `threw: ${(e as Error).message}`;
			}
			if (actual !== expected) {
				failures.push(`body=${JSON.stringify(body)} expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`);
			}
		}
		expect(failures.slice(0, 8)).toEqual([]);
	});
});
