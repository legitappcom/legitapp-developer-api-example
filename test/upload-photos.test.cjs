const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const script = path.resolve(__dirname, '../skills/legitapp-authentication/scripts/upload-photos.mjs');
const secret = 'mock-developer-key-15';
const policy = 'mock-oss-policy-15';
const signature = 'mock-oss-signature-15';
const accessKey = 'mock-oss-access-key-15';
const privateBody = `raw-response-marker ${secret} ${policy} ${signature} ${accessKey}`;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/vX8AAAAASUVORK5CYII=', 'base64');
const jpeg = Buffer.from('ffd8ffe000104a4649460001', 'hex');
const registered = (file_name, warnings = []) => ({
  file_name, image_url: `https://example.com/images/${file_name}`, width: 900, height: 750, bytes: 1000, format: 'png', warnings,
});
const rejected = (file_name, error_code) => ({ file_name, error_code, message: privateBody });

async function fixture(t, { onCall, onUpload, uploadUrl } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'legitapp-upload-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const calls = [];
  const uploads = [];
  const serverErrors = [];
  let active = 0;
  let peak = 0;
  let nextId = 0;
  const fields = new Map();
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const requestPath = new URL(req.url, origin).pathname;
      assert.equal(req.method, 'POST');
      if (requestPath === '/mcp') {
        const { id, method, params, jsonrpc } = JSON.parse(body);
        const name = params.name;
        const args = params.arguments;
        assert.equal(req.headers.authorization, `Bearer ${secret}`);
        assert.equal(req.headers.accept, 'application/json');
        assert.equal(req.headers['mcp-protocol-version'], '2026-07-28');
        assert.equal(req.headers['mcp-method'], 'tools/call');
        assert.equal(req.headers['mcp-name'], name);
        assert.equal(method, 'tools/call');
        assert.equal(jsonrpc, '2.0');
        assert.equal(params._meta['io.modelcontextprotocol/protocolVersion'], '2026-07-28');
        assert.deepEqual(params._meta['io.modelcontextprotocol/clientCapabilities'], {});
        assert.deepEqual(params._meta['io.modelcontextprotocol/clientInfo'], { name: 'legitapp-authentication-skill', version: '1' });
        assert(!body.includes(secret));
        calls.push({ name, args });
        const result = value => {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ jsonrpc: '2.0', id, ...value }));
        };
        const success = value => result({ result: { structuredContent: value, content: [{ type: 'text', text: JSON.stringify(value) }] } });
        if (await onCall?.({ name, args, calls, res, result, success })) return;
        if (name === 'create_photo_uploads') {
          assert(args.files.length >= 1 && args.files.length <= 12);
          return success({ uploads: args.files.map(({ mime_type }) => {
            assert(['image/jpeg', 'image/png'].includes(mime_type));
            const file_name = `photo-${++nextId}.${mime_type === 'image/png' ? 'png' : 'jpg'}`;
            const form_fields = {
              key: file_name, policy, OSSAccessKeyId: accessKey, Signature: signature,
              'Content-Type': mime_type, 'x-oss-forbid-overwrite': 'true',
            };
            fields.set(file_name, form_fields);
            return { file_name, upload_url: uploadUrl ?? `${origin}/storage/${file_name}`, form_fields, expires_at: '2026-12-25T00:00:00.000Z' };
          }), how_to_upload: 'Post the fields before the file.' });
        }
        assert.equal(name, 'register_photos');
        assert(args.file_names.length >= 1 && args.file_names.length <= 12);
        for (const name of args.file_names) assert(uploads.includes(name));
        // Return in reverse order to verify that outputs are matched by file name.
        return success({ photos: [...args.file_names].reverse().map(name => registered(name)), rejected: [] });
      }

      assert.match(requestPath, /^\/storage\/photo-\d+\.(png|jpg)$/);
      const fileName = path.basename(requestPath);
      assert.equal(req.headers.authorization, undefined);
      assert(!body.includes(secret));
      assert.match(req.headers['content-type'], /^multipart\/form-data; boundary=/);
      const parts = [...body.toString('latin1').matchAll(/Content-Disposition: form-data; name="([^"]+)"/g)].map(match => match[1]);
      assert.deepEqual(parts, [...Object.keys(fields.get(fileName)), 'file']);
      for (const [key, value] of Object.entries(fields.get(fileName))) {
        assert(body.includes(`name="${key}"\r\n\r\n${value}\r\n`));
      }
      assert(body.includes(fileName.endsWith('.png') ? png : jpeg));
      uploads.push(fileName);
      active += 1;
      peak = Math.max(peak, active);
      try {
        if (await onUpload?.({ fileName, res })) return;
        await delay(20);
        res.statusCode = 204;
        res.end();
      } finally {
        active -= 1;
      }
    } catch (err) {
      serverErrors.push(err);
      res.statusCode = 500;
      res.end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));

  return {
    calls,
    uploads,
    peak: () => peak,
    async photo(name, data = png) {
      const file = path.join(dir, name);
      await fs.writeFile(file, data);
      return file;
    },
    async run(files, overrides) {
      const env = { ...process.env, LEGITAPP_DEVELOPER_SECRET: secret, LEGITAPP_MCP_URL: `${origin}/mcp`, ...overrides };
      const result = await new Promise((resolve, reject) => {
        execFile(process.execPath, [script, ...files], { env, timeout: 5000 }, (error, stdout, stderr) => {
          if (error && typeof error.code !== 'number') return reject(error);
          resolve({ code: error?.code ?? 0, stdout, stderr });
        });
      });
      assert.deepEqual(serverErrors, []);
      for (const value of [secret, policy, signature, accessKey, 'raw-response-marker', 'OSSAccessKeyId', 'Signature']) {
        assert(!result.stdout.includes(value) && !result.stderr.includes(value), 'output must exclude credentials and raw responses');
      }
      assert.equal(result.stdout.trim().split('\n').length, 1);
      return { ...result, output: JSON.parse(result.stdout) };
    },
    dir,
  };
}

