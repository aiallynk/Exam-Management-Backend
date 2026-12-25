import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import express from 'express';
import multer from 'multer';

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { files: 1, fileSize: 1024 } });
const multiUpload = multer({ storage: multer.memoryStorage(), limits: { files: 2, fileSize: 1024 } });

app.post('/upload', upload.single('file'), (req, res) => {
  res.json({ filename: req.file?.originalname, label: req.body.label });
});
app.post('/array', multiUpload.array('files', 2), (req, res) => {
  res.json({ filenames: req.files.map((file) => file.originalname) });
});
app.post('/fields', multiUpload.fields([{ name: 'image', maxCount: 1 }, { name: 'file', maxCount: 1 }]), (req, res) => {
  res.json({ image: req.files.image?.[0]?.originalname, file: req.files.file?.[0]?.originalname });
});
app.use((error, _req, res, _next) => {
  res.status(400).json({ error: error.code || error.message });
});

let server;
let url;

before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  url = `http://127.0.0.1:${server.address().port}/upload`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

const sendUpload = async (fieldName) => {
  const body = new FormData();
  body.append(fieldName, 'ok');
  body.append('file', new Blob(['valid upload'], { type: 'text/plain' }), 'sample.txt');
  return fetch(url, { method: 'POST', body });
};

test('Multer accepts an ordinary multipart upload', async () => {
  const response = await sendUpload('label');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { filename: 'sample.txt', label: 'ok' });
});

test('Multer rejects an oversized field index and still accepts the next upload', async () => {
  const maliciousResponse = await sendUpload('label[999999999]');
  assert.equal(maliciousResponse.status, 400);

  const validResponse = await sendUpload('label');
  assert.equal(validResponse.status, 200);
  assert.deepEqual(await validResponse.json(), { filename: 'sample.txt', label: 'ok' });
});

test('Multer preserves array and named-field upload behavior', async () => {
  const arrayBody = new FormData();
  arrayBody.append('files', new Blob(['first']), 'first.pdf');
  arrayBody.append('files', new Blob(['second']), 'second.pdf');
  const arrayResponse = await fetch(url.replace(/upload$/, 'array'), { method: 'POST', body: arrayBody });
  assert.equal(arrayResponse.status, 200);
  assert.deepEqual(await arrayResponse.json(), { filenames: ['first.pdf', 'second.pdf'] });

  const fieldsBody = new FormData();
  fieldsBody.append('image', new Blob(['image']), 'image.png');
  fieldsBody.append('file', new Blob(['document']), 'document.pdf');
  const fieldsResponse = await fetch(url.replace(/upload$/, 'fields'), { method: 'POST', body: fieldsBody });
  assert.equal(fieldsResponse.status, 200);
  assert.deepEqual(await fieldsResponse.json(), { image: 'image.png', file: 'document.pdf' });
});
