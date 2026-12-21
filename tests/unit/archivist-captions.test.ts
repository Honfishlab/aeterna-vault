import assert from 'node:assert/strict';
import test from 'node:test';
import { captionRequest, parseCaptions, readCaptionPreviews } from '../../server/archivistCaptions.ts';

const prefix = 'data:image/jpeg;base64,';
const jpeg = (text: string) => prefix + btoa('\xff\xd8\xff' + text + '\xff\xd9');
const request = (images: unknown) => new Request('https://example.test/api/ai/archivist-captions', {
  method: 'POST', body: JSON.stringify({ images }),
});

test('labels previews in order, sending only reduced JPEG data and generated labels', async () => {
  const images = [jpeg('first'), jpeg('second')];
  const previews = await readCaptionPreviews(request(images));
  const { contents } = captionRequest(previews);
  assert.deepEqual(contents.parts, [
    { text: 'P1' }, { inlineData: { mimeType: 'image/jpeg', data: images[0].slice(prefix.length) } },
    { text: 'P2' }, { inlineData: { mimeType: 'image/jpeg', data: images[1].slice(prefix.length) } },
  ]);
});

test('rejects malformed or oversized batches even when Content-Length is absent', async () => {
  for (const images of [null, [], Array(7).fill(jpeg('image')), ['data:image/png;base64,AAAA'], [prefix + 'AAAA'], [jpeg('valid'), 'broken']]) {
    await assert.rejects(readCaptionPreviews(request(images)));
  }
  await assert.rejects(readCaptionPreviews(request([jpeg('x'.repeat(512 * 1024))])), RangeError);
  await assert.rejects(readCaptionPreviews(request(['x'.repeat(5 * 1024 * 1024)])), RangeError);
});

test('matches captions by ID, keeping missing, ambiguous or invalid suggestions empty', () => {
  const entries = [
    { id: 'P4', caption: '   Lanterns\nby the river  ' },
    { id: 'P2', caption: 'Two dogs' },
    { id: 'P2', caption: 'Three cats' },
    { id: 'P1', caption: 'Tall pines against the sky' },
    { id: 'P5', caption: 'x'.repeat(121) },
    { id: 'P6', caption: null },
    { id: 'unknown', caption: 'Ignore this' },
  ];
  assert.deepEqual(parseCaptions(JSON.stringify(entries), 6), [
    'Tall pines against the sky', null, null, 'Lanterns by the river', null, null,
  ]);
  assert.throws(() => parseCaptions('invalid JSON', 1));
  assert.throws(() => parseCaptions('{}', 1));
});