test('uploads and registers 13 photos in order, in batches of 12 with at most three concurrent uploads', async t => {
  const mock = await fixture(t);
  const files = await Promise.all(Array.from({ length: 13 }, (_, i) => mock.photo(`local-${i}.bin`, i % 2 ? jpeg : png)));
  const { code, output } = await mock.run(files);
  assert.equal(code, 0);
  assert.deepEqual(output.rejected, []);
  assert.deepEqual(output.photos.map(photo => photo.path), files);
  assert.deepEqual(output.photos[0], { path: files[0], image_url: 'https://example.com/images/photo-1.png', width: 900, height: 750, warnings: [] });
  assert.deepEqual(mock.calls.map(({ name, args }) => [name, (args.files ?? args.file_names).length]), [
    ['create_photo_uploads', 12], ['register_photos', 12], ['create_photo_uploads', 1], ['register_photos', 1],
  ]);
  assert.deepEqual(mock.calls[0].args.files.slice(0, 2), [{ mime_type: 'image/png' }, { mime_type: 'image/jpeg' }]);
  assert.equal(mock.uploads.length, 13);
  assert(mock.peak() > 1 && mock.peak() <= 3);
});

test('rejects wrong magic bytes, oversized and non-regular files before making upload requests', async t => {
  const mock = await fixture(t);
  const wrong = await mock.photo('wrong.png', 'plain text');
  const oversized = await mock.photo('oversized.png');
  await fs.truncate(oversized, 10 * 1024 * 1024 + 1);
  const valid = await mock.photo('valid.txt');
  const { code, output, stderr } = await mock.run([wrong, oversized, valid, mock.dir]);
  assert.equal(code, 1);
  assert.deepEqual(output.photos.map(photo => photo.path), [valid]);
  assert.deepEqual(output.rejected.map(photo => [photo.path, photo.error_code]), [
    [wrong, 'IMAGE_INVALID'], [oversized, 'IMAGE_TOO_LARGE'], [mock.dir, 'FILE_UNREADABLE'],
  ]);
  assert.match(stderr, /JPEG or PNG/);
  assert.deepEqual(mock.calls[0].args, { files: [{ mime_type: 'image/png' }] });
  assert.equal(mock.uploads.length, 1);
});

test('returns server-side rejections and LOW_RESOLUTION warnings without exposing raw server messages', async t => {
  const mock = await fixture(t, {
    onCall({ name, args, success }) {
      if (name !== 'register_photos') return false;
      const [bad, good] = args.file_names;
      success({ photos: [registered(good, ['LOW_RESOLUTION'])], rejected: [rejected(bad, 'IMAGE_INVALID')] });
      return true;
    },
  });
  const a = await mock.photo('a.png');
  const b = await mock.photo('b.png');
  const { code, output } = await mock.run([a, b]);
  assert.equal(code, 1);
  assert.equal(output.photos[0].path, b);
  assert.deepEqual(output.photos[0].warnings, ['LOW_RESOLUTION']);
  assert.deepEqual(output.rejected, [{ path: a, error_code: 'IMAGE_INVALID', message: 'The server could not read the photo as a JPEG or PNG.' }]);
});

