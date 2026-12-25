// ONE BOUNDED PUBLIC READ: https, a pinned origin, no redirect followed, no credentials, a time limit and a size cap
// counted while reading. Anything else is a failed read.
export type Fetcher = (input: string, init: RequestInit) => Promise<Response>;

export class ReadFailed extends Error {
  constructor(what: string, readonly status?: number) { super(what); this.name = 'ReadFailed'; }
}

export interface BoundedRead { status: number; text: string }

export async function boundedGet(fetcher: Fetcher, url: string, limits: { maxBytes: number; timeoutMs: number; accept: string }): Promise<BoundedRead> {
  let response: Response;
  try {
    response = await fetcher(url, { method: 'GET', redirect: 'manual', headers: { accept: limits.accept }, signal: AbortSignal.timeout(limits.timeoutMs) });
  } catch {
    throw new ReadFailed('the source could not be reached');
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    // A redirect is not followed: the pinned address answers for itself or not at all.
    if (response.status === 404 || response.status === 410) return { status: 404, text: '' };
    throw new ReadFailed('the source answered ' + (response.status >= 300 && response.status < 400 ? 'with a redirect' : 'with an error'), response.status);
  }
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > limits.maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new ReadFailed('the source is larger than the limit');
  }
  if (!response.body) throw new ReadFailed('the source sent nothing');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limits.maxBytes) throw new ReadFailed('the source is larger than the limit');
      chunks.push(value);
    }
  } catch (e) {
    await reader.cancel().catch(() => undefined);
    throw e instanceof ReadFailed ? e : new ReadFailed('the source could not be read');
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) { bytes.set(c, offset); offset += c.byteLength; }
  try {
    return { status: 200, text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes) };
  } catch {
    throw new ReadFailed('the source is not text');
  }
}
