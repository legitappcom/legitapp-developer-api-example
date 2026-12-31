const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const newman = require('newman');
const { createApp } = require('../dist/app');
const { webhookEventTypes } = require('../dist/types');
const read = filename => JSON.parse(fs.readFileSync(filename, 'utf8'));
const flatten = items => items.flatMap(item => item.item ? flatten(item.item) : [item]);
const run = options => new Promise((resolve, reject) => {
  newman.run({ ...options, reporters: [], timeoutRequest: 3000 }, (error, summary) => error ? reject(error) : resolve(summary));
});
const listen = server => new Promise(resolve => {
  const listener = server.listen(0, '127.0.0.1', () => resolve({ server: listener, url: `http://127.0.0.1:${listener.address().port}` }));
});
const close = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });

test('exports have distinct environments, blank credentials and Sandbox as the direct default', () => {
  const direct = read('postman/LegitApp-Developer-API.postman_collection.json');
  const local = read('postman/LegitApp-Local-Example.postman_collection.json');
  assert.equal(direct.auth.type, 'bearer');
  assert.equal(direct.variable[0].value, 'https://developer-api-a7zu.legitapp.com/v1');
  assert.equal(local.auth.type, 'noauth');
  for (const name of ['Sandbox', 'Production']) {
    const values = Object.fromEntries(read(`postman/environments/${name}.postman_environment.json`).values.map(value => [value.key, value.value]));
    assert.equal(values.developer_secret, '');
    for (const key of ['authentication_id', 'pdf_authentication_id', 'cancel_authentication_id', 'idempotency_key', 'expected_token_cost']) assert.equal(values[key], '');
  }
  assert(flatten(direct.item).every(item => item.request.description && item.response.length));
  assert.equal(flatten(local.item).filter(item => item.name.startsWith('Simulate')).length, webhookEventTypes.length);
});

test('saved 200 authentication status and list examples have exactly the documented keys', () => {
  const items = flatten(read('postman/LegitApp-Developer-API.postman_collection.json').item);
  function examples(requestName) {
    const item = items.find(item => item.name === requestName);
    assert(item, `Missing request: ${requestName}`);
    const saved = item.response.filter(response => response.code === 200);
    assert(saved.length > 0, `Missing 200 example: ${requestName}`);
    return saved;
  }

  const statusKeys = [
    'authentication_id', 'status', 'result', 'action_required', 'photo_request', 'token_cost', 'refunded',
    'turnaround_minutes', 'expected_by', 'delayed', 'item', 'category_id', 'brand_id', 'model_id',
    'user_custom_code', 'created_at', 'updated_at', 'completed_at', 'certificate_pdf_url',
  ];
  const photoRequestKeys = ['id', 'type', 'remark', 'required_parts', 'example_image_urls', 'photo_slots', 'requested_at'].sort();
  for (const { name, body } of examples('Get authentication status')) {
    const status = JSON.parse(body);
    const keys = [...statusKeys];
    if (Object.hasOwn(status, 'certificate_url')) keys.push('certificate_url');
    assert.deepEqual(Object.keys(status).sort(), keys.sort(), name);
    if (status.photo_request !== null) {
      assert.deepEqual(Object.keys(status.photo_request).sort(), photoRequestKeys, `${name}: photo_request`);
    }
  }

  const itemKeys = [
    'authentication_id', 'status', 'result', 'action_required', 'item', 'token_cost', 'user_custom_code',
    'created_at', 'updated_at', 'expected_by',
  ].sort();
  for (const { name, body } of examples('List authentications')) {
    const list = JSON.parse(body);
    assert.deepEqual(Object.keys(list).sort(), ['data', 'has_more', 'limit', 'offset'], name);
    assert(Array.isArray(list.data), `${name}: data must be an array`);
    for (const item of list.data) assert.deepEqual(Object.keys(item).sort(), itemKeys, `${name}: list item`);
  }
});

