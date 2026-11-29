#!/usr/bin/env node
'use strict';
// End-to-end test of editing a shortlet (PUT /shortlet/update/:id) and the
// listing media limits (15 images, 2 videos) on create and edit. Real routes,
// multer and Postgres; email and Cloudinary are stubbed.
//
//   npm run test:db:start
//   npm run test:shortlet-edit
//   npm run test:db:stop
//
// SAFETY: only runs against TEST_DATABASE_URL on localhost, and deletes the rows it creates.

const path = require('path');
const crypto = require('crypto');
const ROOT = path.resolve(__dirname, '../..');

const TEST_URL = process.env.TEST_DATABASE_URL || 'postgres://test@127.0.0.1:55432/rentulo_test';
const testHost = new URL(TEST_URL).hostname;
if (!['127.0.0.1', 'localhost', '::1'].includes(testHost) && process.env.ALLOW_REMOTE_TEST_DB !== 'true') {
  console.error(`Refusing to run against non-local database host "${testHost}". This test writes and deletes data.`);
  process.exit(1);
}
process.env.DATABASE_URL = TEST_URL;
process.env.DB_SSL_CA_PATH = '';
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = `test-${crypto.randomUUID()}`;
process.env.CLOUDINARY_CLOUD_NAME = 'testcloud';

require('./helpers/stubExternal');

// The shared stub returns https://cdn.test/... URLs. Media removal only deletes
// real Cloudinary URLs from our own cloud, so return realistic ones here, and
// let a test make the next N uploads fail.
const cloudinary = require(path.join(ROOT, 'node_modules', 'cloudinary')).v2;
let failUploadsAfter = Infinity; // number of uploads that still succeed
cloudinary.uploader.upload_stream = (options, callback) => ({
  end: () => {
    if (failUploadsAfter <= 0) return callback(new Error('fake upload failure'));
    failUploadsAfter--;
    const public_id = `${options.folder}/${crypto.randomUUID()}`;
    global.__cloudinary.uploaded.push(public_id);
    const ext = options.resource_type === 'video' ? 'mp4' : 'jpg';
    callback(null, { public_id, secure_url: `https://res.cloudinary.com/testcloud/${options.resource_type}/upload/v1/${public_id}.${ext}` });
  },
});
cloudinary.uploader.destroy = async (public_id, opts) => {
  global.__cloudinary.destroyed.push({ public_id, resource_type: opts?.resource_type });
  return { result: 'ok' };
};

const express = require('express');
const jwt = require('jsonwebtoken');
const { Op } = require('sequelize');
const db = require(path.join(ROOT, 'models'));
const { Users, Wallet, Shortlets, Notifications } = db;

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`  ✔ ${name}`); }
  else { fail++; console.log(`  ✘ ${name}`, extra !== undefined ? JSON.stringify(extra) : ''); }
}

const app = express();
app.use(express.json());
app.use('/shortlet', require(path.join(ROOT, 'routes/shortlet.routes')));
// Same shape as the global error handler in index.js
app.use((err, req, res, next) => res.status(err.status || 500).json({ success: false, message: err.message, code: err.code }));

let base;
const tokenFor = (u) => jwt.sign({ userId: u.id, role: u.role }, process.env.JWT_SECRET);
async function send(user, method, url, { json, form } = {}) {
  const headers = { authorization: `Bearer ${tokenFor(user)}` };
  if (json) headers['content-type'] = 'application/json';
  const r = await fetch(base + url, { method, headers, body: json ? JSON.stringify(json) : form });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
// Multipart body: text fields (arrays are JSON-encoded) + N images + N videos
function mediaForm(fields = {}, { images = 0, videos = 0 } = {}) {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, Array.isArray(v) ? JSON.stringify(v) : String(v));
  for (let i = 0; i < images; i++) f.append('images', new Blob([Buffer.from(`img-${i}`)], { type: 'image/jpeg' }), `i${i}.jpg`);
  for (let i = 0; i < videos; i++) f.append('videos', new Blob([Buffer.from(`vid-${i}`)], { type: 'video/mp4' }), `v${i}.mp4`);
  return f;
}
const edit = (user, id, opts) => send(user, 'PUT', `/shortlet/update/${id}`, opts);
const reload = (id) => Shortlets.findByPk(id);
const uploads = () => global.__cloudinary.uploaded.length;
const destroyed = () => global.__cloudinary.destroyed;
const publicIdOf = (url) => url.match(/upload\/v1\/(.+)\.\w+$/)[1];