test('reports an invalid response when registration omits a photo', async t => {
  const mock = await fixture(t, {
    onCall({ name, args, success }) {
      if (name !== 'register_photos') return false;
      success({ photos: [registered(args.file_names[1])], rejected: [] });
      return true;
    },
  });
  const files = await Promise.all(['omitted.png', 'reported.png'].map(name => mock.photo(name)));
  const { code, output } = await mock.run(files);
  assert.equal(code, 2);
  assert(output.rejected.some(photo => photo.path === files[0] && photo.error_code === 'INVALID_RESPONSE'));
  assert(!output.photos.some(photo => photo.path === files[0]));
  assert.equal(mock.calls.length, 2);
});

test('retries registration once and only for TIMEOUT or INTERNAL_ERROR rejections', async t => {
  const mock = await fixture(t, {
    onCall({ name, args, calls, success }) {
      if (name !== 'register_photos') return false;
      const [a, b, c, d] = args.file_names;
      if (calls.length === 2) {
        success({ photos: [registered(d)], rejected: [rejected(a, 'TIMEOUT'), rejected(b, 'INTERNAL_ERROR'), rejected(c, 'IMAGE_INVALID')] });
      } else {
        success({ photos: [registered(a)], rejected: [rejected(b, 'INTERNAL_ERROR')] });
      }
      return true;
    },
  });
  const files = await Promise.all([1, 2, 3, 4].map(i => mock.photo(`${i}.png`)));
  const { code, output } = await mock.run(files);
  assert.equal(code, 1);
  assert.deepEqual(mock.calls[2].args.file_names, ['photo-1.png', 'photo-2.png']);
  assert.equal(mock.calls.length, 3);
  assert.equal(mock.uploads.length, 4);
  assert.deepEqual(output.photos.map(photo => photo.path), [files[0], files[3]]);
  assert.deepEqual(output.rejected.map(photo => [photo.path, photo.error_code]), [
    [files[1], 'INTERNAL_ERROR'], [files[2], 'IMAGE_INVALID'],
  ]);
});

test('401 exits with a key check message and no upload', async t => {
  const mock = await fixture(t, {
    onCall({ res }) {
      res.statusCode = 401;
      res.end(privateBody);
      return true;
    },
  });
  const file = await mock.photo('401.png');
  const { code, output, stderr } = await mock.run([file]);
  assert.equal(code, 2);
  assert.equal(output.rejected[0].error_code, 'UNAUTHORIZED');
  assert.match(stderr, /Check LEGITAPP_DEVELOPER_SECRET/);
  assert.deepEqual(mock.uploads, []);
});

test('429 retries the same MCP call once using Retry-After', async t => {
  let rateLimitedAt;
  let retriedAt;
  const mock = await fixture(t, {
    onCall({ calls, res }) {
      if (calls.length === 2) retriedAt = performance.now();
      if (calls.length !== 1) return false;
      res.statusCode = 429;
      res.setHeader('Retry-After', '1');
      rateLimitedAt = performance.now();
      res.end(privateBody);
      return true;
    },
  });
  const file = await mock.photo('429.png');
  const { code, output } = await mock.run([file]);
  assert.equal(code, 0);
  assert.equal(output.photos[0].path, file);
  assert.deepEqual(mock.calls[0], mock.calls[1]);
  assert.equal(mock.calls.length, 3);
  const elapsed = retriedAt - rateLimitedAt;
  assert(elapsed >= 990, `retried after ${elapsed} ms with Retry-After: 1`);
});

for (const failures of [1, 2]) {
  test(`register_photos receiving HTTP 502 ${failures === 1 ? 'once recovers' : 'twice exits 2'} without reuploading`, async t => {
    let remaining = failures;
    const mock = await fixture(t, {
      onCall({ name, res }) {
        if (name !== 'register_photos' || remaining === 0) return false;
        remaining -= 1;
        res.statusCode = 502;
        res.end(privateBody);
        return true;
      },
    });
    const files = await Promise.all(['a.png', 'b.png'].map(name => mock.photo(name)));
    const { code, output } = await mock.run(files);
    assert.deepEqual(mock.uploads.slice().sort(), ['photo-1.png', 'photo-2.png']);
    assert.equal(mock.calls.length, 3);
    assert.deepEqual(mock.calls[1], mock.calls[2]);
    if (failures === 1) {
      assert.equal(code, 0);
      assert.deepEqual(output.photos.map(photo => photo.path), files);
      assert.deepEqual(output.rejected, []);
    } else {
      assert.equal(code, 2);
      assert.deepEqual(output.photos, []);
      assert.deepEqual(output.rejected.map(photo => [photo.path, photo.error_code]), files.map(path => [path, 'ENDPOINT_ERROR']));
    }
  });
}