for (const local of [false, true]) {
  test(`${local ? 'local example' : 'direct API'} collection runs through Newman with real scripts and isolated HTTP`, async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'legitapp-postman-test-'));
    const filename = path.join(folder, 'photo.png');
    fs.writeFileSync(filename, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/vX8AAAAASUVORK5CYII=', 'base64'));
    const calls = [];
    const mock = await listen(http.createServer(async (req, res) => {
      const parts = [];
      for await (const part of req) parts.push(part);
      const body = Buffer.concat(parts).toString();
      calls.push({ method: req.method, url: req.url, body });
      res.setHeader('Content-Type', 'application/json');
      const uri = new URL(req.url, 'http://127.0.0.1');
      assert.equal(req.headers.authorization, 'Bearer placeholder-test-secret');
      if (uri.pathname.endsWith('/asset_image')) {
        assert.match(body, /name="file"/);
        res.statusCode = 201; return res.end(JSON.stringify({ url: `https://example.com/upload-${calls.length}.png` }));
      }
      if (uri.pathname.endsWith('/token_balance')) return res.end(JSON.stringify({ token_balance: 20 }));
      if (uri.pathname.endsWith('/authentication_set')) return res.end(JSON.stringify({ id: 1, turn_around_time_list: [{ id: 1 }], guideline: [], placeholder: [] }));
      if (/\/product_(category|brand|model)$/.test(uri.pathname)) return res.end(JSON.stringify({ data: [{ id: 1, title: 'Example' }] }));
      if (uri.pathname.endsWith('/authentication_intent')) {
        assert.equal(JSON.parse(body).user_custom_code, 'ABC "example" / code');
        res.statusCode = 201;
        return res.end(JSON.stringify({ authentication_intent_id: '0123456789012345', authentication_url: 'https://example.com/hosted' }));
      }
      if (req.method === 'POST' && uri.pathname === '/v1/authentication') {
        const input = JSON.parse(body);
        assert.equal(input.authentication_set_id, 1);
        assert.equal(input.turnaround_time_id, 1);
        assert(input.images.length && input.images[0].service_placeholder_id === 1);
        assert.equal(input.user_custom_code, 'ABC "example" / code');
        if (!local) {
          assert.match(req.headers['idempotency-key'], /^[A-Za-z0-9_.:-]{1,128}$/);
          assert.equal(Object.hasOwn(input, 'expected_token_cost'), false);
        }
        res.statusCode = 201; return res.end(JSON.stringify({ authentication_id: '0123456789012345' }));
      }
      if (req.method === 'GET' && uri.pathname === '/v1/authentication/0123456789012345/status') {
        assert.deepEqual([...uri.searchParams], []);
        return res.end(JSON.stringify({ authentication_id: '0123456789012345', status: 'checker_pending' }));
      }
      if (req.method === 'GET' && uri.pathname === '/v1/authentication') {
        assert.deepEqual([...uri.searchParams], [['$limit', '20'], ['$offset', '0']]);
        return res.end(JSON.stringify({ data: [], limit: 20, offset: 0, has_more: false }));
      }
      if (uri.pathname.endsWith('/pdf_certificate')) return res.end(JSON.stringify({ authentication_id: '0123456789012345', certificate_pdf_url: 'https://example.com/current.pdf' }));
      if (uri.pathname.endsWith('/cancel') || uri.pathname.endsWith('/photo')) return res.end(JSON.stringify({ success: true }));
      return res.end(JSON.stringify({ authentication_id: '0123456789012345', certificate_pdf_url: null }));
    }));
    const handlers = Object.fromEntries(webhookEventTypes.map(type => [type, async () => {}]));
    const app = local ? await listen(createApp({ apiBaseUrl: `${mock.url}/v1`, developerSecretKey: 'placeholder-test-secret' }, handlers)) : null;
    try {
      const collection = read(`postman/${local ? 'LegitApp-Local-Example' : 'LegitApp-Developer-API'}.postman_collection.json`);
      for (const item of flatten(collection.item)) if (item.request.body?.mode === 'formdata') item.request.body.formdata[0].src = filename;
      const environment = read(`postman/environments/${local ? 'Local-Example' : 'Sandbox'}.postman_environment.json`);
      const overrides = {
        api_base_url: `${mock.url}/v1`, example_base_url: app?.url,
        developer_secret: 'placeholder-test-secret', category_id: '1', brand_id: '1', model_id: '1',
        authentication_set_id: '1', turnaround_time_id: '1', service_placeholder_id: '1', tag_id: 'TAG123',
        pdf_authentication_id: '0123456789012345', cancel_authentication_id: '0123456789012345',
        user_custom_code: 'ABC "example" / code',
      };
      for (const value of environment.values) if (overrides[value.key] !== undefined) value.value = overrides[value.key];
      const summary = await run({ collection, environment });
      assert.equal(summary.run.failures.length, 0, JSON.stringify(summary.run.failures));
      assert.equal(summary.run.executions.length, local ? 22 : 18);
      assert.equal(calls.length, local ? 16 : 18);
      const state = summary.environment.toObject();
      assert.equal(state.authentication_id, '0123456789012345');
      assert.equal(state.certificate_pdf_url, 'https://example.com/current.pdf');
      assert.equal(JSON.parse(state.images_json).length, 1);
      assert.equal(JSON.parse(state.additional_images_json).length, 1);
      assert(calls.some(call => call.url.includes('/authentication/user_custom_code/ABC%20%22example%22%20%2F%20code')));
      assert(summary.run.stats.assertions.total > 20);
      if (!local) {
        assert.equal(state.idempotency_key, '');
        assert(calls.some(call => call.method === 'GET' && call.url === '/v1/authentication/0123456789012345/status'));
        assert(calls.some(call => call.method === 'GET' && call.url.split('?')[0] === '/v1/authentication'));
      }
    } finally {
      if (app) await close(app.server);
      await close(mock.server);
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });
}