const runId = crypto.randomUUID().slice(0, 8);
const created = { users: [], shortlets: [] };
async function mkUser(name, extra = {}) {
  const u = await Users.create({
    full_name: name, email: `${name.toLowerCase().replace(/\s/g, '')}.${runId}@test.local`, password: 'x',
    role: 'tenant', gender: 'male', is_verified: true, phone_no: '080', state: 'Lagos', address: 'Addr', ...extra,
  });
  created.users.push(u.id);
  await Wallet.create({ user_id: u.id, accountName: name, accountNumber: `TEST-${runId}-${created.users.length}`, balance: 0, status: 'ACTIVE' });
  return u;
}
async function cleanup() {
  if (process.env.KEEP_TEST_DATA === 'true') return console.log(`\n(kept test data, run ${runId})`);
  const users = { [Op.in]: created.users };
  await Shortlets.destroy({ where: { [Op.or]: [{ id: { [Op.in]: created.shortlets } }, { UserId: users }] } });
  await Notifications.destroy({ where: { user_id: users } });
  await Wallet.destroy({ where: { user_id: users } });
  await Users.destroy({ where: { id: users } });
}

const existing = (n) => Array.from({ length: n }, (_, i) => `https://res.cloudinary.com/testcloud/image/upload/v1/shortlets/images/seed-${runId}-${i}.jpg`);
const ymd = (offset) => new Date(Date.now() + offset * 86400e3).toISOString().slice(0, 10);

