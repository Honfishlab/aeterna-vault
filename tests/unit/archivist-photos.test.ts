import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_COLLECTION_BYTES, MAX_COLLECTION_ITEMS, isArchivePhoto, localPhotoCaption, sortCollection, splitPhotoCollection } from '../../src/lib/archivist.ts';

test('photo batches preserve every file in selection order across the count limit', () => {
  assert.deepEqual(splitPhotoCollection([]), []);
  const photos = Array.from({ length: MAX_COLLECTION_ITEMS * 2 + 1 }, (_, index) => new File(['x'], index + '.jpg'));
  const groups = splitPhotoCollection(photos);
  assert.deepEqual(groups.map(group => group.length), [MAX_COLLECTION_ITEMS, MAX_COLLECTION_ITEMS, 1]);
  groups.flat().forEach((file, index) => assert.equal(file, photos[index]));
});

test('photo batches respect the byte limit using only file sizes', () => {
  const files = [1, MAX_COLLECTION_BYTES - 1, MAX_COLLECTION_BYTES, 1].map(size => ({ size } as File));
  assert.deepEqual(splitPhotoCollection(files), [files.slice(0, 2), [files[2]], [files[3]]]);
  assert.throws(() => splitPhotoCollection([...files, { size: MAX_COLLECTION_BYTES + 1 } as File]), /single file exceeds 500 MB/);
});

test('local photo captions use dates, names and folders without inventing labels for camera IDs', async () => {
  const inFolder = new File(['photo'], 'IMG_0123.HEIC');
  Object.defineProperty(inFolder, 'webkitRelativePath', { value: 'Pictures/Maui Beach/IMG_0123.HEIC' });
  assert.equal(isArchivePhoto(inFolder), true);
  const items = await sortCollection([
    new File(['photo'], '20171107_133818.jpg'),
    new File(['photo'], 'PXL_20240229_154200459.jpg'),
    new File(['photo'], 'first_swim_2025-05-10.png'),
    inFolder,
    new File(['photo'], 'IMG_1234(1).jpg'),
    new File(['photo'], '20230229_123400.jpg'),
    new File(['other'], 'family-notes-20250803.txt'),
  ], () => {});
  assert.deepEqual(items.map(localPhotoCaption), [
    'November 7, 2017', 'February 29, 2024', 'First swim · May 10, 2025', 'Maui Beach', '', '', '',
  ]);
  assert.equal(items[1].duplicate, true);
  assert.equal(items[1].included, false);
  assert.equal(items[6].group, '2025-08');
});

test('local photo dates prefer EXIF DateTimeOriginal and tolerate corrupt JPEG metadata', async () => {
  // Minimal TIFF directory pointing to an EXIF directory with a DateTimeOriginal tag.
  const header = Buffer.from('ffd8ffe1004045786966000049492a000800000001006987040001000000160000000100039002001400000024000000', 'hex');
  const exif = Buffer.concat([header, Buffer.from('2011:08:03 18:03:11\0')]);
  const corrupt = Buffer.from(exif);
  corrupt.writeUInt32LE(0xffffffff, 44);
  const [taken, fallback] = await sortCollection([
    new File([exif], 'IMG_20250101_120000.jpg'),
    new File([corrupt], '2019_08_29.jpg'),
  ], () => {});
  assert.equal(taken.group, '2011-08');
  assert.equal(localPhotoCaption(taken), 'August 3, 2011');
  assert.equal(localPhotoCaption(fallback), 'August 29, 2019');
});