test('direct submission keeps its key after failure, sends a numeric price and clears the key after success', async () => {
  const calls = [];
  const mock = await listen(http.createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/authentication');
    calls.push({ key: req.headers['idempotency-key'], body: JSON.parse(Buffer.concat(parts)) });
    res.setHeader('Content-Type', 'application/json');
    if (calls.length === 1) {
      res.statusCode = 503;
      res.setHeader('Retry-After', '1');
      return res.end(JSON.stringify({ errors: [{ id: 'BUSY', message: 'The service is busy. Please try again.', code: 503 }] }));
    }
    res.statusCode = 201;
    return res.end(JSON.stringify({ authentication_id: '0123456789012345' }));
  }));
  try {
    const collection = read('postman/LegitApp-Developer-API.postman_collection.json');
    collection.item = [flatten(collection.item).find(item => item.name === 'Submit authentication')];
    const vars = {
      api_base_url: `${mock.url}/v1`, target: 'sandbox', developer_secret: 'placeholder-test-secret',
      category_id: '1', brand_id: '1', model_id: '1', authentication_set_id: '1', turnaround_time_id: '1',
      images_json: '[{"image_url":"https://example.com/input.jpg"}]', expected_token_cost: '2.5', idempotency_key: '',
    };
    const environment = { values: Object.entries(vars).map(([key, value]) => ({ key, value, enabled: true })) };
    const failed = await run({ collection, environment });
    assert.equal(failed.run.failures.length, 1);
    assert.equal(failed.run.executions[0].response.code, 503);
    assert.equal(calls.length, 1);
    assert.match(calls[0].key, /^[A-Za-z0-9_.:-]{1,128}$/);
    assert.equal(calls[0].body.expected_token_cost, 2.5);
    assert.equal(failed.environment.get('idempotency_key'), calls[0].key);

    const retried = await run({ collection, environment: failed.environment.toJSON() });
    assert.equal(retried.run.failures.length, 0, JSON.stringify(retried.run.failures));
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1], calls[0]);
    assert.equal(retried.environment.get('idempotency_key'), '');

    const next = await run({ collection, environment: retried.environment.toJSON() });
    assert.equal(next.run.failures.length, 0, JSON.stringify(next.run.failures));
    assert.equal(calls.length, 3);
    assert.match(calls[2].key, /^[A-Za-z0-9_.:-]{1,128}$/);
    assert.notEqual(calls[2].key, calls[0].key);

    next.environment.set('expected_token_cost', '-1');
    await run({ collection, environment: next.environment.toJSON() });
    assert.equal(calls.length, 3);
  } finally { await close(mock.server); }
});

test('an incompatible environment stops the request instead of calling the configured server', async () => {
  let calls = 0;
  const mock = await listen(http.createServer((_req, res) => { calls += 1; res.end('{}'); }));
  try {
    const collection = read('postman/LegitApp-Developer-API.postman_collection.json');
    collection.item = [collection.item[0]];
    const environment = { values: [
      { key: 'target', value: 'local-example', enabled: true },
      { key: 'api_base_url', value: mock.url, enabled: true },
      { key: 'developer_secret', value: 'placeholder-test-secret', enabled: true },
    ] };
    await run({ collection, environment });
    assert.equal(calls, 0);
  } finally { await close(mock.server); }
});
