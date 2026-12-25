import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const usage = 'Usage: node upload-photos.mjs <photo> [<photo> ...]\nSet LEGITAPP_DEVELOPER_SECRET in the environment. LEGITAPP_MCP_URL is optional.';
const protocol = '2026-07-28';
const maxBytes = 10 * 1024 * 1024;
const batchSize = 12;
const uploadConcurrency = 3;
const jpeg = Buffer.from('ffd8ff', 'hex');
const png = Buffer.from('89504e470d0a1a0a', 'hex');
const serverMessages = new Map([
  ['IMAGE_INVALID', 'The server could not read the photo as a JPEG or PNG.'],
  ['IMAGE_TOO_SMALL', 'The image resolution is too small.'],
  ['IMAGE_TOO_LARGE', 'The image must be between 1 byte and 10 MiB.'],
  ['UPLOAD_NOT_FOUND', 'The uploaded photo was not found.'],
  ['TIMEOUT', 'Photo registration timed out.'],
  ['INTERNAL_ERROR', 'The server could not process the photo.'],
  ['INVALID_INPUT', 'The photo tool rejected the input.'],
  ['NOT_FOUND', 'The requested photo was not found.'],
  ['REQUEST_REJECTED', 'The server rejected the photo request.'],
  ['BUSY', 'The server is busy. Try again later.'],
]);

function failure(code, message, endpoint = false) {
  return Object.assign(new Error(message), { code, endpoint });
}

const badResponse = () => failure('INVALID_RESPONSE', 'MCP returned an invalid photo tool response.', true);

// Server messages and details can include arbitrary data. Report known codes with local messages.
function toolFailure(code) {
  return serverMessages.has(code)
    ? failure(code, serverMessages.get(code))
    : failure('TOOL_ERROR', 'The MCP photo tool failed.');
}

function safeUrl(value) {
  if (typeof value !== 'string' || /[?#\\\s]/.test(value)) return null;
  const authority = /^https?:\/\/([^/]+)/i.exec(value)?.[1];
  if (!authority || authority.includes('@')) return null;
  const loopback = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(authority);
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || loopback ? url : null;
  } catch {
    return null;
  }
}

async function readPhoto(path, full = false) {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile()) throw failure('FILE_UNREADABLE', 'Select a readable regular file.');
    if (stat.size < 1 || stat.size > maxBytes) throw failure('IMAGE_TOO_LARGE', serverMessages.get('IMAGE_TOO_LARGE'));

    const bytes = Buffer.alloc(full ? stat.size + 1 : Math.min(stat.size, png.length));
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (full && length !== stat.size) throw failure('FILE_CHANGED', 'The file size changed while reading it.');
    const data = bytes.subarray(0, length);
    if (data.subarray(0, jpeg.length).equals(jpeg)) return { mimeType: 'image/jpeg', data };
    if (data.subarray(0, png.length).equals(png)) return { mimeType: 'image/png', data };
    throw failure('IMAGE_INVALID', 'The file must begin with JPEG or PNG image bytes.');
  } catch (error) {
    if (error.endpoint === false) throw error;
    throw failure('FILE_UNREADABLE', 'Select a readable regular file.');
  } finally {
    await handle?.close();
  }
}

const discard = response => response.body?.cancel().catch(() => {});

function retryDelay(header) {
  if (!header) return 1000;
  const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Number.isNaN(ms) ? 1000 : Math.max(0, Math.min(60_000, ms));
}