test('reports a storage failure for one file and registers the other', async t => {
  const mock = await fixture(t, {
    onUpload({ fileName, res }) {
      if (fileName !== 'photo-1.png') return false;
      res.statusCode = 500;
      res.end(privateBody);
      return true;
    },
  });
  const files = await Promise.all(['fail.png', 'pass.png'].map(name => mock.photo(name)));
  const { code, output } = await mock.run(files);
  assert.equal(code, 1);
  assert.deepEqual(output.photos.map(photo => photo.path), [files[1]]);
  assert.deepEqual(output.rejected.map(photo => [photo.path, photo.error_code]), [[files[0], 'UPLOAD_FAILED']]);
  assert.deepEqual(mock.calls[1].args.file_names, ['photo-2.png']);
});

test('refuses remote HTTP for both the MCP endpoint and storage', async t => {
  const mock = await fixture(t, { uploadUrl: 'http://example.com/storage' });
  const file = await mock.photo('remote.png');
  const invalidEndpoint = await mock.run([file], { LEGITAPP_MCP_URL: 'http://example.com/mcp' });
  assert.equal(invalidEndpoint.code, 2);
  assert.equal(invalidEndpoint.output.rejected[0].error_code, 'CONFIGURATION_ERROR');
  assert.deepEqual(mock.calls, []);

  const invalidUpload = await mock.run([file]);
  assert.equal(invalidUpload.code, 1);
  assert.equal(invalidUpload.output.rejected[0].error_code, 'INVALID_UPLOAD_URL');
  assert.equal(mock.calls.length, 1);
  assert.deepEqual(mock.uploads, []);
});

test('preserves registered photos when the endpoint becomes unavailable during a retry', async t => {
  const mock = await fixture(t, {
    onCall({ name, args, calls, res, success }) {
      if (name !== 'register_photos') return false;
      if (calls.length === 2) {
        success({ photos: [registered(args.file_names[1])], rejected: [rejected(args.file_names[0], 'TIMEOUT')] });
      } else {
        res.statusCode = 404;
        res.end(privateBody);
      }
      return true;
    },
  });
  const files = await Promise.all(['retry.png', 'keep.png'].map(name => mock.photo(name)));
  const { code, output, stderr } = await mock.run(files);
  assert.equal(code, 2);
  assert.match(stderr, /endpoint is not available/);
  assert.deepEqual(output.photos.map(photo => photo.path), [files[1]]);
  assert.deepEqual(output.rejected.map(photo => [photo.path, photo.error_code]), [[files[0], 'NOT_FOUND']]);
});

test('distinguishes tool errors from JSON-RPC errors without echoing their payloads', async t => {
  const mock = await fixture(t, {
    onCall({ calls, result }) {
      if (calls.length === 1) result({ result: {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ error_code: 'INVALID_INPUT', message: privateBody, details: { policy } }) }],
      } });
      else result({ error: { code: -32603, message: privateBody } });
      return true;
    },
  });
  const file = await mock.photo('invalid.png');
  const toolError = await mock.run([file]);
  assert.equal(toolError.code, 1);
  assert.equal(toolError.output.rejected[0].error_code, 'INVALID_INPUT');
  const rpcError = await mock.run([file]);
  assert.equal(rpcError.code, 2);
  assert.equal(rpcError.output.rejected[0].error_code, 'JSON_RPC_ERROR');
  assert.deepEqual(mock.uploads, []);
});

test('does not follow MCP or storage redirects', async t => {
  const mock = await fixture(t, {
    onCall({ calls, res }) {
      if (calls.length !== 1) return false;
      res.writeHead(307, { Location: '/mcp-redirect-target' }).end();
      return true;
    },
    onUpload({ res }) {
      res.writeHead(307, { Location: '/storage-redirect-target' }).end();
      return true;
    },
  });
  const file = await mock.photo('redirect.png');
  const mcp = await mock.run([file]);
  assert.equal(mcp.code, 2);
  assert.equal(mcp.output.rejected[0].error_code, 'ENDPOINT_ERROR');
  const storage = await mock.run([file]);
  assert.equal(storage.code, 1);
  assert.equal(storage.output.rejected[0].error_code, 'UPLOAD_FAILED');
  assert.equal(mock.calls.length, 2);
});

test('help and usage produce one JSON object without calling the endpoint', async t => {
  const mock = await fixture(t);
  const help = await mock.run(['--help'], { LEGITAPP_DEVELOPER_SECRET: '' });
  assert.equal(help.code, 0);
  assert.match(help.stderr, /Usage:/);
  assert.deepEqual(help.output, { photos: [], rejected: [] });
  const usage = await mock.run([]);
  assert.equal(usage.code, 2);
  assert.match(usage.stderr, /Usage:/);
  assert.deepEqual(mock.calls, []);
});