async function main() {
  const host = await mkUser('Host Hal', { role: 'landlord' });
  const other = await mkUser('Other Olu', { role: 'landlord' });
  const seed = existing(3);
  const sl = await Shortlets.create({
    title: `Ikoyi Flat ${runId}`, description: 'Nice', address: '1 Road', city: 'Lagos', area: 'Ikoyi', UserId: host.id,
    rentalModel: 'entire_place', propertyType: 'apartment',
    pricePerNight: 20000, minimumStay: 1, maximumStay: 30, availableFrom: ymd(0), availableTo: ymd(90),
    images: seed, videos: [], coverImage: seed[0], checkInTime: '14:00:00', checkOutTime: '11:00:00',
  });
  created.shortlets.push(sl.id);

  console.log('\n1. Plain JSON edits');
  let r = await edit(host, sl.id, { json: { title: 'Renamed Flat', pricePerNight: 25000 } });
  let row = await reload(sl.id);
  check('owner edits title + price (200)', r.status === 200 && row.title === 'Renamed Flat' && Number(row.pricePerNight) === 25000, r.body);
  check('untouched fields kept (images, cover, city)', JSON.stringify(row.images) === JSON.stringify(seed) && row.coverImage === seed[0] && row.city === 'Lagos');
  r = await edit(other, sl.id, { json: { title: 'Hijack' } });
  check('another landlord cannot edit (403)', r.status === 403 && (await reload(sl.id)).title === 'Renamed Flat', r.body);
  r = await edit(host, sl.id, { json: { pricePerNight: 0 } });
  check('invalid price refused (400)', r.status === 400, r.body);
  r = await edit(host, sl.id, { json: { minimumStay: 10, maximumStay: 5 } });
  check('maximumStay < minimumStay refused (400)', r.status === 400, r.body);

  console.log('\n2. Uploading new media on edit');
  let before = uploads();
  r = await edit(host, sl.id, { form: mediaForm({ title: 'With Photos' }, { images: 2, videos: 1 }) });
  row = await reload(sl.id);
  check('multipart edit with 2 images + 1 video (200)', r.status === 200, r.body);
  check('new images appended after the existing ones', row.images.length === 5 && JSON.stringify(row.images.slice(0, 3)) === JSON.stringify(seed), row.images);
  check('video saved', row.videos.length === 1 && row.videos[0].includes('/video/upload/'), row.videos);
  check('text fields in the same multipart request applied', row.title === 'With Photos');
  check('3 files uploaded to Cloudinary', uploads() - before === 3);
  check('cover unchanged', row.coverImage === seed[0]);

  console.log('\n3. Choosing the cover');
  before = uploads();
  r = await edit(host, sl.id, { form: mediaForm({ coverImageIndex: 5 }, { images: 1 }) });
  row = await reload(sl.id);
  check('coverImageIndex picks an image uploaded in the same request', r.status === 200 && row.images.length === 6 && row.coverImage === row.images[5], { cover: row.coverImage, images: row.images });
  r = await edit(host, sl.id, { form: mediaForm({ coverImageIndex: 99 }, { images: 1 }) });
  check('out-of-range coverImageIndex refused (400)', r.status === 400, r.body);
  r = await edit(host, sl.id, { json: { coverImageIndex: 'abc' } });
  check('non-number coverImageIndex refused (400)', r.status === 400, r.body);
  check('rejected requests uploaded nothing', uploads() - before === 1);
  r = await edit(host, sl.id, { json: { coverImage: seed[1] } });
  check('coverImage by URL still works', r.status === 200 && (await reload(sl.id)).coverImage === seed[1], r.body);
  r = await edit(host, sl.id, { json: { coverImage: 'https://elsewhere.test/x.jpg' } });
  check('unknown cover URL falls back to the first image', r.status === 200 && (await reload(sl.id)).coverImage === seed[0], r.body);

  console.log('\n4. Removing media');
  row = await reload(sl.id);
  const allImages = row.images, video = row.videos[0];
  const keep = [allImages[4], allImages[0]]; // reorder too
  const destroyedBefore = destroyed().length;
  r = await edit(host, sl.id, { json: { images: keep, videos: [] } });
  row = await reload(sl.id);
  check('keeping 2 images (reordered) and no videos (200)', r.status === 200 && JSON.stringify(row.images) === JSON.stringify(keep) && row.videos.length === 0, r.body);
  await new Promise((res) => setTimeout(res, 50)); // cleanup is fire-and-forget
  const gone = destroyed().slice(destroyedBefore);
  const expected = [...allImages.filter((u) => !keep.includes(u)).map(publicIdOf), publicIdOf(video)].sort();
  check('removed images + video deleted from Cloudinary', JSON.stringify(gone.map((g) => g.public_id).sort()) === JSON.stringify(expected), { gone, expected });
  check('videos deleted as resource_type video', gone.find((g) => g.public_id === publicIdOf(video))?.resource_type === 'video', gone);
  check('cover moved to a kept image (old cover was kept → stays)', row.coverImage === allImages[0], row.coverImage);
  r = await edit(host, sl.id, { json: { images: [...keep, 'https://evil.test/x.jpg'] } });
  check('listing a URL the listing does not have is refused (400)', r.status === 400 && (await reload(sl.id)).images.length === 2, r.body);
  r = await edit(host, sl.id, { json: { images: [] } });
  check('removing every image refused (400)', r.status === 400 && (await reload(sl.id)).images.length === 2, r.body);
  r = await edit(host, sl.id, { form: mediaForm({ images: [] }, { images: 1 }) });
  row = await reload(sl.id);
  check('replace all images with a new upload', r.status === 200 && row.images.length === 1 && !keep.includes(row.images[0]) && row.coverImage === row.images[0], r.body);

  console.log('\n5. Limits on edit: 15 images, 2 videos');
  row = await reload(sl.id); // 1 image, 0 videos
  r = await edit(host, sl.id, { form: mediaForm({}, { images: 14, videos: 2 }) });
  row = await reload(sl.id);
  check('up to 15 images + 2 videos together allowed', r.status === 200 && row.images.length === 15 && row.videos.length === 2, r.body);
  before = uploads();
  r = await edit(host, sl.id, { form: mediaForm({}, { images: 1 }) });
  check('16th image refused (400 Max 15 images)', r.status === 400 && /15 images/.test(r.body.message), r.body);
  r = await edit(host, sl.id, { form: mediaForm({}, { videos: 1 }) });
  check('3rd video refused (400 Max 2 videos)', r.status === 400 && /2 videos/.test(r.body.message), r.body);
  r = await edit(host, sl.id, { form: mediaForm({}, { images: 16 }) });
  check('16 images in one request → 400 INVALID_UPLOAD "Max 15 images allowed", nothing saved',
    r.status === 400 && r.body.code === 'INVALID_UPLOAD' && r.body.message === 'Max 15 images allowed' && (await reload(sl.id)).images.length === 15, r);
  r = await edit(host, sl.id, { form: mediaForm({}, { videos: 3 }) });
  check('3 videos in one request → 400 "Max 2 videos allowed"', r.status === 400 && r.body.message === 'Max 2 videos allowed', r);
  let f = new FormData();
  f.append('images', new Blob([Buffer.from('x')], { type: 'application/pdf' }), 'x.pdf');
  r = await edit(host, sl.id, { form: f });
  check('wrong file type → 400 INVALID_UPLOAD', r.status === 400 && r.body.code === 'INVALID_UPLOAD' && /JPEG/.test(r.body.message), r);
  f = new FormData();
  f.append('photos', new Blob([Buffer.from('x')], { type: 'image/jpeg' }), 'x.jpg');
  r = await edit(host, sl.id, { form: f });
  check('unknown file field → 400 INVALID_UPLOAD', r.status === 400 && r.body.code === 'INVALID_UPLOAD', r);
  check('nothing uploaded by refused requests', uploads() === before);
  r = await edit(host, sl.id, { json: { title: 'Text only' } });
  check('text-only edit of a full listing still works', r.status === 200, r.body);

  console.log('\n6. Upload failure mid-batch');
  row = await reload(sl.id);
  const imagesBefore = JSON.stringify(row.images);
  await edit(host, sl.id, { json: { images: row.images.slice(0, 5), videos: [] } });
  await new Promise((res) => setTimeout(res, 50));
  const dBefore = destroyed().length;
  failUploadsAfter = 1; // first upload OK, second fails
  r = await edit(host, sl.id, { form: mediaForm({}, { images: 2 }) });
  failUploadsAfter = Infinity;
  check('failed upload returns 502', r.status === 502, r.body);
  check('listing unchanged after failed upload', (await reload(sl.id)).images.length === 5);
  check('the upload that succeeded was cleaned up', destroyed().length - dBefore === 1, destroyed().slice(dBefore));
  check('(sanity) earlier listing had 15 images', JSON.parse(imagesBefore).length === 15);

  console.log('\n7. Limits on create');
  const createForm = (media) => mediaForm({
    title: `New ${runId}`, description: 'd', propertyType: 'apartment', rentalModel: 'entire_place',
    pricePerNight: 10000, address: 'A', city: 'Lagos', availableFrom: ymd(0), availableTo: ymd(30),
  }, media);
  r = await send(host, 'POST', '/shortlet/post', { form: createForm({ images: 15, videos: 2 }) });
  check('create with 15 images + 2 videos (201)', r.status === 201 && r.body.data?.images?.length === 15 && r.body.data.videos.length === 2, r.body.message);
  if (r.body.data?.id) created.shortlets.push(r.body.data.id);
  r = await send(host, 'POST', '/shortlet/post', { form: createForm({ images: 16 }) });
  check('create with 16 images → 400 "Max 15 images allowed"', r.status === 400 && r.body.message === 'Max 15 images allowed', r);
  r = await send(host, 'POST', '/shortlet/post', { form: createForm({ images: 1, videos: 3 }) });
  check('create with 3 videos → 400 "Max 2 videos allowed"', r.status === 400 && r.body.message === 'Max 2 videos allowed', r);
}

(async () => {
  try {
    await db.sequelize.authenticate();
  } catch (e) {
    console.error(`Cannot reach the test database (${TEST_URL}). Start it with: npm run test:db:start\n${e.message}`);
    process.exit(1);
  }
  const server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  try {
    await main();
  } catch (e) {
    fail++;
    console.error(e);
  } finally {
    await cleanup().catch((e) => console.error('Cleanup failed:', e.message));
    server.close();
    await db.sequelize.close();
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