async function callTool(url, secret, name, args) {
  const options = {
    method: 'POST',
    redirect: 'error',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${secret}`,
      'MCP-Protocol-Version': protocol,
      'Mcp-Method': 'tools/call',
      'Mcp-Name': name,
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: {
        name, arguments: args,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': protocol,
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': { name: 'legitapp-authentication-skill', version: '1' },
        },
      },
    }),
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    // Registration can spend up to 60 seconds inspecting the batch on the server.
    const signal = AbortSignal.timeout(name === 'register_photos' ? 65_000 : 30_000);
    let response;
    try {
      response = await fetch(url, { ...options, signal });
    } catch {
      if (signal.aborted) throw failure('TIMEOUT', 'The MCP request timed out.', true);
      throw failure('ENDPOINT_ERROR', 'Could not reach the MCP endpoint without a redirect.', true);
    }
    if (!response.ok) {
      void discard(response);
      if (response.status === 401) throw failure('UNAUTHORIZED', 'MCP rejected the developer key. Check LEGITAPP_DEVELOPER_SECRET.', true);
      if (response.status === 404) throw failure('NOT_FOUND', 'The MCP endpoint is not available. Check LEGITAPP_MCP_URL.', true);
      if (response.status === 429) {
        if (attempt === 1) throw failure('TOO_MANY_REQUESTS', 'MCP is still rate limiting requests. Try again later.', true);
        await delay(retryDelay(response.headers.get('Retry-After')));
        continue;
      }
      throw failure('ENDPOINT_ERROR', `MCP returned HTTP ${response.status}.`, true);
    }

    let reply;
    try {
      reply = await response.json();
    } catch {
      if (signal.aborted) throw failure('TIMEOUT', 'The MCP response timed out.', true);
      throw badResponse();
    }
    if (reply?.error) throw failure('JSON_RPC_ERROR', 'MCP returned a JSON-RPC error.', true);
    if (reply?.jsonrpc !== '2.0' || reply.id !== 1 || !reply.result) throw badResponse();
    if (reply.result.isError) {
      let code;
      try { code = JSON.parse(reply.result.content[0].text).error_code; } catch { /* Use the generic tool error. */ }
      throw toolFailure(code);
    }
    if (!reply.result.structuredContent) throw badResponse();
    return reply.result.structuredContent;
  }
}

function reject(photo, error) {
  photo.result = { error_code: error.code, message: error.message };
}

function containsValue(value, secret) {
  if (value.includes(secret)) return true;
  try { return decodeURIComponent(value).includes(secret); } catch { return false; }
}

async function uploadPhoto(photo, grant, secret) {
  try {
    const url = safeUrl(grant.upload_url);
    const fields = Object.entries(grant.form_fields ?? {});
    if (!url || containsValue(url.href, secret)) {
      throw failure('INVALID_UPLOAD_URL', 'The server returned an unsafe upload URL.');
    }
    if (!fields.length || fields.some(([key, value]) => key === 'file' || typeof value !== 'string'
      || key.includes(secret) || value.includes(secret))) {
      throw failure('INVALID_RESPONSE', 'The server returned invalid upload form fields.');
    }

    const { mimeType, data } = await readPhoto(photo.path, true);
    if (mimeType !== photo.mimeType) throw failure('FILE_CHANGED', 'The image format changed after local validation.');
    const form = new FormData();
    for (const [key, value] of fields) form.append(key, value);
    form.append('file', new Blob([data], { type: mimeType }), mimeType === 'image/png' ? 'photo.png' : 'photo.jpg');

    const signal = AbortSignal.timeout(30_000);
    const response = await fetch(url, { method: 'POST', body: form, redirect: 'error', signal }).catch(() => {
      if (signal.aborted) throw failure('TIMEOUT', 'The storage upload timed out.');
      throw failure('UPLOAD_FAILED', 'Could not upload the photo to storage.');
    });
    void discard(response);
    if (!response.ok) throw failure('UPLOAD_FAILED', `Storage rejected the upload (HTTP ${response.status}).`);
    photo.fileName = grant.file_name;
  } catch (error) {
    if (error.endpoint === false) reject(photo, error);
    else reject(photo, failure('UPLOAD_FAILED', 'Could not upload the photo to storage.'));
  }
}

async function registerBatch(files, tool) {
  if (!files.length) return [];
  const { photos, rejected } = await tool('register_photos', { file_names: files.map(file => file.fileName) });
  if (!Array.isArray(photos) || !Array.isArray(rejected)) throw badResponse();
  const byName = new Map(photos.map(photo => [photo?.file_name, photo]));
  const errors = new Map(rejected.map(photo => [photo?.file_name, photo?.error_code]));
  const retry = [];
  for (const file of files) {
    const photo = byName.get(file.fileName);
    if (photo) {
      const { image_url, width, height, warnings } = photo;
      if (!safeUrl(image_url) || ![width, height].every(value => value === null || Number.isFinite(value))
        || !Array.isArray(warnings)) throw badResponse();
      file.result = { image_url, width, height, warnings: warnings.filter(warning => warning === 'LOW_RESOLUTION') };
      continue;
    }

    const code = errors.get(file.fileName);
    if (!code) throw badResponse();
    reject(file, toolFailure(code));
    if (code === 'TIMEOUT' || code === 'INTERNAL_ERROR') retry.push(file);
  }
  return retry;
}

async function processBatch(batch, tool, secret, privateValues) {
  const { uploads } = await tool('create_photo_uploads', { files: batch.map(photo => ({ mime_type: photo.mimeType })) });
  if (!Array.isArray(uploads) || uploads.length !== batch.length
    || !uploads.every(grant => typeof grant?.file_name === 'string' && grant.file_name)
    || new Set(uploads.map(grant => grant.file_name)).size !== uploads.length) throw badResponse();

  for (const { form_fields } of uploads) {
    for (const [key, value] of Object.entries(form_fields ?? {})) {
      if (/policy|signature|accesskeyid|security.token/i.test(key) && typeof value === 'string' && value) privateValues.add(value);
    }
  }

  for (let i = 0; i < batch.length; i += uploadConcurrency) {
    await Promise.all(batch.slice(i, i + uploadConcurrency).map((photo, offset) => uploadPhoto(photo, uploads[i + offset], secret)));
  }
  const retry = await registerBatch(batch.filter(photo => photo.fileName), tool);
  for (const photo of retry) delete photo.result;
  await registerBatch(retry, tool);
}

async function run(files, secret, privateValues) {
  if (!secret || /\s/.test(secret)) throw failure('CONFIGURATION_ERROR', 'Set a valid LEGITAPP_DEVELOPER_SECRET in the environment.', true);
  const url = safeUrl(process.env.LEGITAPP_MCP_URL ?? 'https://mcp.legitapp.com/mcp');
  if (!url || containsValue(url.href, secret)) {
    throw failure('CONFIGURATION_ERROR', 'LEGITAPP_MCP_URL must be HTTPS (or loopback HTTP), without credentials, a query or a fragment.', true);
  }

  // Finish local validation before requesting grants. Keep only metadata until upload.
  for (const file of files) {
    try {
      ({ mimeType: file.mimeType } = await readPhoto(file.path));
    } catch (error) {
      reject(file, error.endpoint === false ? error : failure('FILE_UNREADABLE', 'Could not read the file.'));
    }
  }

  const valid = files.filter(file => file.mimeType);
  const tool = (name, args) => callTool(url, secret, name, args);
  for (let i = 0; i < valid.length; i += batchSize) {
    const batch = valid.slice(i, i + batchSize);
    try {
      await processBatch(batch, tool, secret, privateValues);
    } catch (error) {
      if (error.endpoint !== false) throw error;
      for (const file of batch) if (!file.result) reject(file, error);
    }
  }
}

const args = process.argv.slice(2);
const help = args.length === 1 && args[0] === '--help';
const invalidArgs = !args.length || args.some(arg => !arg || arg.startsWith('--'));
const files = invalidArgs ? [] : args.map(path => ({ path }));
const secret = process.env.LEGITAPP_DEVELOPER_SECRET;
const privateValues = new Set(secret ? [secret] : []);

let fatal;
if (help) console.error(usage);
else if (invalidArgs) {
  fatal = failure('USAGE_ERROR', usage, true);
} else {
  try {
    await run(files, secret, privateValues);
  } catch (error) {
    fatal = error.endpoint === true ? error : failure('ENDPOINT_ERROR', 'The photo upload could not be completed.', true);
  }
}

const output = { photos: [], rejected: [] };
for (const file of files) {
  if (!file.result) reject(file, fatal);
  const { result } = file;
  if (result.image_url && [...privateValues].some(value => containsValue(result.image_url, value))) {
    reject(file, failure('INVALID_RESPONSE', 'The server did not return a public image URL.'));
  }
  let path = file.path;
  for (const value of privateValues) path = path.replaceAll(value, '[redacted]');
  if (file.result.error_code) {
    output.rejected.push({ path, ...file.result });
    console.error(`${JSON.stringify(path)}: ${file.result.message}`);
  } else {
    output.photos.push({ path, ...file.result });
  }
}

if (fatal && !files.length) console.error(fatal.message);
console.log(JSON.stringify(output));
process.exitCode = fatal ? 2 : output.rejected.length ? 1 : 0;
